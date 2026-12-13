// Memory V2.5: unified node:sqlite store, FTS5 retrieval, staleness decay, consolidation, context selection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-v2-'));
process.env.ROAMIES_DATA_DIR = path.join(tmpBase, 'data');

// ---- 1. A database written by the pre-versioning layout still opens and migrates in place ----
const legacyDir = path.join(process.env.ROAMIES_DATA_DIR, 'sidecar');
fs.mkdirSync(legacyDir, { recursive: true });
{
  const legacy = new DatabaseSync(path.join(legacyDir, 'memory.sqlite'));
  legacy.exec(`CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  legacy.prepare('INSERT INTO memories (id, category, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('mlegacy01', 'preferences', 'Old note', 'Legacy rows survive the schema migration', 1, 2);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 0);
  legacy.close();
}

const memory = await import('../memory.mjs');
const { EpisodicMemory } = await import('../memory/episodic.mjs');
const { SemanticMemory } = await import('../memory/semantic.mjs');
const { MemoryConsolidator } = await import('../memory/consolidation.mjs');
const store = await import('../store.mjs');
const {
  selectRelevantContext,
  deduplicateFactsAgainstSummary,
  createMemoryContextAdapter,
  PROTECT_RECENT,
} = await import('../agentcore/context.mjs');

try {
  // ---- PRAGMA user_version migration & schema presence ----
  assert.equal(memory.memorySchemaVersion(), memory.SCHEMA_VERSION, `schema migrates to ${memory.SCHEMA_VERSION}`);
  const legacyRow = memory.memoryGet({ id: 'mlegacy01' });
  assert.ok(legacyRow, 'the pre-migration row is still readable');
  assert.equal(legacyRow.content, 'Legacy rows survive the schema migration');
  assert.equal(legacyRow.memoryType, 'fact', 'old rows migrate as facts');
  assert.equal(legacyRow.lastAccessedAt, null);
  assert.equal(memory.memorySearch({ query: 'migration' })[0]?.id, 'mlegacy01', 'the FTS index is backfilled from existing rows');

  const schemaDb = memory.openMemoryDatabase(memory.MEMORY_DB_PATH());
  const tables = new Set(schemaDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  for (const name of ['memories', 'memories_fts', 'memory_links', 'consolidation_runs', 'semantic_entities', 'semantic_relations', 'episodic_entries']) {
    assert.ok(tables.has(name), `schema has ${name}`);
  }
  const cols = new Set(schemaDb.prepare('PRAGMA table_info(memories)').all().map((r) => r.name));
  for (const name of ['last_accessed_at', 'memory_type', 'embedding']) assert.ok(cols.has(name), `memories has ${name}`);
  // Reopening is idempotent: same version, no duplicated index rows.
  const versionBefore = schemaDb.prepare('PRAGMA user_version').get().user_version;
  schemaDb.close();
  const reopened = memory.openMemoryDatabase(memory.MEMORY_DB_PATH());
  assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, versionBefore, 'migration does not re-run');
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM memories_fts').get().n, reopened.prepare('SELECT count(*) AS n FROM memories').get().n);
  reopened.close();
  console.log('memory-v2: schema migration & FTS5 tables: passed');

  // ---- FTS5 relevance, latency, last_accessed_at ----
  const rust = memory.memorySave({ category: 'projects', title: 'Rust async runtime', content: 'Tokio drives async executors and the reactor loop.' });
  memory.memorySave({ category: 'preferences', title: 'Coffee', content: 'Prefers dark roast espresso, no sugar.', memoryType: 'preference' });
  memory.memorySave({ category: 'tasks', title: 'Invoice', content: 'Send the Q4 invoice to the accountant.' });

  assert.equal(memory.memoryGet({ id: rust.id }).lastAccessedAt, null, 'reading by id is not a use');
  const hits = memory.memorySearch({ query: 'tokio' });
  assert.equal(hits[0]?.id, rust.id, 'FTS5 ranks the matching memory first');
  assert.ok(hits[0].content.includes('Tokio'));
  const prefHits = memory.memorySearch({ query: 'espresso' });
  assert.equal(prefHits[0]?.title, 'Coffee');
  assert.equal(prefHits[0].memoryType, 'preference');
  assert.equal(memory.memorySearch({ query: 'okio' })[0]?.id, rust.id, 'mid-word text still found through the LIKE fallback');
  assert.doesNotThrow(() => memory.memorySearch({ query: 'AND (' }), 'bad FTS syntax falls back instead of throwing');

  const nowAfterSearch = memory.memoryGet({ id: rust.id }).lastAccessedAt;
  assert.equal(typeof nowAfterSearch, 'number', 'a search hit bumps last_accessed_at');
  memory.memorySearch({ query: 'tokio' });
  assert.ok(memory.memoryGet({ id: rust.id }).accessCount >= 2, 'repeat hits count accesses');
  memory.memoryList({ limit: 1 });
  assert.ok(memory.memoryGet({ id: rust.id }).accessCount >= 2, 'listing touches the listed rows');

  const corpus = ['Kubernetes deployment rollout', 'Vector database embeddings', 'Moonlight photography settings', 'Sourdough starter feeding'];
  for (let i = 0; i < 200; i++) {
    const topic = corpus[i % corpus.length];
    memory.memorySave({ category: 'conversations', title: `${topic} ${i}`, content: `${topic} note number ${i} with enough words to look like a real memory line.` });
  }
  const queries = Array.from({ length: 20 }, (_, i) => (i % 2 ? 'kubernetes' : 'sourdough'));
  const started = performance.now();
  for (const q of queries) memory.memorySearch({ query: q, limit: 10 });
  const avgMs = (performance.now() - started) / queries.length;
  assert.ok(avgMs < 50, `FTS5 search averages under 50ms (was ${avgMs.toFixed(2)}ms)`);
  console.log(`memory-v2: FTS5 relevance + latency (${avgMs.toFixed(2)}ms/search over 200 rows): passed`);

  // ---- Secrets never reach the store ----
  const before = memory.memoryList({ limit: 200 }).length;
  const blocked = [
    'user password: hunter2',
    'api_key=abcd1234efgh5678',
    'Authorization bearer: abc.def.ghi',
    'session_token=s3cr3tvalue',
    'sk-proj-abcdefghijklmnopqrstuvwx',
    'cookie=sessionid%3Dabc',
  ];
  for (const text of blocked) {
    assert.throws(() => memory.memorySave({ category: 'tasks', content: text }), /Refusing to store/, `rejected: ${text.slice(0, 16)}`);
  }
  assert.throws(() => memory.memorySave({ category: 'tasks', title: 'password: hunter2', content: 'clean body' }), /Refusing to store/, 'titles are checked too');
  assert.equal(memory.memoryList({ limit: 200 }).length, before, 'nothing secret was written');
  console.log('memory-v2: secret rejection: passed');

  // ---- Staleness decay (maxStaleMs) ----
  const fresh = memory.memoryList({ maxStaleMs: 60_000 });
  assert.ok(fresh.length > 0, 'recently used memories are kept');
  const staleList = memory.memoryList({ maxStaleMs: 60_000, now: Date.now() + 24 * 3600_000 });
  assert.equal(staleList.length, 0, 'a day later, unused memories have decayed out of the list');
  const staleSearch = memory.memorySearch({ query: 'sourdough', maxStaleMs: 60_000, now: Date.now() + 24 * 3600_000 });
  assert.equal(staleSearch.length, 0, 'search honours maxStaleMs as well');
  assert.ok(memory.memorySearch({ query: 'sourdough', maxStaleMs: 60_000 }).length > 0, 'and finds them while fresh');
  console.log('memory-v2: staleness decay: passed');

  // ---- Semantic + episodic persistence in the unified SQLite store (no loose JSON files) ----
  const semanticDir = path.join(tmpBase, 'semantic');
  const episodicDir = path.join(tmpBase, 'episodic');

  const semantic = new SemanticMemory({ memoryDir: semanticDir });
  await semantic.initialize();
  const rustEntity = await semantic.upsertEntity({ type: 'technology', name: 'Rust' });
  const kenEntity = await semantic.upsertEntity({ type: 'person', name: 'Ken' });
  await semantic.addRelation({ type: 'works_with', from: kenEntity, to: rustEntity });

  const finalized = new SemanticMemory({ memoryDir: semanticDir });
  await finalized.initialize();
  assert.equal((await finalized.getEntity(rustEntity)).name, 'Rust', 'entities come back from SQLite');
  assert.equal((await finalized.getRelations(kenEntity)).length, 1, 'relations come back from SQLite');
  assert.equal((await finalized.stats()).entities, 2);

  const episodic = new EpisodicMemory({ memoryDir: episodicDir });
  await episodic.initialize();
  for (let i = 0; i < 4; i++) await episodic.store({ type: 'interaction', content: `Episode ${i}`, tags: ['test'], metadata: { i } });
  const replayed = new EpisodicMemory({ memoryDir: episodicDir });
  await replayed.initialize();
  const replay = await replayed.retrieve('', { limit: 10 });
  assert.equal(replay.length, 4, 'episodes come back from SQLite');
  assert.deepEqual(replay.map((e) => e.metadata.i).sort(), [0, 1, 2, 3]);
  assert.equal(replay[0].content, 'Episode 3', 'newest first');

  const files = (dir) => fs.readdirSync(dir).filter((n) => !n.startsWith('memory.sqlite')).sort();
  assert.deepEqual(files(semanticDir), [], 'no entities.json/relations.json side files');
  assert.deepEqual(files(episodicDir), [], 'no index.json / vectors / compressed folders');
  console.log('memory-v2: semantic + episodic persistence in one SQLite file: passed');

  // ---- 100 episodes consolidate into deduplicated facts ----
  const consolidationDir = path.join(tmpBase, 'consolidation');
  const epi = new EpisodicMemory({ memoryDir: consolidationDir });
  const sem = new SemanticMemory({ memoryDir: consolidationDir });
  await epi.initialize();
  await sem.initialize();

  const distinct = Array.from({ length: 10 }, (_, i) => `Ken deploys the payload pipeline variant ${i}`);
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 10; i++) await epi.store({ type: 'interaction', content: distinct[i], tags: ['workflow'], metadata: { round } });
  }
  assert.equal((await epi.stats()).total, 100);

  const consolidator = new MemoryConsolidator({ episodic: epi, semantic: sem, batchSize: 200 });
  const run = await consolidator.consolidate();
  assert.equal(run.processed, 100, 'every pending episode is processed');
  assert.equal(run.groups, 10, 'ten distinct contents');
  assert.equal(run.factsCreated, 10, 'one fact per distinct episode');
  assert.equal(run.deduplicated, 90, 'the 90 repeats collapse into existing facts');

  const factStats = (await sem.stats()).entityTypes;
  assert.equal(factStats.fact, 10, 'exactly ten fact entities in semantic memory');
  const factEntity = (await sem.findEntities('payload pipeline', { type: 'fact', limit: 5 }))[0];
  assert.ok(factEntity?.properties?.mentions >= 10, 'mentions from repeated episodes are merged');

  const runs = memory.listConsolidationRuns({ limit: 5 });
  assert.equal(runs[0]?.id, run.runId, 'the pass is recorded in consolidation_runs');
  assert.equal(runs[0].episodesProcessed, 100);
  assert.equal(runs[0].factsCreated, 10);
  assert.equal(runs[0].factsMerged, 0);
  assert.equal(runs[0].status, 'ok');

  assert.equal((await epi.pendingConsolidation({ limit: 500 })).length, 0, 'consolidated episodes are marked');
  const second = await consolidator.consolidate();
  assert.equal(second.processed, 0, 'a second pass has nothing to do');

  await epi.store({ type: 'interaction', content: distinct[0], tags: ['workflow'] });
  const third = await consolidator.consolidate();
  assert.equal(third.factsCreated, 0, 'a repeated episode does not create another fact');
  assert.equal(third.factsMerged, 1, 'it merges into the existing fact');
  consolidator.stop();
  console.log('memory-v2: 100-episode consolidation into 10 deduplicated facts: passed');

  // ---- selectRelevantContext: 200+ messages, newest 6 turns kept, relevant old turn kept ----
  const messages = [];
  for (let i = 0; i < 210; i++) {
    const role = i % 2 ? 'assistant' : 'user';
    messages.push({ role, content: i === 20 ? 'Reminder: the Zurich relocation plan needs a moving company.' : `Filler turn ${i} about routine work.` });
  }
  const selected = selectRelevantContext(messages, { query: 'Zurich relocation', maxMessages: 12 });
  assert.ok(selected.length <= 12, 'the cap is respected');
  const selectedIndexes = selected.map((m) => messages.indexOf(m));
  for (let i = messages.length - PROTECT_RECENT; i < messages.length; i++) {
    assert.ok(selectedIndexes.includes(i), `newest turn ${i} is never dropped`);
  }
  assert.ok(selected.some((m) => /Zurich relocation/.test(String(m.content))), 'the relevant old turn survives');
  assert.deepEqual(selectedIndexes, [...selectedIndexes].sort((a, b) => a - b), 'original order is preserved');

  const wide = selectRelevantContext(messages, { query: '', maxMessages: 40 });
  assert.equal(wide.length, 40);
  for (let i = messages.length - PROTECT_RECENT; i < messages.length; i++) {
    assert.ok(wide.includes(messages[i]), `default budget also keeps newest turn ${i}`);
  }
  const everything = selectRelevantContext(messages.slice(0, 4), { query: 'x', maxMessages: 40 });
  assert.equal(everything.length, 4, 'a short history is returned whole');
  console.log('memory-v2: selectRelevantContext keeps the newest turns + relevant history: passed');

  // ---- Summary deduplication (context helper + pickFacts) ----
  const facts = [
    { id: 'f1', text: 'Ken edits videos in Final Cut Pro' },
    { id: 'f2', text: 'Ken lives in Berlin' },
  ];
  const summaryMessage = { role: 'user', content: `${store.SUMMARY_HEAD}\nKen edits videos in Final Cut Pro and travels often.` };
  const kept = deduplicateFactsAgainstSummary(facts, [summaryMessage]);
  assert.deepEqual(kept.map((f) => f.id), ['f2'], 'a fact the summary already states is dropped');
  assert.deepEqual(deduplicateFactsAgainstSummary(facts, [{ role: 'user', content: 'plain turn' }]).map((f) => f.id), ['f1', 'f2']);
  assert.deepEqual(deduplicateFactsAgainstSummary(['Ken lives in Berlin'], [summaryMessage]), ['Ken lives in Berlin'], 'string facts work too');

  await store.clearFacts();
  await store.addFact('Ken edits videos in Final Cut Pro');
  await store.addFact('Ken lives in Berlin');
  await store.addFact('Ken runs a homelab on Debian');
  assert.equal(store.pickFacts('', 40).length, 3, 'without a summary every fact is offered');
  const picked = store.pickFacts('', 40, { summaryText: summaryMessage.content });
  assert.deepEqual(picked.map((f) => f.text).sort(), ['Ken lives in Berlin', 'Ken runs a homelab on Debian'], 'summary text silences duplicates');
  assert.equal(store.pickFacts('', 40, {}).length, 3, 'an empty options object behaves like before');
  console.log('memory-v2: summary fact deduplication: passed');

  // ---- Fast memory adapter under a 50ms budget ----
  const adapter = createMemoryContextAdapter({ memorySearch: memory.memorySearch });
  assert.equal(adapter.budgetMs, 50);
  const contextResult = await adapter.retrieve('sourdough', { limit: 3 });
  assert.equal(contextResult.timedOut, false);
  assert.ok(contextResult.memories.length > 0, 'the adapter returns FTS5 memories');
  assert.ok(contextResult.elapsedMs < 50, `adapter answers inside the budget (${contextResult.elapsedMs}ms)`);
  const never = createMemoryContextAdapter({ memorySearch: () => new Promise(() => {}), budgetMs: 20 });
  const timedOut = await never.retrieve('anything');
  assert.equal(timedOut.timedOut, true, 'a slow search is abandoned at the budget');
  assert.deepEqual(timedOut.memories, []);
  assert.deepEqual((await adapter.retrieve('   ')).memories, [], 'an empty query skips the store');
  console.log('memory-v2: memory context adapter budget: passed');

  console.log('memory-v2 tests: all passed');
} finally {
  memory.closeMemoryDb();
  await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

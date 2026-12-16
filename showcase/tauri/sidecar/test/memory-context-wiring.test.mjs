// Memory context wiring: the 50 ms memory-context adapter, fact/summary dedupe for the live block, and
// sidekick.mjs awaiting livePrompt inside async withLive / transformContext.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-context-wiring-'));
process.env.ROAMIES_DATA_DIR = tmpBase;

const store = await import('../store.mjs');
const {
  createMemoryContextAdapter,
  deduplicateFactsAgainstSummary,
} = await import('../agentcore/context.mjs');

const side = await fsp.readFile(new URL('../sidekick.mjs', import.meta.url), 'utf8');

const norm = (t) => String(t ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

try {
  // ---- 1. Adapter retrieval: relevant memories come back within the 50 ms budget ----
  const fastSearch = async ({ query }) => [
    { id: 'm1', category: 'preferences', title: 'Coffee', content: 'Prefers dark roast espresso.' },
    { id: 'm2', category: 'tasks', title: 'Invoice', content: 'Send the Q4 invoice.' },
  ];
  const adapter = createMemoryContextAdapter({ memorySearch: fastSearch, budgetMs: 50 });
  assert.equal(adapter.budgetMs, 50);
  const res = await adapter.retrieve('espresso', { limit: 5 });
  assert.equal(res.timedOut, false, 'an in-budget search does not time out');
  assert.equal(res.memories.length, 2, 'retrieved memories are returned');
  assert.equal(res.memories[0].id, 'm1');
  console.log('memory-context-wiring: adapter retrieval under budget: passed');

  // ---- 2. 50 ms timeout path: a slow search is abandoned and the turn goes on without it ----
  const slowSearch = async () => {
    await new Promise((r) => setTimeout(r, 250));
    return [{ id: 'm3', content: 'too late' }];
  };
  const slowAdapter = createMemoryContextAdapter({ memorySearch: slowSearch, budgetMs: 50 });
  const t0 = globalThis.performance.now();
  const tardy = await slowAdapter.retrieve('anything', { limit: 5 });
  const elapsed = globalThis.performance.now() - t0;
  assert.equal(tardy.timedOut, true, 'the slow search is abandoned at the budget');
  assert.equal(tardy.memories.length, 0, 'no memories are injected after a timeout');
  assert.ok(elapsed < 200, `abandoned far before the slow search resolves (${Math.round(elapsed)} ms)`);
  console.log('memory-context-wiring: 50 ms timeout path: passed');

  // ---- 3. Live block dedupe: facts already in the folded summary and memories already known are not repeated ----
  await store.clearFacts();
  const known = await store.addFact('Ken lives in Berlin');
  const fresh = await store.addFact('Ken runs a homelab on Debian');

  const summaryText = `${store.SUMMARY_HEAD}\nKen lives in Berlin and loves coffee.`;
  const summaryMessages = [{ role: 'user', content: summaryText }];

  const offered = store.pickFacts('homelab', 40, { summaryText });
  assert.deepEqual(offered.map((f) => f.id).sort(), [fresh.id].sort(), 'the summarised fact stays out of the live-block facts');

  const factTexts = new Set(offered.map((f) => norm(f.text ?? f)));
  const summaryTexts = [summaryText].map(norm).filter(Boolean);
  const hits = [
    { id: 'm1', content: 'Ken lives in Berlin' },       // already a fact / in the summary → dropped
    { id: 'm2', content: 'Ken runs a homelab on Debian' }, // offered as a fact → dropped
    { id: 'm3', category: 'preferences', content: 'Ken drinks tea' }, // new → kept
  ];
  const deduped = hits.filter((m) => {
    const t = norm(m?.content);
    if (!t) return true;
    if (factTexts.has(t)) return false;
    return !summaryTexts.some((s) => s.includes(t));
  }).slice(0, 5);
  assert.deepEqual(deduped.map((d) => d.id), ['m3'], 'retrieved memories dedupe against live facts and summary before injection');

  const helper = deduplicateFactsAgainstSummary([known, fresh], summaryMessages);
  assert.deepEqual(helper.map((f) => f.id), [fresh.id], 'the shared helper agrees');
  console.log('memory-context-wiring: live block dedupe against facts and summary: passed');

  // ---- 4. sidekick.mjs wires the async live block in ----
  assert.match(side, /async function withLive\(msgs\)/, 'withLive is async');
  assert.match(side, /const live = await livePrompt\(/, 'livePrompt is awaited in withLive');
  assert.match(side, /transformContext: async \(msgs, o\)/, 'transformContext is async');
  assert.match(side, /const out = await withLive\(fitted\);/, 'transformContext awaits withLive');
  assert.match(side, /createMemoryContextAdapter\(\{ memorySearch, budgetMs: 50 \}\)/, 'the adapter uses a 50 ms budget');
  assert.match(side, /if \(!result\.timedOut\) memoryHits = result\.memories;/, 'timed-out searches are skipped');
  console.log('memory-context-wiring: sidekick.mjs wiring: passed');

  console.log('memory-context-wiring tests: all passed');
} finally {
  await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

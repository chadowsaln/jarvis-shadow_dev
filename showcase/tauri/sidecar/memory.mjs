// Persistent local memory for JARVIS V2 (Batch 10, V2.5): SQLite-backed, no local AI/models/embeddings.
// Stored in the sidecar data directory (ROAMIES_DATA_DIR/sidecar or ~/.gg/sidecar) so it survives restarts.
// All access should flow through Agent Core tools (permissioned) or explicit UI actions; this module is pure storage.
//
// V2.5 puts every memory store on Node 22's built-in `node:sqlite` (`DatabaseSync`): no `better-sqlite3`, no native
// addons. The schema is versioned with `PRAGMA user_version` and migrated in place, an FTS5 index (`memories_fts`)
// is kept in sync by triggers, and `memory_links` / `consolidation_runs` give retrieval and consolidation the
// structure they need. Old databases (user_version 0) open and migrate without losing rows.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const CATEGORIES = Object.freeze(['preferences', 'projects', 'conversations', 'tasks']);
/** Kinds of memory, per the V2.5 memory model. Old rows migrate as facts. */
export const MEMORY_TYPES = Object.freeze(['fact', 'episode', 'procedure', 'preference', 'commitment']);
/** The schema this module understands; stored in `PRAGMA user_version`. */
export const SCHEMA_VERSION = 2;
export const MEMORY_DB_PATH = () => process.env.ROAMIES_DATA_DIR
  ? path.join(process.env.ROAMIES_DATA_DIR, 'sidecar', 'memory.sqlite')
  : path.join(os.homedir(), '.gg', 'sidecar', 'memory.sqlite');

let db = null;
const embeddingCache = new Map();

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
}

function columns(d, table) {
  try { return new Set(d.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)); } catch { return new Set(); }
}

function addColumn(d, table, name, decl) {
  if (columns(d, table).has(name)) return;
  try { d.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`); } catch {}
}

const MEMORIES_TABLE = `CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  embedding TEXT,
  memory_type TEXT NOT NULL DEFAULT 'fact',
  last_accessed_at INTEGER,
  access_count INTEGER NOT NULL DEFAULT 0
)`;

const LINKS_TABLE = `CREATE TABLE IF NOT EXISTS memory_links (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'related',
  weight REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(from_id, to_id, relation)
)`;

const RUNS_TABLE = `CREATE TABLE IF NOT EXISTS consolidation_runs (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  episodes_scanned INTEGER NOT NULL DEFAULT 0,
  episodes_processed INTEGER NOT NULL DEFAULT 0,
  facts_created INTEGER NOT NULL DEFAULT 0,
  facts_merged INTEGER NOT NULL DEFAULT 0,
  deduplicated INTEGER NOT NULL DEFAULT 0,
  error TEXT
)`;

// Semantic and episodic memory live in the same database file, next to the facts: one store, one migration path.
const SEMANTIC_TABLES = `
CREATE TABLE IF NOT EXISTS semantic_entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  properties TEXT,
  aliases TEXT,
  confidence REAL NOT NULL DEFAULT 1,
  source TEXT,
  embedding TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS semantic_relations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  properties TEXT,
  confidence REAL NOT NULL DEFAULT 1,
  source TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS semantic_entities_type_idx ON semantic_entities(type);
CREATE INDEX IF NOT EXISTS semantic_relations_from_idx ON semantic_relations(from_id);
CREATE INDEX IF NOT EXISTS semantic_relations_to_idx ON semantic_relations(to_id);

CREATE TABLE IF NOT EXISTS episodic_entries (
  id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'interaction',
  content TEXT,
  compressed_content TEXT,
  metadata TEXT,
  tags TEXT,
  embedding TEXT,
  compressed INTEGER NOT NULL DEFAULT 0,
  consolidated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS episodic_entries_time_idx ON episodic_entries(timestamp DESC);
`;

const FTS_TABLE = `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  title,
  content,
  category,
  tokenize='unicode61 remove_diacritics 2'
)`;

const FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (memory_id, title, content, category) VALUES (new.id, new.title, new.content, new.category);
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE OF title, content, category ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
  INSERT INTO memories_fts (memory_id, title, content, category) VALUES (new.id, new.title, new.content, new.category);
END;
`;

function migrate(d) {
  const version = Number(d.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  d.exec(MEMORIES_TABLE);
  if (version < 1) {
    // Databases written before the schema was versioned: keep their rows, add what is missing.
    addColumn(d, 'memories', 'embedding', 'TEXT');
    d.exec('CREATE INDEX IF NOT EXISTS memories_category_idx ON memories(category)');
    d.exec('CREATE INDEX IF NOT EXISTS memories_updated_idx ON memories(updated_at DESC)');
  }
  if (version < SCHEMA_VERSION) {
    addColumn(d, 'memories', 'memory_type', "TEXT NOT NULL DEFAULT 'fact'");
    addColumn(d, 'memories', 'last_accessed_at', 'INTEGER');
    addColumn(d, 'memories', 'access_count', 'INTEGER NOT NULL DEFAULT 0');
    d.exec(LINKS_TABLE);
    d.exec(RUNS_TABLE);
    d.exec(SEMANTIC_TABLES);
    d.exec(FTS_TABLE);
    d.exec(FTS_TRIGGERS);
    d.exec('CREATE INDEX IF NOT EXISTS memories_type_idx ON memories(memory_type)');
    d.exec('CREATE INDEX IF NOT EXISTS memories_accessed_idx ON memories(last_accessed_at DESC)');
    // Index whatever was stored before FTS existed.
    d.exec('DELETE FROM memories_fts');
    d.exec('INSERT INTO memories_fts (memory_id, title, content, category) SELECT id, title, content, category FROM memories');
    d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return SCHEMA_VERSION;
  }
  // A crash between a row write and its index write is repaired on the next open.
  try {
    const rows = Number(d.prepare('SELECT count(*) AS n FROM memories').get()?.n ?? 0);
    const indexed = Number(d.prepare('SELECT count(*) AS n FROM memories_fts').get()?.n ?? 0);
    if (rows !== indexed) {
      d.exec('DELETE FROM memories_fts');
      d.exec('INSERT INTO memories_fts (memory_id, title, content, category) SELECT id, title, content, category FROM memories');
    }
  } catch {}
  return version;
}

/** Opens (and migrates) a memory database at `file`; semantic/episodic stores share the same helper. */
export function openMemoryDatabase(file = MEMORY_DB_PATH()) {
  ensureDir(file);
  const d = new DatabaseSync(file);
  try { d.exec('PRAGMA journal_mode=WAL'); } catch {}
  try { d.exec('PRAGMA foreign_keys=ON'); } catch {}
  migrate(d);
  return d;
}

/** The schema version of the open sidecar memory database (created/migrated if needed). */
export function memorySchemaVersion() {
  return Number(open().prepare('PRAGMA user_version').get()?.user_version ?? 0);
}

function open() {
  if (db) return db;
  db = openMemoryDatabase(MEMORY_DB_PATH());
  return db;
}

function normalizeCategory(cat) {
  const c = String(cat ?? '').toLowerCase().trim();
  if (!CATEGORIES.includes(c)) throw new Error(`Invalid category "${cat}". Use one of: ${CATEGORIES.join(', ')}.`);
  return c;
}

function normalizeType(type, fallback = 'fact') {
  if (type == null || String(type).trim() === '') return fallback;
  const t = String(type).toLowerCase().trim();
  if (!MEMORY_TYPES.includes(t)) throw new Error(`Invalid memory_type "${type}". Use one of: ${MEMORY_TYPES.join(', ')}.`);
  return t;
}

function cleanText(v, name, max = 4000) {
  const s = String(v ?? '').trim();
  if (!s) throw new Error(`${name} is required.`);
  return s.length > max ? s.slice(0, max) : s;
}

function cleanOptionalText(v, max = 200) {
  const s = String(v ?? '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** Which kind of secret a value looks like, or null. Exported so callers can screen before saving. */
export function maybeSecret(value) {
  const s = String(value ?? '');
  if (!s) return null;
  // High-signal secret material we must never auto-store.
  const rules = [
    [/\b(password|passwd|pwd)\b\s*[:=]/i, 'password'],
    [/\b(api[_ -]?key|secret[_ -]?key|private[_ -]?key|access[_ -]?token|bearer)\b\s*[:=]/i, 'API key/token'],
    [/\b(cookie|cookies|set-cookie)\b\s*[:=]/i, 'cookie'],
    [/\b(session[_ -]?id|session[_ -]?token|sid)\b\s*[:=]/i, 'session token'],
    [/(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z\-_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/, 'credential-like token'],
  ];
  for (const [re, label] of rules) if (re.test(s)) return label;
  return null;
}

/** Throws if any field looks like credential material. */
export function assertNoSecrets(fields) {
  for (const [name, value] of Object.entries(fields)) {
    const hit = maybeSecret(value);
    if (hit) throw new Error(`Refusing to store ${name}: looks like it contains a ${hit}. Passwords, API keys, cookies and session tokens must not be saved in memory.`);
  }
}

function rowToMemory(r) {
  if (!r) return null;
  let emb = null;
  if (r.embedding) {
    try { emb = JSON.parse(r.embedding); } catch {}
  }
  return {
    id: r.id,
    category: r.category,
    title: r.title || '',
    content: r.content,
    memoryType: r.memory_type || 'fact',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastAccessedAt: r.last_accessed_at ?? null,
    accessCount: r.access_count ?? 0,
    embedding: emb,
  };
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const mag = Math.sqrt(normA) * Math.sqrt(normB);
  return mag ? dot / mag : 0;
}

/** A hit is a use: search and list results bump `last_accessed_at`, so stale facts can decay. */
function touch(d, rows, now) {
  if (!rows.length) return;
  const stmt = d.prepare('UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE id = ?');
  for (const r of rows) {
    r.last_accessed_at = now;
    r.access_count = (r.access_count ?? 0) + 1;
    try { stmt.run(now, r.id); } catch {}
  }
}

/** `maxStaleMs` → a cutoff timestamp: rows untouched since then are hidden. */
function staleCutoff(maxStaleMs, now) {
  const n = Number(maxStaleMs);
  if (!Number.isFinite(n) || n <= 0) return null;
  return now - n;
}

export function memorySave({ category, title = '', content, embedding = null, memoryType = 'fact' }) {
  const cat = normalizeCategory(category);
  const body = cleanText(content, 'content', 8000);
  const head = cleanOptionalText(title, 200);
  const type = normalizeType(memoryType);
  assertNoSecrets({ title: head, content: body });
  const d = open();
  const id = `m${randomBytes(4).toString('hex')}`;
  const now = Date.now();
  const embText = Array.isArray(embedding) ? JSON.stringify(embedding) : null;
  d.prepare('INSERT INTO memories (id, category, title, content, created_at, updated_at, embedding, memory_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, cat, head, body, now, now, embText, type);
  if (Array.isArray(embedding) && embedding.length > 0) {
    const vec = new Float32Array(embedding);
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    embeddingCache.set(id, { vec, mag: Math.sqrt(norm), category: cat });
  }
  return rowToMemory(d.prepare('SELECT * FROM memories WHERE id = ?').get(id));
}

export function memoryList({ category = null, limit = 50, maxStaleMs = null, now = Date.now(), touchAccess = true } = {}) {
  const d = open();
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const cutoff = staleCutoff(maxStaleMs, Number(now) || Date.now());
  const where = [];
  const args = [];
  if (category != null && String(category).trim() !== '') {
    where.push('category = ?');
    args.push(normalizeCategory(category));
  }
  if (cutoff != null) {
    where.push('COALESCE(last_accessed_at, updated_at, created_at) >= ?');
    args.push(cutoff);
  }
  const sql = `SELECT * FROM memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, created_at DESC LIMIT ?`;
  const rows = d.prepare(sql).all(...args, lim);
  if (touchAccess) touch(d, rows, Date.now());
  return rows.map(rowToMemory);
}

/** Words for FTS5, quoted so user text can never be read as query syntax. */
function ftsQuery(q) {
  const terms = String(q).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const uniq = [...new Set(terms.filter((t) => t.length >= 2))];
  if (!uniq.length) return null;
  return uniq.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
}

function likeSearch(d, { q, cat, lim, cutoff, now }) {
  const like = `%${q}%`;
  const where = ['(lower(content) LIKE ? OR lower(title) LIKE ? OR lower(category) LIKE ?)'];
  const args = [like, like, like];
  if (cat) { where.push('category = ?'); args.push(cat); }
  if (cutoff != null) { where.push('COALESCE(last_accessed_at, updated_at, created_at) >= ?'); args.push(cutoff); }
  const rows = d.prepare(`SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, created_at DESC LIMIT ?`).all(...args, lim);
  touch(d, rows, now);
  return rows.map(rowToMemory);
}

/**
 * Full-text search over title/content/category. Uses FTS5 with prefix matching and bm25 ranking; a query that
 * trips FTS syntax, or one that only appears mid-word, falls back to LIKE rather than returning nothing.
 */
export function memorySearch({ query, category = null, limit = 20, maxStaleMs = null, now = Date.now() } = {}) {
  const q = cleanText(query, 'query', 200).toLowerCase();
  const d = open();
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const cat = category != null && String(category).trim() !== '' ? normalizeCategory(category) : null;
  const cutoff = staleCutoff(maxStaleMs, Number(now) || Date.now());
  const touchedAt = Date.now();
  const match = ftsQuery(q);
  if (match) {
    try {
      const where = ['memories_fts MATCH ?'];
      const args = [match];
      if (cat) { where.push('m.category = ?'); args.push(cat); }
      if (cutoff != null) { where.push('COALESCE(m.last_accessed_at, m.updated_at, m.created_at) >= ?'); args.push(cutoff); }
      const rows = d.prepare(`SELECT m.* FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id
        WHERE ${where.join(' AND ')} ORDER BY bm25(memories_fts), m.updated_at DESC LIMIT ?`).all(...args, lim);
      if (rows.length) {
        touch(d, rows, touchedAt);
        return rows.map(rowToMemory);
      }
    } catch {
      // FTS query syntax rejected: fall through to LIKE instead of failing the search.
    }
  }
  return likeSearch(d, { q, cat, lim, cutoff, now: touchedAt });
}

export async function memorySemanticSearch({ query = '', embedding = null, category = null, limit = 20, threshold = 0.2, embedFn = null } = {}) {
  let targetVec = Array.isArray(embedding) ? embedding : null;
  if (!targetVec && typeof embedFn === 'function' && query) {
    try { targetVec = await embedFn(query); } catch {}
  }

  // If no target vector can be created or provided, fall back gracefully to text search
  if (!targetVec) {
    const results = memorySearch({ query: query || '', category, limit });
    return results.map((r) => ({ ...r, score: 1.0 }));
  }

  const d = open();
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const cat = category != null && String(category).trim() !== '' ? normalizeCategory(category) : null;

  // Pre-calculate target vector magnitude
  let targetNorm = 0;
  for (let i = 0; i < targetVec.length; i++) targetNorm += targetVec[i] * targetVec[i];
  const targetMag = Math.sqrt(targetNorm);
  if (!targetMag) return [];

  // Populate cache from SQLite if cold
  if (embeddingCache.size === 0) {
    const rows = d.prepare('SELECT id, category, embedding FROM memories WHERE embedding IS NOT NULL').all();
    for (const row of rows) {
      try {
        const arr = JSON.parse(row.embedding);
        if (Array.isArray(arr) && arr.length > 0) {
          const vec = new Float32Array(arr);
          let norm = 0;
          for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
          embeddingCache.set(row.id, { vec, mag: Math.sqrt(norm), category: row.category });
        }
      } catch {}
    }
  }

  const scored = [];
  for (const [id, entry] of embeddingCache.entries()) {
    if (cat && entry.category !== cat) continue;
    if (entry.vec.length !== targetVec.length || !entry.mag) continue;
    let dot = 0;
    const v = entry.vec;
    for (let i = 0; i < targetVec.length; i++) {
      dot += targetVec[i] * v[i];
    }
    const sim = dot / (targetMag * entry.mag);
    if (sim >= threshold) {
      scored.push({ id, score: Number(sim.toFixed(4)) });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, lim);
  if (!top.length) return [];

  // Fetch full details only for the matched top slice
  const getStmt = d.prepare('SELECT * FROM memories WHERE id = ?');
  const rows = top.map((s) => getStmt.get(s.id)).filter(Boolean);
  touch(d, rows, Date.now());
  return top.map((s) => {
    const row = rows.find((r) => r.id === s.id);
    const mem = rowToMemory(row);
    return mem ? { ...mem, score: s.score } : null;
  }).filter((m) => m != null);
}

export function memoryGet({ id }) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('id is required.');
  const d = open();
  return rowToMemory(d.prepare('SELECT * FROM memories WHERE id = ?').get(key));
}

export function memoryUpdate({ id, category = null, title = null, content = null, embedding = null, memoryType = null }) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('id is required.');
  const d = open();
  const cur = d.prepare('SELECT * FROM memories WHERE id = ?').get(key);
  if (!cur) throw new Error(`No memory with id ${key}.`);
  const cat = category != null ? normalizeCategory(category) : cur.category;
  const head = title != null ? cleanOptionalText(title, 200) : (cur.title || '');
  const body = content != null ? cleanText(content, 'content', 8000) : cur.content;
  const type = memoryType != null ? normalizeType(memoryType) : (cur.memory_type || 'fact');
  assertNoSecrets({ title: head, content: body });
  const now = Date.now();
  const embText = embedding !== null ? (Array.isArray(embedding) ? JSON.stringify(embedding) : null) : cur.embedding;
  d.prepare('UPDATE memories SET category = ?, title = ?, content = ?, memory_type = ?, updated_at = ?, embedding = ? WHERE id = ?').run(cat, head, body, type, now, embText, key);
  if (embedding !== null) {
    if (Array.isArray(embedding) && embedding.length > 0) {
      const vec = new Float32Array(embedding);
      let norm = 0;
      for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
      embeddingCache.set(key, { vec, mag: Math.sqrt(norm), category: cat });
    } else {
      embeddingCache.delete(key);
    }
  }
  return rowToMemory(d.prepare('SELECT * FROM memories WHERE id = ?').get(key));
}

export function memoryDelete({ id }) {
  const key = String(id ?? '').trim();
  if (!key) throw new Error('id is required.');
  const d = open();
  const cur = d.prepare('SELECT * FROM memories WHERE id = ?').get(key);
  if (!cur) throw new Error(`No memory with id ${key}.`);
  d.prepare('DELETE FROM memories WHERE id = ?').run(key);
  try { d.prepare('DELETE FROM memory_links WHERE from_id = ? OR to_id = ?').run(key, key); } catch {}
  embeddingCache.delete(key);
  return { ok: true, id: key };
}

// ---------- links between memories ----------

function requireId(v, name) {
  const s = String(v ?? '').trim();
  if (!s) throw new Error(`${name} is required.`);
  return s;
}

/** Records a typed edge between two memories (`related`, `supersedes`, `part_of`, `derived_from`, …). */
export function memoryLink({ from, to, relation = 'related', weight = 1 } = {}) {
  const fromId = requireId(from, 'from');
  const toId = requireId(to, 'to');
  const rel = cleanOptionalText(relation || 'related', 40) || 'related';
  const d = open();
  const missing = [fromId, toId].filter((id) => !d.prepare('SELECT 1 AS ok FROM memories WHERE id = ?').get(id));
  if (missing.length) throw new Error(`No memory with id ${missing.join(', ')}.`);
  const existing = d.prepare('SELECT * FROM memory_links WHERE from_id = ? AND to_id = ? AND relation = ?').get(fromId, toId, rel);
  const w = Number.isFinite(Number(weight)) ? Number(weight) : 1;
  if (existing) {
    d.prepare('UPDATE memory_links SET weight = ? WHERE id = ?').run(w, existing.id);
    return { id: existing.id, from: fromId, to: toId, relation: rel, weight: w, createdAt: existing.created_at };
  }
  const id = `l${randomBytes(4).toString('hex')}`;
  const now = Date.now();
  d.prepare('INSERT INTO memory_links (id, from_id, to_id, relation, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, fromId, toId, rel, w, now);
  return { id, from: fromId, to: toId, relation: rel, weight: w, createdAt: now };
}

/** Links touching a memory (both directions by default), newest first. */
export function memoryLinks({ id, direction = 'both' } = {}) {
  const key = requireId(id, 'id');
  const d = open();
  const where = direction === 'outgoing' ? 'from_id = ?' : direction === 'incoming' ? 'to_id = ?' : '(from_id = ? OR to_id = ?)';
  const args = direction === 'both' ? [key, key] : [key];
  return d.prepare(`SELECT * FROM memory_links WHERE ${where} ORDER BY created_at DESC`).all(...args).map((r) => ({
    id: r.id, from: r.from_id, to: r.to_id, relation: r.relation, weight: r.weight, createdAt: r.created_at,
  }));
}

export function memoryUnlink({ id }) {
  const key = requireId(id, 'id');
  const d = open();
  const res = d.prepare('DELETE FROM memory_links WHERE id = ?').run(key);
  return { ok: Number(res.changes) > 0, id: key };
}

// ---------- consolidation runs ----------

/** Records one consolidation pass, so the UI and tests can see what the background job did. */
export function recordConsolidationRun({
  id = null,
  startedAt = null,
  finishedAt = null,
  status = 'ok',
  episodesScanned = 0,
  episodesProcessed = 0,
  factsCreated = 0,
  factsMerged = 0,
  deduplicated = 0,
  error = null,
} = {}) {
  const d = open();
  const runId = id || `r${randomBytes(4).toString('hex')}`;
  const start = Number(startedAt ?? Date.now());
  const end = Number(finishedAt ?? start);
  d.prepare(`INSERT INTO consolidation_runs
    (id, started_at, finished_at, status, episodes_scanned, episodes_processed, facts_created, facts_merged, deduplicated, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, start, end, String(status), episodesScanned, episodesProcessed, factsCreated, factsMerged, deduplicated, error);
  return {
    id: runId, startedAt: start, finishedAt: end, status: String(status), episodesScanned,
    episodesProcessed, factsCreated, factsMerged, deduplicated, error,
  };
}

export function listConsolidationRuns({ limit = 20 } = {}) {
  const d = open();
  const lim = Math.max(1, Math.min(200, Number(limit) || 20));
  return d.prepare('SELECT * FROM consolidation_runs ORDER BY started_at DESC LIMIT ?').all(lim).map((r) => ({
    id: r.id, startedAt: r.started_at, finishedAt: r.finished_at, status: r.status,
    episodesScanned: r.episodes_scanned, episodesProcessed: r.episodes_processed,
    factsCreated: r.facts_created, factsMerged: r.facts_merged, deduplicated: r.deduplicated, error: r.error ?? null,
  }));
}

/** Stable id for a consolidated fact, so the same knowledge merges instead of piling up. */
export function factIdFor(text) {
  return `fact_${createHash('sha1').update(String(text).toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)}`;
}

export function formatMemory(m) {
  if (!m) return '';
  const when = new Date(m.updatedAt || m.createdAt).toISOString();
  const title = m.title ? ` — ${m.title}` : '';
  return `${m.id} [${m.category}]${title} (updated ${when}): ${m.content}`;
}

export function formatMemories(list) {
  if (!Array.isArray(list) || !list.length) return 'No saved memories.';
  return list.map(formatMemory).join('\n');
}

export function closeMemoryDb() {
  try { db?.close(); } catch {}
  db = null;
  embeddingCache.clear();
}

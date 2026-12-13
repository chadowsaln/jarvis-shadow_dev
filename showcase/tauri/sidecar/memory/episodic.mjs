// Episodic Memory (V2.5): Persistent memory with vector search, compression, and retrieval.
// Since V2.5 episodes (and their vectors) are rows in the unified `node:sqlite` database (`memory.sqlite` in the
// memory dir), not an index.json plus one JSON file per vector. The class API is unchanged; the store is now
// crash-safe and searchable without loading the whole folder.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { openMemoryDatabase } from '../memory.mjs';

const DEFAULT_EPISODIC_DIR = () => {
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir
    ? path.join(dataDir, 'memory')
    : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'memory');
};

const parseJson = (text, fallback) => {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};
const blob = (value) => (value == null ? null : JSON.stringify(value));

function rowToEntry(r) {
  return {
    id: r.id,
    timestamp: r.timestamp,
    type: r.type,
    content: r.compressed ? null : r.content,
    metadata: parseJson(r.metadata, {}),
    tags: parseJson(r.tags, []),
    embedding: r.embedding != null,
    compressed: Boolean(r.compressed),
  };
}

export class EpisodicMemory {
  constructor(opts = {}) {
    this.memoryDir = opts.memoryDir || DEFAULT_EPISODIC_DIR();
    this.dbFile = opts.dbFile || path.join(this.memoryDir, 'memory.sqlite');
    this.db = null;
    this.index = { entries: [], version: 1 };
    this.embeddingFn = opts.embeddingFn || null; // Function to generate embeddings
    this.maxEntries = opts.maxEntries || 10000;
    this.compressionThreshold = opts.compressionThreshold || 1000; // Compress entries older than this many
    this.loaded = false;
  }

  async initialize() {
    if (this.loaded) return this;
    try {
      await fs.mkdir(this.memoryDir, { recursive: true, mode: 0o700 });
      this.db = openMemoryDatabase(this.dbFile);
      // Self-heal older databases opened before this column existed.
      try { this.db.exec('ALTER TABLE episodic_entries ADD COLUMN consolidated INTEGER NOT NULL DEFAULT 0'); } catch {}
      this.loadIndex();
    } catch {
      // Read-only sandbox fallback: keep memory in RAM
      this.db = null;
    }
    this.loaded = true;
    return this;
  }

  loadIndex() {
    this.index = { entries: [], version: 1 };
    if (!this.db) return;
    const rows = this.db.prepare('SELECT * FROM episodic_entries ORDER BY timestamp ASC').all();
    this.index.entries = rows.map(rowToEntry);
  }

  async loadIndexAsync() {
    this.loadIndex();
    return this.index;
  }

  /** Flushes every in-memory entry to SQLite (kept for compatibility; writes are incremental too). */
  async saveIndex() {
    if (!this.db) return;
    try {
      this.db.exec('BEGIN');
      for (const entry of this.index.entries) this.persistEntry(entry);
      this.db.exec('COMMIT');
    } catch {
      try { this.db.exec('ROLLBACK'); } catch {}
      // Best-effort persistence in read-only environments
    }
  }

  persistEntry(entry, { consolidated = null } = {}) {
    if (!this.db) return;
    const row = this.db.prepare('SELECT content, compressed_content, consolidated FROM episodic_entries WHERE id = ?').get(entry.id);
    const content = entry.compressed ? null : (entry.content ?? row?.content ?? null);
    const compressedContent = entry.compressed
      ? (row?.compressed_content ?? blob({ content: entry.originalContent ?? null }))
      : null;
    const flag = consolidated == null ? (row?.consolidated ?? 0) : (consolidated ? 1 : 0);
    this.db.prepare(`INSERT INTO episodic_entries (id, timestamp, type, content, compressed_content, metadata, tags, embedding, compressed, consolidated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, type = excluded.type, content = excluded.content,
        compressed_content = excluded.compressed_content, metadata = excluded.metadata, tags = excluded.tags,
        embedding = excluded.embedding, compressed = excluded.compressed, consolidated = excluded.consolidated`)
      .run(entry.id, entry.timestamp, entry.type, content, compressedContent, blob(entry.metadata || {}),
        blob(entry.tags || []), this.vectorText(entry), entry.compressed ? 1 : 0, flag);
  }

  vectorText(entry) {
    return entry.vector ? blob(entry.vector) : null;
  }

  // Store a new memory episode
  async store(episode) {
    const id = episode.id || crypto.randomUUID();
    const timestamp = episode.timestamp || Date.now();
    const type = episode.type || 'interaction';

    // Generate embedding if function provided
    let embedding = null;
    if (this.embeddingFn && episode.content) {
      try {
        embedding = await this.embeddingFn(episode.content);
      } catch (error) {
        console.warn('Failed to generate embedding:', error.message);
      }
    }

    const entry = {
      id,
      timestamp,
      type,
      content: episode.content,
      metadata: episode.metadata || {},
      tags: episode.tags || [],
      embedding: embedding ? true : false,
      compressed: false,
    };

    this.index.entries.push(entry);
    if (embedding) this.persistEntry({ ...entry, vector: embedding });
    else this.persistEntry(entry);

    // Trim if over max entries
    if (this.index.entries.length > this.maxEntries) {
      await this.compressOldest();
    }

    return id;
  }

  // Save vector (kept for API compatibility: vectors are columns now)
  async saveVector(id, vector) {
    const entry = this.index.entries.find(e => e.id === id);
    if (!entry) return;
    entry.embedding = true;
    this.persistEntry({ ...entry, vector });
  }

  async loadVector(id) {
    const row = this.db?.prepare('SELECT embedding FROM episodic_entries WHERE id = ?').get(id);
    if (!row?.embedding) return null;
    return parseJson(row.embedding, null);
  }

  // Retrieve memories by query (vector similarity or text search)
  async retrieve(query, options = {}) {
    const { limit = 10, type, tags, since, until, useVector = true } = options;

    let candidates = this.index.entries;

    // Filter by type
    if (type) {
      candidates = candidates.filter(e => e.type === type);
    }

    // Filter by tags
    if (tags && tags.length > 0) {
      candidates = candidates.filter(e => tags.some(t => e.tags.includes(t)));
    }

    // Filter by time range
    if (since) {
      candidates = candidates.filter(e => e.timestamp >= since);
    }
    if (until) {
      candidates = candidates.filter(e => e.timestamp <= until);
    }

    // Sort by recency first
    candidates = candidates.slice().sort((a, b) => b.timestamp - a.timestamp);

    // If vector search is enabled and we have embedding function
    if (useVector && this.embeddingFn && query) {
      const queryVector = await this.embeddingFn(query);
      candidates = await this.rankBySimilarity(candidates, queryVector);
    } else if (query) {
      // Text-based search fallback
      candidates = this.rankByText(candidates, query);
    }

    // Load full content for top results
    const results = [];
    for (const entry of candidates.slice(0, limit)) {
      const content = await this.loadContent(entry);
      results.push({ ...entry, content });
    }

    return results;
  }

  async rankBySimilarity(entries, queryVector) {
    const scored = [];
    for (const entry of entries) {
      if (!entry.embedding) continue;
      const vector = await this.loadVector(entry.id);
      if (!vector) continue;
      const similarity = this.cosineSimilarity(queryVector, vector);
      scored.push({ entry, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.map(s => s.entry);
  }

  rankByText(entries, query) {
    const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
    const scored = entries.map(entry => {
      let score = 0;
      const content = (entry.content || '').toLowerCase();
      const tags = (entry.tags || []).join(' ').toLowerCase();
      for (const term of terms) {
        if (content.includes(term)) score += 2;
        if (tags.includes(term)) score += 3;
        if (String(entry.metadata?.topic ?? '').toLowerCase().includes(term)) score += 1;
      }
      return { entry, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.map(s => s.entry);
  }

  cosineSimilarity(a, b) {
    if (a.length !== b.length) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  async loadContent(entry) {
    if (!entry.compressed) return entry.content;
    const row = this.db?.prepare('SELECT compressed_content FROM episodic_entries WHERE id = ?').get(entry.id);
    const parsed = parseJson(row?.compressed_content, null);
    return parsed?.content ?? entry.content ?? null;
  }

  // Compress oldest entries to save space
  async compressOldest() {
    const excess = this.index.entries.length - this.compressionThreshold;
    if (excess <= 0) return;
    const toCompress = this.index.entries
      .filter(e => !e.compressed)
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, excess);

    for (const entry of toCompress) {
      const content = entry.content ?? await this.loadContent(entry);
      entry.compressed = true;
      entry.originalContent = content;
      if (this.db) {
        try {
          this.db.prepare('UPDATE episodic_entries SET compressed = 1, compressed_content = ?, content = NULL WHERE id = ?')
            .run(blob({ content }), entry.id);
        } catch {}
      }
      entry.content = null; // Remove content from index
      delete entry.originalContent;
    }
    return toCompress.length;
  }

  // Get memory statistics
  async stats() {
    const total = this.index.entries.length;
    const compressed = this.index.entries.filter(e => e.compressed).length;
    const withEmbeddings = this.index.entries.filter(e => e.embedding).length;
    const types = {};
    for (const entry of this.index.entries) {
      types[entry.type] = (types[entry.type] || 0) + 1;
    }
    return { total, compressed, withEmbeddings, types };
  }

  /** Episodes consolidation has not seen yet, newest first. */
  async pendingConsolidation({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 50));
    if (this.db) {
      try {
        const rows = this.db.prepare('SELECT * FROM episodic_entries WHERE consolidated = 0 ORDER BY timestamp DESC LIMIT ?').all(lim);
        const out = [];
        for (const row of rows) {
          const entry = rowToEntry(row);
          out.push({ ...entry, content: await this.loadContent(entry) });
        }
        return out;
      } catch {}
    }
    return this.index.entries
      .filter(e => !e.metadata?.consolidated)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, lim);
  }

  /** Marks episodes as folded into long-term knowledge, so the next run does not process them again. */
  async markConsolidated(ids = []) {
    const list = Array.isArray(ids) ? ids : [ids];
    if (!list.length) return 0;
    const set = new Set(list);
    for (const entry of this.index.entries) {
      if (set.has(entry.id)) entry.metadata = { ...entry.metadata, consolidated: true };
    }
    if (!this.db) return list.length;
    const stmt = this.db.prepare('UPDATE episodic_entries SET consolidated = 1 WHERE id = ?');
    let done = 0;
    for (const id of list) {
      try { stmt.run(id); done++; } catch {}
    }
    return done;
  }

  // Delete a memory entry
  async delete(id) {
    const idx = this.index.entries.findIndex(e => e.id === id);
    if (idx === -1) return false;
    this.index.entries.splice(idx, 1);
    try { this.db?.prepare('DELETE FROM episodic_entries WHERE id = ?').run(id); } catch {}
    return true;
  }

  // Clear all memories
  async clear() {
    this.index.entries = [];
    try { this.db?.exec('DELETE FROM episodic_entries'); } catch {}
  }
}

let defaultMemory = null;
export function getEpisodicMemory(opts) {
  if (opts instanceof EpisodicMemory) return opts;
  if (!defaultMemory) defaultMemory = new EpisodicMemory(opts || {});
  return defaultMemory;
}

export async function initializeEpisodicMemory(opts = {}) {
  const memory = getEpisodicMemory(opts);
  await memory.initialize();
  return memory;
}

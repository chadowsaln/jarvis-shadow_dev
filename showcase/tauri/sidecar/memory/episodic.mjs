// Episodic Memory (V2.5): Persistent memory with vector search, compression, and retrieval.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const DEFAULT_EPISODIC_DIR = () => {
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir
    ? path.join(dataDir, 'memory')
    : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'memory');
};

export class EpisodicMemory {
  constructor(opts = {}) {
    this.memoryDir = opts.memoryDir || DEFAULT_EPISODIC_DIR();
    this.indexFile = path.join(this.memoryDir, 'index.json');
    this.vectorsDir = path.join(this.memoryDir, 'vectors');
    this.compressedDir = path.join(this.memoryDir, 'compressed');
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
      await fs.mkdir(this.vectorsDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(this.compressedDir, { recursive: true, mode: 0o700 });
      await this.loadIndex();
    } catch {
      // Read-only sandbox fallback: keep memory in RAM
    }
    this.loaded = true;
    return this;
  }

  async loadIndex() {
    try {
      const content = await fs.readFile(this.indexFile, 'utf8');
      const parsed = JSON.parse(content);
      // A truncated or hand-edited index must not crash the sidecar on the next store().
      this.index = parsed && Array.isArray(parsed.entries) ? parsed : { entries: [], version: 1 };
    } catch {
      this.index = { entries: [], version: 1 };
    }
  }

  async saveIndex() {
    try {
      await fs.writeFile(this.indexFile, JSON.stringify(this.index, null, 2), { mode: 0o600 });
    } catch {
      // Best-effort persistence in read-only environments
    }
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
        await this.saveVector(id, embedding);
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

    // Trim if over max entries
    if (this.index.entries.length > this.maxEntries) {
      await this.compressOldest();
    }

    await this.saveIndex();
    return id;
  }

  // Save vector to separate file
  async saveVector(id, vector) {
    const vectorPath = path.join(this.vectorsDir, `${id}.json`);
    await fs.writeFile(vectorPath, JSON.stringify(vector));
  }

  async loadVector(id) {
    const vectorPath = path.join(this.vectorsDir, `${id}.json`);
    try {
      const content = await fs.readFile(vectorPath, 'utf8');
      return JSON.parse(content);
    } catch {
      return null;
    }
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
    candidates.sort((a, b) => b.timestamp - a.timestamp);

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
    if (entry.compressed) {
      const compressedPath = path.join(this.compressedDir, `${entry.id}.json`);
      try {
        const content = await fs.readFile(compressedPath, 'utf8');
        return JSON.parse(content).content;
      } catch {
        return entry.content;
      }
    }
    return entry.content;
  }

  // Compress oldest entries to save space
  async compressOldest() {
    const toCompress = this.index.entries
      .filter(e => !e.compressed)
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, this.index.entries.length - this.compressionThreshold);

    for (const entry of toCompress) {
      const compressedPath = path.join(this.compressedDir, `${entry.id}.json`);
      await fs.writeFile(compressedPath, JSON.stringify({ content: entry.content }));
      entry.compressed = true;
      entry.content = null; // Remove content from index
    }

    await this.saveIndex();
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

  // Delete a memory entry
  async delete(id) {
    const idx = this.index.entries.findIndex(e => e.id === id);
    if (idx === -1) return false;

    // Delete vector file
    const vectorPath = path.join(this.vectorsDir, `${id}.json`);
    await fs.unlink(vectorPath).catch(() => {});

    // Delete compressed file
    const compressedPath = path.join(this.compressedDir, `${id}.json`);
    await fs.unlink(compressedPath).catch(() => {});

    this.index.entries.splice(idx, 1);
    await this.saveIndex();
    return true;
  }

  // Clear all memories
  async clear() {
    for (const entry of this.index.entries) {
      await fs.unlink(path.join(this.vectorsDir, `${entry.id}.json`)).catch(() => {});
      await fs.unlink(path.join(this.compressedDir, `${entry.id}.json`)).catch(() => {});
    }
    this.index.entries = [];
    await this.saveIndex();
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
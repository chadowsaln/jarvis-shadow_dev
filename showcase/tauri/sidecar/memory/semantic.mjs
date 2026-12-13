// Semantic Memory (V2.5): Structured knowledge storage with entities and relationships.
// Since V2.5 everything lives in the unified `node:sqlite` database (`memory.sqlite` in the memory dir) instead of
// loose entities.json / relations.json files: one schema, one migration path, no torn JSON on a crash. The public
// class API is unchanged, so existing callers and tests keep working.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { openMemoryDatabase } from '../memory.mjs';

const DEFAULT_SEMANTIC_DIR = () => {
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir
    ? path.join(dataDir, 'semantic')
    : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'semantic');
};

const parseJson = (text, fallback) => {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};
const blob = (value) => (value == null ? null : JSON.stringify(value));

function rowToEntity(r) {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    properties: parseJson(r.properties, {}),
    aliases: parseJson(r.aliases, []),
    confidence: r.confidence,
    source: r.source,
    embedding: parseJson(r.embedding, null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToRelation(r) {
  return {
    id: r.id,
    type: r.type,
    from: r.from_id,
    to: r.to_id,
    properties: parseJson(r.properties, {}),
    confidence: r.confidence,
    source: r.source,
    createdAt: r.created_at,
  };
}

export class SemanticMemory {
  constructor(opts = {}) {
    this.memoryDir = opts.memoryDir || DEFAULT_SEMANTIC_DIR();
    this.dbFile = opts.dbFile || path.join(this.memoryDir, 'memory.sqlite');
    this.db = null;
    this.entities = new Map();
    this.relations = [];
    this.embeddingFn = opts.embeddingFn || null;
    this.loaded = false;
  }

  async initialize() {
    if (this.loaded) return this;
    try {
      await fs.mkdir(this.memoryDir, { recursive: true, mode: 0o700 });
      this.db = openMemoryDatabase(this.dbFile);
      this.load();
    } catch {
      // Read-only sandbox fallback: keep memory in RAM only.
      this.db = null;
    }
    this.loaded = true;
    return this;
  }

  load() {
    this.entities = new Map();
    this.relations = [];
    if (!this.db) return;
    for (const row of this.db.prepare('SELECT * FROM semantic_entities').all()) {
      const entity = rowToEntity(row);
      this.entities.set(entity.id, entity);
    }
    this.relations = this.db.prepare('SELECT * FROM semantic_relations').all().map(rowToRelation);
  }

  /** Flushes the whole in-memory graph to SQLite (kept for API compatibility; writes are incremental too). */
  async save() {
    if (!this.db) return;
    try {
      this.db.exec('BEGIN');
      for (const entity of this.entities.values()) this.persistEntity(entity);
      for (const relation of this.relations) this.persistRelation(relation);
      this.db.exec('COMMIT');
    } catch {
      try { this.db.exec('ROLLBACK'); } catch {}
      // Best-effort persistence in read-only environments
    }
  }

  persistEntity(entity) {
    if (!this.db) return;
    this.db.prepare(`INSERT INTO semantic_entities (id, type, name, properties, aliases, confidence, source, embedding, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET type = excluded.type, name = excluded.name, properties = excluded.properties,
        aliases = excluded.aliases, confidence = excluded.confidence, source = excluded.source,
        embedding = excluded.embedding, updated_at = excluded.updated_at`)
      .run(entity.id, entity.type, entity.name, blob(entity.properties), blob(entity.aliases), entity.confidence ?? 1,
        entity.source ?? null, blob(entity.embedding), entity.createdAt, entity.updatedAt);
  }

  persistRelation(relation) {
    if (!this.db) return;
    this.db.prepare(`INSERT INTO semantic_relations (id, type, from_id, to_id, properties, confidence, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET type = excluded.type, from_id = excluded.from_id, to_id = excluded.to_id,
        properties = excluded.properties, confidence = excluded.confidence, source = excluded.source`)
      .run(relation.id, relation.type, relation.from, relation.to, blob(relation.properties), relation.confidence ?? 1,
        relation.source ?? null, relation.createdAt);
  }

  // Entity operations
  async upsertEntity(entity) {
    const id = entity.id || crypto.randomUUID();
    const now = Date.now();
    const existing = this.entities.get(id);

    const updated = {
      id,
      type: entity.type || 'concept',
      name: entity.name,
      properties: entity.properties || {},
      aliases: entity.aliases || [],
      confidence: entity.confidence ?? 1.0,
      source: entity.source || 'user',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      embedding: existing?.embedding ?? null,
    };

    if (this.embeddingFn && entity.name && !updated.embedding) {
      try {
        updated.embedding = await this.embeddingFn(entity.name);
      } catch (error) {
        console.warn('Failed to generate entity embedding:', error.message);
      }
    }

    this.entities.set(id, updated);
    this.persistEntity(updated);
    return id;
  }

  async getEntity(id) {
    return this.entities.get(id) || null;
  }

  async findEntities(query, options = {}) {
    const { type, limit = 20, useVector = true } = options;
    let candidates = Array.from(this.entities.values());

    if (type) {
      candidates = candidates.filter(e => e.type === type);
    }

    if (useVector && this.embeddingFn && query) {
      const queryVector = await this.embeddingFn(query);
      candidates = candidates
        .filter(e => e.embedding)
        .map(e => ({ entity: e, similarity: this.cosineSimilarity(queryVector, e.embedding) }))
        .sort((a, b) => b.similarity - a.similarity)
        .map(s => s.entity);
    } else if (query) {
      const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
      candidates = candidates
        .map(e => {
          let score = 0;
          const name = String(e.name ?? '').toLowerCase();
          const aliases = (e.aliases || []).join(' ').toLowerCase();
          const props = JSON.stringify(e.properties).toLowerCase();
          for (const term of terms) {
            if (name.includes(term)) score += 3;
            if (aliases.includes(term)) score += 2;
            if (props.includes(term)) score += 1;
          }
          return { entity: e, score };
        })
        .filter(s => s.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(s => s.entity);
    }

    return candidates.slice(0, limit);
  }

  async deleteEntity(id) {
    // Also delete related relations
    const removed = this.relations.filter(r => r.from === id || r.to === id).map(r => r.id);
    this.relations = this.relations.filter(r => r.from !== id && r.to !== id);
    this.entities.delete(id);
    if (this.db) {
      try {
        this.db.prepare('DELETE FROM semantic_entities WHERE id = ?').run(id);
        const del = this.db.prepare('DELETE FROM semantic_relations WHERE id = ?');
        for (const relId of removed) del.run(relId);
      } catch {}
    }
  }

  // Relation operations
  async addRelation(relation) {
    const id = relation.id || crypto.randomUUID();
    const rel = {
      id,
      type: relation.type || 'related',
      from: relation.from,
      to: relation.to,
      properties: relation.properties || {},
      confidence: relation.confidence ?? 1.0,
      source: relation.source || 'user',
      createdAt: Date.now(),
    };

    // Verify entities exist
    if (!this.entities.has(rel.from) || !this.entities.has(rel.to)) {
      throw new Error('Referenced entities must exist');
    }

    const existing = this.relations.find(r => r.from === rel.from && r.to === rel.to && r.type === rel.type);
    if (existing) {
      // Same edge from another episode: keep one row, raise its weight.
      existing.properties = { ...existing.properties, ...rel.properties };
      existing.confidence = Math.min(1, (existing.confidence ?? 1) + 0.05);
      this.persistRelation(existing);
      return existing.id;
    }

    this.relations.push(rel);
    this.persistRelation(rel);
    return id;
  }

  async getRelations(entityId, options = {}) {
    const { type, direction = 'both' } = options;
    let relations = this.relations.filter(r =>
      (direction === 'both' || direction === 'outgoing') && r.from === entityId ||
      (direction === 'both' || direction === 'incoming') && r.to === entityId
    );

    if (type) {
      relations = relations.filter(r => r.type === type);
    }

    // Enrich with entity details
    return relations.map(r => ({
      ...r,
      fromEntity: this.entities.get(r.from),
      toEntity: this.entities.get(r.to),
    }));
  }

  async deleteRelation(id) {
    const idx = this.relations.findIndex(r => r.id === id);
    if (idx === -1) return false;
    this.relations.splice(idx, 1);
    try { this.db?.prepare('DELETE FROM semantic_relations WHERE id = ?').run(id); } catch {}
    return true;
  }

  // Query patterns
  async query(pattern) {
    // Simple pattern matching: { from: 'type:name', relation: 'type', to: 'type:name' }
    const results = [];
    for (const rel of this.relations) {
      const fromEntity = this.entities.get(rel.from);
      const toEntity = this.entities.get(rel.to);
      if (!fromEntity || !toEntity) continue;

      let match = true;
      if (pattern.from) {
        const [type, name] = pattern.from.split(':');
        if (type && fromEntity.type !== type) match = false;
        if (name && fromEntity.name !== name) match = false;
      }
      if (pattern.relation && rel.type !== pattern.relation) match = false;
      if (pattern.to) {
        const [type, name] = pattern.to.split(':');
        if (type && toEntity.type !== type) match = false;
        if (name && toEntity.name !== name) match = false;
      }
      if (match) {
        results.push({ from: fromEntity, relation: rel, to: toEntity });
      }
    }
    return results;
  }

  // Get subgraph around an entity
  async getSubgraph(entityId, depth = 2) {
    const visited = new Set();
    const nodes = new Map();
    const edges = [];

    // Arrow function: recursive calls keep `this` bound to the memory instance. The previous
    // nested `function traverse` lost it on the second level and crashed with
    // "Cannot read properties of undefined (reading 'entities')".
    const traverse = async (id, currentDepth) => {
      if (currentDepth > depth || visited.has(id)) return;
      visited.add(id);
      const entity = this.entities.get(id);
      if (entity) nodes.set(id, entity);

      const relations = await this.getRelations(id);
      for (const rel of relations) {
        edges.push(rel);
        await traverse(rel.to, currentDepth + 1);
      }
    };

    await traverse(entityId, 0);
    return { nodes: Array.from(nodes.values()), edges };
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

  // Statistics
  async stats() {
    const types = {};
    for (const entity of this.entities.values()) {
      types[entity.type] = (types[entity.type] || 0) + 1;
    }
    const relationTypes = {};
    for (const rel of this.relations) {
      relationTypes[rel.type] = (relationTypes[rel.type] || 0) + 1;
    }
    return {
      entities: this.entities.size,
      relations: this.relations.length,
      entityTypes: types,
      relationTypes,
    };
  }

  async clear() {
    this.entities.clear();
    this.relations = [];
    if (this.db) {
      try {
        this.db.exec('DELETE FROM semantic_entities');
        this.db.exec('DELETE FROM semantic_relations');
      } catch {}
    }
  }
}

let defaultSemantic = null;
export function getSemanticMemory(opts) {
  if (opts instanceof SemanticMemory) return opts;
  if (!defaultSemantic) defaultSemantic = new SemanticMemory(opts || {});
  return defaultSemantic;
}

export async function initializeSemanticMemory(opts = {}) {
  const memory = getSemanticMemory(opts);
  await memory.initialize();
  return memory;
}

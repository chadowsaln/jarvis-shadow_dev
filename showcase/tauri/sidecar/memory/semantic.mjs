// Semantic Memory (V2.5): Structured knowledge storage with entities and relationships.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const DEFAULT_SEMANTIC_DIR = () => {
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir
    ? path.join(dataDir, 'semantic')
    : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'semantic');
};

export class SemanticMemory {
  constructor(opts = {}) {
    this.memoryDir = opts.memoryDir || DEFAULT_SEMANTIC_DIR();
    this.entitiesFile = path.join(this.memoryDir, 'entities.json');
    this.relationsFile = path.join(this.memoryDir, 'relations.json');
    this.entities = new Map();
    this.relations = [];
    this.embeddingFn = opts.embeddingFn || null;
    this.loaded = false;
  }

  async initialize() {
    if (this.loaded) return this;
    try {
      await fs.mkdir(this.memoryDir, { recursive: true, mode: 0o700 });
      await this.load();
    } catch {
      // Read-only sandbox fallback
    }
    this.loaded = true;
    return this;
  }

  async load() {
    try {
      const [entitiesContent, relationsContent] = await Promise.all([
        fs.readFile(this.entitiesFile, 'utf8').catch(() => '{}'),
        fs.readFile(this.relationsFile, 'utf8').catch(() => '[]'),
      ]);
      const entitiesObj = JSON.parse(entitiesContent);
      if (entitiesObj && typeof entitiesObj === 'object' && !Array.isArray(entitiesObj)) {
        for (const [id, entity] of Object.entries(entitiesObj)) {
          if (entity && typeof entity === 'object') this.entities.set(id, entity);
        }
      }
      const relations = JSON.parse(relationsContent);
      this.relations = Array.isArray(relations) ? relations : [];
    } catch {
      this.entities = new Map();
      this.relations = [];
    }
  }

  async save() {
    const entitiesObj = Object.fromEntries(this.entities);
    try {
      await Promise.all([
        fs.writeFile(this.entitiesFile, JSON.stringify(entitiesObj, null, 2), { mode: 0o600 }),
        fs.writeFile(this.relationsFile, JSON.stringify(this.relations, null, 2), { mode: 0o600 }),
      ]);
    } catch {
      // Best-effort persistence in read-only environments
    }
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
      embedding: null,
    };

    if (this.embeddingFn && entity.name) {
      try {
        updated.embedding = await this.embeddingFn(entity.name);
      } catch (error) {
        console.warn('Failed to generate entity embedding:', error.message);
      }
    }

    this.entities.set(id, updated);
    await this.save();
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
    this.relations = this.relations.filter(r => r.from !== id && r.to !== id);
    this.entities.delete(id);
    await this.save();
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

    this.relations.push(rel);
    await this.save();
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
    await this.save();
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
    await this.save();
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
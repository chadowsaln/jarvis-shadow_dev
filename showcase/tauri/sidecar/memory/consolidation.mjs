// Memory Consolidation (V2.5): Automatic consolidation of episodic to semantic memory.
// Each pass is recorded in the `consolidation_runs` table (what was scanned, what became a fact), episodes are
// marked consolidated so they are not processed twice, and repeated episodes collapse into one fact entity
// (`fact_<hash>`), so a week of "Used exa_search" turns into one piece of knowledge with a mention count.
import { getEpisodicMemory } from './episodic.mjs';
import { getSemanticMemory } from './semantic.mjs';
import { factIdFor, recordConsolidationRun } from '../memory.mjs';

const norm = (value) => String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

export class MemoryConsolidator {
  constructor(opts = {}) {
    this.episodic = getEpisodicMemory(opts.episodic);
    this.semantic = getSemanticMemory(opts.semantic);
    this.intervalMs = opts.intervalMs || 3600000; // 1 hour default
    this.batchSize = opts.batchSize || 50;
    this.timer = null;
    this.lastRun = null;
  }

  async initialize() {
    await this.episodic.initialize();
    await this.semantic.initialize();
    this.start();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.consolidate().catch(console.error), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async consolidate() {
    const startedAt = Date.now();
    const pending = await this.pending();
    const episodes = pending.filter((e) => e && e.content);
    if (!episodes.length) return { processed: 0, episodesScanned: pending.length };

    // Identical episodes (same text, own timestamps) become one fact: group before writing anything.
    const groups = new Map();
    for (const episode of episodes) {
      const key = norm(episode.content);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(episode);
    }

    let factsCreated = 0;
    let factsMerged = 0;
    let deduplicated = 0;
    let processed = 0;
    const errors = [];

    try {
      for (const [key, group] of groups) {
        try {
          const outcome = await this.consolidateGroup(key, group);
          if (outcome.created) factsCreated++;
          else factsMerged++;
          deduplicated += Math.max(0, group.length - 1);
          await this.extractKnowledge(group[0]);
        } catch (error) {
          errors.push(error.message);
          console.warn('Consolidation failed for episodes:', group.map((e) => e.id).join(','), error.message);
        }
        if (typeof this.episodic.markConsolidated === 'function') {
          await this.episodic.markConsolidated(group.map((e) => e.id));
        }
        processed += group.length;
      }

      const run = recordConsolidationRun({
        startedAt,
        finishedAt: Date.now(),
        status: errors.length ? 'partial' : 'ok',
        episodesScanned: pending.length,
        episodesProcessed: processed,
        factsCreated,
        factsMerged,
        deduplicated,
      });
      this.lastRun = run;
      return { processed, episodesScanned: pending.length, groups: groups.size, factsCreated, factsMerged, deduplicated, runId: run.id };
    } catch (error) {
      recordConsolidationRun({
        startedAt,
        finishedAt: Date.now(),
        status: 'error',
        episodesScanned: pending.length,
        episodesProcessed: processed,
        factsCreated,
        factsMerged,
        deduplicated,
        error: error.message,
      });
      throw error;
    }
  }

  /** Episodes this run should look at: not yet consolidated, newest first. */
  async pending() {
    if (typeof this.episodic.pendingConsolidation === 'function') {
      return this.episodic.pendingConsolidation({ limit: this.batchSize });
    }
    return this.episodic.retrieve('', { limit: this.batchSize, since: Date.now() - this.intervalMs * 2 });
  }

  /** Upserts the deduplicated fact for one group of identical episodes. */
  async consolidateGroup(key, group) {
    const newest = group.reduce((a, b) => (b.timestamp > a.timestamp ? b : a), group[0]);
    const text = String(newest.content).trim().slice(0, 2000);
    const id = factIdFor(key);
    const existing = await this.semantic.getEntity(id);
    const mentions = (existing?.properties?.mentions ?? 0) + group.length;
    const episodeIds = [...new Set([...(existing?.properties?.episodeIds ?? []), ...group.map((e) => e.id)])].slice(-50);
    const title = String(newest.metadata?.topic ?? text).replace(/\s+/g, ' ').slice(0, 80);

    await this.semantic.upsertEntity({
      id,
      type: 'fact',
      name: title || text.slice(0, 80),
      properties: {
        text,
        mentions,
        episodeIds,
        episodeType: newest.type,
        firstSeenAt: existing?.properties?.firstSeenAt ?? Math.min(...group.map((e) => e.timestamp)),
        lastSeenAt: Math.max(existing?.properties?.lastSeenAt ?? 0, newest.timestamp),
        tags: [...new Set([...(existing?.properties?.tags ?? []), ...group.flatMap((e) => e.tags ?? [])])].slice(0, 20),
      },
      confidence: Math.min(1, 0.5 + mentions * 0.05),
      source: `episode:${newest.id}`,
    });

    return { created: !existing, id, mentions };
  }

  async extractKnowledge(episode) {
    const content = episode.content;
    if (!content) return;

    // Extract entities and relations from content
    // This is a simplified version - in practice, you'd use NLP/LLM
    const entities = this.extractEntities(content);
    const relations = this.extractRelations(content, entities);

    // Store in semantic memory
    const byName = new Map();
    for (const entity of entities) {
      const id = await this.semantic.upsertEntity({
        ...entity,
        source: `episode:${episode.id}`,
      });
      byName.set(entity.name, id);
    }

    for (const relation of relations) {
      try {
        await this.semantic.addRelation({
          ...relation,
          from: byName.get(relation.from) ?? relation.from,
          to: byName.get(relation.to) ?? relation.to,
          source: `episode:${episode.id}`,
        });
      } catch {
        // Relation might already exist or entities not found
      }
    }
  }

  extractEntities(text) {
    // Simple entity extraction - in practice use NER
    const entities = [];
    const patterns = [
      { type: 'person', regex: /\b([A-Z][a-z]+ [A-Z][a-z]+)\b/g },
      { type: 'organization', regex: /\b([A-Z][a-z]+ (?:Inc|Corp|LLC|Ltd|Company))\b/g },
      { type: 'location', regex: /\b([A-Z][a-z]+, [A-Z]{2})\b/g },
      { type: 'technology', regex: /\b(JavaScript|Python|TypeScript|React|Node|Docker|Kubernetes|AWS|GCP|Azure)\b/g },
    ];

    for (const { type, regex } of patterns) {
      let match;
      while ((match = regex.exec(text)) !== null) {
        entities.push({
          type,
          name: match[1],
          properties: { extractedFrom: 'text' },
        });
      }
    }

    // Deduplicate by name
    const seen = new Set();
    return entities.filter(e => {
      if (seen.has(e.name)) return false;
      seen.add(e.name);
      return true;
    });
  }

  extractRelations(text, entities) {
    const relations = [];
    const entityNames = entities.map(e => e.name);

    // Simple co-occurrence based relations
    for (let i = 0; i < entityNames.length; i++) {
      for (let j = i + 1; j < entityNames.length; j++) {
        const name1 = entityNames[i];
        const name2 = entityNames[j];
        // Check if they appear near each other
        const idx1 = text.indexOf(name1);
        const idx2 = text.indexOf(name2);
        if (idx1 !== -1 && idx2 !== -1 && Math.abs(idx1 - idx2) < 200) {
          relations.push({
            type: 'co_occurs_with',
            from: name1,
            to: name2,
            properties: { distance: Math.abs(idx1 - idx2) },
          });
        }
      }
    }

    return relations;
  }

  // Force consolidation now
  async forceConsolidate() {
    return this.consolidate();
  }
}

let defaultConsolidator = null;
export function getMemoryConsolidator(opts = {}) {
  if (!defaultConsolidator) defaultConsolidator = new MemoryConsolidator(opts);
  return defaultConsolidator;
}

export async function initializeMemoryConsolidator(opts = {}) {
  const consolidator = getMemoryConsolidator(opts);
  await consolidator.initialize();
  return consolidator;
}

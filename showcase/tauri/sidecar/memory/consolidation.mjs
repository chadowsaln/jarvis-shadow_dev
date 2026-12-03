// Memory Consolidation (V2.5): Automatic consolidation of episodic to semantic memory.
import { getEpisodicMemory } from './episodic.mjs';
import { getSemanticMemory } from './semantic.mjs';

export class MemoryConsolidator {
  constructor(opts = {}) {
    this.episodic = getEpisodicMemory(opts.episodic);
    this.semantic = getSemanticMemory(opts.semantic);
    this.intervalMs = opts.intervalMs || 3600000; // 1 hour default
    this.batchSize = opts.batchSize || 50;
    this.timer = null;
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
    // Get recent episodic memories that haven't been consolidated
    const stats = await this.episodic.stats();
    if (stats.total === 0) return { processed: 0 };

    const recent = await this.episodic.retrieve('', {
      limit: this.batchSize,
      since: Date.now() - this.intervalMs * 2,
    });

    let processed = 0;
    for (const episode of recent) {
      if (episode.metadata?.consolidated) continue;

      try {
        await this.extractKnowledge(episode);
        // Mark as consolidated
        // Note: In a real implementation, we'd update the episode metadata
        processed++;
      } catch (error) {
        console.warn('Consolidation failed for episode:', episode.id, error.message);
      }
    }

    return { processed };
  }

  async extractKnowledge(episode) {
    const content = episode.content;
    if (!content) return;

    // Extract entities and relations from content
    // This is a simplified version - in practice, you'd use NLP/LLM
    const entities = this.extractEntities(content);
    const relations = this.extractRelations(content, entities);

    // Store in semantic memory
    for (const entity of entities) {
      await this.semantic.upsertEntity({
        ...entity,
        source: `episode:${episode.id}`,
      });
    }

    for (const relation of relations) {
      try {
        await this.semantic.addRelation({
          ...relation,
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
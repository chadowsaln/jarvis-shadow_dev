// Memory System (V2.5) - Main entry point.
//
// Decision (V2.5): there is ONE memory store, and it is SQLite. Facts (`memory.mjs`), semantic entities and
// relations (`semantic.mjs`) and episodes with their vectors (`episodic.mjs`) all live in the same
// `memory.sqlite` file, reached through Node's built-in `node:sqlite` (`DatabaseSync`) with the schema versioned
// by `PRAGMA user_version`. The old layout - loose `entities.json` / `relations.json` and an `index.json` plus one
// JSON file per vector - is gone: it could be left half-written by a crash, needed a full folder read to answer a
// question, and had no index at all. Consolidation runs (`consolidation.mjs`) are rows in `consolidation_runs`
// so a pass can be audited, and the FTS5 index (`memories_fts`) is what retrieval searches.
//
// Callers keep their old imports; nothing below changed its public API.

export { EpisodicMemory, getEpisodicMemory, initializeEpisodicMemory } from './episodic.mjs';
export { SemanticMemory, getSemanticMemory, initializeSemanticMemory } from './semantic.mjs';
export { MemoryConsolidator, getMemoryConsolidator, initializeMemoryConsolidator } from './consolidation.mjs';

// The unified fact store, re-exported so the memory system has a single entry point.
export {
  CATEGORIES,
  MEMORY_TYPES,
  SCHEMA_VERSION,
  MEMORY_DB_PATH,
  openMemoryDatabase,
  memorySchemaVersion,
  memorySave,
  memoryList,
  memorySearch,
  memorySemanticSearch,
  memoryGet,
  memoryUpdate,
  memoryDelete,
  memoryLink,
  memoryLinks,
  memoryUnlink,
  recordConsolidationRun,
  listConsolidationRuns,
  factIdFor,
  formatMemory,
  formatMemories,
  closeMemoryDb,
} from '../memory.mjs';

// Skill Registry (V2.4): Internal registry for declarative task macros and workflow skills.
// Supports Zod manifest validation, trigger matching, disk persistence, and parameter-substituted execution.
// Arbitrary JS module loading (`import()`) is blocked by default per P0 security policy.
import fs from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateSkillManifest } from './manifest.mjs';

export { validateSkillManifest };

const PERMISSION_LEVELS = ['observe', 'assist', 'trusted', 'sensitive', 'administrative'];
const PERMISSION_RANK = { observe: 0, assist: 1, trusted: 2, sensitive: 3, administrative: 4 };

export const BUILTIN_SKILLS = [
  {
    id: 'web_research',
    name: 'Web Research',
    version: '1.0.0',
    description: 'Search the web for a topic, fetch top results, and save a summary to memory.',
    triggers: ['research', 'web research', 'look up'],
    parameters: {
      topic: { type: 'string', description: 'Topic to research' },
      maxResults: { type: 'number', description: 'Maximum number of search results', default: 5 },
    },
    steps: [
      { id: 'search', tool: 'web_search', args: { query: '${topic}', maxResults: '${maxResults}' }, saveAs: 'searchResults' },
      { id: 'fetch', tool: 'web_fetch', args: { urls: '${searchResults.urls}' }, saveAs: 'pages' },
      { id: 'summarize', tool: 'memory_save', args: { category: 'conversations', content: 'Research on ${topic}: ${pages.summary}', title: 'Research: ${topic}' } },
    ],
    permission: { level: 'observe', requiresApproval: false, description: 'Search and fetch public web content' },
  },
  {
    id: 'file_organize',
    name: 'File Organize',
    version: '1.0.0',
    description: 'Organize files in a directory by type, date, or custom rules.',
    triggers: ['organize files', 'sort files', 'clean up folder'],
    parameters: {
      directory: { type: 'string', description: 'Directory to organize' },
      byType: { type: 'boolean', description: 'Organize by file type/extension', default: true },
      byDate: { type: 'boolean', description: 'Organize by modification date', default: false },
    },
    steps: [
      { id: 'list', tool: 'list_files', args: { path: '${directory}', recursive: false }, saveAs: 'files' },
      { id: 'organize', tool: 'organize_files', args: { files: '${files}', byType: '${byType}', byDate: '${byDate}' } },
    ],
    permission: { level: 'assist', requiresApproval: false, description: 'Move and organize files in allowed directories' },
  },
  {
    id: 'code_review',
    name: 'Code Review',
    version: '1.0.0',
    description: 'Review code changes for style, correctness, and best practices.',
    triggers: ['code review', 'review code', 'check code'],
    parameters: {
      path: { type: 'string', description: 'File or directory to review' },
      focus: { type: 'string', description: 'Focus area: style, security, performance, or all', default: 'all' },
    },
    steps: [
      { id: 'read', tool: 'read_file', args: { path: '${path}' }, saveAs: 'code' },
      { id: 'analyze', tool: 'analyze_code', args: { code: '${code}', focus: '${focus}' }, saveAs: 'analysis' },
      { id: 'save', tool: 'memory_save', args: { category: 'projects', content: 'Code review of ${path} (${focus}): ${analysis}', title: 'Code Review: ${path}' } },
    ],
    permission: { level: 'observe', requiresApproval: false, description: 'Read and analyze code files' },
  },
];

export function getSkillPermission(skill) {
  if (!skill?.permission?.level) return { level: 'observe', requiresApproval: false };
  return {
    level: skill.permission.level,
    requiresApproval: Boolean(skill.permission.requiresApproval),
    description: skill.permission.description,
  };
}

export function computeSkillPermission(skill, toolPermissions) {
  if (!skill?.steps?.length) return getSkillPermission(skill);
  let maxRank = -1;
  let maxLevel = 'observe';
  let requiresApproval = false;
  let descriptions = [];
  for (const step of skill.steps) {
    const toolPerm = toolPermissions?.[step.tool];
    if (toolPerm) {
      const rank = PERMISSION_RANK[toolPerm.level] ?? 0;
      if (rank > maxRank) {
        maxRank = rank;
        maxLevel = toolPerm.level;
      }
      if (toolPerm.requiresApproval) requiresApproval = true;
      if (toolPerm.description) descriptions.push(toolPerm.description);
    }
  }
  if (maxRank >= 0) {
    return {
      level: maxLevel,
      requiresApproval,
      description: descriptions.join('; ') || getSkillPermission(skill).description,
    };
  }
  return getSkillPermission(skill);
}

export function registerSkillTools(registry, tools, toolPermissions = {}) {
  const skillTools = [];
  for (const skill of registry.list()) {
    const perm = computeSkillPermission(skill, toolPermissions);
    const toolDef = {
      name: `skill_${skill.id}`,
      description: `Run built-in skill: ${skill.name} — ${skill.description}`,
      parameters: {
        type: 'object',
        properties: {
          params: { type: 'string', description: 'Parameters as JSON string, e.g. "{\\"topic\\":\\"AI\\"}"' },
        },
        required: ['params'],
      },
      permission: perm,
      execute: async ({ params = '{}' }, ctx) => {
        let p = params;
        if (typeof p === 'string') {
          try { p = JSON.parse(p); } catch {}
        }
        const reg = registry;
        await reg.init();
        const runTool = async ({ tool, args }) => {
          const t = tools.find(x => x.name === tool);
          if (!t) throw new Error(`Tool ${tool} not found`);
          return t.execute(args || {}, ctx);
        };
        const { SkillExecutor } = await import('./executor.mjs');
        const executor = new SkillExecutor({ registry: reg });
        return executor.executeDeclarative(skill.id, p || {}, { runTool, signal: ctx?.signal });
      },
    };
    skillTools.push(toolDef);
  }
  return skillTools;
}

export function seedBuiltinSkills(registry) {
  let seeded = 0;
  for (const builtin of BUILTIN_SKILLS) {
    if (!registry.get(builtin.id)) {
      const v = registry.validateManifest(builtin);
      if (v.ok) {
        registry.register(v.manifest);
        seeded++;
      }
    }
  }
  return seeded;
}

export const DEFAULT_SKILLS_DIR = () => {
  if (process.env.JARVIS_SKILLS_DIR) return process.env.JARVIS_SKILLS_DIR;
  if (process.env.ROAMIES_SKILLS_DIR) return process.env.ROAMIES_SKILLS_DIR;
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir ? path.join(dataDir, 'skills') : path.join(os.homedir(), '.gg', 'skills');
};

export class SkillRegistry {
  constructor(opts = {}) {
    this.skills = new Map();
    this.dir = opts.dir || opts.skillDir || DEFAULT_SKILLS_DIR();
    this.skillDir = this.dir;
    this.allowModuleManifests = Boolean(opts.allowModuleManifests);
    this.loaded = false;
  }

  async initialize() {
    if (this.loaded) return this;
    try {
      if (!existsSync(this.dir)) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      }
      await this.discoverSkills();
      // Seed built-in skills if registry is empty (no disk skills loaded)
      if (this.skills.size === 0) {
        seedBuiltinSkills(this);
      }
    } catch {
      // Ignore init errors in read-only sandboxes
    }
    this.loaded = true;
    return this;
  }

  // Compatibility alias used by tools.mjs (`reg.init()`) and tests.
  async init() {
    return this.initialize();
  }

  async discoverSkills() {
    if (!existsSync(this.dir)) return [];
    const loaded = [];
    try {
      const entries = await fs.readdir(this.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          const ok = await this.loadDeclarativeFile(path.join(this.dir, entry.name));
          if (ok) loaded.push(ok);
        } else if (entry.isDirectory()) {
          const ok = await this.loadSkillDirectory(entry.name);
          if (ok) loaded.push(ok);
        }
      }
    } catch {
      // Directory might not exist or be unreadable
    }
    return loaded;
  }

  async loadFromDisk() {
    return this.discoverSkills();
  }

  async loadDeclarativeFile(filePath) {
    try {
      const text = await fs.readFile(filePath, 'utf8');
      const raw = JSON.parse(text);
      const v = this.validateManifest(raw);
      if (!v.ok) return null;
      const skill = {
        ...v.manifest,
        path: filePath,
        loaded: true,
      };
      this.skills.set(skill.id, skill);
      return skill;
    } catch {
      return null;
    }
  }

  async loadSkillDirectory(dirName) {
    const skillPath = path.join(this.dir, dirName);
    const manifestPath = path.join(skillPath, 'skill.json');
    if (!existsSync(manifestPath)) return null;
    return this.loadDeclarativeFile(manifestPath);
  }

  async loadSkill(skillName) {
    const fileCandidate = path.join(this.dir, `${skillName}.json`);
    if (existsSync(fileCandidate)) {
      return Boolean(await this.loadDeclarativeFile(fileCandidate));
    }
    return Boolean(await this.loadSkillDirectory(skillName));
  }

  validateManifest(manifest) {
    return validateSkillManifest(manifest, { allowModuleManifests: this.allowModuleManifests });
  }

  register(manifest) {
    const v = this.validateManifest(manifest);
    if (!v.ok) {
      throw new Error(`Invalid skill manifest: ${v.errors.join(', ')}`);
    }
    const skill = {
      ...v.manifest,
      registeredAt: manifest.registeredAt || Date.now(),
      loaded: true,
    };
    this.skills.set(skill.id, skill);
    return skill;
  }

  unregister(id) {
    return this.skills.delete(id);
  }

  delete(id) {
    return this.unregister(id);
  }

  get(id) {
    return this.skills.get(id) || null;
  }

  list() {
    return Array.from(this.skills.values()).map((s) => ({
      id: s.id,
      name: s.name,
      version: s.version || '1.0.0',
      description: s.description || '',
      triggers: s.triggers || [],
      parameters: s.parameters || {},
      steps: s.steps || [],
      permission: s.permission || null,
      loaded: Boolean(s.loaded),
    }));
  }

  findMatching(query) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return [];
    const matches = [];
    for (const skill of this.skills.values()) {
      let score = 0;
      if (String(skill.id || '').toLowerCase() === q) score += 10;
      if (String(skill.name || '').toLowerCase().includes(q)) score += 5;
      if (String(skill.description || '').toLowerCase().includes(q)) score += 2;
      for (const t of skill.triggers || []) {
        const tl = String(t).toLowerCase();
        if (tl === q) score += 8;
        else if (tl.includes(q) || q.includes(tl)) score += 4;
      }
      if (score > 0) matches.push({ skill, score });
    }
    matches.sort((a, b) => b.score - a.score);
    return matches.map((m) => m.skill);
  }

  async saveToDisk(id) {
    const skill = this.get(id);
    if (!skill) throw new Error(`Skill ${id} not found.`);
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, `${id}.json`);
    const { loaded: _loaded, path: _path, ...serializable } = skill;
    await fs.writeFile(file, JSON.stringify(serializable, null, 2), { encoding: 'utf8', mode: 0o600 });
    return file;
  }

  substituteArgs(args, params = {}, stepContext = {}) {
    if (args == null) return args;
    if (typeof args === 'string') {
      return args.replace(/\$\{([^}]+)\}/g, (_, key) => {
        const trimmed = key.trim();
        if (Object.prototype.hasOwnProperty.call(params, trimmed) && params[trimmed] != null) {
          return String(params[trimmed]);
        }
        if (Object.prototype.hasOwnProperty.call(stepContext, trimmed) && stepContext[trimmed] != null) {
          const val = stepContext[trimmed];
          return typeof val === 'string' ? val : JSON.stringify(val);
        }
        return `\${${trimmed}}`;
      });
    }
    if (Array.isArray(args)) {
      return args.map((item) => this.substituteArgs(item, params, stepContext));
    }
    if (typeof args === 'object') {
      const res = {};
      for (const [k, v] of Object.entries(args)) {
        res[k] = this.substituteArgs(v, params, stepContext);
      }
      return res;
    }
    return args;
  }

  /**
   * Direct declarative execution helper (delegates to SkillExecutor when wired, or runs steps via `runTool`).
   */
  async executeSkill(id, params = {}, { runTool, verifyCondition, signal } = {}) {
    const { SkillExecutor } = await import('./executor.mjs');
    const executor = new SkillExecutor({ registry: this });
    return executor.executeDeclarative(id, params, { runTool, verifyCondition, signal });
  }

  async reload(id) {
    this.skills.delete(id);
    return this.loadSkill(id);
  }
}

let defaultRegistry = null;
export function getSkillRegistry(opts) {
  if (opts instanceof SkillRegistry) return opts;
  if (!defaultRegistry) defaultRegistry = new SkillRegistry(opts || {});
  return defaultRegistry;
}

export async function initializeSkillRegistry(opts = {}) {
  const registry = getSkillRegistry(opts);
  await registry.initialize();
  return registry;
}

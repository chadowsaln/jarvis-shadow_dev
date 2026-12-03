// Skill Registry (V2.4): Registration, discovery, and validation of skills.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export class SkillRegistry {
  constructor(opts = {}) {
    this.skills = new Map();
    this.skillDir = opts.skillDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'skills');
    this.loaded = false;
  }

  async initialize() {
    await fs.mkdir(this.skillDir, { recursive: true });
    await this.discoverSkills();
    this.loaded = true;
  }

  async discoverSkills() {
    try {
      const entries = await fs.readdir(this.skillDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await this.loadSkill(entry.name);
        }
      }
    } catch {
      // Directory might not exist yet
    }
  }

  async loadSkill(skillName) {
    const skillPath = path.join(this.skillDir, skillName);
    const manifestPath = path.join(skillPath, 'skill.json');

    try {
      const manifestContent = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestContent);

      const validated = this.validateManifest(manifest, skillName);
      if (!validated.valid) {
        console.warn(`Skill ${skillName} validation failed: ${validated.errors.join(', ')}`);
        return false;
      }

      // Load the main module
      const mainPath = path.join(skillPath, manifest.main || 'index.mjs');
      let skillModule;
      try {
        skillModule = await import(`file://${mainPath}`);
      } catch (error) {
        console.warn(`Failed to load skill module ${skillName}: ${error.message}`);
        return false;
      }

      const skill = {
        name: skillName,
        manifest: validated.manifest,
        module: skillModule,
        path: skillPath,
        loaded: true,
      };

      this.skills.set(skillName, skill);
      return true;
    } catch (error) {
      console.warn(`Failed to load skill ${skillName}: ${error.message}`);
      return false;
    }
  }

  validateManifest(manifest, skillName) {
    const errors = [];

    if (!manifest.name) errors.push('Missing "name" field');
    if (!manifest.version) errors.push('Missing "version" field');
    if (!manifest.description) errors.push('Missing "description" field');
    if (!manifest.main) errors.push('Missing "main" field');
    if (!manifest.tools || !Array.isArray(manifest.tools)) {
      errors.push('Missing or invalid "tools" array');
    }

    if (errors.length > 0) {
      return { valid: false, errors };
    }

    // Validate each tool definition
    for (const tool of manifest.tools) {
      if (!tool.name) errors.push('Tool missing "name"');
      if (!tool.description) errors.push(`Tool ${tool.name} missing "description"`);
      if (!tool.parameters) errors.push(`Tool ${tool.name} missing "parameters"`);
      if (!tool.execute) errors.push(`Tool ${tool.name} missing "execute" function reference`);
    }

    return { valid: errors.length === 0, manifest, errors };
  }

  register(skill) {
    if (this.skills.has(skill.name)) {
      throw new Error(`Skill ${skill.name} already registered`);
    }
    this.skills.set(skill.name, { ...skill, loaded: true });
    return skill;
  }

  unregister(skillName) {
    return this.skills.delete(skillName);
  }

  get(skillName) {
    return this.skills.get(skillName) || null;
  }

  list() {
    return Array.from(this.skills.values()).map(s => ({
      name: s.name,
      version: s.manifest?.version,
      description: s.manifest?.description,
      tools: s.manifest?.tools?.map(t => t.name) || [],
      loaded: s.loaded,
    }));
  }

  getToolDefinitions() {
    const tools = [];
    for (const skill of this.skills.values()) {
      if (skill.manifest?.tools) {
        for (const tool of skill.manifest.tools) {
          tools.push({
            ...tool,
            skill: skill.name,
          });
        }
      }
    }
    return tools;
  }

  async executeTool(skillName, toolName, args, context = {}) {
    const skill = this.skills.get(skillName);
    if (!skill) throw new Error(`Skill ${skillName} not found`);
    if (!skill.module?.[toolName]) throw new Error(`Tool ${toolName} not found in skill ${skillName}`);

    return skill.module[toolName](args, context);
  }

  async reload(skillName) {
    this.skills.delete(skillName);
    return this.loadSkill(skillName);
  }
}

let defaultRegistry = null;
export function getSkillRegistry(opts = {}) {
  if (!defaultRegistry) defaultRegistry = new SkillRegistry(opts);
  return defaultRegistry;
}

export async function initializeSkillRegistry(opts = {}) {
  const registry = getSkillRegistry(opts);
  await registry.initialize();
  return registry;
}
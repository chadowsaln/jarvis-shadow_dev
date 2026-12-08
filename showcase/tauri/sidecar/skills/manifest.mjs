// Skill Manifest Schema (V2.4): Zod validation and templates for declarative step skills.
import { z } from 'zod';

const PERMISSION_LEVELS = ['observe', 'assist', 'trusted', 'sensitive', 'administrative'];

export const SkillStepSchema = z.object({
  id: z.string().min(1).max(80).optional(),
  title: z.string().max(200).optional(),
  tool: z.string().min(1).max(120).regex(/^[a-zA-Z0-9_.-]+$/, 'Step tool must be a valid tool identifier'),
  args: z.record(z.string(), z.unknown()).optional().default({}),
  verify: z.unknown().optional(),
  recovery: z.unknown().optional(),
  saveAs: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).optional(),
}).strict();

export const DeclarativeSkillManifestSchema = z.object({
  id: z.string().min(1).max(80).regex(/^[a-z0-9_-]+$/i, 'id must be an alphanumeric string with dashes/underscores'),
  name: z.string().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/).optional().default('1.0.0'),
  description: z.string().max(500).optional().default(''),
  author: z.string().max(120).optional(),
  license: z.string().max(60).optional(),
  triggers: z.array(z.string().min(1).max(120)).optional().default([]),
  parameters: z.record(z.string(), z.unknown()).optional().default({}),
  steps: z.array(SkillStepSchema).optional().default([]),
  permission: z.object({
    level: z.enum(PERMISSION_LEVELS),
    requiresApproval: z.boolean().optional(),
    description: z.string().max(240).optional(),
  }).optional(),
  registeredAt: z.number().optional(),
}).strict();

export const ModuleToolSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  description: z.string().min(1).max(500),
  parameters: z.record(z.string(), z.unknown()),
  execute: z.string().min(1),
  permission: z.object({
    level: z.enum(PERMISSION_LEVELS).optional(),
    requiresApproval: z.boolean().optional(),
    description: z.string().optional(),
  }).optional(),
  examples: z.array(z.unknown()).optional(),
});

export const ModuleSkillManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/i).optional(),
  name: z.string().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/),
  description: z.string().min(1).max(500),
  author: z.string().optional(),
  license: z.string().optional(),
  homepage: z.string().optional(),
  repository: z.string().optional(),
  main: z.string().regex(/^[a-zA-Z0-9_./-]+\.mjs$/),
  tools: z.array(ModuleToolSchema).min(1),
  dependencies: z.array(z.string()).optional(),
  permissions: z.array(z.string()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Validate a V2.4 skill manifest with Zod.
 * Declarative step-based manifests are the primary safe mode. Module-based manifests are validated
 * separately and rejected unless `{ allowModuleManifests: true }` is explicitly passed.
 */
export function validateSkillManifest(manifest, { allowModuleManifests = false } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, valid: false, errors: ['Manifest must be an object'] };
  }

  // Detect module-style manifests (arbitrary JS execution) and fail closed by default.
  if ('main' in manifest || ('tools' in manifest && !('steps' in manifest))) {
    if (!allowModuleManifests) {
      return {
        ok: false,
        valid: false,
        kind: 'module',
        errors: ['Arbitrary JS module skills are disabled by security policy; use declarative step manifests (`id`, `name`, `steps`).'],
      };
    }
    const parsedMod = ModuleSkillManifestSchema.safeParse(manifest);
    if (!parsedMod.success) {
      const errors = parsedMod.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`);
      return { ok: false, valid: false, kind: 'module', errors };
    }
    const normalized = {
      ...parsedMod.data,
      id: parsedMod.data.id || parsedMod.data.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
    };
    return { ok: true, valid: true, kind: 'module', manifest: normalized, errors: [] };
  }

  const parsed = DeclarativeSkillManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`);
    return { ok: false, valid: false, kind: 'declarative', errors };
  }

  return { ok: true, valid: true, kind: 'declarative', manifest: parsed.data, errors: [] };
}

export const SKILL_MANIFEST_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['id', 'name', 'steps'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9_-]+$' },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+(-[a-zA-Z0-9.-]+)?$' },
    description: { type: 'string', maxLength: 500 },
    triggers: { type: 'array', items: { type: 'string' } },
    parameters: { type: 'object' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['tool'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          tool: { type: 'string' },
          args: { type: 'object' },
          verify: { type: 'object' },
          saveAs: { type: 'string' },
        },
      },
    },
  },
  additionalProperties: false,
};

export const SKILL_TEMPLATE = `{
  "id": "my-skill",
  "name": "My Declarative Skill",
  "version": "1.0.0",
  "description": "A short description of what this workflow skill does",
  "triggers": ["run my skill"],
  "parameters": {
    "topic": { "type": "string", "description": "Topic to research" }
  },
  "steps": [
    {
      "id": "step-1",
      "tool": "memory_search",
      "args": { "query": "\${topic}" }
    }
  ]
}
`;

export const SKILL_MAIN_TEMPLATE = '// Declarative V2.4 skills use tool steps in skill.json and do not execute raw JS modules.\n';

export function createSkillTemplate(skillName) {
  const safeId = String(skillName || 'my-skill').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const manifest = SKILL_TEMPLATE
    .replace('"my-skill"', `"${safeId}"`)
    .replace('"My Declarative Skill"', `"${skillName}"`);
  return { manifest, main: SKILL_MAIN_TEMPLATE };
}

// Skill Manifest Schema (V2.4): JSON schema for skill.json validation.
export const SKILL_MANIFEST_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['name', 'version', 'description', 'main', 'tools'],
  properties: {
    name: { type: 'string', pattern: '^[a-z][a-z0-9-]*$' },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+(-[a-zA-Z0-9.-]+)?$' },
    description: { type: 'string', minLength: 10, maxLength: 500 },
    author: { type: 'string' },
    license: { type: 'string' },
    homepage: { type: 'string', format: 'uri' },
    repository: { type: 'string', format: 'uri' },
    main: { type: 'string', pattern: '^[a-zA-Z0-9_./-]+\\.mjs$' },
    tools: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['name', 'description', 'parameters', 'execute'],
        properties: {
          name: { type: 'string', pattern: '^[a-z][a-z0-9_]*$' },
          description: { type: 'string', minLength: 10, maxLength: 500 },
          parameters: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['object'] },
              properties: { type: 'object' },
              required: { type: 'array', items: { type: 'string' } },
              additionalProperties: { type: 'boolean' },
            },
            required: ['type', 'properties'],
          },
          execute: { type: 'string', description: 'Function name in the main module' },
          permission: {
            type: 'object',
            properties: {
              level: { type: 'string', enum: ['observe', 'assist', 'trusted', 'sensitive', 'browser_control', 'desktop_control', 'skill_execution'] },
              requiresApproval: { type: 'boolean' },
              description: { type: 'string' },
            },
            required: ['level', 'requiresApproval', 'description'],
          },
          examples: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                args: { type: 'object' },
                description: { type: 'string' },
              },
            },
          },
        },
      },
    },
    dependencies: {
      type: 'array',
      items: { type: 'string' },
    },
    permissions: {
      type: 'array',
      items: { type: 'string' },
    },
    config: {
      type: 'object',
      description: 'Configuration schema for the skill',
    },
  },
  additionalProperties: false,
};

export const SKILL_TEMPLATE = `{
  "name": "my-skill",
  "version": "1.0.0",
  "description": "A short description of what this skill does",
  "author": "Your Name",
  "license": "MIT",
  "main": "index.mjs",
  "tools": [
    {
      "name": "my_tool",
      "description": "What this tool does and when to use it",
      "parameters": {
        "type": "object",
        "properties": {
          "input": { "type": "string", "description": "Input parameter description" }
        },
        "required": ["input"]
      },
      "execute": "myTool",
      "permission": {
        "level": "assist",
        "requiresApproval": false,
        "description": "Description of what permission this tool needs"
      }
    }
  ],
  "dependencies": [],
  "permissions": [],
  "config": {}
}
`;

export const SKILL_MAIN_TEMPLATE = `// Skill main module - export your tool functions here
// Available safe imports: node:fs/promises, node:path, node:os, node:crypto, node:url, zod

export async function myTool(args, context) {
  const { input } = args;
  const { log, utils } = context;

  log(\`Processing: \${input}\`);

  // Your tool logic here
  const result = { processed: input, timestamp: utils.now() };

  return result;
}
`;

export function createSkillTemplate(skillName) {
  const manifest = SKILL_TEMPLATE.replace('"my-skill"', `"${skillName}"`)
    .replace('"my_tool"', `"${skillName}_tool"`)
    .replace('myTool', `${skillName}Tool`);

  const main = SKILL_MAIN_TEMPLATE.replace('myTool', `${skillName}Tool`);

  return { manifest, main };
}
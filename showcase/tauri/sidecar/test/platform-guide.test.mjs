// JARVIS V2 Platform Capabilities Skill & Memory Seeding Tests (V2.5) - Fully Isolated
import assert from 'node:assert';
import { describe, it, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 1) Create temp dir BEFORE any imports, set ROAMIES_DATA_DIR for isolation
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-platform-guide-'));
process.env.ROAMIES_DATA_DIR = tmpDir;
process.env.JARVIS_DATA_DIR = tmpDir;

// 2) Dynamic imports AFTER env is set
const platformGuide = await import('../platform-guide.mjs');
const { PLATFORM_SKILL_ID, PLATFORM_MEMORY_TITLE, PLATFORM_GUIDE_VERSION, buildPlatformCapabilitiesSkill, buildPlatformCapabilitiesMemoryContent, seedPlatformCapabilities, validatePlatformSkillManifest } = platformGuide;

const { SkillRegistry } = await import('../skills/registry.mjs');
const { memorySave, memoryList, memoryUpdate, memoryDelete, memorySearch, closeMemoryDb } = await import('../memory.mjs');

describe('platform-guide: manifest validation', () => {
  it('validatePlatformSkillManifest accepts valid manifest', () => {
    const manifest = buildPlatformCapabilitiesSkill();
    const result = validatePlatformSkillManifest(manifest);
    assert.ok(result.ok, JSON.stringify(result.errors));
  });

  it('validatePlatformSkillManifest rejects missing required fields', () => {
    const result = validatePlatformSkillManifest({ id: 'test' });
    assert.ok(!result.ok);
    assert.ok(result.errors.length > 0);
  });
});

describe('platform-guide: skill content', () => {
  it('buildPlatformCapabilitiesSkill returns correct structure', () => {
    const skill = buildPlatformCapabilitiesSkill();
    assert.strictEqual(skill.id, PLATFORM_SKILL_ID);
    assert.strictEqual(skill.name, 'JARVIS V2 Platform Capabilities');
    assert.strictEqual(skill.version, PLATFORM_GUIDE_VERSION);
    assert.ok(Array.isArray(skill.triggers));
    assert.ok(skill.triggers.length > 0);
    assert.ok(skill.triggers.some((t) => t.includes('platform capabilities')));
    assert.ok(skill.triggers.some((t) => t.includes('ميزات المنصة')));
    assert.ok(skill.triggers.some((t) => t.includes('قدرات المنصة')));
    assert.deepStrictEqual(skill.parameters, {});
    assert.ok(Array.isArray(skill.steps));
    assert.strictEqual(skill.steps.length, 2);
    assert.strictEqual(skill.steps[0].tool, 'memory_search');
    assert.strictEqual(skill.steps[1].tool, 'about_littleboy');
    assert.strictEqual(skill.permission.level, 'observe');
    assert.strictEqual(skill.permission.requiresApproval, false);
  });

  it('buildPlatformCapabilitiesMemoryContent includes key capability sections', () => {
    const content = buildPlatformCapabilitiesMemoryContent();
    assert.ok(content.includes('TACTICAL MAP & SPATIAL HUD'));
    assert.ok(content.includes('VISUAL DRAWING & CANVAS'));
    assert.ok(content.includes('LIVE SCREEN CALL & VOICE'));
    assert.ok(content.includes('LINUX & DESKTOP CONTROL'));
    assert.ok(content.includes('WEB SEARCH & BROWSER INTELLIGENCE'));
    assert.ok(content.includes('PERSISTENT MEMORY, COMMITMENTS & SKILLS'));
    assert.ok(content.includes('TIKTOK CONNECTOR'));
    assert.ok(content.includes('SECURITY GUARDIAN'));
    assert.ok(content.includes('AUTONOMOUS BACKGROUND AGENTS'));
    assert.ok(content.includes('APPEARANCE, PLANNING & SHORTCUTS'));
    assert.ok(content.includes('PERMISSIONS & AUTO-APPROVE'));
    assert.ok(content.includes('3D'));
    assert.ok(content.includes('globe'));
    assert.ok(content.includes('fullPermissions'));
    assert.ok(content.includes('gmail_connect'));
    assert.ok(content.includes('gmail_labels'));
    assert.ok(content.includes(PLATFORM_GUIDE_VERSION));
  });

  it('buildPlatformCapabilitiesMemoryContent includes key tool names', () => {
    const content = buildPlatformCapabilitiesMemoryContent();
    assert.ok(content.includes('workspace_map'));
    assert.ok(content.includes('workspace_schematic'));
    assert.ok(content.includes('workspace_control'));
    assert.ok(content.includes('draw'));
    assert.ok(content.includes('live_call'));
    assert.ok(content.includes('linux_act'));
    assert.ok(content.includes('web_search'));
    assert.ok(content.includes('memory_save'));
    assert.ok(content.includes('security_harden_plan'));
    assert.ok(content.includes('about_littleboy'));
    assert.ok(content.includes('desktop_action_batch'));
    assert.ok(content.includes('tiktok_status'));
    assert.ok(content.includes('tiktok_video'));
    assert.ok(content.includes('tiktok_connect'));
    assert.ok(content.includes('tiktok_disconnect'));
    assert.ok(content.includes('tiktok_profile'));
    assert.ok(content.includes('tiktok_videos'));
    assert.ok(content.includes('tiktok_analytics'));
    assert.ok(content.includes('Instant Human Takeover'));
    assert.ok(content.includes('agent_cursor'));
    assert.ok(content.includes('JARVIS Ghost Cursor'));
    assert.ok(content.includes('gemini-4-live'));
    assert.ok(content.includes('JARVIS_LIVE_MODEL'));
  });
});

describe('platform-guide: skill registration (isolated)', () => {
  it('seedPlatformCapabilities registers skill when missing', async () => {
    const registry = new SkillRegistry({ dir: path.join(tmpDir, 'skills') });
    await registry.initialize();

    const result = await seedPlatformCapabilities({ skillRegistry: registry });

    assert.strictEqual(result.skillRegistered, true);
    const skill = registry.get(PLATFORM_SKILL_ID);
    assert.ok(skill);
    assert.strictEqual(skill.id, PLATFORM_SKILL_ID);
  });

  it('seedPlatformCapabilities is idempotent for skill registration', async () => {
    const registry = new SkillRegistry({ dir: path.join(tmpDir, 'skills-2') });
    await registry.initialize();

    await seedPlatformCapabilities({ skillRegistry: registry });
    const result = await seedPlatformCapabilities({ skillRegistry: registry });

    assert.strictEqual(result.skillRegistered, false);
  });

  it('registry.findMatching returns PLATFORM_SKILL_ID for English trigger', async () => {
    const registry = new SkillRegistry({ dir: path.join(tmpDir, 'skills-3') });
    await registry.initialize();
    await seedPlatformCapabilities({ skillRegistry: registry });

    const matches = registry.findMatching('platform capabilities');
    assert.ok(matches.length > 0, 'Should find skill for "platform capabilities"');
    assert.strictEqual(matches[0].id, PLATFORM_SKILL_ID);
  });

  it('registry.findMatching returns PLATFORM_SKILL_ID for Arabic trigger', async () => {
    const registry = new SkillRegistry({ dir: path.join(tmpDir, 'skills-4') });
    await registry.initialize();
    await seedPlatformCapabilities({ skillRegistry: registry });

    const matches = registry.findMatching('ميزات المنصة');
    assert.ok(matches.length > 0, 'Should find skill for "ميزات المنصة"');
    assert.strictEqual(matches[0].id, PLATFORM_SKILL_ID);
  });
});

describe('platform-guide: memory seeding (isolated)', () => {
  it('seedPlatformCapabilities creates procedure memory when missing', async () => {
    const result = await seedPlatformCapabilities({
      memorySave,
      memoryList,
      memoryUpdate,
    });

    assert.strictEqual(result.memoryAction, 'created');
    const list = memoryList({ category: 'projects', limit: 200 });
    const mem = list.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    assert.ok(mem);
    assert.strictEqual(mem.memoryType, 'procedure');
    assert.ok(mem.content.includes('TACTICAL MAP & SPATIAL HUD'));
  });

  it('seedPlatformCapabilities is idempotent for memory (unchanged)', async () => {
    const result = await seedPlatformCapabilities({
      memorySave,
      memoryList,
      memoryUpdate,
    });

    assert.strictEqual(result.memoryAction, 'unchanged');
  });

  it('seedPlatformCapabilities updates memory when content differs', async () => {
    const list = memoryList({ category: 'projects', limit: 200 });
    const mem = list.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    if (mem) {
      memoryUpdate({ id: mem.id, content: 'modified content for test' });
    }

    const result = await seedPlatformCapabilities({
      memorySave,
      memoryList,
      memoryUpdate,
    });

    assert.strictEqual(result.memoryAction, 'updated');
    const list2 = memoryList({ category: 'projects', limit: 200 });
    const mem2 = list2.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    assert.ok(mem2.content.includes('TACTICAL MAP & SPATIAL HUD'));
  });
});

describe('platform-guide: memorySearch retrieval (isolated)', () => {
  it('memorySearch finds seeded memory by "workspace_map"', async () => {
    const results = memorySearch({ query: 'workspace_map', category: 'projects', limit: 10 });
    assert.ok(results.length > 0, 'Should find memory for "workspace_map"');
    const match = results.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    assert.ok(match, 'Platform capabilities memory should be found by memorySearch');
    assert.strictEqual(match.memoryType, 'procedure');
  });

  it('memorySearch finds seeded memory by "Security Guardian"', async () => {
    const results = memorySearch({ query: 'Security Guardian', category: 'projects', limit: 10 });
    assert.ok(results.length > 0, 'Should find memory for "Security Guardian"');
    const match = results.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    assert.ok(match, 'Platform capabilities memory should be found by memorySearch');
    assert.strictEqual(match.memoryType, 'procedure');
  });
});

describe('platform-guide: sidekick wiring', () => {
  it('seedPlatformCapabilities is exported and callable', () => {
    assert.strictEqual(typeof seedPlatformCapabilities, 'function');
  });

  it('PLATFORM_SKILL_ID, PLATFORM_MEMORY_TITLE, PLATFORM_GUIDE_VERSION are exported', () => {
    assert.strictEqual(PLATFORM_SKILL_ID, 'jarvis-platform-capabilities');
    assert.strictEqual(PLATFORM_MEMORY_TITLE, 'JARVIS V2 Platform Capabilities & Tool Guide');
    assert.strictEqual(PLATFORM_GUIDE_VERSION, '1.4.0');
  });

  it('sidekick.mjs contains seedPlatformCapabilities call', async () => {
    const sidekickContent = await fs.promises.readFile(path.join(path.dirname(import.meta.url).replace('file://', ''), '../sidekick.mjs'), 'utf8');
    assert.ok(sidekickContent.includes("import { seedPlatformCapabilities } from './platform-guide.mjs';"));
    assert.ok(sidekickContent.includes('await seedPlatformCapabilities({'));
    assert.ok(sidekickContent.includes('skillRegistry: registry'));
    assert.ok(sidekickContent.includes('memorySave:'));
    assert.ok(sidekickContent.includes('memoryList:'));
    assert.ok(sidekickContent.includes('memoryUpdate:'));
  });
});

// Cleanup: close DB and remove temp dir
after(async () => {
  try {
    closeMemoryDb();
  } catch {}
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SkillRegistry,
  SkillExecutor,
  SkillRecordingEngine,
  validateSkillManifest,
  BUILTIN_SKILLS,
  getSkillPermission,
  computeSkillPermission,
  registerSkillTools,
  seedBuiltinSkills,
} from '../skills/index.mjs';

const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-skills-test-'));

try {
  // 1. Manifest validation tests
  console.log('Testing manifest validation...');

  // Valid declarative manifest
  const validManifest = {
    id: 'test-skill',
    name: 'Test Skill',
    description: 'A test skill',
    triggers: ['test'],
    steps: [
      { id: 's1', tool: 'memory_search', args: { query: '${topic}' }, saveAs: 'found' },
    ],
  };
  const validResult = validateSkillManifest(validManifest);
  assert.equal(validResult.ok, true);
  assert.equal(validResult.valid, true);
  assert.equal(validResult.kind, 'declarative');
  assert.equal(validResult.manifest.id, 'test-skill');

  // Module manifest blocked by default
  const moduleManifest = {
    name: 'Unsafe Skill',
    version: '1.0.0',
    description: 'Attempts to load arbitrary JS module',
    main: 'evil.mjs',
    tools: [{ name: 'pwn', description: 'bad', parameters: { type: 'object', properties: {} }, execute: 'pwn' }],
  };
  const blockedResult = validateSkillManifest(moduleManifest);
  assert.equal(blockedResult.ok, false);
  assert.match(blockedResult.errors[0], /disabled by security policy/i);

  // Module manifest allowed with flag
  const allowedResult = validateSkillManifest(moduleManifest, { allowModuleManifests: true });
  assert.equal(allowedResult.ok, true);
  assert.equal(allowedResult.kind, 'module');

  // Invalid manifest (missing required fields)
  const invalidManifest = { name: 'No ID' };
  const invalidResult = validateSkillManifest(invalidManifest);
  assert.equal(invalidResult.ok, false);
  assert.ok(invalidResult.errors.length > 0);

  // 2. SkillRecordingEngine tests
  console.log('Testing recording engine...');
  const skillsDir = path.join(tmpBase, 'skills');
  const reg = new SkillRegistry({ dir: skillsDir });
  await reg.init();

  const engine = new SkillRecordingEngine({ registry: reg, maxSteps: 10 });

  // Start recording
  engine.startRecording('Recorded Skill', 'A recorded skill', ['record this']);
  assert.equal(engine.isRecording(), true);
  assert.equal(engine.getStepCount(), 0);

  // Record some calls
  engine.recordCall('web_search', { query: 'test', apiKey: 'secret123' }, { results: ['a', 'b'] });
  engine.recordCall('memory_save', { content: 'found something' }, { ok: true });
  assert.equal(engine.getStepCount(), 2);

  // Check draft
  const draft = engine.getDraft();
  assert.equal(draft.name, 'Recorded Skill');
  assert.equal(draft.steps.length, 2);
  assert.equal(draft.steps[0].tool, 'web_search');
  // Sensitive args should be sanitized
  assert.equal(draft.steps[0].args.apiKey, '[REDACTED]');

  // Stop recording and save
  const stoppedDraft = engine.stopRecording();
  assert.equal(engine.isRecording(), false);
  assert.equal(stoppedDraft.steps.length, 2);

  const savedSkill = await engine.saveDraft(stoppedDraft, 'recorded-skill');
  assert.equal(savedSkill.id, 'recorded-skill');
  assert.equal(savedSkill.steps.length, 2);

  // Verify skill was registered
  const registered = reg.get('recorded-skill');
  assert.ok(registered);
  assert.equal(registered.steps.length, 2);

  // Test max steps cap
  const engine2 = new SkillRecordingEngine({ registry: reg, maxSteps: 2 });
  engine2.startRecording('Capped Skill', '', []);
  for (let i = 0; i < 5; i++) {
    engine2.recordCall('memory_search', { query: `q${i}` }, {});
  }
  const cappedDraft = engine2.stopRecording();
  assert.equal(cappedDraft.steps.length, 2); // Capped at maxSteps

  // Test saving empty draft fails
  await assert.rejects(
    () => engine.saveDraft({ name: 'Empty', steps: [] }, 'empty-skill'),
    /Cannot save empty skill draft/
  );

  // Test saving draft with too many steps fails
  await assert.rejects(
    () => engine.saveDraft({ name: 'Too Many', steps: new Array(51).fill({ tool: 'memory_search', args: {} }) }, 'too-many-skill'),
    /exceeds maximum step limit/
  );

  // 3. Built-in skills tests
  console.log('Testing built-in skills...');

  // Verify BUILTIN_SKILLS structure
  assert.equal(BUILTIN_SKILLS.length, 3);
  const skillIds = BUILTIN_SKILLS.map(s => s.id);
  assert.deepEqual(skillIds.sort(), ['code_review', 'file_organize', 'web_research']);

  // Each built-in should have valid structure
  for (const builtin of BUILTIN_SKILLS) {
    assert.ok(builtin.id);
    assert.ok(builtin.name);
    assert.ok(builtin.version);
    assert.ok(Array.isArray(builtin.steps));
    assert.ok(builtin.steps.length > 0);
    for (const step of builtin.steps) {
      assert.ok(step.tool);
    }
  }

  // Test seedBuiltinSkills - first without init to test manual seeding
  const freshDir = path.join(tmpBase, 'skills-fresh');
  const freshReg = new SkillRegistry({ dir: freshDir });
  // Don't call init() - test manual seeding
  const seeded = seedBuiltinSkills(freshReg);
  assert.equal(seeded, 3);
  assert.equal(freshReg.list().length, 3);

  // Now test that init() also seeds when registry is empty
  const freshDir2 = path.join(tmpBase, 'skills-fresh2');
  const freshReg2 = new SkillRegistry({ dir: freshDir2 });
  await freshReg2.init(); // This should auto-seed
  assert.equal(freshReg2.list().length, 3);

  // Seeding again should not duplicate
  const seededAgain = seedBuiltinSkills(freshReg);
  assert.equal(seededAgain, 0);
  assert.equal(freshReg.list().length, 3);

  // Verify built-in skills have correct triggers
  const webResearch = freshReg.get('web_research');
  assert.ok(webResearch.triggers.includes('research'));
  assert.ok(webResearch.triggers.includes('web research'));

  const fileOrganize = freshReg.get('file_organize');
  assert.ok(fileOrganize.triggers.includes('organize files'));

  const codeReview = freshReg.get('code_review');
  assert.ok(codeReview.triggers.includes('code review'));

  // 4. Dynamic skill tool registration tests
  console.log('Testing dynamic skill tool registration...');

  // Mock tools array with execute functions for spying
  const executedCalls = [];
  const mockTools = [
    { name: 'web_search', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'web_search', args }); return { results: [{ url: 'http://example.com', title: 'Test' }] }; } },
    { name: 'web_fetch', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'web_fetch', args }); return { summary: 'Fetched content' }; } },
    { name: 'memory_save', permission: { level: 'trusted', requiresApproval: true }, execute: async (args, ctx) => { executedCalls.push({ tool: 'memory_save', args }); return { ok: true }; } },
    { name: 'list_files', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'list_files', args }); return { files: [] }; } },
    { name: 'organize_files', permission: { level: 'assist', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'organize_files', args }); return { ok: true }; } },
    { name: 'read_file', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'read_file', args }); return { content: 'code' }; } },
    { name: 'analyze_code', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'analyze_code', args }); return { analysis: 'good' }; } },
    { name: 'memory_search', permission: { level: 'observe', requiresApproval: false }, execute: async (args, ctx) => { executedCalls.push({ tool: 'memory_search', args }); return { results: [] }; } },
  ];

  // Build toolPermissions map like tools.mjs does
  const toolPermissions = {};
  for (const t of mockTools) {
    if (t.permission?.level) {
      toolPermissions[t.name] = {
        level: t.permission.level,
        requiresApproval: t.permission.requiresApproval,
        description: t.permission.description,
      };
    }
  }

  const skillTools = registerSkillTools(freshReg, mockTools, toolPermissions);
  assert.equal(skillTools.length, 3);

  // Check skill_web_research
  const webResearchTool = skillTools.find(t => t.name === 'skill_web_research');
  assert.ok(webResearchTool);
  assert.equal(webResearchTool.permission.level, 'trusted'); // max of observe, observe, trusted = trusted
  assert.equal(webResearchTool.permission.requiresApproval, true); // memory_save requires approval

  // Check skill_file_organize
  const fileOrganizeTool = skillTools.find(t => t.name === 'skill_file_organize');
  assert.ok(fileOrganizeTool);
  assert.equal(fileOrganizeTool.permission.level, 'assist'); // max of observe, assist = assist
  assert.equal(fileOrganizeTool.permission.requiresApproval, false);

  // Check skill_code_review
  const codeReviewTool = skillTools.find(t => t.name === 'skill_code_review');
  assert.ok(codeReviewTool);
  assert.equal(codeReviewTool.permission.level, 'trusted'); // max of observe, observe, trusted = trusted
  assert.equal(codeReviewTool.permission.requiresApproval, true); // memory_save requires approval

  // Test execution of dynamic skill tool
  executedCalls.length = 0; // Reset counter
  const mockCtx = { signal: { aborted: false } };
  const webResearchToolWithExec = skillTools.find(t => t.name === 'skill_web_research');
  const result = await webResearchToolWithExec.execute({ params: JSON.stringify({ topic: 'AI', maxResults: 3 }) }, mockCtx);
  assert.ok(result);
  assert.equal(executedCalls.length, 3);
  assert.equal(executedCalls[0].tool, 'web_search');
  assert.equal(executedCalls[1].tool, 'web_fetch');
  assert.equal(executedCalls[2].tool, 'memory_save');

  // 5. Permission computation tests
  console.log('Testing permission computation...');

  const toolPerms = {
    'observe_tool': { level: 'observe', requiresApproval: false, description: 'Observe' },
    'assist_tool': { level: 'assist', requiresApproval: false, description: 'Assist' },
    'trusted_tool': { level: 'trusted', requiresApproval: true, description: 'Trusted' },
    'sensitive_tool': { level: 'sensitive', requiresApproval: true, description: 'Sensitive' },
    'admin_tool': { level: 'administrative', requiresApproval: true, description: 'Admin' },
  };

  // Skill with no steps
  const noStepSkill = { id: 'empty', name: 'Empty', steps: [] };
  const noStepPerm = computeSkillPermission(noStepSkill, toolPerms);
  assert.equal(noStepPerm.level, 'observe');

  // Skill with observe steps
  const observeSkill = { id: 'obs', name: 'Observe', steps: [{ tool: 'observe_tool' }] };
  const obsPerm = computeSkillPermission(observeSkill, toolPerms);
  assert.equal(obsPerm.level, 'observe');

  // Skill with mixed steps - should get max
  const mixedSkill = { id: 'mixed', name: 'Mixed', steps: [{ tool: 'observe_tool' }, { tool: 'trusted_tool' }] };
  const mixedPerm = computeSkillPermission(mixedSkill, toolPerms);
  assert.equal(mixedPerm.level, 'trusted');
  assert.equal(mixedPerm.requiresApproval, true);

  // Skill with sensitive step
  const sensitiveSkill = { id: 'sens', name: 'Sensitive', steps: [{ tool: 'sensitive_tool' }] };
  const sensPerm = computeSkillPermission(sensitiveSkill, toolPerms);
  assert.equal(sensPerm.level, 'sensitive');
  assert.equal(sensPerm.requiresApproval, true);

  // Skill with admin step
  const adminSkill = { id: 'admin', name: 'Admin', steps: [{ tool: 'admin_tool' }] };
  const adminPerm = computeSkillPermission(adminSkill, toolPerms);
  assert.equal(adminPerm.level, 'administrative');
  assert.equal(adminPerm.requiresApproval, true);

  // getSkillPermission fallback
  const fallbackPerm = getSkillPermission({ permission: { level: 'assist', requiresApproval: false, description: 'Custom' } });
  assert.equal(fallbackPerm.level, 'assist');
  assert.equal(fallbackPerm.description, 'Custom');

  const defaultPerm = getSkillPermission({});
  assert.equal(defaultPerm.level, 'observe');
  assert.equal(defaultPerm.requiresApproval, false);

  // 6. Registry auto-seeds built-ins when empty
  console.log('Testing registry auto-seeds built-ins...');
  const autoDir = path.join(tmpBase, 'skills-auto');
  const autoReg = new SkillRegistry({ dir: autoDir });
  await autoReg.init();
  assert.equal(autoReg.list().length, 3); // Should have 3 built-in skills

  // But if skills already exist on disk, it shouldn't re-seed
  const diskDir = path.join(tmpBase, 'skills-disk');
  const diskReg = new SkillRegistry({ dir: diskDir });
  await diskReg.init();
  diskReg.register({ id: 'custom-skill', name: 'Custom', steps: [{ tool: 'memory_search', args: {} }] });
  await diskReg.saveToDisk('custom-skill');

  const diskReg2 = new SkillRegistry({ dir: diskDir });
  await diskReg2.init();
  // Should have the custom skill, not built-ins (because skills were loaded from disk)
  const skillsList = diskReg2.list();
  assert.ok(skillsList.some(s => s.id === 'custom-skill'));
  // Note: The current implementation seeds built-ins only when skills.size === 0 after discoverSkills
  // Since custom-skill was loaded from disk, skills.size > 0, so no seeding

  // 7. Recording engine integration with registry
  console.log('Testing recording engine integration...');
  const recReg = new SkillRegistry({ dir: path.join(tmpBase, 'skills-rec') });
  await recReg.init();
  const recEngine = new SkillRecordingEngine({ registry: recReg, maxSteps: 20 });
  recEngine.startRecording('Integration Test', 'Test recording integration', ['test integration']);
  recEngine.recordCall('memory_search', { query: 'test' }, { results: ['a'] });
  recEngine.recordCall('memory_save', { content: 'saved' }, { ok: true });
  const recDraft = recEngine.stopRecording();
  const recSkill = await recEngine.saveDraft(recDraft, 'integration-test');
  assert.equal(recSkill.id, 'integration-test');
  const loadedRec = recReg.get('integration-test');
  assert.ok(loadedRec);
  assert.equal(loadedRec.steps.length, 2);

  // 8. Verify skill_list, skill_run, skill_save still work
  console.log('Testing existing skill tools still work...');
  const regForTools = new SkillRegistry({ dir: path.join(tmpBase, 'skills-tools') });
  await regForTools.init();
  // Register a test skill
  regForTools.register({
    id: 'tool-test',
    name: 'Tool Test Skill',
    description: 'Test skill for tools',
    triggers: ['tool test'],
    steps: [{ id: 's1', tool: 'memory_search', args: { query: 'test' } }],
  });

  const listResult = regForTools.list();
  assert.ok(listResult.some(s => s.id === 'tool-test'));

  // Execute via executor
  const executor = new SkillExecutor({ registry: regForTools });
  const execResult = await executor.executeDeclarative('tool-test', {}, {
    runTool: async ({ tool, args }) => {
      if (tool === 'memory_search') return { results: ['found'] };
      return {};
    },
    signal: { aborted: false },
  });
  assert.equal(execResult.success, true);
  assert.equal(execResult.steps.length, 1);
  assert.equal(execResult.steps[0].status, 'completed');

  console.log('All tests passed!');
} catch (err) {
  console.error('Test failed:', err);
  process.exit(1);
} finally {
  // Cleanup
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}
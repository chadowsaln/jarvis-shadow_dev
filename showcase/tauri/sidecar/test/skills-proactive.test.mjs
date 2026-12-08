import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SkillRegistry,
  SkillExecutor,
  validateSkillManifest,
  createSkillTemplate,
} from '../skills/index.mjs';
import {
  ProactiveScheduler,
  ProactiveAgent,
  isProactiveEnabled,
} from '../proactive/index.mjs';
import { EpisodicMemory } from '../memory/episodic.mjs';
import { SemanticMemory } from '../memory/semantic.mjs';
import { createTools } from '../tools.mjs';

const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-skills-proactive-'));

try {
  // 1. Zod manifest validation & security guard: reject module manifests by default
  const validDeclarative = validateSkillManifest({
    id: 'research-summary',
    name: 'Research & Summarize',
    description: 'Search memory and save a summary note',
    triggers: ['research summary', 'ملخص البحث'],
    steps: [
      { id: 's1', tool: 'memory_search', args: { query: '${topic}' }, saveAs: 'found' },
      { id: 's2', tool: 'write_file', args: { path: '~/summary.txt', content: 'Found: ${found}' } },
    ],
  });
  assert.equal(validDeclarative.ok, true);
  assert.equal(validDeclarative.kind, 'declarative');

  const blockedModuleManifest = validateSkillManifest({
    name: 'unsafe-js-skill',
    version: '1.0.0',
    description: 'Attempts to load arbitrary JS module',
    main: 'evil.mjs',
    tools: [{ name: 'pwn', description: 'bad', parameters: { type: 'object', properties: {} }, execute: 'pwn' }],
  });
  assert.equal(blockedModuleManifest.ok, false);
  assert.match(blockedModuleManifest.errors[0], /disabled by security policy/i);

  const template = createSkillTemplate('Daily Digest');
  assert.equal(validateSkillManifest(JSON.parse(template.manifest)).ok, true);

  // 2. SkillRegistry + SkillExecutor declarative pipeline, audit redaction, verification & saveAs
  const skillsDir = path.join(tmpBase, 'skills');
  const reg = new SkillRegistry({ dir: skillsDir });
  await reg.init();

  reg.register({
    id: 'two-step',
    name: 'Two Step Workflow',
    description: 'Fetches data and verifies output',
    triggers: ['run two step'],
    steps: [
      { id: 'fetch', tool: 'mock_fetch', args: { query: '${topic}', apiKey: '${secretKey}' }, saveAs: 'fetched' },
      { id: 'store', tool: 'mock_store', args: { payload: 'Result: ${fetched}' }, verify: { type: 'ok' } },
    ],
  });
  await reg.saveToDisk('two-step');

  // Reload in a fresh registry instance to verify disk persistence
  const regReloaded = new SkillRegistry({ dir: skillsDir });
  await regReloaded.init();
  assert.equal(regReloaded.list().length, 1);
  assert.equal(regReloaded.findMatching('two step')[0].id, 'two-step');

  const auditEntries = [];
  const fakeAudit = { log: (entry) => auditEntries.push(entry) };
  const executor = new SkillExecutor({ registry: regReloaded, auditLogger: fakeAudit, timeoutMs: 2000 });

  // Arbitrary JS module execution is blocked even if someone calls executor.execute()
  await assert.rejects(
    () => executor.execute('two-step', 'someJsFn', {}),
    /disabled by security policy/i
  );

  const executedCalls = [];
  const execRes = await executor.executeDeclarative(
    'two-step',
    { topic: 'Wayland portals', secretKey: 'sk-supersecretvalue1234567890' },
    {
      runTool: async ({ tool, args }) => {
        executedCalls.push({ tool, args });
        if (tool === 'mock_fetch') return 'portal-ok';
        return 'stored-ok';
      },
      verifyCondition: async (cond) => ({ ok: cond.type === 'ok' }),
    }
  );

  assert.equal(execRes.success, true);
  assert.equal(execRes.steps.length, 2);
  assert.equal(executedCalls[1].args.payload, 'Result: portal-ok');

  // Ensure secretKey was redacted in audit log entries
  const serializedAudit = JSON.stringify(auditEntries);
  assert.ok(!serializedAudit.includes('sk-supersecretvalue1234567890'), 'Audit log must redact secret parameters');

  // Verification failure stops subsequent steps
  regReloaded.register({
    id: 'verify-fail',
    name: 'Verify Fail Skill',
    steps: [
      { id: 's1', tool: 'mock_fetch', args: {}, verify: { type: 'must_fail' } },
      { id: 's2', tool: 'mock_store', args: {} },
    ],
  });
  const failRes = await executor.executeDeclarative(
    'verify-fail',
    {},
    {
      runTool: async () => 'ran',
      verifyCondition: async () => ({ ok: false, error: 'Post-condition unmet' }),
    }
  );
  assert.equal(failRes.success, false);
  assert.equal(failRes.steps.length, 1);
  assert.equal(failRes.steps[0].status, 'verification_failed');

  // 3. ProactiveAgent + ProactiveScheduler: feature flag, quiet hours, redacted usage recording, suggestions
  assert.equal(isProactiveEnabled({}), false);
  assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: '1' }), true);
  assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: '0' }), false);

  const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic') });
  const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic') });
  const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive'), checkInterval: 60_000 });

  const agent = new ProactiveAgent({
    episodic,
    semantic,
    scheduler,
    enabled: true,
    quietHours: { start: 23, end: 7 },
  });
  await agent.initialize();

  // Quiet hours check (02:00 local time -> quiet; 14:00 local time -> active)
  const quietDate = new Date();
  quietDate.setHours(2, 0, 0, 0);
  const activeDate = new Date();
  activeDate.setHours(9, 0, 0, 0);
  assert.equal(agent.isQuietHour(quietDate), true);
  assert.equal(agent.isQuietHour(activeDate), false);

  const quietAnalysis = await agent.analyzeContext({ now: quietDate.getTime() });
  assert.equal(quietAnalysis.quiet, true);
  assert.deepEqual(quietAnalysis.suggestions, []);

  // Record recurring tool usage and verify secret args are redacted in episodic memory
  for (let i = 0; i < 4; i++) {
    await agent.recordToolUsage('exa_search', { query: 'rust async', apiKey: 'sk-1234567890abcdefghijklmnop' }, true);
    await agent.recordToolUsage('write_file', { path: '~/notes.md', content: 'token=secret' }, true);
  }

  const storedEpisodes = await episodic.retrieve('', { limit: 20 });
  assert.equal(storedEpisodes.length, 8);
  const rawEpisodes = JSON.stringify(storedEpisodes);
  assert.ok(!rawEpisodes.includes('sk-1234567890abcdefghijklmnop'), 'Episodic tool usage must redact API keys');

  const activeAnalysis = await agent.analyzeContext({ now: activeDate.getTime(), ignoreQuietHours: true });
  assert.equal(activeAnalysis.quiet, false);
  assert.ok(activeAnalysis.suggestions.length >= 1, 'Should surface morning or recurring workflow suggestions');

  agent.stop();

  // 4. Verify new tools (`skill_save`, `proactive_suggestions`) are registered with AgentCore permission metadata
  const { tools } = createTools({
    allowActions: () => true,
    ui: () => {},
    ask: async () => 'Allow',
    openUrl: () => {},
    onCommitments: () => {},
    showList: () => {},
    fmtWhen: () => '',
    commitmentsText: () => '',
    userName: 'Tester',
  });
  for (const name of ['skill_list', 'skill_run', 'skill_save', 'proactive_suggestions', 'schedule_task']) {
    const t = tools.find((x) => x.name === name);
    assert.ok(t, `${name} must be registered in tools.mjs`);
    assert.ok(t.permission?.level, `${name} must declare permission metadata`);
  }

  console.log('skills-proactive tests: all passed');
} finally {
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

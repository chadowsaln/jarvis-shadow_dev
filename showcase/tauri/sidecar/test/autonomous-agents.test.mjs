// Autonomous agents (Desired Tech #5): honest refusals, mock camelRun cycle, isolated local folder, permission
// allowlist, cancel and the timeout ceiling, plus the three tools the model can call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AutonomousAgentManager, canUseTool, toolsForLevel, getAutonomousAgentManager } from '../autonomous-agents.mjs';
import { createTools } from '../tools.mjs';

const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'jarvis-autonomous-'));
const mk = (opts = {}) => new AutonomousAgentManager({ rootDir: path.join(tmpBase, 'agents'), ...opts });

// Only one report per task, however it ends.
function recorder() {
  const reports = [];
  return { reports, onComplete: (r) => { reports.push(r); }, wait: (ms = 2000) => new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (reports.length) return resolve(reports[0]);
      if (Date.now() - started > ms) return reject(new Error('agent never reported'));
      setTimeout(tick, 5);
    };
    tick();
  }) };
}

// A camelRun client that answers from memory: environment → agent → session, then one turn of events.
function mockCamelClient({ reply = 'Finished: wrote report.md.', onSend = null, events = null } = {}) {
  const calls = { environments: 0, agents: 0, sessions: 0, streams: 0, sends: [] };
  const client = {
    beta: {
      environments: { create: async () => { calls.environments++; return { id: 'env_test' }; } },
      agents: { create: async () => { calls.agents++; return { id: 'agent_test' }; } },
      sessions: {
        create: async () => { calls.sessions++; return { id: 'session_test' }; },
        events: {
          stream: async () => {
            calls.streams++;
            async function* fake() {
              for (const event of events ?? [
                { id: 'ev1', type: 'agent.message', content: [{ type: 'text', text: reply }] },
                { id: 'ev2', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
              ]) yield event;
            }
            return fake();
          },
          send: async (sessionId, body) => { calls.sends.push({ sessionId, body }); if (onSend) await onSend(sessionId, body); },
        },
      },
    },
  };
  return { client, calls };
}

const hadKey = process.env.CAMELRUN_API_KEY;
delete process.env.CAMELRUN_API_KEY;
const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = (...args) => { fetchCalls++; throw new Error('network is not allowed in this test'); };

try {
  // ---- 1. No CAMELRUN_API_KEY: a refusal with zero network requests ----
  {
    const manager = mk();
    const missing = await manager.start({ task: 'research something', provider: 'camelrun' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'camelrun_api_key_missing');
    assert.equal(fetchCalls, 0, 'no request leaves the machine');
    assert.equal(manager.list().length, 0, 'nothing was registered');

    const auto = await manager.start({ task: 'research something', provider: 'auto' });
    assert.equal(auto.error, 'autonomous_agent_unconfigured', 'auto with no key and no runner refuses cleanly');

    const local = await manager.start({ task: 'research something', provider: 'local' });
    assert.equal(local.error, 'autonomous_agent_unconfigured');

    const empty = await manager.start({ task: '   ' });
    assert.equal(empty.error, 'task_required');
    const badLevel = await manager.start({ task: 'x', provider: 'camelrun', permissionLevel: 'root' });
    assert.equal(badLevel.error, 'invalid_permission_level');
  }
  console.log('autonomous-agents: missing key fails honestly with zero requests: passed');

  // ---- 2. Mock camelRun client: start → status → one structured onComplete ----
  {
    const { client, calls } = mockCamelClient({ reply: 'Made the deck.\n/tmp/deck/index.html' });
    const rec = recorder();
    const manager = mk({ camelClient: client, localRunner: null });
    const started = await manager.start({ task: 'Build a small slide deck', provider: 'camelrun', onComplete: rec.onComplete, permissionLevel: 'trusted' });
    assert.equal(started.ok, true);
    assert.equal(started.provider, 'camelrun');
    assert.equal(started.status, 'running');
    assert.match(started.id, /^ag/);
    assert.ok(fs.existsSync(started.workdir), 'the isolated folder exists');

    const report = await rec.wait();
    assert.equal(report.id, started.id);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'completed');
    assert.equal(report.summary, 'Made the deck.\n/tmp/deck/index.html');
    assert.equal(report.provider, 'camelrun');
    assert.equal(report.workdir, started.workdir);
    assert.ok(report.filesCreated.length === 0, 'camelRun reports files in its summary');
    assert.equal(typeof report.startedAt, 'number');
    assert.ok(report.finishedAt >= report.startedAt);
    assert.equal(report.error, null);

    const live = manager.status(started.id);
    assert.equal(live.ok, true);
    assert.equal(live.status, 'completed');
    assert.equal(live.summary, report.summary);
    assert.ok(live.elapsedMs >= 0);
    assert.equal(live.sessionId, 'session_test');
    assert.deepEqual(calls.sends.map((s) => s.sessionId), ['session_test']);
    assert.match(calls.sends[0].body.events[0].content[0].text, /folder \(the only place you may create or change files\)/);

    // The report is delivered once, and cancelling a finished task never delivers another.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rec.reports.length, 1, 'onComplete fires once');
    const late = manager.cancel(started.id);
    assert.equal(late.cancelled, false);
    assert.equal(late.status, 'completed');
    assert.equal(rec.reports.length, 1, 'no second report');

    const all = manager.status();
    assert.equal(all.ok, true);
    assert.equal(all.agents.length, 1);
    assert.equal(manager.list()[0].id, started.id);
  }
  console.log('autonomous-agents: mock camelRun start → status → single onComplete: passed');

  // ---- 3. Local isolated workdir, traversal refusal, permission allowlist ----
  {
    const seen = [];
    const manager = mk({
      localRunner: async (job) => {
        seen.push(job);
        let refused = null;
        try { await job.runTool('run_command', { command: 'ls' }); } catch (error) { refused = error.message; }
        return { summary: `worked in ${path.basename(job.workdir)}`, filesCreated: [path.join(job.workdir, 'out.txt')], refused };
      },
    });

    const rec = recorder();
    const started = await manager.start({
      task: 'Write a file', provider: 'local', permissionLevel: 'trusted',
      allowedTools: ['write_file', 'run_command'], onComplete: rec.onComplete,
    });
    assert.equal(started.ok, true);
    assert.deepEqual(started.allowedTools, ['write_file'], 'a trusted task cannot be given run_command');
    assert.deepEqual(started.droppedTools, ['run_command']);
    assert.ok(started.workdir.startsWith(path.join(tmpBase, 'agents')), 'its own folder under the agent root');
    await rec.wait();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].permissionLevel, 'trusted');
    assert.deepEqual(seen[0].allowedTools, ['write_file']);
    assert.equal(seen[0].canUseTool('run_command'), false);
    assert.equal(seen[0].canUseTool('write_file'), true);

    const status = manager.status(started.id);
    assert.equal(status.status, 'completed');
    assert.deepEqual(status.filesCreated, [path.join(started.workdir, 'out.txt')]);
    assert.equal(status.summary, 'worked in ' + path.basename(started.workdir));

    // The runner's runTool refuses anything outside the level, even when the allowlist names it.
    const observeRec = recorder();
    const observe = await manager.start({ task: 'Look only', provider: 'local', permissionLevel: 'observe', allowedTools: ['run_command'], onComplete: observeRec.onComplete });
    assert.deepEqual(observe.allowedTools, [...toolsForLevel('observe')], 'asking for a sensitive tool at observe gives the observe set');
    assert.deepEqual(observe.droppedTools, ['run_command']);
    assert.equal(canUseTool('observe', 'run_command'), false);
    assert.equal(canUseTool('sensitive', 'run_command'), true);
    assert.equal(canUseTool('assist', 'write_file'), false);
    assert.equal(canUseTool('trusted', 'write_file'), true);

    // Path rules: no traversal, no system folders, nothing outside the workspace.
    const traversal = await manager.start({ task: 'x', provider: 'local', workdir: '../../etc' });
    assert.equal(traversal.error, 'workdir_traversal');
    const system = await manager.start({ task: 'x', provider: 'local', workdir: '/etc' });
    assert.equal(system.error, 'workdir_not_allowed');
    const outside = await manager.start({ task: 'x', provider: 'local', workdir: path.join(os.tmpdir(), `jarvis-escape-${Date.now()}`) });
    assert.equal(outside.error, 'workdir_outside_allowed_roots');

    // A folder inside an allowed root is accepted (and created).
    const inside = path.join(tmpBase, 'agents', 'given');
    const given = await manager.start({ task: 'Use this folder', provider: 'local', workdir: inside, onComplete: () => {} });
    assert.equal(given.ok, true);
    assert.equal(given.workdir, inside);
    assert.ok(fs.existsSync(inside));

    // A failing local runner is reported as failed, not completed.
    const failing = mk({ localRunner: async () => ({ ok: false, error: 'nothing_to_do' }) });
    const failRec = recorder();
    await failing.start({ task: 'impossible', provider: 'local', onComplete: failRec.onComplete });
    const failed = await failRec.wait();
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'nothing_to_do');
    await observeRec.wait();
  }
  console.log('autonomous-agents: isolated folders, traversal refusal, tool allowlist: passed');

  // ---- 4. Immediate cancel stops a running task and reports once ----
  {
    let sawSignal = null;
    const manager = mk({
      localRunner: ({ signal }) => new Promise((_, reject) => {
        sawSignal = signal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    const rec = recorder();
    const started = await manager.start({ task: 'Long job', provider: 'local', timeoutMs: 60_000, onComplete: rec.onComplete });
    assert.equal(started.ok, true);
    assert.equal(manager.status(started.id).status, 'running');

    const cancelled = manager.cancel(started.id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(sawSignal.aborted, true, 'the AbortSignal is aborted immediately');
    const report = await rec.wait();
    assert.equal(report.status, 'cancelled');
    assert.equal(report.error, 'cancelled');
    assert.equal(report.ok, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rec.reports.length, 1, 'cancellation is delivered once');
    assert.equal(manager.status(started.id).status, 'cancelled');
    assert.equal(manager.cancel('ag_unknown').error, 'unknown_agent');
  }
  console.log('autonomous-agents: immediate cancel: passed');

  // ---- 5. Timeout ceiling auto-cancels and reports timed_out ----
  {
    const manager = mk({ localRunner: () => new Promise(() => {}) });
    const rec = recorder();
    const started = await manager.start({ task: 'Hangs forever', provider: 'local', timeoutMs: 25, onComplete: rec.onComplete });
    assert.equal(started.timeoutMs, 25);
    const report = await rec.wait(3000);
    assert.equal(report.status, 'timed_out');
    assert.equal(report.ok, false);
    assert.match(report.error, /timeout after 25ms/);
    assert.equal(manager.status(started.id).timedOut, true);
    assert.equal(manager.status(started.id).status, 'timed_out');
  }
  console.log('autonomous-agents: timeout ceiling: passed');

  // ---- 6. Tools: registration, permission metadata, and execution through the manager ----
  {
    const noop = async () => {};
    const makeTools = (allowActions) => createTools({ allowActions, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
    const { tools } = makeTools(() => true);
    // Starting work that writes files follows the same "Allow File Edits & Commands" switch as doing it here.
    const offTools = makeTools(() => false).tools.find((t) => t.name === 'agent_start');
    await assert.rejects(() => offTools.execute({ task: 'x', provider: 'local' }, { agentManager: mk() }), /File edits and commands are switched off/);
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['agent_start', 'agent_status', 'agent_cancel']) assert.ok(byName.has(name), `${name} is registered`);

    assert.equal(byName.get('agent_start').permission.level, 'sensitive');
    assert.equal(byName.get('agent_start').permission.requiresApproval, true);
    assert.equal(byName.get('agent_start').permission.description, 'Start a background autonomous agent task in an isolated folder');
    assert.equal(byName.get('agent_status').permission.level, 'observe');
    assert.equal(byName.get('agent_status').permission.requiresApproval, false);
    assert.equal(byName.get('agent_status').permission.description, 'Check status and progress of background autonomous agent tasks');
    assert.equal(byName.get('agent_cancel').permission.level, 'trusted');
    assert.equal(byName.get('agent_cancel').permission.requiresApproval, false);
    assert.equal(byName.get('agent_cancel').permission.description, 'Cancel a running background autonomous agent task');

    // The same manager instance can be handed to the tool, so a test never touches the global one.
    assert.ok(getAutonomousAgentManager() instanceof AutonomousAgentManager, 'the default manager is a singleton');
    const manager = mk({ localRunner: async ({ workdir }) => ({ summary: 'tool-ok', filesCreated: [path.join(workdir, 'a.txt')] }) });
    const startedText = await byName.get('agent_start').execute({ task: 'Do a thing', provider: 'local' }, { agentManager: manager });
    assert.match(startedText, /Agent ag\w+ started in .*\(local, observe level, 120s limit\)/);
    const id = startedText.match(/Agent (ag\w+)/)[1];
    await new Promise((r) => setTimeout(r, 20));
    const statusText = await byName.get('agent_status').execute({ id }, { agentManager: manager });
    assert.match(statusText, /completed — Do a thing/);
    assert.match(statusText, /summary: tool-ok/);
    const listText = await byName.get('agent_status').execute({}, { agentManager: manager });
    assert.match(listText, /\[ag\w+\] completed/);
    const missingText = await byName.get('agent_status').execute({ id: 'nope' }, { agentManager: manager });
    assert.match(missingText, /No autonomous agent with id nope/);

    const refusedText = await byName.get('agent_start').execute({ task: 'x', provider: 'camelrun' }, { agentManager: mk() });
    assert.match(refusedText, /Could not start the agent: no camelRun API key is configured \(CAMELRUN_API_KEY\)/);
    const missingCancel = await byName.get('agent_cancel').execute({ id: 'nope' }, { agentManager: manager });
    assert.match(missingCancel, /No autonomous agent with id nope/);

    const running = mk({ localRunner: ({ signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })) });
    const startText = await byName.get('agent_start').execute({ task: 'cancel me', provider: 'local' }, { agentManager: running });
    const runningId = startText.match(/Agent (ag\w+)/)[1];
    const cancelText = await byName.get('agent_cancel').execute({ id: runningId }, { agentManager: running });
    assert.match(cancelText, new RegExp(`Cancelled autonomous agent ${runningId}`));
  }
  console.log('autonomous-agents: tool registration & permission metadata: passed');

  console.log('autonomous-agents tests: all passed');
} finally {
  globalThis.fetch = realFetch;
  if (hadKey === undefined) delete process.env.CAMELRUN_API_KEY; else process.env.CAMELRUN_API_KEY = hadKey;
  await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

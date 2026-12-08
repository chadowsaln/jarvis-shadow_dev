// Unit tests for Async NON_BLOCKING AgentCore Tool Bridge (Phase 4).
import assert from 'node:assert/strict';
import { toGeminiLiveDeclarations, createLiveToolBridge } from '../live/tool-bridge.mjs';
import { createExecutor } from '../agentcore/executor.mjs';
import { createPlan } from '../agentcore/planner.mjs';

const sampleTools = [
  {
    name: 'read_file',
    description: 'Read a file from disk',
    parameters: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'File path', default: 'README.md' },
        lines: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['path'],
    },
  },
  {
    name: 'linux_click',
    description: 'Click on screen',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] },
  },
  {
    name: 'dangerous_shell',
    description: 'Not in allowlist',
    parameters: { type: 'object', properties: {} },
  },
];

// 1. Schema conversion: NON_BLOCKING, uppercase types, stripped unsupported keywords, allowDesktopControl gating
{
  const defaultDecls = toGeminiLiveDeclarations(sampleTools, false);
  assert.deepEqual(defaultDecls.map((d) => d.name), ['read_file']);
  const rf = defaultDecls[0];
  assert.equal(rf.behavior, 'NON_BLOCKING');
  assert.equal(rf.parameters.type, 'OBJECT');
  assert.equal(rf.parameters.properties.path.type, 'STRING');
  assert.equal(rf.parameters.properties.lines.type, 'INTEGER');
  assert.equal(rf.parameters.properties.tags.type, 'ARRAY');
  assert.equal(rf.parameters.properties.tags.items.type, 'STRING');
  assert.equal('$schema' in rf.parameters, false);
  assert.equal('additionalProperties' in rf.parameters, false);
  assert.equal('default' in rf.parameters.properties.path, false);

  const desktopDecls = toGeminiLiveDeclarations(sampleTools, true);
  assert.deepEqual(desktopDecls.map((d) => d.name), ['read_file', 'linux_click']);
  assert.equal(desktopDecls[1].behavior, 'NON_BLOCKING');
  assert.equal(desktopDecls[1].parameters.properties.x.type, 'NUMBER');

  // Regression: real GUI interaction & app discovery tools must be exposed when allowDesktopControl is true
  const realTools = [
    { name: 'list_apps', description: 'List apps', parameters: { type: 'object', properties: {} } },
    { name: 'find_app', description: 'Find app', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'window_list', description: 'List windows', parameters: { type: 'object', properties: {} } },
    { name: 'desktop_click', description: 'Click', parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } } } },
    { name: 'desktop_type', description: 'Type', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'desktop_key', description: 'Key', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
    { name: 'linux_click_element', description: 'Click element', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'linux_type_text', description: 'Type text', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'linux_move_mouse', description: 'Move mouse', parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } } } },
    { name: 'run_command', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  ];
  assert.deepEqual(
    toGeminiLiveDeclarations(realTools, false).map((d) => d.name),
    ['list_apps', 'find_app', 'window_list'],
    'read-only app/window discovery is always safe; desktop input stays gated off',
  );
  assert.deepEqual(
    toGeminiLiveDeclarations(realTools, true).map((d) => d.name),
    realTools.map((t) => t.name),
    'desktop interaction tools are exposed when allowDesktopControl is true',
  );
}

// 2. AgentCore routing, truncation, unlisted tool rejection, approval denial, and cancellation
{
  const sentResponses = [];
  const toolEvents = [];
  const coreExecs = [];
  let cancelResolve;

  const liveSession = {
    onToolCall: null,
    onToolCancel: null,
    sendToolResponse: (resps) => sentResponses.push(...resps),
  };

  const agentCore = {
    async execute(name, args, { signal }) {
      coreExecs.push({ name, args });
      if (name === 'read_file' && args?.path === 'huge.txt') {
        return { ok: true, result: 'A'.repeat(200) };
      }
      if (name === 'write_file') {
        return { ok: false, denied: true };
      }
      if (name === 'web_fetch') {
        return new Promise((resolve) => {
          cancelResolve = () => resolve({ ok: true, result: 'late result' });
          signal.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }), { once: true });
        });
      }
      return { ok: true, result: 'ok' };
    },
  };

  const bridge = createLiveToolBridge({
    agentCore,
    tools: sampleTools,
    liveSession,
    allowDesktopControl: false,
    maxResultChars: 50,
    onToolEvent: (ev) => toolEvents.push(ev),
  });

  // Unlisted tool rejected without invoking agentCore
  liveSession.onToolCall([{ id: 'c-bad', name: 'linux_click', args: { x: 1, y: 2 } }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coreExecs.length, 0, 'disallowed tool must not invoke agentCore');
  assert.equal(sentResponses.at(-1).id, 'c-bad');
  assert.equal(sentResponses.at(-1).response.ok, false);

  // Allowed tool routes through agentCore and truncates oversized output
  liveSession.onToolCall([{ id: 'c-read', name: 'read_file', args: { path: 'huge.txt' } }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coreExecs.length, 1);
  assert.equal(sentResponses.at(-1).id, 'c-read');
  assert.equal(sentResponses.at(-1).response.ok, true);
  assert.equal(sentResponses.at(-1).response.result.length, 51, 'truncated to maxResultChars + ellipsis');
  assert.ok(sentResponses.at(-1).response.result.endsWith('…'));

  // Approval denial returns clean { ok: false, denied: true }
  liveSession.onToolCall([{ id: 'c-deny', name: 'write_file', args: { path: 'x.txt' } }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentResponses.at(-1).id, 'c-deny');
  assert.equal(sentResponses.at(-1).response.ok, false);
  assert.equal(sentResponses.at(-1).response.denied, true);

  // toolCallCancellation aborts AbortController and suppresses late toolResponse
  const countBeforeCancel = sentResponses.length;
  liveSession.onToolCall([{ id: 'c-slow', name: 'web_fetch', args: { url: 'https://example.com' } }]);
  assert.equal(bridge.inFlight.has('c-slow'), true);
  const ctrl = bridge.inFlight.get('c-slow');
  liveSession.onToolCancel(['c-slow']);
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(bridge.inFlight.has('c-slow'), false);
  cancelResolve?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sentResponses.length, countBeforeCancel, 'cancelled tool must not send late toolResponse');
  assert.ok(toolEvents.some((e) => e.id === 'c-slow' && e.status === 'cancelled'));

  // dispose() aborts remaining in-flight controllers
  liveSession.onToolCall([{ id: 'c-slow2', name: 'web_fetch', args: { url: 'https://example.com' } }]);
  const ctrl2 = bridge.inFlight.get('c-slow2');
  bridge.dispose();
  assert.equal(ctrl2.signal.aborted, true);
  assert.equal(bridge.inFlight.size, 0);
}

// 3. Real AgentCore wrapper: a tool cancellation must abort the tool's own signal, not just the
//    bridge's controller (the executor used to make its own AbortController and ignore ctx.signal).
{
  const sentResponses = [];
  const liveSession = { onToolCall: null, onToolCancel: null, sendToolResponse: (r) => sentResponses.push(...r) };
  let runSignal = null;
  let toolFinished = false;

  const executor = createExecutor({
    runTool: async ({ signal }) => {
      runSignal = signal;
      return new Promise((resolve) => {
        if (signal.aborted) { toolFinished = true; return resolve({ aborted: true }); }
        signal.addEventListener('abort', () => { toolFinished = true; resolve({ aborted: true }); }, { once: true });
        setTimeout(() => { toolFinished = true; resolve({ late: true }); }, 5000);
      });
    },
  });
  const router = { route: (toolName) => ({ allowed: true, tool: { name: toolName }, requiresApproval: false }) };
  const agentCore = {
    async execute(name, args, { signal } = {}) {
      const plan = createPlan({ goal: 'live tool', steps: [{ id: 's1', title: name, tool: name, args }] });
      return executor.executeStep(plan, plan.steps[0], { router, signal });
    },
  };

  const bridge = createLiveToolBridge({
    agentCore,
    tools: [{ name: 'web_fetch', description: 'fetch', parameters: { type: 'object', properties: {} } }],
    liveSession,
  });
  liveSession.onToolCall([{ id: 'c-real', name: 'web_fetch', args: { url: 'https://example.com' } }]);
  for (let i = 0; i < 100 && !runSignal; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(runSignal, 'the tool really started through the executor');
  assert.equal(runSignal.aborted, false);

  liveSession.onToolCancel(['c-real']);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runSignal.aborted, true, 'ctx.signal must reach the in-flight tool');
  assert.equal(toolFinished, true, 'the tool was released instead of running to completion');
  assert.equal(sentResponses.length, 0, 'a cancelled tool sends no response');
}

console.log('live-tool-bridge tests: all passed');

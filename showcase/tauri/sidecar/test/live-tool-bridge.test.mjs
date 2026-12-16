// Unit tests for Async NON_BLOCKING AgentCore Tool Bridge (Phase 4).
import assert from 'node:assert/strict';
import { toGeminiLiveDeclarations, toGeminiLiveDeclarationsAsync, createLiveToolBridge, LIVE_DRAW_DESCRIPTION } from '../live/tool-bridge.mjs';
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

// 1. Schema conversion: NON_BLOCKING, uppercase types, stripped unsupported keywords, every tool exposed
{
  const defaultDecls = toGeminiLiveDeclarations(sampleTools, false);
  assert.deepEqual(defaultDecls.map((d) => d.name), ['read_file', 'linux_click', 'dangerous_shell'], 'every tool is exposed in a live call, with no allowlist');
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
  assert.deepEqual(desktopDecls.map((d) => d.name), ['read_file', 'linux_click', 'dangerous_shell']);
  assert.equal(desktopDecls[1].behavior, 'NON_BLOCKING');
  assert.equal(desktopDecls[1].parameters.properties.x.type, 'NUMBER');

  // Regression: real GUI interaction, app discovery and shell tools are all exposed in a live call
  const realTools = [
    { name: 'list_apps', description: 'List apps', parameters: { type: 'object', properties: {} } },
    { name: 'find_app', description: 'Find app', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'window_list', description: 'List windows', parameters: { type: 'object', properties: {} } },
    { name: 'desktop_click', description: 'Click', parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } } } },
    { name: 'desktop_action_batch', description: 'Batch', parameters: { type: 'object', properties: {} } },
    { name: 'desktop_type', description: 'Type', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'desktop_key', description: 'Key', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
    { name: 'linux_click_element', description: 'Click element', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'linux_type_text', description: 'Type text', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'linux_move_mouse', description: 'Move mouse', parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } } } },
    { name: 'run_command', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  ];
  assert.deepEqual(
    toGeminiLiveDeclarations(realTools, false).map((d) => d.name),
    realTools.map((t) => t.name),
    'desktop interaction and shell tools are exposed in a live call regardless of flags',
  );
  assert.deepEqual(
    toGeminiLiveDeclarations(realTools, true).map((d) => d.name),
    realTools.map((t) => t.name),
    'desktop interaction tools are exposed when allowDesktopControl is true',
  );

  // Regression: drawing must be available inside a live call (maps/diagrams/cards), not only
  // turn-based chat. The declaration is intentionally bounded in size.
  const drawTools = [
    { name: 'draw', description: 'x'.repeat(5000), parameters: { type: 'object', properties: { beats: { type: 'array', description: 'y'.repeat(500), items: { type: 'object', properties: {} } } } } },
    { name: 'see_photo', description: 'See a photo', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  ];
  const drawDecls = toGeminiLiveDeclarations(drawTools, false);
  assert.deepEqual(drawDecls.map((d) => d.name), ['draw', 'see_photo']);
  // Regression: clipping the real description at 600 characters cut it before canvas/shapes were ever mentioned,
  // so a live call could not make shapes and behaved as if drawing were impossible.
  assert.equal(drawDecls[0].description, LIVE_DRAW_DESCRIPTION, 'draw arrives with its own complete live description');
  assert.ok(!drawDecls[0].description.includes('…'), 'the live draw description is not cut');
  assert.ok(drawDecls[0].description.includes('canvas') && drawDecls[0].description.includes('area|line|dot|text'), 'a live call is told it can make shapes on a canvas');
  assert.ok(drawDecls[0].description.includes('Never tell the user a drawing is not possible'), 'a live call never refuses a drawing');
  assert.ok(drawDecls[0].parameters.properties.beats.description.length <= 121, 'property descriptions are bounded');
  // Regression: the real draw tool's parameters are a Zod schema, not JSON Schema. Passing one raw to the Live API
  // gives the model no beats/marks fields at all, so canvas and model calls are never made in a live call.
  const { tools: realDrawTools } = await import('../tools.mjs').then(async (m) => {
    const noop = async () => {};
    return m.createTools({ allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'T' });
  });
  const realDraw = realDrawTools.find((t) => t.name === 'draw');
  assert.ok(realDraw, 'the real draw tool exists');
  // Raw (Zod) path really is empty, which is the bug this guards against.
  const rawDecl = toGeminiLiveDeclarations([realDraw], false)[0];
  assert.equal(Object.keys(rawDecl.parameters.properties || {}).length, 0, 'a raw Zod schema carries no JSON properties');
  const liveDrawDecls = await toGeminiLiveDeclarationsAsync([realDraw], false);
  assert.equal(liveDrawDecls.length, 1);
  assert.deepEqual(Object.keys(liveDrawDecls[0].parameters.properties).sort(), ['beats', 'edit', 'target'], 'the live draw schema lists its real fields');
  assert.ok(JSON.stringify(liveDrawDecls[0].parameters).includes('"canvas"'), 'the kind enum reaches the live model');
  assert.ok(JSON.stringify(liveDrawDecls[0].parameters).includes('"shapes"'), 'canvas shapes reach the live model');

  // Its own windows open during a call too (its screen only, nothing acted on for the user).
  const ownWindows = [
    { name: 'show_list', description: 'Show the list', parameters: { type: 'object', properties: {} } },
    { name: 'list_commitments', description: 'Read commitments', parameters: { type: 'object', properties: {} } },
    { name: 'plan_steps', description: 'Show the steps', parameters: { type: 'object', properties: {} } },
    { name: 'set_appearance', description: 'Change the look', parameters: { type: 'object', properties: {} } },
    { name: 'security_harden_plan', description: 'Plan hardening', parameters: { type: 'object', properties: {} } },
  ];
  assert.deepEqual(
    toGeminiLiveDeclarations(ownWindows, false).map((d) => d.name),
    ['show_list', 'list_commitments', 'plan_steps', 'set_appearance', 'security_harden_plan'],
    'its own windows and the read-only hardening plan are available without the desktop-control flag',
  );
  // They were let into the call because they are safe on their own: no approval, its own screen only.
  const { createTools } = await import('../tools.mjs');
  const noop = async () => {};
  const { tools: uiTools } = createTools({ allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
  for (const name of ['show_list', 'list_commitments', 'plan_steps', 'set_appearance', 'security_harden_plan']) {
    const t = uiTools.find((x) => x.name === name);
    assert.ok(t, `${name} is a real tool`);
    assert.equal(t.permission.requiresApproval, false, `${name} never asks for approval`);
    assert.ok(['observe', 'assist'].includes(t.permission.level), `${name} changes nothing of the user's (${t.permission.level})`);
  }

  // Gmail tools are all callable in a live call: read, draft, send and modify
  const gmailLiveTools = [
    { name: 'gmail_status', description: 'Status', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_list', description: 'List', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_search', description: 'Search', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_read', description: 'Read', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_labels', description: 'Labels', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_connect', description: 'Connect', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_draft', description: 'Draft', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_send', description: 'Send', parameters: { type: 'object', properties: {} } },
    { name: 'gmail_modify', description: 'Modify', parameters: { type: 'object', properties: {} } },
  ];
  assert.deepEqual(
    toGeminiLiveDeclarations(gmailLiveTools, false).map((d) => d.name),
    gmailLiveTools.map((t) => t.name),
    'the live call exposes all Gmail tools including draft, send and modify',
  );
  assert.deepEqual(
    toGeminiLiveDeclarations(gmailLiveTools, true).map((d) => d.name),
    gmailLiveTools.map((t) => t.name),
    'desktop/actions live allowlist also exposes gmail_draft, gmail_send, and gmail_modify',
  );

  // The real tool set: every app tool reaches the live model, including browser, shell, files, security and TikTok.
  const allLive = toGeminiLiveDeclarations(uiTools, false).map((d) => d.name);
  assert.ok(allLive.length >= 100, `all app tools are exposed to Live (${allLive.length})`);
  for (const name of ['run_command', 'write_file', 'delete_file', 'browser_interact', 'linux_click_element', 'run_diagnostic', 'web_search', 'tiktok_connect', 'memory_save', 'skill_run', 'workspace_map']) {
    assert.ok(allLive.includes(name), `${name} must reach the live model`);
  }
}

// 2. AgentCore routing, truncation, unknown tool rejection, approval denial, and cancellation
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
    async execute(name, args, { signal, toolCallId }) {
      coreExecs.push({ name, args, toolCallId });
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
    tools: [
      ...sampleTools,
      { name: 'write_file', description: 'Write a file', parameters: { type: 'object', properties: {} } },
      { name: 'web_fetch', description: 'Fetch a page', parameters: { type: 'object', properties: {} } },
    ],
    liveSession,
    allowDesktopControl: false,
    maxResultChars: 50,
    onToolEvent: (ev) => toolEvents.push(ev),
  });

  // Desktop tools run in the call even when the desktop flag is off: the live model has every tool.
  liveSession.onToolCall([{ id: 'c-desktop', name: 'linux_click', args: { x: 1, y: 2 } }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coreExecs.length, 1, 'desktop tool must invoke agentCore in a live call');
  assert.equal(coreExecs[0].name, 'linux_click');
  assert.equal(sentResponses.at(-1).id, 'c-desktop');
  assert.equal(sentResponses.at(-1).response.ok, true);

  // A tool name the app does not have is refused without invoking agentCore
  liveSession.onToolCall([{ id: 'c-bad', name: 'definitely_not_a_tool', args: {} }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coreExecs.length, 1, 'unknown tool must not invoke agentCore');
  assert.equal(sentResponses.at(-1).id, 'c-bad');
  assert.equal(sentResponses.at(-1).response.ok, false);

  // Tool routes through agentCore and truncates oversized output
  liveSession.onToolCall([{ id: 'c-read', name: 'read_file', args: { path: 'huge.txt' } }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coreExecs.length, 2);
  // The call id is the drawing's id in the overlay, so a tool must receive it.
  assert.equal(coreExecs[1].toolCallId, 'c-read', 'the live call id reaches the tool');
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

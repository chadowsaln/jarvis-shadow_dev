// Integration tests for createLiveCallController (Phase 5 orchestrator).
// Verifies wiring of screen-stream, live-call, audio-bridge + player, privacy-guard, and tool-bridge with mocks.
import assert from 'node:assert/strict';
import { createLiveCallController } from '../live/index.mjs';

console.log('live-controller tests: start');

function makeHarness(overrides = {}) {
  const order = [];
  const emitted = [];
  const shellMsgs = [];
  const activeChanges = [];
  const hooks = {};

  let screenPausedCalls = 0;
  let screenResumedCalls = 0;
  let screenStopped = 0;
  let sessionClosed = 0;
  let playerStopped = 0;
  let privacyStopped = 0;
  let toolsDisposed = 0;
  let audioStreamEndSent = 0;
  let micMutedStates = [];
  let screenPausedStates = [];
  let pushedVideo = [];
  let pushedAudio = [];
  let pushedText = [];
  let modelAudioHandled = [];
  let interruptedCount = 0;
  let toolCallsReceived = [];
  let toolCancelsReceived = [];

  const probeScreenStreamImpl = overrides.probeScreenStreamImpl ?? (async () => {
    order.push('probe');
    return { ok: true };
  });

  const createScreenStreamImpl = overrides.createScreenStreamImpl ?? ((opts) => {
    hooks.screen = opts;
    return {
      async start(cfg) {
        order.push('screen.start');
        hooks.screenCfg = cfg;
        return { nodeId: 42 };
      },
      async pause() { screenPausedCalls++; order.push('screen.pause'); },
      async resume() { screenResumedCalls++; order.push('screen.resume'); },
      async forceFrame() { order.push('screen.forceFrame'); },
      async stop() {
        screenStopped++;
        order.push('screen.stop');
        if (overrides.throwOn?.has('screen.stop')) throw new Error('screen stop boom');
      },
    };
  });

  const createLiveSessionImpl = overrides.createLiveSessionImpl ?? ((opts) => {
    hooks.sessionOpts = opts;
    const sess = {
      state: 'idle',
      micMuted: false,
      screenPaused: false,
      connect() {
        order.push('session.connect');
        this.state = 'starting';
        opts.onState?.({ state: 'starting', micMuted: false, screenPaused: false, privacyPaused: false, privacyReason: null, speaking: false, modelThinking: false });
        queueMicrotask(() => {
          this.state = 'active';
          opts.onState?.({ state: 'active', micMuted: this.micMuted, screenPaused: this.screenPaused, privacyPaused: false, privacyReason: null, speaking: false, modelThinking: false });
        });
        return this;
      },
      pushAudio(pcm) { pushedAudio.push(pcm); },
      pushVideoFrame(jpeg) { pushedVideo.push(jpeg); },
      pushText(t) { pushedText.push(t); },
      setMicMuted(m) {
        const prev = this.micMuted;
        this.micMuted = !!m;
        micMutedStates.push(this.micMuted);
        if (!prev && this.micMuted) audioStreamEndSent++;
      },
      setScreenPaused(p) {
        this.screenPaused = !!p;
        screenPausedStates.push(this.screenPaused);
      },
      setPrivacyPaused() {},
      sendToolResponse() {},
      close() {
        sessionClosed++;
        order.push('session.close');
        if (overrides.throwOn?.has('session.close')) throw new Error('session close boom');
      },
    };
    hooks.session = sess;
    return sess;
  });

  const createLivePlayerImpl = overrides.createLivePlayerImpl ?? (() => ({
    write() {},
    flush() {},
    stop() {
      playerStopped++;
      order.push('player.stop');
      if (overrides.throwOn?.has('player.stop')) throw new Error('player stop boom');
    },
  }));

  const createAudioBridgeImpl = overrides.createAudioBridgeImpl ?? ((opts) => {
    hooks.audioOpts = opts;
    return {
      handleMicChunk({ pcm, level }) {
        opts.onLevel?.({ source: 'mic', level });
        opts.session?.pushAudio?.(pcm);
      },
      handleModelAudio(pcm) {
        modelAudioHandled.push(pcm);
        opts.onLevel?.({ source: 'model', level: 0.5 });
      },
      handleInterrupted() {
        interruptedCount++;
      },
      modelTurnEnd() {},
      setAec(info) {
        order.push(`aec:${info.aec}`);
        if (info.warning) opts.onWarning?.(info.warning);
      },
      stop() {
        order.push('audioBridge.stop');
        if (overrides.throwOn?.has('audioBridge.stop')) throw new Error('audioBridge stop boom');
      },
    };
  });

  const detectAecImpl = overrides.detectAecImpl ?? (async () => ({
    aec: 'none',
    safeFullDuplex: false,
    warning: 'Tip: use headphones to avoid echo.',
  }));

  const createPrivacyGuardImpl = overrides.createPrivacyGuardImpl ?? ((opts) => {
    hooks.privacyOpts = opts;
    let userPaused = false;
    return {
      start() { order.push('privacy.start'); },
      stop() {
        privacyStopped++;
        order.push('privacy.stop');
        if (overrides.throwOn?.has('privacy.stop')) throw new Error('privacy stop boom');
      },
      setUserPaused(v) {
        userPaused = !!v;
        if (userPaused) opts.screenStream?.pause?.();
        else opts.screenStream?.resume?.();
      },
    };
  });

  const createToolBridgeImpl = overrides.createToolBridgeImpl ?? ((opts) => {
    hooks.toolOpts = opts;
    return {
      declarations: () => [{ name: 'read_file', description: 'Read a file', behavior: 'NON_BLOCKING', parameters: { type: 'OBJECT', properties: {} } }],
      handleCalls(calls) { toolCallsReceived.push(...calls); },
      handleCancel(ids) { toolCancelsReceived.push(...ids); },
      dispose() {
        toolsDisposed++;
        order.push('toolBridge.dispose');
        if (overrides.throwOn?.has('toolBridge.dispose')) throw new Error('toolBridge dispose boom');
      },
    };
  });

  const controller = createLiveCallController({
    emit: (m) => emitted.push(m),
    toShell: (m) => {
      shellMsgs.push(m);
      if (m.type === 'live_mic_start') order.push('mic.start');
      if (m.type === 'live_mic_stop') order.push('mic.stop');
    },
    getGeminiKey: overrides.getGeminiKey ?? (async () => 'test-gemini-key'),
    getScreenMode: overrides.getScreenMode,
    onScreenModeChange: overrides.onScreenModeChange,
    getTools: () => [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    agentCore: { execute: async () => ({ ok: true }) },
    onActiveChange: (on) => activeChanges.push(on),
    probeScreenStreamImpl,
    createScreenStreamImpl,
    createLiveSessionImpl,
    createLivePlayerImpl,
    createAudioBridgeImpl,
    detectAecImpl,
    createPrivacyGuardImpl,
    createToolBridgeImpl,
    levelThrottleMs: 0,
  });

  return {
    controller,
    order,
    emitted,
    shellMsgs,
    activeChanges,
    hooks,
    get counts() {
      return {
        screenPausedCalls,
        screenResumedCalls,
        screenStopped,
        sessionClosed,
        playerStopped,
        privacyStopped,
        toolsDisposed,
        audioStreamEndSent,
        micMutedStates,
        screenPausedStates,
        pushedVideo,
        pushedAudio,
        pushedText,
        modelAudioHandled,
        interruptedCount,
        toolCallsReceived,
        toolCancelsReceived,
      };
    },
  };
}

// 1. Happy path: probe -> screen -> session -> mic -> privacy guard -> active + event pipes
{
  const h = makeHarness();
  const res = await h.controller.start({ video: true, audio: true, fps: 1 });
  assert.equal(res.ok, true);
  assert.equal(h.controller.isActive(), true);
  assert.equal(h.controller.getState().state, 'active');

  assert.deepEqual(h.order.slice(0, 5), ['probe', 'screen.start', 'session.connect', 'mic.start', 'privacy.start']);
  assert.ok(h.emitted.some((e) => e.kind === 'live_call' && e.type === 'state' && e.state === 'starting'));
  assert.ok(h.emitted.some((e) => e.kind === 'live_call' && e.type === 'state' && e.state === 'active'));
  assert.deepEqual(h.activeChanges, [true]);

  // Wait a microtask for async detectLinuxAec warning
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(h.emitted.some((e) => e.type === 'warning' && e.code === 'no_aec'));

  // Event pipes: video frame, mic chunk, model audio, barge-in, transcript, tool call, text
  h.hooks.screen.onFrame({ data: 'base64jpeg', bytes: 1234 });
  assert.deepEqual(h.counts.pushedVideo, ['base64jpeg']);

  h.controller.handleMicChunk({ pcm: 'base64pcm', level: 0.42 });
  assert.deepEqual(h.counts.pushedAudio, ['base64pcm']);
  assert.ok(h.emitted.some((e) => e.type === 'level' && e.source === 'mic' && e.level === 0.42));

  h.hooks.sessionOpts.onAudio(Buffer.from([1, 2, 3, 4]));
  assert.equal(h.counts.modelAudioHandled.length, 1);
  assert.equal(h.controller.getState().speaking, true);

  h.hooks.sessionOpts.onInterrupted();
  assert.equal(h.counts.interruptedCount, 1);
  assert.equal(h.controller.getState().speaking, false);

  h.hooks.sessionOpts.onTranscript({ role: 'model', text: 'Looking at your code.', final: true });
  assert.ok(h.emitted.some((e) => e.type === 'transcript' && e.role === 'model' && e.text === 'Looking at your code.'));

  h.hooks.sessionOpts.onToolCall([{ id: 'c1', name: 'read_file', args: { path: 'app.ts' } }]);
  assert.equal(h.counts.toolCallsReceived.length, 1);
  h.hooks.sessionOpts.onToolCancel(['c1']);
  assert.deepEqual(h.counts.toolCancelsReceived, ['c1']);

  assert.equal(h.controller.sendText('Check line 42'), true);
  assert.deepEqual(h.counts.pushedText, ['Check line 42']);

  // Duplicate start while active is refused
  const dup = await h.controller.start({ video: true, audio: true });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'already_active');

  await h.controller.stop();
  assert.equal(h.controller.isActive(), false);
}

// 2. Portal denied during start(): emits portal_denied, does NOT open Gemini Live WebSocket or start mic, returns to idle
{
  let sessionCreated = false;
  const h = makeHarness({
    createScreenStreamImpl: () => ({
      async start() {
        const err = new Error('screen sharing was declined');
        err.code = 'portal_denied';
        throw err;
      },
      async stop() {},
    }),
    createLiveSessionImpl: () => {
      sessionCreated = true;
      throw new Error('session must not be created when portal is denied');
    },
  });

  const res = await h.controller.start({ video: true, audio: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'portal_denied');
  assert.equal(sessionCreated, false, 'WebSocket session must not open when portal is denied');
  assert.equal(h.shellMsgs.some((m) => m.type === 'live_mic_start'), false, 'mic must not start when portal is denied');
  assert.equal(h.controller.getState().state, 'idle');
  assert.ok(h.emitted.some((e) => e.kind === 'live_call' && e.type === 'error' && e.code === 'portal_denied'));
  assert.equal(h.activeChanges.at(-1), false);
}

// 3. Missing Gemini API key: emits missing_key error without probing or spawning roamies-screen
{
  let probed = false;
  let spawned = false;
  const h = makeHarness({
    getGeminiKey: async () => null,
    probeScreenStreamImpl: async () => { probed = true; return { ok: true }; },
    createScreenStreamImpl: () => { spawned = true; return { start: async () => {}, stop: async () => {} }; },
  });

  const res = await h.controller.start({ video: true, audio: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'missing_key');
  assert.equal(probed, false, 'must not probe screen helper without API key');
  assert.equal(spawned, false, 'must not spawn roamies-screen without API key');
  assert.equal(h.controller.getState().state, 'idle');
  assert.ok(h.emitted.some((e) => e.kind === 'live_call' && e.type === 'error' && e.code === 'missing_key'));
}

// 4. toggleMic(true) mutes session and sends audioStreamEnd; toggleScreen(true) pauses screenStream and session
{
  const h = makeHarness();
  await h.controller.start({ video: true, audio: true });

  assert.equal(h.controller.toggleMic(true), true);
  assert.equal(h.controller.getState().micMuted, true);
  assert.deepEqual(h.counts.micMutedStates, [true]);
  assert.equal(h.counts.audioStreamEndSent, 1);

  // Mic chunks while muted are dropped
  h.controller.handleMicChunk({ pcm: 'should-drop', level: 0.9 });
  assert.deepEqual(h.counts.pushedAudio, []);

  assert.equal(h.controller.toggleScreen(true), true);
  assert.equal(h.controller.getState().screenPaused, true);
  assert.equal(h.counts.screenPausedCalls, 1);
  assert.deepEqual(h.counts.screenPausedStates, [true]);

  assert.equal(h.controller.toggleScreen(false), false);
  assert.equal(h.controller.getState().screenPaused, false);
  assert.equal(h.counts.screenResumedCalls, 1);
  assert.deepEqual(h.counts.screenPausedStates, [true, false]);

  await h.controller.stop();
}

// 5. stop() cleans up all subsystems in reverse order even if one throws; calling stop() twice is a safe no-op
{
  const h = makeHarness({
    throwOn: new Set(['toolBridge.dispose', 'screen.stop']),
  });
  await h.controller.start({ video: true, audio: true });
  h.order.length = 0;

  await h.controller.stop();

  assert.deepEqual(h.order, [
    'privacy.stop',
    'toolBridge.dispose',
    'mic.stop',
    'audioBridge.stop',
    'player.stop',
    'screen.stop',
    'session.close',
  ]);
  assert.equal(h.controller.getState().state, 'idle');
  assert.equal(h.counts.privacyStopped, 1);
  assert.equal(h.counts.toolsDisposed, 1);
  assert.equal(h.counts.playerStopped, 1);
  assert.equal(h.counts.screenStopped, 1);
  assert.equal(h.counts.sessionClosed, 1);

  // Calling stop() a second time is a safe no-op
  h.order.length = 0;
  await h.controller.stop();
  assert.deepEqual(h.order, []);
  assert.equal(h.counts.sessionClosed, 1);
}

// 6. Screen mode: 'all' combines multi-monitor setups (and handles 1-monitor setups), 'single' picks one screen,
//    and setScreenMode switches live without tearing down the Gemini voice session.
{
  const savedModes = [];
  const startCalls = [];
  let failNextSwitch = false;
  const h = makeHarness({
    getScreenMode: () => 'all',
    onScreenModeChange: (m) => savedModes.push(m),
    createScreenStreamImpl: (opts) => ({
      async start(cfg) {
        startCalls.push(cfg);
        if (failNextSwitch) {
          failNextSwitch = false;
          throw Object.assign(new Error('screen sharing was declined'), { code: 'portal_denied' });
        }
        return cfg.screenMode === 'single'
          ? { nodeId: 10, screenMode: 'single', screenCount: 1 }
          : { nodeId: 10, screenMode: 'all', screenCount: 2 };
      },
      async pause() {},
      async resume() {},
      async forceFrame() {},
      async stop() {},
    }),
  });

  const started = await h.controller.start({ video: true, audio: true });
  assert.equal(started.ok, true);
  assert.equal(startCalls[0].screenMode, 'all');
  assert.equal(startCalls[0].source, 'monitor');
  assert.equal(startCalls[0].maxWidth, 1920);
  assert.equal(h.controller.getState().screenMode, 'all');
  assert.equal(h.controller.getState().screenCount, 2);
  assert.ok(h.hooks.sessionOpts.systemInstruction.includes('2 monitors'), 'instruction tells Gemini about combined monitors');

  // Switch live from all screens to single screen without ending the call
  const sw = await h.controller.setScreenMode('single');
  assert.equal(sw.ok, true);
  assert.equal(sw.screenMode, 'single');
  assert.equal(sw.screenCount, 1);
  assert.equal(startCalls[1].screenMode, 'single');
  assert.equal(startCalls[1].source, 'monitor_or_window');
  assert.equal(startCalls[1].maxWidth, 1280);
  assert.equal(h.controller.getState().state, 'active', 'voice call stays active during screen mode switch');
  assert.equal(h.counts.sessionClosed, 0);
  assert.deepEqual(savedModes, ['single']);

  // Cancelling the portal dialog during a live switch pauses screen sharing with a warning, keeping voice call alive
  failNextSwitch = true;
  const cancelled = await h.controller.setScreenMode('all');
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'portal_denied');
  assert.equal(h.controller.getState().state, 'active', 'cancelling switch does not tear down voice call');
  assert.equal(h.controller.getState().screenPaused, true);
  assert.ok(h.emitted.some((e) => e.kind === 'live_call' && e.type === 'warning' && e.code === 'portal_denied'));

  await h.controller.stop();
}

console.log('live-controller tests: all passed');

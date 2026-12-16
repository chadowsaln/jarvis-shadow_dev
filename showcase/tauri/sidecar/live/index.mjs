// High-level orchestrator for JARVIS V2 Live Screen Call.
// Composes Phase 1 (screen-stream.mjs), Phase 2 (live-call.mjs), Phase 3 (audio-bridge.mjs + player-linux.mjs),
// and Phase 4 (privacy-guard.mjs + tool-bridge.mjs) behind a small, leak-free controller API for sidekick.mjs.
//
// Invariants:
// - Never writes live frames or live mic PCM to disk or logs.
// - Every tool call executes through AgentCore (via tool-bridge.mjs).
// - stop() is idempotent and always tears down every subsystem in reverse order even if one throws.

import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { execFile } from 'node:child_process';
import { createScreenStream, normalizeScreenMode, probeScreenStream, clearScreenToken as clearScreenTokenDefault } from './screen-stream.mjs';
import { LiveCallSession } from './live-call.mjs';
import { LIVE_CALL_MODELS, buildLiveCallInstruction } from './live-protocol.mjs';
import { createLiveAudioBridge, detectLinuxAec, selectPreferredInputSource } from './audio-bridge.mjs';
import { createLiveLinuxPlayer } from '../player-linux.mjs';
import { createPrivacyGuard } from './privacy-guard.mjs';
import { createLiveToolBridge, toGeminiLiveDeclarationsAsync } from './tool-bridge.mjs';

// The privacy guard polls every ~600 ms, so one shared AT-SPI/D-Bus connection is opened once and
// reused. The adapter reconnects lazily if its bus died; a failed call drops it so the next tick
// gets a fresh one instead of retrying a half-dead connection.
let atspiDriver = null;
let atspiDriverPromise = null;

async function sharedAtspiDriver() {
  if (atspiDriver) return atspiDriver;
  if (!atspiDriverPromise) {
    atspiDriverPromise = (async () => {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      atspiDriver = driver;
      return driver;
    })().finally(() => { atspiDriverPromise = null; });
  }
  return atspiDriverPromise;
}

async function dropAtspiDriver(driver) {
  if (driver && atspiDriver === driver) atspiDriver = null;
  try { await driver?.disconnect?.(); } catch { /* already gone */ }
}

/** Close the shared AT-SPI session (Live Call is over). The next call reconnects lazily. */
export async function disposeActiveWindowSession() {
  const driver = atspiDriver;
  atspiDriver = null;
  atspiDriverPromise = null;
  try { await driver?.disconnect?.(); } catch { /* already gone */ }
}

/**
 * Default active-window probe on Linux:
 * 1. Queries AT-SPI2 via computer-control/atspi-adapter.mjs (works on Wayland + X11), over one
 *    shared D-Bus session for the whole call.
 * 2. Falls back to Tauri shell `live_active_window` RPC (X11 _NET_ACTIVE_WINDOW) if provided.
 */
async function defaultGetActiveWindow({ askShell } = {}) {
  if (process.platform === 'linux') {
    try {
      const driver = await sharedAtspiDriver();
      try {
        const wins = await driver.getWindowList();
        const front = (wins || []).find((w) => w.active || (w.states || []).includes('STATE_ACTIVE') || (w.states || []).includes('active'));
        if (front && (front.appName || front.app || front.title || front.name)) {
          return { app: String(front.appName || front.app || ''), title: String(front.title || front.name || '') };
        }
      } catch (error) {
        await dropAtspiDriver(driver);
        throw error;
      }
    } catch {
      // Fall through to compositor D-Bus / X11 fallbacks below.
    }
    try {
      const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
      const dbusInt = await getDBusIntegration();
      const active = await dbusInt.getActiveWindow();
      if (active && (active.app || active.title)) {
        return { app: String(active.app || ''), title: String(active.title || '') };
      }
    } catch {
      // Fall through to shell X11 fallback below.
    }
    if (askShell) {
      try {
        const res = await askShell({ type: 'live_active_window' }, 1500);
        if (res?.ok && (res.app || res.title)) return { app: String(res.app || ''), title: String(res.title || '') };
      } catch {
        // Ignore; privacy guard fails open unless strictPrivacyMode is set.
      }
    }
  }
  return null;
}

/** Convert Zod-backed sidecar tools to JSON-Schema parameter objects for tool-bridge.mjs. */
function normalizeToolsForLive(tools = []) {
  return (tools || []).map((t) => {
    if (!t || typeof t !== 'object') return t;
    const params = t.parameters;
    // Plain JSON Schema object already (e.g. unit tests or non-Zod tool).
    if (params && typeof params === 'object' && typeof params.type === 'string' && !params._def && !params._zod) {
      return t;
    }
    try {
      const resolved = resolveToolSchema(t);
      if (resolved && typeof resolved === 'object') {
        return { ...t, parameters: resolved };
      }
    } catch {
      // Fall back to empty object schema if conversion fails.
    }
    return { ...t, parameters: { type: 'object', properties: {} } };
  });
}

function summarizeToolDetail(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'url', 'query', 'app', 'target', 'command', 'dir', 'text']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim().slice(0, 60);
    }
  }
  return '';
}

function isPortalDenied(err) {
  if (!err) return false;
  if (err.code === 'portal_denied') return true;
  return /portal.?denied|declined|denied|cancelled by user/i.test(String(err.message || err));
}

export function createLiveCallController({
  emit = () => {},
  toShell = () => {},
  askShell = null,
  getGeminiKey = async () => process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null,
  getTools = () => [],
  agentCore = null,
  getActiveWindow = null,
  getUserName = () => null,
  getVoice = () => undefined,
  getScreenMode = () => 'all',
  onScreenModeChange = () => {},
  allowDesktopControl = () => true,
  getStrictPrivacy = () => false,
  onActiveChange = () => {},
  log = () => {},
  // Echo guard configuration: 'auto' | 'strict' | 'off' (also JARVIS_LIVE_ECHO_GUARD env var)
  echoGuard = process.env.JARVIS_LIVE_ECHO_GUARD || 'auto',
  // Injectable factories for unit/integration testing:
  probeScreenStreamImpl = probeScreenStream,
  clearScreenTokenImpl = clearScreenTokenDefault,
  createScreenStreamImpl = createScreenStream,
  createLiveSessionImpl = (opts) => new LiveCallSession(opts),
  createLivePlayerImpl = createLiveLinuxPlayer,
  createAudioBridgeImpl = createLiveAudioBridge,
  detectAecImpl = detectLinuxAec,
  selectPreferredInputSourceImpl = selectPreferredInputSource,
  createPrivacyGuardImpl = createPrivacyGuard,
  createToolBridgeImpl = createLiveToolBridge,
  toGeminiLiveDeclarationsAsyncImpl = toGeminiLiveDeclarationsAsync,
  levelThrottleMs = 60,
  warmUpInput,
} = {}) {
  let state = 'idle'; // idle | starting | active | reconnecting | stopping | error
  let micMuted = false;
  let screenPaused = false;
  let privacyPaused = false;
  let privacyReason = null;
  let speaking = false;
  let modelThinking = false;
  let startedAt = null;
  let videoEnabled = false;
  let audioEnabled = false;
  let screenMode = normalizeScreenMode(getScreenMode?.());
  let screenCount = 0;
  let activeFps = 1;
  let switchingScreen = false;
  let micStarted = false;
  let activeNotified = false;
  let stopPromise = null;
  let startAborted = false;

  // Active subsystem handles (cleared in stop()).
  let screenStream = null;
  let liveSession = null;
  let player = null;
  let audioBridge = null;
  let privacyGuard = null;
  let toolBridge = null;

  // Frame-rate telemetry (timestamps of frames sent in the last 5s).
  const frameSentAt = [];
  let lastLevelAt = { mic: 0, model: 0 };

  function fpsSent() {
    const now = Date.now();
    while (frameSentAt.length && now - frameSentAt[0] > 5000) frameSentAt.shift();
    if (!frameSentAt.length || !startedAt) return 0;
    const spanSec = Math.max(1, Math.min(5, (now - startedAt) / 1000));
    return Number((frameSentAt.length / spanSec).toFixed(2));
  }

  function snapshot() {
    return {
      state,
      micMuted,
      screenPaused,
      privacyPaused,
      privacyReason,
      speaking,
      modelThinking,
      videoEnabled,
      audioEnabled,
      screenMode,
      screenCount,
      fpsSent: fpsSent(),
      startedAt,
    };
  }

  function emitState() {
    emit({ kind: 'live_call', type: 'state', ...snapshot() });
  }

  function emitError(code, message, remediation = null) {
    emit({ kind: 'live_call', type: 'error', code, message, ...(remediation ? { remediation } : {}) });
  }

  function emitWarning(code, message) {
    if (!message) return;
    emit({ kind: 'live_call', type: 'warning', code, message });
  }

  function setActiveFlag(on) {
    if (activeNotified === on) return;
    activeNotified = on;
    try { onActiveChange(on); } catch { /* ignore listener error */ }
  }

  function resetStateToIdle() {
    state = 'idle';
    micMuted = false;
    screenPaused = false;
    privacyPaused = false;
    privacyReason = null;
    speaking = false;
    modelThinking = false;
    startedAt = null;
    videoEnabled = false;
    audioEnabled = false;
    screenCount = 0;
    switchingScreen = false;
    micStarted = false;
    frameSentAt.length = 0;
    setActiveFlag(false);
    emitState();
  }

  async function teardownSubsystems() {
    // Always tear down in reverse startup order inside independent try/catch blocks
    // so a failure in one subsystem never leaks the others.
    const pg = privacyGuard; privacyGuard = null;
    const tb = toolBridge; toolBridge = null;
    const hadMic = micStarted; micStarted = false;
    const ab = audioBridge; audioBridge = null;
    const pl = player; player = null;
    const ss = screenStream; screenStream = null;
    const ls = liveSession; liveSession = null;

    try { pg?.stop?.(); } catch (e) { log('live_stop_error', { step: 'privacyGuard', error: e?.message || String(e) }); }
    if (!getActiveWindow) {
      try { await disposeActiveWindowSession(); } catch (e) { log('live_stop_error', { step: 'activeWindowSession', error: e?.message || String(e) }); }
    }
    try { tb?.dispose?.(); } catch (e) { log('live_stop_error', { step: 'toolBridge', error: e?.message || String(e) }); }
    try { if (hadMic) toShell({ type: 'live_mic_stop' }); } catch (e) { log('live_stop_error', { step: 'live_mic_stop', error: e?.message || String(e) }); }
    try { ab?.stop?.(); } catch (e) { log('live_stop_error', { step: 'audioBridge', error: e?.message || String(e) }); }
    try { pl?.stop?.(); } catch (e) { log('live_stop_error', { step: 'player', error: e?.message || String(e) }); }
    try { await ss?.stop?.(); } catch (e) { log('live_stop_error', { step: 'screenStream', error: e?.message || String(e) }); }
    try { ls?.close?.(); } catch (e) { log('live_stop_error', { step: 'liveSession', error: e?.message || String(e) }); }
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    if (state === 'idle' && !screenStream && !liveSession && !player && !audioBridge && !privacyGuard && !toolBridge && !micStarted) {
      return;
    }
    startAborted = true;
    state = 'stopping';
    emitState();
    stopPromise = (async () => {
      try {
        await teardownSubsystems();
      } finally {
        resetStateToIdle();
        stopPromise = null;
      }
    })();
    return stopPromise;
  }

  function screenStartOptions(mode, fps) {
    const normalized = normalizeScreenMode(mode);
    return {
      fps,
      maxWidth: normalized === 'all' ? 1920 : 1280,
      maxHeight: normalized === 'all' ? 1080 : 720,
      quality: 65,
      source: normalized === 'all' ? 'monitor' : 'monitor_or_window',
      screenMode: normalized,
    };
  }

  async function start({ video = true, audio = true, model, fps = 1, screenMode: requestedScreenMode } = {}) {
    // 1. Guard against duplicate start.
    if (state !== 'idle') return { ok: false, reason: 'already_active' };
    startAborted = false;

    // 2. Resolve Gemini API key before spawning any helpers or portal dialogs.
    let apiKey = null;
    try { apiKey = await getGeminiKey(); } catch { apiKey = null; }
    if (!apiKey || !String(apiKey).trim()) {
      emitError(
        'missing_key',
        'Add a Gemini API key in Settings > Voice to start a Live Screen Call.',
        'Open Settings > Voice and add your Google AI Studio Gemini API key.',
      );
      return { ok: false, code: 'missing_key' };
    }
    apiKey = String(apiKey).trim();

    // 3. Transition to starting.
    state = 'starting';
    micMuted = false;
    screenPaused = false;
    privacyPaused = false;
    privacyReason = null;
    speaking = false;
    modelThinking = false;
    startedAt = Date.now();
    videoEnabled = !!video;
    audioEnabled = !!audio;
    screenMode = normalizeScreenMode(requestedScreenMode ?? getScreenMode?.());
    screenCount = 0;
    activeFps = fps;
    switchingScreen = false;
    frameSentAt.length = 0;
    setActiveFlag(true);
    emitState();

    // 4. Video capture setup (must succeed before opening WebSocket or mic).
    if (videoEnabled) {
      let probe;
      try {
        probe = await probeScreenStreamImpl();
      } catch (e) {
        probe = { ok: false, reason: e?.message || 'Screen sharing probe failed.', remediation: null };
      }
      if (startAborted) { await stop(); return { ok: false, code: 'cancelled' }; }
      if (!probe?.ok) {
        const code = probe?.code || 'screen_unavailable';
        const message = probe?.reason || 'Screen sharing is unavailable on this desktop.';
        emitError(code, message, probe?.remediation ?? null);
        await teardownSubsystems();
        resetStateToIdle();
        return { ok: false, code };
      }

      screenStream = createScreenStreamImpl({
        log: (msg) => log('live_screen', { msg }),
        onFrame: (frame) => {
          if (!liveSession || state !== 'active' || screenPaused || privacyPaused) return;
          if (!frame?.data) return;
          liveSession.pushVideoFrame(frame.data);
          frameSentAt.push(Date.now());
        },
        onState: (st) => {
          if (typeof st?.screenPaused === 'boolean' && st.screenPaused !== screenPaused && !privacyPaused) {
            screenPaused = st.screenPaused;
            emitState();
          }
        },
        onError: (err) => {
          if (state === 'stopping' || state === 'idle' || switchingScreen) return;
          const code = err?.code || 'screen_error';
          log('live_screen_error', { code, message: err?.message });
          if (state !== 'starting') {
            emitError(code, err?.message || 'Screen sharing stopped unexpectedly.', err?.remediation ?? null);
            stop().catch(() => {});
          }
        },
      });

      try {
        const streamInfo = await screenStream.start(screenStartOptions(screenMode, fps));
        screenCount = Number(streamInfo?.screenCount) || (Array.isArray(streamInfo?.streams) ? streamInfo.streams.length : 1);
      } catch (err) {
        const denied = isPortalDenied(err);
        const code = denied ? 'portal_denied' : (err?.code || 'screen_start_failed');
        const message = denied
          ? 'Screen sharing permission was declined.'
          : (err?.message || 'Could not start screen sharing.');
        const remediation = denied
          ? (err?.remediation || 'Click Start Call and allow screen sharing in the desktop dialog.')
          : (err?.remediation ?? null);
        log('live_screen_start_failed', { code });
        emitError(code, message, remediation);
        await teardownSubsystems();
        resetStateToIdle();
        return { ok: false, code };
      }
      if (startAborted) { await stop(); return { ok: false, code: 'cancelled' }; }
    }

    // 5. Set up Audio player + bridge, Tool bridge (AgentCore), and Gemini Live session.
    const rawTools = typeof getTools === 'function' ? getTools() : [];
    const normalizedTools = normalizeToolsForLive(rawTools);
    const desktopAllowed = typeof allowDesktopControl === 'function' ? !!allowDesktopControl() : !!allowDesktopControl;

    // Proxy lets toolBridge bind to liveSession before liveSession is instantiated,
    // without triggering double-wiring on liveSession.onToolCall.
    const sessionSendProxy = {
      sendToolResponse: (responses) => liveSession?.sendToolResponse?.(responses),
    };

    toolBridge = createToolBridgeImpl({
      agentCore,
      tools: normalizedTools,
      liveSession: sessionSendProxy,
      allowDesktopControl: desktopAllowed,
      onToolEvent: (ev) => {
        emit({
          kind: 'live_call',
          type: 'tool',
          id: ev.id,
          name: ev.name,
          status: ev.status,
          detail: typeof ev.detail === 'string' ? ev.detail : summarizeToolDetail(ev.detail),
          ...(ev.error ? { error: String(ev.error).slice(0, 160) } : {}),
        });
      },
      log: (msg, data) => log('live_tool', { msg, data }),
    });

    const toolDeclarations = await toGeminiLiveDeclarationsAsyncImpl(normalizedTools, desktopAllowed);

    if (audioEnabled) {
      player = createLivePlayerImpl({ rate: 24000, latencyMs: 40, log: (k, d) => log(k, d) });
    }

    let resolveSetup;
    let rejectSetup;
    let setupSettled = false;
    const setupReady = new Promise((resolve, reject) => {
      resolveSetup = (v) => { if (!setupSettled) { setupSettled = true; resolve(v); } };
      rejectSetup = (e) => { if (!setupSettled) { setupSettled = true; reject(e); } };
    });

    const systemInstruction = buildLiveCallInstruction({
      userName: getUserName?.() || null,
      languageHint: null,
      screenEnabled: videoEnabled,
      screenMode,
      screenCount,
      toolsEnabled: toolDeclarations.length > 0,
    });

    liveSession = createLiveSessionImpl({
      apiKey,
      model: model || process.env.JARVIS_LIVE_MODEL || LIVE_CALL_MODELS.FAST,
      voice: getVoice?.(),
      systemInstruction,
      toolDeclarations,
      log: (msg, data) => log('live_session', { msg, data }),
      onState: (snap) => {
        if (!snap || state === 'stopping') return;
        const prevState = state;
        const wasSpeaking = speaking;
        if (snap.state === 'active') {
          state = 'active';
          resolveSetup(true);
        } else if (snap.state === 'reconnecting') {
          state = 'reconnecting';
        } else if (snap.state === 'idle' && prevState === 'starting') {
          rejectSetup(Object.assign(new Error('Gemini Live session closed before setup completed.'), { code: 'setup_failed' }));
          return;
        }
        if (typeof snap.micMuted === 'boolean') micMuted = snap.micMuted;
        if (typeof snap.screenPaused === 'boolean') screenPaused = snap.screenPaused;
        if (typeof snap.privacyPaused === 'boolean') privacyPaused = snap.privacyPaused;
        if ('privacyReason' in snap) privacyReason = snap.privacyReason;
        if (typeof snap.modelThinking === 'boolean') modelThinking = snap.modelThinking;
        if (typeof snap.speaking === 'boolean') {
          speaking = snap.speaking;
          if (wasSpeaking && !speaking) audioBridge?.modelTurnEnd?.();
        }
        emitState();
      },
      onAudio: (pcm) => {
        if (!speaking) {
          speaking = true;
          emitState();
        }
        audioBridge?.handleModelAudio?.(pcm);
      },
      onInterrupted: () => {
        speaking = false;
        audioBridge?.handleInterrupted?.();
        emitState();
      },
      onTranscript: (t) => {
        if (!t || !t.text) return;
        emit({ kind: 'live_call', type: 'transcript', role: t.role, text: t.text, final: !!t.final });
      },
      onToolCall: (calls) => {
        if (typeof toolBridge?.handleCalls === 'function') toolBridge.handleCalls(calls);
        else toolBridge?.onToolCall?.(calls);
      },
      onToolCancel: (ids) => {
        if (typeof toolBridge?.handleCancel === 'function') toolBridge.handleCancel(ids);
        else toolBridge?.onToolCancel?.(ids);
      },
      onError: (err) => {
        const code = err?.code || 'live_error';
        const message = err?.message || 'Live call error.';
        log('live_session_error', { code, message });
        if (!setupSettled) {
          rejectSetup(Object.assign(new Error(message), { code }));
          return;
        }
        emitError(code, message);
        if (code === 'auth_error' || code === 'connection_lost') {
          stop().catch(() => {});
        }
      },
    });

    if (audioEnabled) {
      audioBridge = createAudioBridgeImpl({
        session: liveSession,
        player,
        screenStream,
        echoGuard,
        onLevel: ({ source, level }) => {
          const now = Date.now();
          const key = source === 'model' ? 'model' : 'mic';
          if (levelThrottleMs > 0 && now - lastLevelAt[key] < levelThrottleMs) return;
          lastLevelAt[key] = now;
          emit({ kind: 'live_call', type: 'level', source: key, level: Number(Number(level || 0).toFixed(3)) });
        },
        onWarning: (warning) => emitWarning('no_aec', warning),
        log: (msg, data) => log('live_audio', { msg, data }),
      });
    }

    // Connect and await setupComplete.
    try {
      const maybePromise = liveSession.connect();
      if (maybePromise && typeof maybePromise.then === 'function') {
        await Promise.race([maybePromise, setupReady]);
      }
      await setupReady;
    } catch (err) {
      const code = err?.code || 'connect_failed';
      emitError(code, err?.message || 'Could not connect to Gemini Live.');
      await teardownSubsystems();
      resetStateToIdle();
      return { ok: false, code };
    }

    if (startAborted) { await stop(); return { ok: false, code: 'cancelled' }; }

    // 6. Start microphone capture + detect AEC (non-blocking warning if speakers without AEC).
    if (audioEnabled) {
      micStarted = true;
      toShell({ type: 'live_mic_start', rate: 16000, chunkMs: 40 });
      Promise.resolve()
        .then(() => detectAecImpl())
        .then((aecInfo) => {
          if (!aecInfo || state === 'idle' || state === 'stopping') return;
          audioBridge?.setAec?.(aecInfo);
        })
        .then(() => {
          // Probe for preferred input source (echo-cancel or monitor) for logging
          return new Promise((resolve) => {
            execFile('pactl', ['list', 'short', 'sources'], { timeout: 1500 }, (err, stdout) => {
              if (!err && stdout) {
                const preferred = selectPreferredInputSourceImpl(String(stdout));
                if (preferred) {
                  log('live_audio', { msg: 'preferred_input_source', source: preferred.name, index: preferred.index, isEchoCancel: preferred.isEchoCancel });
                  emit({ kind: 'live_call', type: 'audio_source', source: preferred.name, index: preferred.index, isEchoCancel: preferred.isEchoCancel });
                }
              }
              resolve();
            });
          });
        })
        .catch(() => {});
    }

    // 7. Start privacy guard when screen sharing is active.
    if (videoEnabled) {
      const resolveWindow = getActiveWindow || (() => defaultGetActiveWindow({ askShell }));
      privacyGuard = createPrivacyGuardImpl({
        getActiveWindow: resolveWindow,
        screenStream,
        liveSession,
        strictPrivacyMode: !!getStrictPrivacy(),
        userPausedRef: () => screenPaused,
        onPrivacyChange: ({ paused, reason }) => {
          privacyPaused = !!paused;
          privacyReason = paused ? (reason || 'Private app') : null;
          emitState();
        },
        log: (msg, detail) => log('live_privacy', { msg, detail }),
      });
      privacyGuard.start();
    }

    // Ensure an active state snapshot is emitted with all subsystems wired.
    state = 'active';
    emitState();
    if (desktopAllowed) Promise.resolve().then(() => warmUpInput?.()).catch(() => {});
    return { ok: true };
  }

  function toggleMic(muted) {
    if (state !== 'active' && state !== 'reconnecting' && state !== 'starting') return false;
    const next = muted === undefined ? !micMuted : !!muted;
    micMuted = next;
    liveSession?.setMicMuted?.(next);
    emitState();
    return next;
  }

  function toggleScreen(paused) {
    if (state !== 'active' && state !== 'reconnecting' && state !== 'starting') return false;
    const next = paused === undefined ? !screenPaused : !!paused;
    screenPaused = next;
    liveSession?.setScreenPaused?.(next);
    if (privacyGuard?.setUserPaused) {
      privacyGuard.setUserPaused(next);
    } else if (screenStream) {
      if (next) Promise.resolve(screenStream.pause?.()).catch(() => {});
      else Promise.resolve(screenStream.resume?.()).catch(() => {});
    }
    emitState();
    return next;
  }

  function sendText(text) {
    const clean = String(text ?? '').trim();
    if (!clean || state !== 'active') return false;
    liveSession?.pushText?.(clean);
    return true;
  }

  async function setScreenMode(mode) {
    const nextMode = normalizeScreenMode(mode);
    screenMode = nextMode;
    try { onScreenModeChange(nextMode); } catch { /* ignore listener error */ }
    if (state === 'idle' || !videoEnabled || !screenStream) {
      if (state !== 'idle') emitState();
      return { ok: true, screenMode: nextMode, screenCount };
    }
    if (switchingScreen) return { ok: false, code: 'switch_in_progress' };
    switchingScreen = true;
    try {
      const streamInfo = await screenStream.start(screenStartOptions(nextMode, activeFps));
      screenCount = Number(streamInfo?.screenCount) || (Array.isArray(streamInfo?.streams) ? streamInfo.streams.length : 1);
      if (screenPaused || privacyPaused) {
        await Promise.resolve(screenStream.pause?.()).catch(() => {});
      } else {
        await Promise.resolve(screenStream.forceFrame?.()).catch(() => {});
      }
      emitState();
      return { ok: true, screenMode: nextMode, screenCount };
    } catch (err) {
      const denied = isPortalDenied(err);
      const code = denied ? 'portal_denied' : (err?.code || 'screen_switch_failed');
      log('live_screen_switch_failed', { code, mode: nextMode });
      screenCount = 0;
      screenPaused = true;
      liveSession?.setScreenPaused?.(true);
      emitState();
      emitWarning(
        code,
        denied
          ? 'Screen selection was cancelled. Screen sharing is paused — click the screen button to pick again.'
          : (err?.message || 'Could not switch screen sharing mode.'),
      );
      return { ok: false, code, screenMode: nextMode };
    } finally {
      switchingScreen = false;
    }
  }

  async function clearScreenToken() {
    return clearScreenTokenImpl();
  }

  function handleMicChunk(msg) {
    if (!audioBridge || state !== 'active' || micMuted) return;
    if (!msg || !msg.pcm) return;
    audioBridge.handleMicChunk({ pcm: msg.pcm, level: Number(msg.level) || 0 });
  }

  function handleMicStatus(msg) {
    if (!msg) return;
    log('live_mic_status', { ok: !!msg.ok, state: msg.state, aec: msg.aec, device: msg.device, code: msg.code });
    if (msg.ok === false && state !== 'idle' && state !== 'stopping') {
      emitWarning(msg.code || 'mic_error', msg.message || 'Microphone streaming reported an issue.');
    }
  }

  return {
    start,
    stop,
    toggleMic,
    toggleScreen,
    setScreenMode,
    sendText,
    clearScreenToken,
    handleMicChunk,
    handleMicStatus,
    isActive: () => state !== 'idle',
    getState: snapshot,
  };
}

export default createLiveCallController;

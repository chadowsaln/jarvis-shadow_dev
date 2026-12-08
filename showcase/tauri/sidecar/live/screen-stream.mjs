// Linux live screen streaming for the sidecar: the `roamies-screen` helper (src-tauri/screen-linux)
// is spawned once, then talked to in JSON lines. Frames arrive as unsolicited `frame` events that
// carry one base64 JPEG; only the **latest** one is ever kept while a slow `onFrame` is still busy,
// so a slow consumer drops pictures instead of piling them up in memory.
//
// Nothing here writes a frame to disk or into a log.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const HELPER = 'roamies-screen';
const START_TIMEOUT_MS = Number(process.env.ROAMIES_SCREEN_TIMEOUT_MS) || 120_000;
const CALL_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 1_500;

const REMEDIATION = 'Run ./build.sh in showcase/tauri to build the roamies-screen helper, or set ROAMIES_SCREEN to its path.';

/** Normalize Live Screen capture mode to either 'all' (all monitors together) or 'single' (one screen). */
export function normalizeScreenMode(mode) {
  const s = String(mode ?? '').trim().toLowerCase();
  if (s === 'single' || s === 'one' || s === 'single_screen' || s === 'single-screen') return 'single';
  return 'all';
}

// A hard sidecar exit must not leave the helper (and its portal session) behind.
const LIVE = new Set();
process.once('exit', () => {
  for (const child of LIVE) {
    try { child.kill(); } catch { /* already gone */ }
  }
});

function hostTriple() {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `${arch}-unknown-linux-gnu`;
}

/** Where the helper is: the app's own binary, the dev build next to the shell, or PATH. */
export function findScreenHelper({ env = process.env } = {}) {
  const candidates = [];
  if (env.ROAMIES_SCREEN) candidates.push(env.ROAMIES_SCREEN);
  candidates.push(path.join(path.dirname(process.execPath), HELPER));
  candidates.push(path.join(ROOT, 'src-tauri', 'binaries', `${HELPER}-${hostTriple()}`));
  candidates.push(path.join(ROOT, 'src-tauri', 'screen-linux', 'target', 'release', HELPER));
  candidates.push(path.join(ROOT, 'src-tauri', 'screen-linux', 'target', 'debug', HELPER));
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, HELPER));
  }
  return candidates.find((candidate) => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
  }) || null;
}

/** Run the helper with one command and read its single reply line. */
function runOnce(helper, args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let out = '';
    const child = spawn(helper, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill(); reject(new Error('the screen helper did not answer in time')); }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', () => {
      clearTimeout(timer);
      const line = out.split('\n').map((l) => l.trim()).filter(Boolean).pop();
      if (!line) return reject(new Error('the screen helper said nothing'));
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`the screen helper sent something unreadable: ${line.slice(0, 200)}`)); }
    });
  });
}

/**
 * What this desktop can do, without asking the user for anything (`roamies-screen probe` never
 * opens a consent dialog). A missing or broken helper is answered, not thrown.
 */
export async function probeScreenStream({ bin, execFileImpl } = {}) {
  const helper = bin ?? findScreenHelper();
  if (!helper) {
    return { ok: false, reason: 'the JARVIS V2 screen helper is not installed.', remediation: REMEDIATION };
  }
  try {
    let parsed;
    if (execFileImpl) {
      const out = await execFileImpl(helper, ['probe']);
      const text = typeof out === 'string' ? out : String(out?.stdout || '');
      parsed = JSON.parse(text.trim().split('\n').filter(Boolean).pop());
    } else {
      parsed = await runOnce(helper, ['probe']);
    }
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, reason: 'the screen helper sent no capabilities.', remediation: REMEDIATION };
    }
    return { ...parsed, ok: !!parsed.ok, remediation: parsed.remediation ?? null };
  } catch (error) {
    return {
      ok: false,
      reason: `the screen helper could not run: ${error?.message || error}`,
      remediation: REMEDIATION,
    };
  }
}

/** Forget the portal's remembered screen-sharing consent. */
export async function clearScreenToken({ bin } = {}) {
  const helper = bin ?? findScreenHelper();
  if (!helper) {
    return { ok: false, reason: 'the JARVIS V2 screen helper is not installed.', remediation: REMEDIATION };
  }
  try {
    return await runOnce(helper, ['clear-token']);
  } catch (error) {
    return { ok: false, reason: `the screen helper could not run: ${error?.message || error}`, remediation: REMEDIATION };
  }
}

/**
 * One live screen stream. `start()` opens the portal session (the consent dialog appears once),
 * frames flow until `stop()`, and `pause()`/`resume()` stop and restart emission without touching
 * the portal session.
 */
export function createScreenStream({ bin, spawnImpl = spawn, log = () => {}, onFrame, onState, onError } = {}) {
  const helper = bin ?? findScreenHelper();
  let child = null;
  let buffer = '';
  let tail = '';
  let stopping = false;
  let running = false;
  let state = 'idle';
  let nextId = 1;
  let startedAt = 0;
  let fps = 1;
  let screenMode = 'all';
  let screenCount = 0;
  let queued = null;
  let delivering = false;
  // Bumped by every start()/stop(). An async start() that resolves after a newer start/stop must
  // not claim the child, the state or the running flag of the newer call.
  let generation = 0;
  const pending = new Map();
  const counts = { frames: 0, delivered: 0, dropped: 0, bytes: 0 };

  const setState = (name, extra = {}) => {
    state = name;
    try { onState?.({ state: name, ...extra }); } catch { /* a listener must not break the stream */ }
  };

  const fail = (code, message, remediation = null) => {
    const error = Object.assign(new Error(message), { code, remediation });
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
    running = false;
    setState('error', { code, message });
    try { onError?.({ code, message, remediation }); } catch { /* ignore a broken listener */ }
  };

  const pump = () => {
    if (delivering) return;
    delivering = true;
    (async () => {
      try {
        while (queued) {
          const frame = queued;
          queued = null;
          try {
            await onFrame?.(frame);
            counts.delivered += 1;
          } catch (error) {
            // Never re-log the frame: its `data` is a picture.
            fail('frame_handler', `the frame handler failed: ${error?.message || error}`);
            queued = null;
            break;
          }
        }
      } finally {
        delivering = false;
      }
    })();
  };

  const handle = (message) => {
    if (message.event === 'frame') {
      counts.frames += 1;
      counts.bytes += Number(message.bytes) || 0;
      if (queued) counts.dropped += 1;
      queued = message;
      pump();
      return;
    }
    if (message.event === 'error') {
      fail(message.code || 'screen_error', message.message || 'screen sharing failed', message.remediation ?? null);
      return;
    }
    if (message.event === 'ended') {
      fail('stream_ended', `the screen stream ended (${message.reason || 'unknown'})${message.detail ? `: ${message.detail}` : ''}`);
      return;
    }
    if (message.event === 'paused') {
      setState(running ? 'active' : state, { screenPaused: !!message.paused });
      return;
    }
    if (message.id != null && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.ok) resolve(message);
      else reject(Object.assign(new Error(message.reason || 'the screen helper refused the command'), {
        code: message.code || 'screen_command_failed',
        remediation: message.remediation ?? null,
      }));
    }
  };

  const wire = (process_) => {
    process_.stdout.setEncoding('utf8');
    process_.stdout.on('data', (chunk) => {
      if (child !== process_) return; // a superseded process must not feed the new stream
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        handle(message);
      }
    });
    process_.stderr.setEncoding('utf8');
    process_.stderr.on('data', (chunk) => {
      if (child !== process_) return;
      tail = (tail + chunk).slice(-2048);
      if (process.env.ROAMIES_TRACE) process.stderr.write(`[roamies-screen] ${chunk}`);
    });
    process_.on('error', (error) => {
      if (child !== process_) return;
      fail('helper_failed', `the screen helper could not start (${error?.message || error}). ${REMEDIATION}`);
    });
    process_.on('close', (code) => {
      LIVE.delete(process_);
      if (child !== process_) return; // superseded by a newer start(): its state is not ours
      const wasStopping = stopping;
      child = null;
      running = false;
      buffer = '';
      queued = null;
      // Nobody will answer these now: never leave an awaiting command hanging on a dead helper.
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(Object.assign(new Error('the screen helper stopped'), { code: 'not_running' }));
      }
      pending.clear();
      if (!wasStopping) {
        fail('helper_exited', `the screen helper stopped (exit ${code})${tail ? `: ${tail.trim()}` : ''}`);
      }
    });
  };

  // Kill a helper process that a newer start()/stop() has already replaced.
  const cleanupSuperseded = (process_) => {
    LIVE.delete(process_);
    if (child === process_) child = null;
    try { process_.kill('SIGKILL'); } catch { /* already gone */ }
  };

  const send = (cmd, args = {}, timeoutMs = CALL_TIMEOUT_MS) => new Promise((resolve, reject) => {
    if (!child) {
      reject(Object.assign(new Error('the screen stream is not running'), { code: 'not_running' }));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error(`the screen helper did not answer the ${cmd} command in time`), { code: 'timeout' }));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`, (error) => {
      if (!error) return;
      clearTimeout(timer);
      pending.delete(id);
      reject(Object.assign(new Error(`the screen helper could not be reached: ${error.message}`), { code: 'helper_failed' }));
    });
  });

  const api = {
    /** Open the portal session and start streaming. Returns the portal's stream description. */
    async start({ fps: requestedFps = 1, maxWidth = 1280, maxHeight = 720, quality = 65, source = 'monitor_or_window', screenMode: requestedMode = 'all' } = {}) {
      if (!helper) throw new Error(`Screen sharing is unavailable: the JARVIS V2 screen helper is not installed. ${REMEDIATION}`);
      if (child) await api.stop();
      const mine = ++generation;
      stopping = false;
      buffer = '';
      tail = '';
      queued = null;
      counts.frames = 0;
      counts.delivered = 0;
      counts.dropped = 0;
      counts.bytes = 0;
      fps = requestedFps;
      screenMode = normalizeScreenMode(requestedMode);
      screenCount = 0;
      setState('starting');
      const process_ = spawnImpl(helper, ['serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
      child = process_;
      LIVE.add(process_);
      wire(process_);
      const startedAtMs = Date.now();
      let reply;
      try {
        reply = await send('start', { fps: requestedFps, maxWidth, maxHeight, quality, source, screenMode }, START_TIMEOUT_MS);
      } catch (error) {
        cleanupSuperseded(process_);
        if (generation === mine) {
          running = false;
          if (state !== 'error') setState('error', { code: error?.code || 'start_failed', message: error?.message || String(error) });
        }
        throw error;
      }
      if (generation !== mine) {
        // A newer start()/stop() owns the stream now: never resurrect this one.
        cleanupSuperseded(process_);
        throw Object.assign(new Error('the screen stream start was superseded'), { code: 'superseded' });
      }
      running = true;
      startedAt = startedAtMs;
      const stream = reply.stream || null;
      screenCount = Number(stream?.screenCount) || (Array.isArray(stream?.streams) ? stream.streams.length : 1);
      setState('active', { stream, screenMode, screenCount });
      log(`screen stream started (mode ${screenMode}, ${screenCount} screen${screenCount === 1 ? '' : 's'}, node ${stream?.nodeId ?? '?'})`);
      return stream;
    },

    async pause() {
      const reply = await send('pause');
      return reply;
    },

    async resume() {
      const reply = await send('resume');
      return reply;
    },

    /** Send the freshest picture now (worth calling when the user starts speaking). */
    async forceFrame() {
      const reply = await send('force_frame');
      return reply;
    },

    async setConfig({ fps: newFps, diffThreshold, heartbeatMs } = {}) {
      const reply = await send('set_config', { fps: newFps, diffThreshold, heartbeatMs });
      if (newFps != null) fps = newFps;
      return reply;
    },

    /** Stop the stream: ask the helper to stop, then make sure the process is gone. Idempotent. */
    async stop() {
      const mine = ++generation;
      const process_ = child;
      if (!process_) {
        running = false;
        if (state !== 'error') setState('idle');
        return;
      }
      stopping = true;
      try { await send('stop', {}, STOP_TIMEOUT_MS); } catch { /* it may already be gone */ }
      await new Promise((resolve) => {
        if (process_.exitCode !== null || process_.signalCode !== null) return resolve();
        const timer = setTimeout(() => { try { process_.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, STOP_TIMEOUT_MS);
        process_.once('close', () => { clearTimeout(timer); resolve(); });
      });
      LIVE.delete(process_);
      if (child === process_) {
        child = null;
        running = false;
      }
      if (generation !== mine) return; // a newer start() owns the stream now
      queued = null;
      stopping = false;
      if (state !== 'error') setState('idle');
      log('screen stream stopped');
    },

    isRunning() {
      return running && child != null;
    },

    stats() {
      const seconds = startedAt ? (Date.now() - startedAt) / 1000 : 0;
      return {
        running: api.isRunning(),
        state,
        screenMode,
        screenCount,
        frames: counts.frames,
        delivered: counts.delivered,
        dropped: counts.dropped,
        bytes: counts.bytes,
        queued: queued ? 1 : 0,
        fps: seconds > 0 ? Number((counts.delivered / seconds).toFixed(2)) : 0,
      };
    },
  };

  return api;
}

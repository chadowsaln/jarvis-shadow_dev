// The screen-stream client talks to `roamies-screen` over JSON lines. These tests stand a fake
// helper in its place, so the protocol, the latest-frame backpressure and the honest failures are
// checked without a desktop portal, PipeWire or a real screen.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { clearScreenToken, createScreenStream, findScreenHelper, normalizeScreenMode, probeScreenStream } from '../live/screen-stream.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-screen-'));
const log = path.join(tmp, 'calls.log');
const helper = path.join(tmp, 'roamies-screen');

// A stand-in for the Rust helper: same modes, same one-line JSON answers, and frames on demand.
await fs.writeFile(helper, `#!/usr/bin/env node
const fs = require('node:fs');
const log = process.env.MOCK_LOG;
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const record = (value) => { if (log) fs.appendFileSync(log, JSON.stringify(value) + '\\n'); };
const mode = process.argv[2];
if (mode === 'probe') {
  process.stdout.write((process.env.MOCK_PROBE || JSON.stringify({ ok: true, backend: 'portal-pipewire-gst', portalVersion: 4, pipewiresrc: true, token: false, remediation: null })) + '\\n');
  process.exit(0);
}
if (mode === 'clear-token') { out({ ok: true, cleared: true }); process.exit(0); }
if (process.env.MOCK_START_ERROR) {
  out({ event: 'error', code: 'portal_denied', message: process.env.MOCK_START_ERROR, remediation: 'Allow screen sharing in the dialog.' });
  process.exit(2);
}
let paused = false;
let timer = null;
let seq = 0;
const total = Number(process.env.MOCK_FRAMES || 3);
const delay = Number(process.env.MOCK_DELAY_MS || 40);
const startFrames = () => {
  clearInterval(timer);
  timer = setInterval(() => {
    if (paused) return;
    seq += 1;
    out({ event: 'frame', seq, ts: Date.now(), width: 2, height: 2, bytes: 9, diff: 0.5, reason: 'change', mime: 'image/jpeg', data: Buffer.from('fake-jpeg').toString('base64') });
    if (seq >= total) clearInterval(timer);
  }, delay);
};
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    record(message);
    if (message.cmd === 'start') {
      const mode = message.screenMode || 'all';
      const count = mode === 'single' ? 1 : Number(process.env.MOCK_SCREEN_COUNT || 1);
      out({ id: message.id, ok: true, stream: { nodeId: 73, width: count > 1 ? 1920 : 1280, height: count > 1 ? 540 : 720, sourceType: 'monitor', tokenSaved: true, screenMode: mode, screenCount: count } });
      if (process.env.MOCK_EXIT_MS) setTimeout(() => process.exit(3), Number(process.env.MOCK_EXIT_MS));
      startFrames();
    } else if (message.cmd === 'pause') {
      paused = true;
      out({ event: 'paused', paused: true });
      out({ id: message.id, ok: true });
    } else if (message.cmd === 'resume') {
      paused = false;
      out({ event: 'paused', paused: false });
      out({ id: message.id, ok: true });
      startFrames();
    } else if (message.cmd === 'force_frame') {
      out({ id: message.id, ok: true });
    } else if (message.cmd === 'set_config') {
      out({ id: message.id, ok: true, config: { fps: message.fps, diffThreshold: message.diffThreshold, heartbeatMs: message.heartbeatMs } });
    } else if (message.cmd === 'stop') {
      clearInterval(timer);
      out({ id: message.id, ok: true });
      setTimeout(() => process.exit(0), 5);
    } else {
      out({ id: message.id, ok: false, reason: 'unknown command' });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`);
await fs.chmod(helper, 0o755);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, timeoutMs = 4000, what = 'the condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const savedEnv = { ...process.env };

try {
  // --- probe: the capabilities come from the helper, and a missing helper is answered, not thrown.
  {
    const probe = await probeScreenStream({ bin: helper });
    assert.equal(probe.ok, true);
    assert.equal(probe.pipewiresrc, true);
    assert.equal(probe.portalVersion, 4);

    const missing = await probeScreenStream({ bin: path.join(tmp, 'no-such-helper') });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /could not run/);

    const cleared = await clearScreenToken({ bin: helper });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);

    assert.equal(findScreenHelper({ env: { ROAMIES_SCREEN: helper, PATH: '' } }), helper, 'ROAMIES_SCREEN wins');
    // Without ROAMIES_SCREEN the answer is a built helper somewhere (a dev build may exist), or null.
    const found = findScreenHelper({ env: { PATH: '' } });
    if (found) await fs.access(found, fs.constants.X_OK);
    // A file that cannot be run is never the answer, even when ROAMIES_SCREEN names it.
    const plain = path.join(tmp, 'not-executable');
    await fs.writeFile(plain, '#!/bin/sh\nexit 0\n');
    await fs.chmod(plain, 0o644);
    assert.notEqual(findScreenHelper({ env: { ROAMIES_SCREEN: plain, PATH: '' } }), plain);
  }

  // --- start → frames → pause → resume → force → set_config → stop, all over one process.
  {
    process.env.MOCK_LOG = log;
    process.env.MOCK_FRAMES = '1000';
    process.env.MOCK_DELAY_MS = '30';
    await fs.writeFile(log, '');
    const seen = [];
    const states = [];
    const errors = [];
    const stream = createScreenStream({
      bin: helper,
      onFrame: (frame) => { seen.push(frame.seq); assert.equal(frame.mime, 'image/jpeg'); assert.ok(frame.data.length > 0); },
      onState: (state) => states.push(state.state),
      onError: (error) => errors.push(error),
    });
    const info = await stream.start({ fps: 1, maxWidth: 800, maxHeight: 600, quality: 50 });
    assert.equal(info.nodeId, 73);
    assert.equal(info.sourceType, 'monitor');
    assert.equal(stream.isRunning(), true);
    await waitFor(() => seen.length >= 2, 4000, 'the first frames');

    await stream.pause();
    await sleep(120);
    const whilePaused = seen.length;
    await sleep(250);
    assert.equal(seen.length, whilePaused, 'no frames arrive while paused');

    await stream.resume();
    await stream.forceFrame();
    await waitFor(() => seen.length > whilePaused, 4000, 'frames after the resume');
    const config = await stream.setConfig({ fps: 0.5, heartbeatMs: 9000 });
    assert.equal(config.ok, true);

    const stats = stream.stats();
    assert.ok(stats.frames >= 2, `frames counted: ${JSON.stringify(stats)}`);
    assert.ok(stats.delivered >= 2, `delivered counted: ${JSON.stringify(stats)}`);
    assert.ok(stats.bytes > 0, 'bytes counted');

    await stream.stop();
    assert.equal(stream.isRunning(), false);
    await stream.stop(); // idempotent

    const calls = (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const commands = calls.map((call) => call.cmd);
    for (const expected of ['start', 'pause', 'resume', 'force_frame', 'set_config', 'stop']) {
      assert.ok(commands.includes(expected), `the helper got ${expected}: ${commands.join(',')}`);
    }
    assert.deepEqual(calls[0], { id: 1, cmd: 'start', fps: 1, maxWidth: 800, maxHeight: 600, quality: 50, source: 'monitor_or_window', screenMode: 'all' });
    assert.ok(states.includes('starting'), `states: ${states.join(',')}`);
    assert.ok(states.includes('active'), `states: ${states.join(',')}`);
    assert.equal(errors.length, 0, `no errors: ${JSON.stringify(errors)}`);
  }

  // --- screenMode normalization and single vs all screens (1-monitor & multi-monitor)
  {
    assert.equal(normalizeScreenMode('all'), 'all');
    assert.equal(normalizeScreenMode('all_screens'), 'all');
    assert.equal(normalizeScreenMode('single'), 'single');
    assert.equal(normalizeScreenMode('single-screen'), 'single');
    assert.equal(normalizeScreenMode(undefined), 'all');

    process.env.MOCK_LOG = log;
    process.env.MOCK_FRAMES = '1';
    process.env.MOCK_SCREEN_COUNT = '2';
    await fs.writeFile(log, '');
    const stream = createScreenStream({ bin: helper });
    const allInfo = await stream.start({ fps: 1, maxWidth: 1920, maxHeight: 1080, source: 'monitor', screenMode: 'all' });
    assert.equal(allInfo.screenMode, 'all');
    assert.equal(allInfo.screenCount, 2);
    assert.equal(stream.stats().screenMode, 'all');
    assert.equal(stream.stats().screenCount, 2);

    const singleInfo = await stream.start({ fps: 1, maxWidth: 1280, maxHeight: 720, source: 'monitor_or_window', screenMode: 'single' });
    assert.equal(singleInfo.screenMode, 'single');
    assert.equal(singleInfo.screenCount, 1);
    assert.equal(stream.stats().screenMode, 'single');
    assert.equal(stream.stats().screenCount, 1);
    await stream.stop();
    delete process.env.MOCK_SCREEN_COUNT;
  }

  // --- backpressure: a slow handler keeps one frame in flight and only the latest waiting.
  {
    process.env.MOCK_FRAMES = '10';
    process.env.MOCK_DELAY_MS = '20';
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const delivered = [];
    const stream = createScreenStream({
      bin: helper,
      onFrame: async (frame) => { delivered.push(frame.seq); await blocked; },
    });
    await stream.start({ fps: 5 });
    await waitFor(() => stream.stats().frames >= 10, 5000, 'all ten frames to arrive');
    const stats = stream.stats();
    assert.equal(delivered.length, 1, 'the first frame is still being handled');
    assert.equal(stats.queued, 1, 'only one frame waits, never a queue');
    assert.ok(stats.dropped >= 8, `the older frames were dropped: ${JSON.stringify(stats)}`);
    release();
    await waitFor(() => stream.stats().delivered >= 2, 3000, 'the latest frame after the handler frees up');
    assert.deepEqual(delivered, [1, 10], 'the latest frame follows, not the backlog');
    await stream.stop();
  }

  // --- a refused consent is reported with its code and remediation, and nothing stays running.
  {
    process.env.MOCK_START_ERROR = 'screen sharing was declined';
    const errors = [];
    const stream = createScreenStream({ bin: helper, onError: (error) => errors.push(error) });
    await assert.rejects(() => stream.start({ fps: 1 }), /declined/);
    assert.equal(stream.isRunning(), false);
    assert.ok(errors.length >= 1, 'onError is told');
    assert.equal(errors[0].code, 'portal_denied');
    assert.match(errors[0].remediation, /Allow screen sharing/);
    delete process.env.MOCK_START_ERROR;
  }

  // --- a helper that dies unexpectedly resets the state and says so.
  {
    process.env.MOCK_EXIT_MS = '60';
    process.env.MOCK_FRAMES = '1000';
    process.env.MOCK_DELAY_MS = '5';
    const errors = [];
    const stream = createScreenStream({ bin: helper, onError: (error) => errors.push(error) });
    await stream.start({ fps: 1 });
    await waitFor(() => errors.length === 1, 4000, 'the unexpected exit to be reported');
    assert.equal(errors[0].code, 'helper_exited');
    assert.equal(stream.isRunning(), false);
    assert.equal(stream.stats().state, 'error');
    await stream.stop();
    delete process.env.MOCK_EXIT_MS;
  }

  // --- stale starts: a start() that resolves after stop() must not resurrect the stream.
  {
    process.env.MOCK_FRAMES = '1000';
    process.env.MOCK_DELAY_MS = '20';
    const stream = createScreenStream({ bin: helper });
    // Attach the rejection handler immediately: the rejection lands while stop() is awaited.
    const staleStart = assert.rejects(stream.start({ fps: 1, screenMode: 'single' }), /superseded|stopped/, 'the superseded start never becomes active');
    await stream.stop();
    await staleStart;
    assert.equal(stream.isRunning(), false);
    assert.equal(stream.stats().state, 'idle');

    // And the same client still works afterwards.
    const info = await stream.start({ fps: 1, screenMode: 'all' });
    assert.equal(info.screenMode, 'all');
    assert.equal(stream.isRunning(), true);
    assert.equal(stream.stats().state, 'active');
    await stream.stop();
    delete process.env.MOCK_FRAMES;
    delete process.env.MOCK_DELAY_MS;
  }
} finally {
  process.env = savedEnv;
  await fs.rm(tmp, { recursive: true, force: true });
}

console.log('live-screen-stream: ok');

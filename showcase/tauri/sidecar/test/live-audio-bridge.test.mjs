// Unit tests for createLiveLinuxPlayer, detectLinuxAec, selectPreferredInputSource, and createLiveAudioBridge (Phase 3 + Wave 2A).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLiveLinuxPlayer } from '../player-linux.mjs';
import { detectLinuxAec, createLiveAudioBridge, selectPreferredInputSource } from '../live/audio-bridge.mjs';

function makeFakeProc() {
  const p = new EventEmitter();
  p.killed = false;
  p.exitCode = null;
  p.killSignal = null;
  p.writes = [];
  p.stdinDestroyed = false;
  p.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write(buf) { p.writes.push(Buffer.from(buf)); return true; },
    destroy() { p.stdinDestroyed = true; this.writable = false; },
  });
  p.stderr = new EventEmitter();
  p.kill = (sig) => { p.killed = true; p.killSignal = sig; };
  queueMicrotask(() => { if (!p.killed) p.emit('spawn'); });
  return p;
}

const settle = () => new Promise((r) => setTimeout(r, 10));

// 1. createLiveLinuxPlayer: spawns pw-play with --media-role Communication, flushes with SIGKILL, respawns cleanly
{
  const spawned = [];
  const player = createLiveLinuxPlayer({
    rate: 24000,
    latencyMs: 40,
    spawnImpl: (bin, args) => {
      const proc = makeFakeProc();
      spawned.push({ bin, args, proc });
      return proc;
    },
  });

  const chunk = Buffer.from([1, 2, 3, 4]);
  player.write(chunk);
  await settle();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, 'pw-play');
  assert.ok(spawned[0].args.includes('--media-role'));
  assert.ok(spawned[0].args.includes('Communication'));
  assert.ok(spawned[0].args.includes('40ms'));
  assert.equal(spawned[0].proc.writes.length, 1);
  assert.equal(player.isPlaying(), true);

  // Instant barge-in flush kills child with SIGKILL and destroys stdin
  player.flush();
  assert.equal(spawned[0].proc.stdinDestroyed, true);
  assert.equal(spawned[0].proc.killSignal, 'SIGKILL');
  assert.equal(player.isPlaying(), false);

  // Subsequent write spawns a fresh low-latency stream
  player.write(chunk);
  await settle();
  assert.equal(spawned.length, 2);
  assert.equal(player.isPlaying(), true);

  // stop() permanently closes player
  player.stop();
  assert.equal(spawned[1].proc.killSignal, 'SIGKILL');
  player.write(chunk);
  await settle();
  assert.equal(spawned.length, 2, 'stopped player must not respawn');
}

// 2. detectLinuxAec classification: PipeWire AEC, headset (source or sink), and bare speakers
{
  const pw = await detectLinuxAec({
    execFileImpl: (bin, args, opts, cb) => cb(null, '42\techo-cancel-source\tPipeWire\ts16le 1ch 48000Hz\tRUNNING\n'),
  });
  assert.equal(pw.aec, 'pipewire');
  assert.equal(pw.safeFullDuplex, true);
  assert.equal(pw.warning, null);

  const hsSource = await detectLinuxAec({
    execFileImpl: (bin, args, opts, cb) => cb(null, '51\tbluez_input.AA_BB.headset\tPipeWire\ts16le\tRUNNING\n'),
  });
  assert.equal(hsSource.aec, 'headset');
  assert.equal(hsSource.safeFullDuplex, true);
  assert.equal(hsSource.warning, null);

  const hsSink = await detectLinuxAec({
    execFileImpl: (bin, args, opts, cb) => {
      if (args.includes('sources')) cb(null, '10\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\tRUNNING\n');
      else cb(null, '11\talsa_output.usb-audio-Headphones\tPipeWire\tRUNNING\n');
    },
  });
  assert.equal(hsSink.aec, 'headset');
  assert.equal(hsSink.safeFullDuplex, true);

  const bare = await detectLinuxAec({
    execFileImpl: (bin, args, opts, cb) => cb(null, '10\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\tRUNNING\n'),
  });
  assert.equal(bare.aec, 'none');
  assert.equal(bare.safeFullDuplex, false);
  assert.ok(bare.warning && bare.warning.includes('headphones'));
}

// 3. selectPreferredInputSource: prefers PipeWire echo-cancel source, falls back to monitor, null if none
{
  const lines = `42\techo-cancel-source\tPipeWire\ts16le 1ch 48000Hz\tRUNNING
51\tbluez_input.AA_BB.headset\tPipeWire\ts16le\tRUNNING
10\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\tRUNNING`;
  const picked = selectPreferredInputSource(lines);
  assert.ok(picked, 'should pick a source');
  assert.equal(picked.name, 'echo-cancel-source');
  assert.equal(picked.isEchoCancel, true);

  const linesNoAec = `51\tbluez_input.AA_BB.headset\tPipeWire\ts16le\tRUNNING
10\talsa_input.pci-0000_00_1f.3.analog-stereo.monitor\tPipeWire\tRUNNING`;
  const picked2 = selectPreferredInputSource(linesNoAec);
  assert.ok(picked2, 'should fall back to monitor');
  assert.equal(picked2.name, 'alsa_input.pci-0000_00_1f.3.analog-stereo.monitor');
  assert.equal(picked2.isEchoCancel, false);

  const empty = selectPreferredInputSource('');
  assert.equal(empty, null, 'empty input returns null');
}

// 4. createLiveAudioBridge: full-duplex, echo-guard, speech-onset forceFrame debounce, barge-in flush, metrics, auto-tuning
{
  let now = 10_000;
  let scheduled = [];
  const pushedAudio = [];
  const writtenAudio = [];
  const levels = [];
  const warnings = [];
  let flushed = 0;
  let forcedFrames = 0;

  const session = { pushAudio: (pcm) => pushedAudio.push(pcm) };
  const player = { write: (b) => writtenAudio.push(b), flush: () => flushed++ };
  const screenStream = { forceFrame: () => forcedFrames++ };

  // 4a. Echo-guard mode (aec: 'none') with default tuning
  const bridge = createLiveAudioBridge({
    session,
    player,
    screenStream,
    detectAecResult: { aec: 'none', safeFullDuplex: false, warning: 'Use headphones' },
    onLevel: (l) => levels.push(l),
    onWarning: (w) => warnings.push(w),
    now: () => now,
    setTimeoutImpl: (fn, ms) => { const entry = { fn, at: now + ms, cleared: false }; scheduled.push(entry); return entry; },
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });

  assert.deepEqual(warnings, ['Use headphones']);

  // Check default tuning for 'none' mode
  const m0 = bridge.getMetrics();
  assert.equal(m0.aecMode, 'none');
  assert.equal(m0.bargeInMs, 240);
  assert.equal(m0.bargeThreshold, 0.62);
  assert.equal(m0.echoTailMs, 350);
  assert.equal(m0.echoGuard, 'auto');
  assert.equal(m0.interruptedWhileSpeaking, 0);

  // Model starts speaking
  const loudPcm = Buffer.alloc(64);
  for (let i = 0; i < 32; i++) loudPcm.writeInt16LE(12000, i * 2);
  bridge.handleModelAudio(loudPcm);
  assert.equal(bridge.modelSpeaking, true);
  assert.equal(writtenAudio.length, 1);
  assert.equal(levels.at(-1).source, 'model');
  assert.ok(levels.at(-1).level > 0.3);

  // Low-level mic echo while model speaking -> suppressed, metrics incremented
  bridge.handleMicChunk({ pcm: 'echo-chunk', level: 0.25 });
  assert.equal(pushedAudio.length, 0, 'low-level echo must be suppressed when aec is none');
  let m = bridge.getMetrics();
  assert.equal(m.selfInterruptSuppressed, 1, 'selfInterruptSuppressed increments on suppressed echo');
  assert.equal(m.totalFramesWhileSpeaking, 1, 'totalFramesWhileSpeaking increments while model speaks');

  // One loud chunk is speaker echo, not a person: letting it through made Gemini interrupt the model and the
  // player flush mid-word (the "sound stutters while the mic is open" report).
  bridge.handleMicChunk({ pcm: 'echo-spike', level: 0.72 });
  assert.equal(pushedAudio.length, 0, 'a single loud chunk must not barge in');
  m = bridge.getMetrics();
  // The loud chunk (0.72) is above bargeThreshold, so it starts a loud run but doesn't reach bargeInMs yet.
  // It is NOT counted as selfInterruptSuppressed (which only counts below-threshold frames).
  assert.equal(m.selfInterruptSuppressed, 1, 'loud chunk starts a run but is not below-threshold suppressed');
  assert.equal(m.totalFramesWhileSpeaking, 2, 'both frames counted while model speaks');

  // A person keeps talking: after bargeInMs of loud chunks the mic goes through.
  for (let i = 0; i < 6; i++) {
    now += 40;
    bridge.handleMicChunk({ pcm: `barge-${i}`, level: 0.72 });
  }
  assert.deepEqual(pushedAudio, ['barge-5'], 'sustained loud speech barges in after bargeInMs');
  m = bridge.getMetrics();
  assert.equal(m.realBargeInCount, 1, 'realBargeInCount increments on genuine barge-in');

  // A quiet chunk resets the run, so echo bursts with gaps never barge in.
  pushedAudio.length = 0;
  bridge.handleMicChunk({ pcm: 'gap', level: 0.05 });
  now += 40;
  bridge.handleMicChunk({ pcm: 'spike-again', level: 0.72 });
  assert.equal(pushedAudio.length, 0, 'an echo burst with gaps never barges in');

  // Synchronous barge-in flush on handleInterrupted()
  bridge.handleInterrupted();
  assert.equal(flushed, 1);
  assert.equal(bridge.modelSpeaking, false);

  // Speech onset triggers screenStream.forceFrame() after >800ms quiet, with 2s debounce
  bridge.handleMicChunk({ pcm: 'q1', level: 0.02 }); // quiet at t=10000
  now += 900; // > 800ms quiet
  bridge.handleMicChunk({ pcm: 'speak1', level: 0.35 });
  assert.equal(forcedFrames, 1, 'speech onset after >800ms quiet triggers forceFrame');

  // Quiet again for 900ms, then speak within 2s debounce -> must NOT re-trigger yet
  bridge.handleMicChunk({ pcm: 'q2', level: 0.01 });
  now += 900;
  bridge.handleMicChunk({ pcm: 'speak2', level: 0.40 });
  assert.equal(forcedFrames, 1, '2s debounce suppresses duplicate forceFrame');

  // Quiet >800ms and past 2s debounce -> triggers again
  bridge.handleMicChunk({ pcm: 'q3', level: 0.01 });
  now += 2100;
  bridge.handleMicChunk({ pcm: 'speak3', level: 0.40 });
  assert.equal(forcedFrames, 2);

  // modelTurnEnd clears modelSpeaking after 250ms drain grace
  bridge.handleModelAudio(loudPcm);
  assert.equal(bridge.modelSpeaking, true);
  bridge.modelTurnEnd();
  now += 250 + 350; // 250ms drain grace + 350ms acoustic echo tail
  for (const s of scheduled) { if (!s.cleared) s.fn(); }
  assert.equal(bridge.modelSpeaking, false);

  // Regression: faster-than-realtime model audio keeps echo guard active until buffered speaker playback finishes
  scheduled.length = 0;
  pushedAudio.length = 0;
  const twoSecPcm = Buffer.alloc(48000 * 2); // 2000ms at 24 kHz s16le (48 bytes/ms)
  bridge.handleModelAudio(twoSecPcm);
  bridge.modelTurnEnd();
  assert.ok(scheduled.at(-1).at >= now + 2250, 'turnEnd delay waits for queued 2s playback + 250ms tail');
  now += 300; // only 300ms elapsed; speaker still has ~1.7s left to play
  bridge.handleMicChunk({ pcm: 'speaker-bleed', level: 0.50 });
  assert.equal(pushedAudio.length, 0, 'speaker echo must remain suppressed while buffered audio is still playing');
  now += 2100; // reach playback end + echo tail
  for (const s of scheduled) { if (!s.cleared) s.fn(); }
  assert.equal(bridge.modelSpeaking, false);

  // 4b. Full-duplex mode (aec: 'pipewire') forwards all mic chunks even while model speaks
  pushedAudio.length = 0;
  bridge.setAec({ aec: 'pipewire', safeFullDuplex: true, warning: null });
  bridge.handleModelAudio(loudPcm);
  bridge.handleMicChunk({ pcm: 'soft-speech', level: 0.22 });
  assert.deepEqual(pushedAudio, ['soft-speech'], 'full-duplex mode forwards soft speech while model speaks');
  m = bridge.getMetrics();
  assert.equal(m.aecMode, 'pipewire', 'metrics reflect new aec mode');
  assert.equal(m.bargeInMs, 120, 'auto-tuned bargeInMs for pipewire');
  assert.equal(m.bargeThreshold, 0.55, 'auto-tuned bargeThreshold for pipewire');
  assert.equal(m.echoTailMs, 150, 'auto-tuned echoTailMs for pipewire');

  // 4c. Metrics reset works
  bridge.resetMetrics();
  m = bridge.getMetrics();
  assert.equal(m.selfInterruptSuppressed, 0);
  assert.equal(m.realBargeInCount, 0);
  assert.equal(m.totalFramesWhileSpeaking, 0);
  assert.equal(m.interruptedWhileSpeaking, 0);

  bridge.stop();
  assert.equal(bridge.modelSpeaking, false);
}

// 5. Constructor overrides win over auto-tuning
{
  let now = 1000;
  const bridge = createLiveAudioBridge({
    session: { pushAudio: () => {} },
    player: { write: () => {}, flush: () => {} },
    detectAecResult: { aec: 'pipewire', safeFullDuplex: true },
    now: () => now,
    setTimeoutImpl: (fn, ms) => ({ fn, at: now + ms, cleared: false }),
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
    // Explicit overrides should win
    bargeInMs: 500,
    bargeThreshold: 0.99,
    echoTailMs: 1000,
  });
  const m = bridge.getMetrics();
  assert.equal(m.bargeInMs, 500, 'constructor bargeInMs override wins');
  assert.equal(m.bargeThreshold, 0.99, 'constructor bargeThreshold override wins');
  assert.equal(m.echoTailMs, 1000, 'constructor echoTailMs override wins');
}

// 6. headset mode auto-tuning
{
  let now = 1000;
  const bridge = createLiveAudioBridge({
    session: { pushAudio: () => {} },
    player: { write: () => {}, flush: () => {} },
    detectAecResult: { aec: 'headset', safeFullDuplex: true },
    now: () => now,
    setTimeoutImpl: (fn, ms) => ({ fn, at: now + ms, cleared: false }),
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });
  const m = bridge.getMetrics();
  assert.equal(m.aecMode, 'headset');
  assert.equal(m.bargeInMs, 160, 'headset bargeInMs');
  assert.equal(m.bargeThreshold, 0.58, 'headset bargeThreshold');
  assert.equal(m.echoTailMs, 200, 'headset echoTailMs');
}

// 7. echoGuard="strict" mode: suppresses ALL mic chunks while modelSpeaking || inTail
{
  let now = 1000;
  let scheduled = [];
  const pushedAudio = [];
  const session = { pushAudio: (pcm) => pushedAudio.push(pcm) };
  const player = { write: () => {}, flush: () => {} };
  const screenStream = { forceFrame: () => {} };

  const bridge = createLiveAudioBridge({
    session,
    player,
    screenStream,
    echoGuard: 'strict',
    detectAecResult: { aec: 'none', safeFullDuplex: false, warning: 'Use headphones' },
    now: () => now,
    setTimeoutImpl: (fn, ms) => { const entry = { fn, at: now + ms, cleared: false }; scheduled.push(entry); return entry; },
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });

  const loudPcm = Buffer.alloc(64);
  for (let i = 0; i < 32; i++) loudPcm.writeInt16LE(12000, i * 2);
  bridge.handleModelAudio(loudPcm);
  assert.equal(bridge.modelSpeaking, true);

  // Even very loud mic input should be suppressed in strict mode
  bridge.handleMicChunk({ pcm: 'loud-echo', level: 0.95 });
  assert.equal(pushedAudio.length, 0, 'strict mode suppresses loud echo');

  // Quiet mic input also suppressed
  bridge.handleMicChunk({ pcm: 'quiet-echo', level: 0.10 });
  assert.equal(pushedAudio.length, 0, 'strict mode suppresses quiet echo');

  // Check metrics
  let m = bridge.getMetrics();
  assert.equal(m.selfInterruptSuppressed, 2, 'strict mode counts all suppressed frames');
  assert.equal(m.echoGuard, 'strict');

  // After handleInterrupted, mic should pass through again
  bridge.handleInterrupted();
  m = bridge.getMetrics();
  assert.ok(m.interruptedWhileSpeaking >= 1, 'interruptedWhileSpeaking incremented');

  pushedAudio.length = 0;
  bridge.handleMicChunk({ pcm: 'real-speech', level: 0.70 });
  assert.deepEqual(pushedAudio, ['real-speech'], 'mic passes through after handleInterrupted');

  bridge.stop();
}

// 8. echoGuard="auto" with sustained speaker echo at 0.65-0.75 RMS for 300ms+ (must be suppressed)
{
  let now = 1000;
  let scheduled = [];
  const pushedAudio = [];
  const session = { pushAudio: (pcm) => pushedAudio.push(pcm) };
  const player = { write: () => {}, flush: () => {} };
  const screenStream = { forceFrame: () => {} };

  const bridge = createLiveAudioBridge({
    session,
    player,
    screenStream,
    echoGuard: 'auto',
    detectAecResult: { aec: 'none', safeFullDuplex: false, warning: 'Use headphones' },
    now: () => now,
    setTimeoutImpl: (fn, ms) => { const entry = { fn, at: now + ms, cleared: false }; scheduled.push(entry); return entry; },
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });

  // Send ~400ms of LOUD model audio so modelEnergy builds up enough to raise adaptive threshold above 0.70
  // 400ms at 24kHz = 400 * 48 = 19200 bytes
  // Use amplitude 28000 (RMS ~0.85) so attackAlpha=0.35 gives modelEnergy ~0.30, threshold ~0.70
  const loudPcm = Buffer.alloc(19200);
  for (let i = 0; i < 9600; i++) loudPcm.writeInt16LE(28000, i * 2);
  bridge.handleModelAudio(loudPcm);
  assert.equal(bridge.modelSpeaking, true);

  // Simulate sustained speaker echo at 0.70 RMS for ~300ms (8 chunks @ 40ms = 320ms)
  // This should NOT barge in because adaptive threshold will be raised by modelEnergy
  for (let i = 0; i < 8; i++) {
    now += 40;
    bridge.handleMicChunk({ pcm: `echo-${i}`, level: 0.70 });
    assert.equal(pushedAudio.length, 0, `echo chunk ${i} at 0.70 RMS must be suppressed by adaptive threshold`);
  }

  let m = bridge.getMetrics();
  assert.equal(m.selfInterruptSuppressed, 8, 'all 8 echo chunks suppressed');
  assert.equal(m.realBargeInCount, 0, 'no real barge-in yet');
  assert.ok(m.modelEnergy > 0, 'modelEnergy should be tracked');

  // Now simulate real loud barge-in (close-mic human speech at 0.90 RMS sustained)
  // This should overcome the adaptive threshold and barge in after bargeInMs (240ms = 6 chunks)
  for (let i = 0; i < 8; i++) {
    now += 40;
    bridge.handleMicChunk({ pcm: `barge-${i}`, level: 0.90 });
  }
  // Barge-in occurs at chunk 5 (6th chunk, 240ms) because bargeInMs=240
  assert.deepEqual(pushedAudio, ['barge-5', 'barge-6', 'barge-7'], 'real loud barge-in overcomes adaptive threshold after bargeInMs');
  m = bridge.getMetrics();
  assert.ok(m.realBargeInCount >= 1, 'real barge-in counted');

  bridge.stop();
}

// 9. pipewire/headset fast full-duplex <=300ms still works (echo guard disabled for those modes)
{
  let now = 1000;
  const pushedAudio = [];
  const session = { pushAudio: (pcm) => pushedAudio.push(pcm) };
  const player = { write: () => {}, flush: () => {} };
  const screenStream = { forceFrame: () => {} };

  // Test pipewire mode
  const bridgePw = createLiveAudioBridge({
    session,
    player,
    screenStream,
    echoGuard: 'auto',
    detectAecResult: { aec: 'pipewire', safeFullDuplex: true, warning: null },
    now: () => now,
    setTimeoutImpl: (fn, ms) => ({ fn, at: now + ms, cleared: false }),
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });

  const loudPcm = Buffer.alloc(64);
  for (let i = 0; i < 32; i++) loudPcm.writeInt16LE(12000, i * 2);
  bridgePw.handleModelAudio(loudPcm);
  bridgePw.handleMicChunk({ pcm: 'soft-speech-pw', level: 0.22 });
  assert.deepEqual(pushedAudio, ['soft-speech-pw'], 'pipewire full-duplex forwards soft speech');
  let m = bridgePw.getMetrics();
  assert.equal(m.aecMode, 'pipewire');
  assert.equal(m.safeFullDuplex, true);

  // Test headset mode
  pushedAudio.length = 0;
  const bridgeHs = createLiveAudioBridge({
    session,
    player,
    screenStream,
    echoGuard: 'auto',
    detectAecResult: { aec: 'headset', safeFullDuplex: true, warning: null },
    now: () => now,
    setTimeoutImpl: (fn, ms) => ({ fn, at: now + ms, cleared: false }),
    clearTimeoutImpl: (e) => { if (e) e.cleared = true; },
  });

  bridgeHs.handleModelAudio(loudPcm);
  bridgeHs.handleMicChunk({ pcm: 'soft-speech-hs', level: 0.22 });
  assert.deepEqual(pushedAudio, ['soft-speech-hs'], 'headset full-duplex forwards soft speech');
  m = bridgeHs.getMetrics();
  assert.equal(m.aecMode, 'headset');
  assert.equal(m.safeFullDuplex, true);

  bridgePw.stop();
  bridgeHs.stop();
}

// 10. selectPreferredInputSource integration: verify it's called and logged
{
  const lines = `42\techo-cancel-source\tPipeWire\ts16le 1ch 48000Hz\tRUNNING
10\talsa_input.pci-0000_00_1f.3.analog-stereo.monitor\tPipeWire\tRUNNING`;
  const picked = selectPreferredInputSource(lines);
  assert.ok(picked, 'should pick echo-cancel source');
  assert.equal(picked.isEchoCancel, true);
  assert.equal(picked.name, 'echo-cancel-source');
  assert.equal(picked.index, '42');
}

console.log('live-audio-bridge tests: all passed');
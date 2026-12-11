// Unit tests for createLiveLinuxPlayer, detectLinuxAec, and createLiveAudioBridge (Phase 3).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLiveLinuxPlayer } from '../player-linux.mjs';
import { detectLinuxAec, createLiveAudioBridge } from '../live/audio-bridge.mjs';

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

// 3. createLiveAudioBridge: full-duplex, echo-guard, speech-onset forceFrame debounce, barge-in flush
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

  // 3a. Echo-guard mode (aec: 'none')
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

  // Model starts speaking
  const loudPcm = Buffer.alloc(64);
  for (let i = 0; i < 32; i++) loudPcm.writeInt16LE(12000, i * 2);
  bridge.handleModelAudio(loudPcm);
  assert.equal(bridge.modelSpeaking, true);
  assert.equal(writtenAudio.length, 1);
  assert.equal(levels.at(-1).source, 'model');
  assert.ok(levels.at(-1).level > 0.3);

  // Low-level mic echo while model speaking -> suppressed
  bridge.handleMicChunk({ pcm: 'echo-chunk', level: 0.25 });
  assert.equal(pushedAudio.length, 0, 'low-level echo must be suppressed when aec is none');

  // One loud chunk is speaker echo, not a person: letting it through made Gemini interrupt the model and the
  // player flush mid-word (the "sound stutters while the mic is open" report).
  bridge.handleMicChunk({ pcm: 'echo-spike', level: 0.72 });
  assert.equal(pushedAudio.length, 0, 'a single loud chunk must not barge in');

  // A person keeps talking: after bargeInMs of loud chunks the mic goes through.
  for (let i = 0; i < 6; i++) {
    now += 40;
    bridge.handleMicChunk({ pcm: `barge-${i}`, level: 0.72 });
  }
  assert.deepEqual(pushedAudio, ['barge-5'], 'sustained loud speech barges in after bargeInMs');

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

  // 3b. Full-duplex mode (aec: 'pipewire') forwards all mic chunks even while model speaks
  pushedAudio.length = 0;
  bridge.setAec({ aec: 'pipewire', safeFullDuplex: true, warning: null });
  bridge.handleModelAudio(loudPcm);
  bridge.handleMicChunk({ pcm: 'soft-speech', level: 0.22 });
  assert.deepEqual(pushedAudio, ['soft-speech'], 'full-duplex mode forwards soft speech while model speaks');

  bridge.stop();
  assert.equal(bridge.modelSpeaking, false);
}

console.log('live-audio-bridge tests: all passed');

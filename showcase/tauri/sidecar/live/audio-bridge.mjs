import { execFile } from 'node:child_process';

function classifyAecOutput(text) {
  const out = String(text || '').toLowerCase();
  if (/echo-cancel|aec/.test(out)) return { aec: 'pipewire', safeFullDuplex: true, warning: null };
  if (/headphones|headset|bluetooth|usb-audio/.test(out)) return { aec: 'headset', safeFullDuplex: true, warning: null };
  return null;
}

export async function detectLinuxAec({ execFileImpl = execFile } = {}) {
  const run = (args) => new Promise((resolve) => {
    execFileImpl('pactl', args, { timeout: 1500 }, (err, stdout) => {
      resolve({ err, stdout: String(stdout || '') });
    });
  });
  const sources = await run(['list', 'short', 'sources']);
  const fromSources = classifyAecOutput(sources.stdout);
  if (fromSources) return fromSources;
  if (!sources.err) {
    const sinks = await run(['list', 'short', 'sinks']);
    const fromSinks = classifyAecOutput(sinks.stdout);
    if (fromSinks) return fromSinks;
  }
  return {
    aec: 'none',
    safeFullDuplex: false,
    warning: 'Using speakers without echo cancellation; headphones recommended to prevent self-interruption.',
  };
}

/**
 * Pick the best input source from `pactl list short sources` output.
 * Prefers a PipeWire echo-cancel source (name contains 'echo-cancel' or 'aec').
 * Falls back to any monitor source if no echo-cancel source exists.
 * Returns { name, index, isEchoCancel } or null if no suitable source.
 */
export function selectPreferredInputSource(sourceLines) {
  const lines = String(sourceLines ?? '').trim().split('\n').filter(Boolean);
  let echoCancel = null;
  let firstMonitor = null;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const index = parts[0];
    const name = parts[1];
    const lname = name.toLowerCase();
    if (/echo-cancel|aec/.test(lname)) {
      echoCancel = { name, index, isEchoCancel: true };
      break;
    }
    if (!firstMonitor && /\.monitor$/.test(lname)) {
      firstMonitor = { name, index, isEchoCancel: false };
    }
  }
  return echoCancel ?? firstMonitor ?? null;
}

// A speaker echo can reach the mic above the barge-in level for one or two chunks (a consonant, a door slam).
// Passing that straight to Gemini makes it "hear" a user who is not there, mark the turn interrupted, and the
// player is flushed mid-word: the model's voice stutters while the mic is open. A person talking into the mic
// keeps the level up for longer than this, so the guard waits for a run of loud chunks before it lets a
// barge-in through.
const BARGE_LEVEL = 0.62;
const BARGE_IN_MS = 240;

/** Default tuning per AEC mode. */
const AEC_TUNING = {
  pipewire: { bargeInMs: 120, bargeThreshold: 0.55, echoTailMs: 150 },
  headset:  { bargeInMs: 160, bargeThreshold: 0.58, echoTailMs: 200 },
  none:     { bargeInMs: 240, bargeThreshold: 0.62, echoTailMs: 350 },
};

function applyAecTuning(aecMode, explicitOverrides = {}) {
  const base = AEC_TUNING[aecMode] ?? AEC_TUNING.none;
  return {
    bargeInMs: explicitOverrides.bargeInMs ?? base.bargeInMs,
    bargeThreshold: explicitOverrides.bargeThreshold ?? base.bargeThreshold,
    echoTailMs: explicitOverrides.echoTailMs ?? base.echoTailMs,
  };
}

export function createLiveAudioBridge({
  session,
  player,
  screenStream = null,
  echoGuard = 'auto',
  echoTailMs,
  bargeInMs,
  bargeThreshold,
  onLevel = () => {},
  onWarning = () => {},
  log = () => {},
  detectAecResult = null,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let aec = detectAecResult?.aec || 'none';
  let safeFullDuplex = detectAecResult?.safeFullDuplex || false;
  if (detectAecResult?.warning) onWarning(detectAecResult.warning);

  // Auto-tune parameters based on detected AEC mode, then apply explicit constructor overrides.
  const explicitOverrides = {};
  if (echoTailMs !== undefined) explicitOverrides.echoTailMs = echoTailMs;
  if (bargeInMs !== undefined) explicitOverrides.bargeInMs = bargeInMs;
  if (bargeThreshold !== undefined) explicitOverrides.bargeThreshold = bargeThreshold;
  const tuned = applyAecTuning(aec, explicitOverrides);
  echoTailMs = tuned.echoTailMs;
  bargeInMs = tuned.bargeInMs;
  bargeThreshold = tuned.bargeThreshold;

  let modelSpeaking = false;
  let lastModelAudioAt = 0;
  let playbackEndAt = 0;
  let lastForceFrameAt = -Infinity;
  let quietSince = now();
  let wasQuiet = true;
  let turnEndTimer = null;
  let loudRunMs = 0;
  let lastMicAt = 0;
  let echoSkipped = 0;

  // Metrics
  let selfInterruptSuppressed = 0;
  let realBargeInCount = 0;
  let totalFramesWhileSpeaking = 0;

  function handleMicChunk({ pcm, level }) {
    onLevel({ source: 'mic', level });
    const t = now();
    // The gap since the previous chunk is the chunk length, unless the caller delivered two at one instant.
    const micGap = lastMicAt ? t - lastMicAt : 40;
    lastMicAt = t;
    // speech onset detection
    if (level > 0.18) {
      if (wasQuiet && t - quietSince > 800) {
        if (t - lastForceFrameAt > 2000) {
          screenStream?.forceFrame?.();
          lastForceFrameAt = t;
        }
      }
      wasQuiet = false;
    } else {
      if (!wasQuiet) quietSince = t;
      wasQuiet = true;
    }

    // echo guard: while the model is speaking, or during the short acoustic tail after its last
    // queued audio has played, keep quiet mic input out (speaker echo), and let a barge-in through only
    // after the loud run lasts bargeInMs. Without the tail the model heard its own delayed output and cut
    // the user off; without the run a single echo spike cut the model's own voice instead.
    if (aec === 'none' && echoGuard !== 'off') {
      const inTail = t < playbackEndAt + echoTailMs;
      if (modelSpeaking || inTail) {
        totalFramesWhileSpeaking++;
        if (level < bargeThreshold) {
          loudRunMs = 0;
          echoSkipped++;
          selfInterruptSuppressed++;
          return;
        }
        loudRunMs += Math.min(120, Math.max(20, micGap));
        if (loudRunMs < bargeInMs) {
          echoSkipped++;
          return;
        }
        if (echoSkipped > 0) {
          log('live_barge_in', { afterMs: Math.round(loudRunMs), echoSkipped });
          echoSkipped = 0;
        }
        realBargeInCount++;
      } else {
        loudRunMs = 0;
      }
    } else {
      loudRunMs = 0;
    }
    session?.pushAudio?.(pcm);
  }

  function handleModelAudio(pcmBuf) {
    modelSpeaking = true;
    const t = now();
    lastModelAudioAt = t;
    if (turnEndTimer) { clearTimeoutImpl(turnEndTimer); turnEndTimer = null; }
    // compute rms level
    const buf = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf, 'base64');
    // Gemini Live delivers 24 kHz 16-bit mono PCM (48 bytes/ms) faster than real time.
    // Track when queued audio actually finishes playing out of the speakers so echo guard stays up.
    playbackEndAt = Math.max(playbackEndAt, t) + (buf.length / 48);
    let sum = 0;
    const samples = Math.floor(buf.length / 2);
    for (let i = 0; i < samples; i++) {
      const v = buf.readInt16LE(i * 2) / 32768;
      sum += v * v;
    }
    const rms = samples ? Math.sqrt(sum / samples) : 0;
    onLevel({ source: 'model', level: rms });
    player?.write?.(pcmBuf);
  }

  function handleInterrupted() {
    modelSpeaking = false;
    playbackEndAt = 0;
    loudRunMs = 0;
    echoSkipped = 0;
    if (turnEndTimer) { clearTimeoutImpl(turnEndTimer); turnEndTimer = null; }
    player?.flush?.();
  }

  function modelTurnEnd() {
    if (turnEndTimer) clearTimeoutImpl(turnEndTimer);
    const remainingMs = Math.max(0, Math.ceil(playbackEndAt - now()));
    const delayMs = remainingMs + 250;
    turnEndTimer = setTimeoutImpl(() => {
      turnEndTimer = null;
      const t = now();
      if (t - lastModelAudioAt >= 250 && t >= playbackEndAt + echoTailMs) modelSpeaking = false;
    }, delayMs + echoTailMs);
  }

  function stop() {
    modelSpeaking = false;
    playbackEndAt = 0;
    loudRunMs = 0;
    echoSkipped = 0;
    if (turnEndTimer) { clearTimeoutImpl(turnEndTimer); turnEndTimer = null; }
    player?.flush?.();
  }

  function getMetrics() {
    return {
      selfInterruptSuppressed,
      realBargeInCount,
      totalFramesWhileSpeaking,
      aecMode: aec,
      safeFullDuplex,
      bargeInMs,
      bargeThreshold,
      echoTailMs,
    };
  }

  function resetMetrics() {
    selfInterruptSuppressed = 0;
    realBargeInCount = 0;
    totalFramesWhileSpeaking = 0;
  }

  return {
    handleMicChunk,
    handleModelAudio,
    handleInterrupted,
    modelTurnEnd,
    stop,
    get modelSpeaking() { return modelSpeaking; },
    get safeFullDuplex() { return safeFullDuplex; },
    setAec: (r) => {
      const prevAec = aec;
      aec = r.aec;
      safeFullDuplex = !!r.safeFullDuplex;
      if (r.warning) onWarning(r.warning);
      // Re-tune when AEC mode changes (unless caller overrides via setAec with explicit params later)
      if (aec !== prevAec) {
        const tuned = applyAecTuning(aec);
        bargeInMs = tuned.bargeInMs;
        bargeThreshold = tuned.bargeThreshold;
        echoTailMs = tuned.echoTailMs;
      }
    },
    getMetrics,
    resetMetrics,
  };
}
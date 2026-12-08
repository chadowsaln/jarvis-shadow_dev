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

export function createLiveAudioBridge({
  session,
  player,
  screenStream = null,
  echoGuard = 'auto',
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

  let modelSpeaking = false;
  let lastModelAudioAt = 0;
  let playbackEndAt = 0;
  let lastForceFrameAt = -Infinity;
  let quietSince = now();
  let wasQuiet = true;
  let turnEndTimer = null;

  function handleMicChunk({ pcm, level }) {
    onLevel({ source: 'mic', level });
    const t = now();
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

    // echo guard
    if (aec === 'none' && echoGuard !== 'off' && modelSpeaking) {
      if (level < 0.62) return; // suppress speaker echo while allowing clear human barge-in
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
      if (t - lastModelAudioAt >= 250 && t >= playbackEndAt) modelSpeaking = false;
    }, delayMs);
  }

  function stop() {
    modelSpeaking = false;
    playbackEndAt = 0;
    if (turnEndTimer) { clearTimeoutImpl(turnEndTimer); turnEndTimer = null; }
    player?.flush?.();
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
      aec = r.aec;
      safeFullDuplex = !!r.safeFullDuplex;
      if (r.warning) onWarning(r.warning);
    },
  };
}
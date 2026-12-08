// Plays spoken replies directly to the system audio server (PipeWire, PulseAudio, or ALSA) on Linux.
// Bypasses WebKitGTK WebAudio restrictions (autoplay policies, suspended AudioContext, transparent click-through
// window activation requirements) and prevents competing multi-webview audio streams.
import { spawn } from 'node:child_process';

// A missing binary is reported asynchronously ('error' on the child), so a try/catch around spawn()
// can never fall through to the next player. Wait for 'spawn' before believing a candidate, and try
// the next one only on a real error. Bytes that arrive while the first working player opens are kept
// (bounded) and written as soon as it is ready.
const MAX_QUEUED_BYTES = 256 * 1024;

function openFirst(candidates, spawnImpl, log) {
  return new Promise((resolve) => {
    let index = 0;
    const tryNext = () => {
      if (index >= candidates.length) return resolve(null);
      const c = candidates[index++];
      let child;
      try {
        child = spawnImpl(c.bin, c.args, { stdio: ['pipe', 'ignore', 'pipe'] });
      } catch (err) {
        log('player_spawn_error', { bin: c.bin, err: err?.message || String(err) });
        return tryNext();
      }
      let settled = false;
      child.stdin?.on('error', () => {});
      child.stderr?.on('data', (d) => log('player_stderr', { bin: c.bin, err: String(d).slice(0, 100) }));
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        // A player that dies later is reported, but it is not a reason to switch players.
        child.on('error', (err) => log('player_error', { bin: c.bin, err: err.message }));
        resolve({ child, bin: c.bin });
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        log('player_error', { bin: c.bin, err: err.message });
        try { child.kill?.(); } catch { /* it never started */ }
        tryNext();
      });
    };
    tryNext();
  });
}

function pushBounded(queue, buf) {
  queue.push(buf);
  let total = queue.reduce((sum, chunk) => sum + chunk.length, 0);
  while (total > MAX_QUEUED_BYTES && queue.length > 1) {
    total -= queue.shift().length;
  }
}

function writeAll(queue, proc) {
  for (const chunk of queue) {
    try { proc.stdin?.write(chunk); } catch { /* the next chunk may still go */ }
  }
}

export function createLinuxPlayer({ log = () => {}, spawnImpl = spawn } = {}) {
  let proc = null;
  let currentId = null;
  let currentRate = 0;
  let currentBin = null;
  let opening = false;
  let openGen = 0;
  let stopped = false;
  let queue = [];

  function killProc() {
    if (proc) {
      try { proc.stdin?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      proc = null;
    }
    currentBin = null;
  }

  function openFor(rate) {
    if (proc || opening) return;
    opening = true;
    const gen = ++openGen;
    const candidates = [
      { bin: 'pw-play', args: ['--raw', '--rate', String(rate), '--channels', '1', '--format', 's16', '-'] },
      { bin: 'paplay', args: ['--raw', `--rate=${rate}`, '--channels=1', '--format=s16le'] },
      { bin: 'aplay', args: ['-t', 'raw', '-r', String(rate), '-c', '1', '-f', 'S16_LE', '-'] },
    ];
    openFirst(candidates, spawnImpl, log).then((found) => {
      if (gen !== openGen) {
        if (found) {
          try { found.child.stdin?.destroy(); } catch {}
          try { found.child.kill('SIGKILL'); } catch {}
        }
        return;
      }
      opening = false;
      if (!found) { queue = []; return; }
      if (stopped) {
        try { found.child.stdin?.destroy(); } catch {}
        try { found.child.kill('SIGKILL'); } catch {}
        queue = [];
        return;
      }
      proc = found.child;
      currentBin = found.bin;
      log('player_started', { id: currentId, bin: currentBin, rate: currentRate });
      writeAll(queue, proc);
      queue = [];
    });
  }

  function stop() {
    stopped = true;
    openGen++;
    opening = false;
    queue = [];
    killProc();
    currentId = null;
    currentRate = 0;
  }

  function play(id, pcm, rate = 24000) {
    if (!pcm) return;
    const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm, 'base64');
    if (!buf.length) return;

    if (currentId !== id || currentRate !== rate) {
      openGen++;
      killProc();
      queue = [];
      currentId = id;
      currentRate = rate;
      stopped = false;
      opening = false;
    }

    if (!proc) {
      pushBounded(queue, buf);
      openFor(rate);
      return;
    }
    if (proc.killed || proc.exitCode !== null) {
      proc = null;
      pushBounded(queue, buf);
      openFor(rate);
      return;
    }

    if (proc.stdin && proc.stdin.writable) {
      try {
        proc.stdin.write(buf);
      } catch (err) {
        log('player_write_error', { id, err: err.message });
      }
    }
  }

  function end(id) {
    if (currentId === id && proc?.stdin) {
      try { proc.stdin.end(); } catch {}
    }
  }

  return { play, end, stop };
}

export function createLiveLinuxPlayer({ rate = 24000, latencyMs = 40, spawnImpl = spawn, log = () => {} } = {}) {
  let proc = null;
  let currentBin = null;
  let closed = false;
  let opening = false;
  let openGen = 0;
  let queue = [];

  function candidates() {
    return [
      { bin: 'pw-play', args: ['--raw', '--rate', String(rate), '--channels', '1', '--format', 's16', '--latency', `${latencyMs}ms`, '--media-role', 'Communication', '-'] },
      { bin: 'paplay', args: ['--raw', `--rate=${rate}`, '--channels=1', '--format=s16le', `--latency-msec=${latencyMs}`, '--property=media.role=phone', '-'] },
      { bin: 'aplay', args: ['-t', 'raw', '-r', String(rate), '-c', '1', '-f', 'S16_LE', '--buffer-time=40000', '-'] },
    ];
  }

  function open() {
    if (proc || opening) return;
    opening = true;
    const gen = ++openGen;
    openFirst(candidates(), spawnImpl, log).then((found) => {
      if (gen !== openGen) {
        if (found) {
          try { found.child.stdin?.destroy(); } catch {}
          try { found.child.kill('SIGKILL'); } catch {}
        }
        return;
      }
      opening = false;
      if (!found) { queue = []; return; }
      if (closed) {
        try { found.child.stdin?.destroy(); } catch {}
        try { found.child.kill('SIGKILL'); } catch {}
        queue = [];
        return;
      }
      proc = found.child;
      currentBin = found.bin;
      log('player_started', { bin: currentBin, rate });
      writeAll(queue, proc);
      queue = [];
    });
  }

  function write(pcmBuf) {
    if (closed) return;
    const buf = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf, 'base64');
    if (!buf.length) return;
    if (proc && (proc.killed || proc.exitCode !== null)) proc = null;
    if (!proc) {
      pushBounded(queue, buf);
      open();
      return;
    }
    if (proc.stdin && proc.stdin.writable) {
      try { proc.stdin.write(buf); } catch (err) { log('player_write_error', { err: err.message }); }
    }
  }

  function flush() {
    openGen++;
    opening = false;
    queue = [];
    if (proc) {
      try { proc.stdin?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      proc = null;
      currentBin = null;
    }
  }

  function turnEnd() {
    // keep process alive briefly
  }

  function stop() {
    closed = true;
    flush();
  }

  function isPlaying() {
    return !!proc && !proc.killed && proc.exitCode === null;
  }

  return { write, flush, turnEnd, stop, isPlaying };
}

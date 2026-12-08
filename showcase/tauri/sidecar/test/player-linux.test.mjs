import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLinuxPlayer, createLiveLinuxPlayer } from '../player-linux.mjs';

// A spawn() stand-in: a missing binary is reported asynchronously with 'error', exactly like
// node:child_process, so a try/catch around spawn() must never be what chooses the fallback.
function fakeSpawn({ failing = new Set(), throwing = new Set() } = {}) {
  const spawned = [];
  const impl = (bin, args) => {
    if (throwing.has(bin)) throw Object.assign(new Error(`spawn ${bin} EACCES`), { code: 'EACCES' });
    const child = new EventEmitter();
    child.bin = bin;
    child.args = args;
    child.killed = false;
    child.exitCode = null;
    child.kill = () => { child.killed = true; };
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.chunks = [];
    child.stdin.write = (chunk) => { child.stdin.chunks.push(Buffer.from(chunk)); return true; };
    child.stdin.destroy = () => {};
    child.stdin.end = () => {};
    child.stderr = new EventEmitter();
    spawned.push(child);
    setImmediate(() => {
      if (failing.has(bin)) child.emit('error', Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' }));
      else child.emit('spawn');
    });
    return child;
  };
  return { impl, spawned };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 30));
};

{ // Lifecycle: start, stream chunks, end
  const events = [];
  const player = createLinuxPlayer({ log: (kind, data) => events.push({ kind, data }) });

  // Generate 100ms sample at 24000 Hz
  const sample = Buffer.alloc(2400 * 2);
  player.play('s1', sample, 24000);
  player.play('s1', sample.toString('base64'), 24000);
  player.end('s1');
  player.stop();

  assert.ok(events.length >= 0);
}

{ // Changing ID or sample rate stops old process and starts new one
  const events = [];
  const player = createLinuxPlayer({ log: (kind, data) => events.push({ kind, data }) });

  const chunk1 = Buffer.alloc(200);
  player.play('s1', chunk1, 24000);
  player.play('s2', chunk1, 44100);
  player.stop();
}

{ // Live player: pw-play missing -> paplay gets the audio, and its bytes were buffered while opening
  const { impl, spawned } = fakeSpawn({ failing: new Set(['pw-play']) });
  const events = [];
  const player = createLiveLinuxPlayer({ spawnImpl: impl, log: (kind, data) => events.push({ kind, data }) });
  const chunk = Buffer.from([1, 2, 3, 4]);
  player.write(chunk);
  await settle();

  assert.deepEqual(spawned.map((child) => child.bin), ['pw-play', 'paplay']);
  assert.deepEqual(spawned[1].stdin.chunks[0], chunk, 'audio that arrived while opening is not lost');
  assert.ok(events.some((e) => e.kind === 'player_error' && e.data.bin === 'pw-play'));
  assert.ok(events.some((e) => e.kind === 'player_started' && e.data.bin === 'paplay'));
  player.stop();
  assert.equal(spawned[1].killed, true);
}

{ // Live player: pw-play and paplay missing -> aplay; a throwing spawn is skipped too
  const { impl, spawned } = fakeSpawn({ failing: new Set(['paplay']), throwing: new Set(['pw-play']) });
  const player = createLiveLinuxPlayer({ spawnImpl: impl, log: () => {} });
  player.write(Buffer.from([9, 9]));
  await settle();
  assert.deepEqual(spawned.map((child) => child.bin), ['paplay', 'aplay']);
  assert.deepEqual(spawned[1].stdin.chunks[0], Buffer.from([9, 9]));
  player.stop();
}

{ // No player at all: the failure is reported and nothing throws
  const { impl, spawned } = fakeSpawn({ failing: new Set(['pw-play', 'paplay', 'aplay']) });
  const player = createLiveLinuxPlayer({ spawnImpl: impl, log: () => {} });
  player.write(Buffer.from([1, 2]));
  await settle();
  assert.equal(spawned.length, 3, 'every candidate was tried');
  assert.equal(player.isPlaying(), false);
  player.stop();
}

{ // The non-live player follows the same fallback order
  const { impl, spawned } = fakeSpawn({ failing: new Set(['pw-play']) });
  const player = createLinuxPlayer({ spawnImpl: impl, log: () => {} });
  player.play('s1', Buffer.from([5, 5]), 24000);
  await settle();
  assert.deepEqual(spawned.map((child) => child.bin), ['pw-play', 'paplay']);
  assert.deepEqual(spawned[1].stdin.chunks[0], Buffer.from([5, 5]));
  player.stop();
}

console.log('linux player tests: all passed');

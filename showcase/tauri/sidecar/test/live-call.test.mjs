// Stateful unit tests for LiveCallSession using a deterministic MockWebSocket and fake timers.
import assert from 'node:assert/strict';
import { LiveCallSession, RECONNECT_AUDIO_BUFFER } from '../live/live-call.mjs';
import { LIVE_CALL_MODELS } from '../live/live-protocol.mjs';

function makeClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + (ms || 0) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= now && (!earliest || entry.at < earliest.at)) {
            earliest = { id, ...entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        earliest.fn();
      }
    },
    pendingCount: () => timers.size,
  };
}

function makeMockWsClass() {
  const instances = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.bufferedAmount = 0;
      this.closed = false;
      this.closeCode = null;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      instances.push(this);
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
    close(code = 1000) {
      this.closed = true;
      this.closeCode = code;
    }
    emitOpen() {
      this.onopen?.({});
    }
    emitMessage(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    emitClose(code = 1006, reason = '') {
      this.closed = true;
      this.onclose?.({ code, reason });
    }
  }
  return { MockWebSocket, instances };
}

// 1. Handshake, odd-byte PCM carry alignment, barge-in interruption, mic mute, video gating & backpressure
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();
  const states = [];
  const audioOut = [];
  const transcripts = [];
  let interrupted = 0;

  const session = new LiveCallSession({
    apiKey: 'test-key-secret',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    onState: (s) => states.push(s.state),
    onAudio: (buf) => audioOut.push(buf),
    onInterrupted: () => interrupted++,
    onTranscript: (t) => transcripts.push(t),
  });

  session.connect();
  assert.equal(session.state, 'starting');
  assert.equal(instances.length, 1);
  assert.ok(instances[0].url.includes('key=test-key-secret'));

  instances[0].emitOpen();
  assert.equal(instances[0].sent.length, 1);
  assert.equal(instances[0].sent[0].setup.model, 'models/gemini-3.8-live');

  instances[0].emitMessage({ setupComplete: {} });
  assert.equal(session.state, 'active');

  // Audio in forwarded while unmuted
  session.pushAudio(Buffer.from([1, 2, 3, 4]));
  assert.equal(instances[0].sent.at(-1).realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');

  // Odd-byte PCM carry: 3 bytes -> emits 2 bytes (carries 0x03); next 3 bytes -> emits 4 bytes
  instances[0].emitMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([0x01, 0x02, 0x03]).toString('base64') } }],
      },
    },
  });
  assert.equal(audioOut.length, 1);
  assert.deepEqual(audioOut[0], Buffer.from([0x01, 0x02]));
  assert.equal(session.speaking, true);

  instances[0].emitMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([0x04, 0x05, 0x06]).toString('base64') } }],
      },
    },
  });
  assert.equal(audioOut.length, 2);
  assert.deepEqual(audioOut[1], Buffer.from([0x03, 0x04, 0x05, 0x06]));

  // Carry a trailing byte then interrupt -> carry must reset so next audio starts aligned
  instances[0].emitMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([0xaa]).toString('base64') } }],
      },
    },
  });
  instances[0].emitMessage({ serverContent: { interrupted: true } });
  assert.equal(interrupted, 1);
  assert.equal(session.speaking, false);

  instances[0].emitMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.from([0x11, 0x22]).toString('base64') } }],
      },
    },
  });
  assert.deepEqual(audioOut.at(-1), Buffer.from([0x11, 0x22]));

  // Mic mute sends audioStreamEnd and drops audio
  const sentBeforeMute = instances[0].sent.length;
  session.setMicMuted(true);
  assert.deepEqual(instances[0].sent[sentBeforeMute], { realtimeInput: { audioStreamEnd: true } });
  session.pushAudio(Buffer.from([9, 9]));
  assert.equal(instances[0].sent.length, sentBeforeMute + 1, 'muted audio must not be sent');

  // Video frame gating: active sends, paused/privacy/backpressure drops
  const sentBeforeVideo = instances[0].sent.length;
  session.pushVideoFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(instances[0].sent.length, sentBeforeVideo + 1);
  assert.equal(instances[0].sent.at(-1).realtimeInput.video.mimeType, 'image/jpeg');

  session.setScreenPaused(true);
  session.pushVideoFrame(Buffer.from([0xff, 0xd8]));
  assert.equal(instances[0].sent.length, sentBeforeVideo + 1);
  session.setScreenPaused(false);

  session.setPrivacyPaused(true, 'Bitwarden');
  session.pushVideoFrame(Buffer.from([0xff, 0xd8]));
  assert.equal(instances[0].sent.length, sentBeforeVideo + 1);
  session.setPrivacyPaused(false);

  instances[0].bufferedAmount = 600 * 1024;
  session.pushVideoFrame(Buffer.from([0xff, 0xd8]));
  assert.equal(instances[0].sent.length, sentBeforeVideo + 1);
  assert.equal(session.getSnapshot().stats.videoDroppedBackpressure, 1);

  session.close();
  assert.equal(session.state, 'idle');
  assert.equal(clock.pendingCount(), 0);
}

// 2. goAway + sessionResumption seamless reconnect + pending tool response flush
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();
  const toolCalls = [];
  const cancelledIds = [];

  const session = new LiveCallSession({
    apiKey: 'k',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    onToolCall: (c) => toolCalls.push(...c),
    onToolCancel: (ids) => cancelledIds.push(...ids),
  });

  session.connect();
  instances[0].emitOpen();
  instances[0].emitMessage({ setupComplete: {} });
  instances[0].emitMessage({ sessionResumptionUpdate: { newHandle: 'resume-handle-1', resumable: true } });
  instances[0].emitMessage({ toolCall: { functionCalls: [{ id: 'tc-1', name: 'read_file', args: { path: 'a.txt' } }] } });
  instances[0].emitMessage({ toolCallCancellation: { ids: ['tc-0'] } });
  assert.equal(toolCalls.length, 1);
  assert.deepEqual(cancelledIds, ['tc-0']);

  // Server sends goAway with 4s left -> schedules reconnect at 2s
  instances[0].emitMessage({ goAway: { timeLeft: '4s' } });
  clock.advance(2000);
  assert.equal(instances.length, 2, 'second WebSocket opened on goAway');
  assert.equal(session.state, 'reconnecting');

  // Tool response queued while reconnecting
  session.sendToolResponse([{ id: 'tc-1', name: 'read_file', response: { ok: true, result: 'hello' } }]);

  instances[1].emitOpen();
  assert.deepEqual(instances[1].sent[0].setup.sessionResumption, { handle: 'resume-handle-1' });
  instances[1].emitMessage({ setupComplete: {} });
  assert.equal(session.state, 'active');
  assert.equal(session.getSnapshot().reconnectCount, 1);
  assert.equal(instances[1].sent[1].toolResponse.functionResponses[0].id, 'tc-1');

  session.close();
}

// 3. Unexpected disconnect retries with backoff (500ms, 1500ms, 3000ms) and fails with connection_lost
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();
  const errors = [];

  const session = new LiveCallSession({
    apiKey: 'k',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    onError: (e) => errors.push(e),
  });

  session.connect();
  instances[0].emitOpen();
  instances[0].emitMessage({ setupComplete: {} });

  // Drop 1 -> waits 500ms
  instances[0].emitClose(1006);
  assert.equal(session.state, 'reconnecting');
  clock.advance(499);
  assert.equal(instances.length, 1);
  clock.advance(1);
  assert.equal(instances.length, 2);

  // Drop 2 -> waits 1500ms
  instances[1].emitClose(1006);
  clock.advance(1499);
  assert.equal(instances.length, 2);
  clock.advance(1);
  assert.equal(instances.length, 3);

  // Drop 3 -> waits 3000ms
  instances[2].emitClose(1006);
  clock.advance(2999);
  assert.equal(instances.length, 3);
  clock.advance(1);
  assert.equal(instances.length, 4);

  // Drop 4 -> retries exhausted -> connection_lost, back to idle
  instances[3].emitClose(1006);
  assert.equal(session.state, 'idle');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'connection_lost');
}

// 4. 401/403 auth error fails immediately without retrying
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();
  const errors = [];

  const session = new LiveCallSession({
    apiKey: 'bad-key',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    onError: (e) => errors.push(e),
  });

  session.connect();
  instances[0].emitOpen();
  instances[0].emitMessage({ error: { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' } });
  assert.equal(session.state, 'idle');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'auth_error');
  clock.advance(10_000);
  assert.equal(instances.length, 1, 'auth errors must never retry');
}

// 5. Extended thinking keeps modelThinking true after turnComplete until interactionStatus === 'IDLE'
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();

  const session = new LiveCallSession({
    apiKey: 'k',
    model: LIVE_CALL_MODELS.THINKING,
    thinkingLevel: 'medium',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
  });

  session.connect();
  instances[0].emitOpen();
  instances[0].emitMessage({ setupComplete: {} });
  instances[0].emitMessage({ interactionStatus: 'IN_PROGRESS' });
  assert.equal(session.modelThinking, true);

  instances[0].emitMessage({ serverContent: { turnComplete: true } });
  assert.equal(session.modelThinking, true, 'turnComplete must not clear modelThinking before IDLE');

  instances[0].emitMessage({ interactionStatus: 'IDLE' });
  assert.equal(session.modelThinking, false);

  session.close();
}

// 6. Reconnecting keeps a bounded mic/video buffer and flushes it once Gemini is live again
{
  const clock = makeClock();
  const { MockWebSocket, instances } = makeMockWsClass();

  const session = new LiveCallSession({
    apiKey: 'k',
    WebSocketImpl: MockWebSocket,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
  });

  session.connect();
  instances[0].emitOpen();
  instances[0].emitMessage({ setupComplete: {} });
  instances[0].emitClose(1006);
  assert.equal(session.state, 'reconnecting');

  for (let n = 0; n < RECONNECT_AUDIO_BUFFER + 15; n++) session.pushAudio(Buffer.from([n % 256, 0]));
  for (let n = 0; n < 5; n++) session.pushVideoFrame(Buffer.from([0xff, 0xd8, n, 0xff, 0xd9]));
  // A paused screen still queues nothing, even while reconnecting.
  session.setScreenPaused(true);
  session.pushVideoFrame(Buffer.from([0xff, 0xd8, 0xaa, 0xff, 0xd9]));
  session.setScreenPaused(false);

  clock.advance(500);
  assert.equal(instances.length, 2, 'the reconnect opened a new socket');
  instances[1].emitOpen();
  instances[1].emitMessage({ setupComplete: {} });
  assert.equal(session.state, 'active');

  const sent = instances[1].sent;
  assert.equal(sent.filter((m) => m.realtimeInput?.audio).length, RECONNECT_AUDIO_BUFFER, 'audio is bounded, oldest dropped');
  const video = sent.filter((m) => m.realtimeInput?.video);
  assert.equal(video.length, 1, 'only the newest frame is replayed');
  assert.equal(Buffer.from(video[0].realtimeInput.video.data, 'base64')[2], 4, 'that frame is n=4');

  session.close();
  assert.equal(session.bufferedAudio.length, 0);
  assert.equal(session.bufferedVideo.length, 0);
}

console.log('live-call tests: all passed');

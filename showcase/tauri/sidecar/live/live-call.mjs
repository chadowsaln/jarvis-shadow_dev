import { GEMINI_LIVE_API, GEMINI_DEFAULT_VOICE } from '../gemini.mjs';
import {
  LIVE_CALL_MODELS,
  buildLiveCallSetup,
  buildLiveCallInstruction,
  parseLiveMessage,
  encodeAudioInput,
  encodeVideoInput,
  encodeTextInput,
  encodeAudioStreamEnd,
  encodeToolResponse,
} from './live-protocol.mjs';

// While the session reconnects, the microphone and the screen keep producing: keep a short, bounded
// tail of audio and only the newest video frame, then flush them once Gemini is live again.
export const RECONNECT_AUDIO_BUFFER = 50;
export const RECONNECT_VIDEO_BUFFER = 1;

function whole(buf, carry) {
  let b = buf;
  if (carry != null) { b = Buffer.concat([Buffer.from([carry]), b]); carry = null; }
  if (b.length % 2) { carry = b[b.length - 1]; b = b.subarray(0, b.length - 1); }
  return { data: b, carry };
}

export class LiveCallSession {
  constructor(opts = {}) {
    this.apiKey = opts.apiKey;
    this.model = opts.model || LIVE_CALL_MODELS.FAST;
    this.voice = opts.voice || GEMINI_DEFAULT_VOICE;
    this.thinkingLevel = opts.thinkingLevel || 'low';
    this.mediaResolution = opts.mediaResolution || 'MEDIA_RESOLUTION_MEDIUM';
    this.systemInstruction = opts.systemInstruction;
    this.toolDeclarations = opts.toolDeclarations || [];
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    this.onAudio = opts.onAudio || (() => {});
    this.onInterrupted = opts.onInterrupted || (() => {});
    this.onTranscript = opts.onTranscript || (() => {});
    this.onToolCall = opts.onToolCall || (() => {});
    this.onToolCancel = opts.onToolCancel || (() => {});
    this.onError = opts.onError || (() => {});

    this.state = 'idle';
    this.micMuted = false;
    this.screenPaused = false;
    this.privacyPaused = false;
    this.privacyReason = null;
    this.speaking = false;
    this.modelThinking = false;
    this.startedAt = null;
    this.reconnectCount = 0;
    this.resumptionHandle = null;
    this.ws = null;
    this.carry = null;
    this.pendingToolResponses = [];
    this.stats = { videoDroppedBackpressure: 0 };
    this.bufferedAudio = [];
    this.bufferedVideo = [];
    this.setupTimeoutMs = opts.setupTimeoutMs || 15000;
    this.setupTimer = null;
    this.reconnectTimer = null;
    this.retryAttempt = 0;
    this.now = opts.now || (() => Date.now());
    this.setTimeoutImpl = opts.setTimeoutImpl || setTimeout;
    this.clearTimeoutImpl = opts.clearTimeoutImpl || clearTimeout;
    this._connectResolve = null;
  }

  _clearTimers() {
    if (this.setupTimer) { this.clearTimeoutImpl(this.setupTimer); this.setupTimer = null; }
    if (this.reconnectTimer) { this.clearTimeoutImpl(this.reconnectTimer); this.reconnectTimer = null; }
  }

  _detachWs(ws) {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  _emitState() {
    this.onState(this.getSnapshot());
  }

  getSnapshot() {
    return {
      state: this.state,
      model: this.model,
      micMuted: this.micMuted,
      screenPaused: this.screenPaused,
      privacyPaused: this.privacyPaused,
      privacyReason: this.privacyReason,
      speaking: this.speaking,
      modelThinking: this.modelThinking,
      startedAt: this.startedAt,
      reconnectCount: this.reconnectCount,
      stats: { ...this.stats },
    };
  }

  connect({ reconnecting = false } = {}) {
    if (!reconnecting) {
      this.state = 'starting';
      this.startedAt = this.now();
      this.retryAttempt = 0;
    } else {
      this.state = 'reconnecting';
    }
    this._emitState();
    const url = `${GEMINI_LIVE_API}?key=${encodeURIComponent(this.apiKey)}`;
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const instr = this.systemInstruction || buildLiveCallInstruction({ userName: null, languageHint: null, screenEnabled: true, toolsEnabled: this.toolDeclarations.length > 0 });
      const setupMsg = buildLiveCallSetup({
        model: this.model,
        voice: this.voice,
        thinkingLevel: this.thinkingLevel,
        mediaResolution: this.mediaResolution,
        systemInstruction: instr,
        toolDeclarations: this.toolDeclarations,
        resumptionHandle: this.resumptionHandle,
      });
      try { ws.send(JSON.stringify(setupMsg)); } catch {}
      if (this.setupTimer) { this.clearTimeoutImpl(this.setupTimer); this.setupTimer = null; }
      this.setupTimer = this.setTimeoutImpl(() => {
        this.onError(Object.assign(new Error('setup timeout'), { code: 'setup_timeout' }));
        this._toIdle();
      }, this.setupTimeoutMs);
    };
    ws.onmessage = (e) => { if (this.ws === ws) this._onMessage(e); };
    ws.onerror = () => {};
    ws.onclose = (e) => { if (this.ws === ws) this._onClose(e); };
    return this;
  }

  _onMessage(e) {
    let data = e?.data;
    let text = null;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    else if (typeof data?.text === 'function') { data.text().then((t) => this._handleText(t)).catch(() => {}); return; }
    else text = Buffer.from(data ?? '').toString('utf8');
    this._handleText(text);
  }

  _handleText(text) {
    let parsed;
    try { parsed = parseLiveMessage(text); } catch { return; }
    if (parsed.error) {
      const code = parsed.error.code;
      const status = parsed.error.status || code;
      if (
        code === 400 || code === 401 || code === 403 ||
        status === 400 || status === 401 || status === 403 ||
        status === 'UNAUTHENTICATED' || status === 'PERMISSION_DENIED' || status === 'INVALID_ARGUMENT'
      ) {
        this._detachWs(this.ws);
        try { this.ws?.close(1000); } catch {}
        this.ws = null;
        this.onError(Object.assign(new Error(parsed.error.message || 'auth/config error'), { code: 'auth_error', status }));
        this._toIdle();
        return;
      }
      this.onError(Object.assign(new Error(parsed.error.message || 'error'), { code: parsed.error.code }));
      return;
    }
    if (parsed.setupComplete) {
      if (this.setupTimer) { this.clearTimeoutImpl(this.setupTimer); this.setupTimer = null; }
      this.retryAttempt = 0;
      this.state = 'active';
      this._flushReconnectBuffers();
      this._emitState();
      // flush pending tool responses
      if (this.pendingToolResponses.length) {
        for (const r of this.pendingToolResponses) this.ws?.send(JSON.stringify(encodeToolResponse(r)));
        this.pendingToolResponses = [];
      }
    }
    // audio
    for (const chunk of parsed.audioChunks) {
      const { data, carry } = whole(chunk, this.carry);
      this.carry = carry;
      if (data.length) {
        this.speaking = true;
        this.onAudio(data);
      }
    }
    // transcription
    if (parsed.inputTranscription != null) this.onTranscript({ role: 'user', text: parsed.inputTranscription, final: false });
    if (parsed.outputTranscription != null) this.onTranscript({ role: 'model', text: parsed.outputTranscription, final: false });
    // interrupted
    if (parsed.interrupted) {
      this.speaking = false;
      this.carry = null;
      this.onInterrupted();
      this._emitState();
    }
    // turnComplete
    if (parsed.turnComplete) {
      this.speaking = false;
    }
    // interactionStatus
    if (parsed.interactionStatus === 'IN_PROGRESS') this.modelThinking = true;
    if (parsed.interactionStatus === 'IDLE') this.modelThinking = false;
    // toolCalls
    if (parsed.toolCalls.length) {
      this.modelThinking = true;
      this.onToolCall(parsed.toolCalls);
    }
    // cancelled
    if (parsed.cancelledToolIds.length) this.onToolCancel(parsed.cancelledToolIds);
    // resumption
    if (parsed.resumption && parsed.resumption.resumable && parsed.resumption.handle) {
      this.resumptionHandle = parsed.resumption.handle;
    }
    // goAway
    if (parsed.goAway) {
      const tl = parsed.goAway.timeLeftMs ?? 0;
      const wait = Math.min(5000, Math.max(0, tl > 0 ? tl / 2 : 0));
      if (this.reconnectTimer) { this.clearTimeoutImpl(this.reconnectTimer); this.reconnectTimer = null; }
      this.reconnectTimer = this.setTimeoutImpl(() => {
        this.reconnectTimer = null;
        this._reconnect();
      }, wait);
    }
    // text parts -> transcript final-ish
    if (parsed.textParts.length) {
      for (const t of parsed.textParts) this.onTranscript({ role: 'model', text: t, final: true });
    }
    this._emitState();
  }

  _onClose(e) {
    if (this.state === 'stopping' || this.state === 'idle') return;
    if (this.setupTimer) { this.clearTimeoutImpl(this.setupTimer); this.setupTimer = null; }
    const code = e?.code;
    if (code === 1000) { this._toIdle(); return; }
    if (code === 400 || code === 401 || code === 403 || code === 1008 || code === 4001 || code === 4003) {
      this.onError(Object.assign(new Error(e?.reason || `auth/config error (${code})`), { code: 'auth_error', status: code }));
      this._toIdle();
      return;
    }
    this._retryConnect();
  }

  _retryConnect() {
    const delays = [500, 1500, 3000];
    if (this.retryAttempt >= delays.length) {
      this.onError(Object.assign(new Error('connection lost'), { code: 'connection_lost' }));
      this._toIdle();
      return;
    }
    const delay = delays[this.retryAttempt++];
    this.state = 'reconnecting';
    this.carry = null;
    this._emitState();
    if (this.reconnectTimer) { this.clearTimeoutImpl(this.reconnectTimer); this.reconnectTimer = null; }
    this.reconnectTimer = this.setTimeoutImpl(() => {
      this.reconnectTimer = null;
      if (this.state === 'stopping' || this.state === 'idle') return;
      this.reconnectCount++;
      this.connect({ reconnecting: true });
    }, delay);
  }

  _reconnect() {
    if (this.state === 'stopping' || this.state === 'idle') return;
    const oldWs = this.ws;
    this.ws = null;
    this._detachWs(oldWs);
    try { oldWs?.close(1000); } catch {}
    if (this.setupTimer) { this.clearTimeoutImpl(this.setupTimer); this.setupTimer = null; }
    this.carry = null;
    this.reconnectCount++;
    this.connect({ reconnecting: true });
  }

  _dropReconnectBuffers() {
    this.bufferedAudio = [];
    this.bufferedVideo = [];
  }

  _flushReconnectBuffers() {
    const audio = this.bufferedAudio;
    const video = this.bufferedVideo;
    this.bufferedAudio = [];
    this.bufferedVideo = [];
    if (!this.ws) return;
    for (const chunk of audio) {
      try { this.ws.send(JSON.stringify(encodeAudioInput(chunk))); } catch {}
    }
    for (const frame of video) {
      try { this.ws.send(JSON.stringify(encodeVideoInput(frame))); } catch {}
    }
  }

  _toIdle() {
    this._clearTimers();
    this.state = 'idle';
    this.speaking = false;
    this.modelThinking = false;
    this.carry = null;
    this._dropReconnectBuffers();
    this._emitState();
  }

  pushAudio(pcmBufferOrBase64) {
    if (this.micMuted) return;
    if (this.state === 'reconnecting') {
      this.bufferedAudio.push(pcmBufferOrBase64);
      if (this.bufferedAudio.length > RECONNECT_AUDIO_BUFFER) this.bufferedAudio.shift();
      return;
    }
    if (this.state !== 'active') return;
    try { this.ws?.send(JSON.stringify(encodeAudioInput(pcmBufferOrBase64))); } catch {}
  }

  pushVideoFrame(jpegBufferOrBase64) {
    if (this.screenPaused || this.privacyPaused) return;
    if (this.state === 'reconnecting') {
      this.bufferedVideo.push(jpegBufferOrBase64);
      // Only the newest frame matters: an old picture is never worth replaying.
      while (this.bufferedVideo.length > RECONNECT_VIDEO_BUFFER) this.bufferedVideo.shift();
      return;
    }
    if (this.state !== 'active') return;
    if (this.ws?.bufferedAmount > 512 * 1024) { this.stats.videoDroppedBackpressure++; return; }
    try { this.ws?.send(JSON.stringify(encodeVideoInput(jpegBufferOrBase64))); } catch {}
  }

  pushText(text) {
    if (this.state !== 'active') return;
    try { this.ws?.send(JSON.stringify(encodeTextInput(text))); } catch {}
  }

  notifyAudioStreamEnd() {
    try { this.ws?.send(JSON.stringify(encodeAudioStreamEnd())); } catch {}
  }

  sendToolResponse(functionResponses) {
    if (this.state === 'reconnecting') { this.pendingToolResponses.push(functionResponses); return; }
    try { this.ws?.send(JSON.stringify(encodeToolResponse(functionResponses))); } catch {}
  }

  setMicMuted(muted) {
    const prev = this.micMuted;
    this.micMuted = !!muted;
    if (!prev && this.micMuted) this.notifyAudioStreamEnd();
    this._emitState();
  }

  setScreenPaused(paused) {
    this.screenPaused = !!paused;
    this._emitState();
  }

  setPrivacyPaused(paused, reason = null) {
    this.privacyPaused = !!paused;
    this.privacyReason = paused ? reason : null;
    this._emitState();
  }

  close() {
    this.state = 'stopping';
    this._emitState();
    this._clearTimers();
    const oldWs = this.ws;
    this.ws = null;
    this._detachWs(oldWs);
    try { oldWs?.close(1000); } catch {}
    this.carry = null;
    this.speaking = false;
    this.modelThinking = false;
    this._dropReconnectBuffers();
    this.state = 'idle';
    this._emitState();
  }
}

export default LiveCallSession;

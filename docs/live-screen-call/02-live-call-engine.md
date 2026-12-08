# Phase 2: Gemini Live Call Engine (`sidecar/live/live-call.mjs`)

**Goal:** Build the bidirectional Gemini Live WebSocket engine in the Node sidecar so JARVIS V2 can hold continuous, low-latency voice + screen-vision calls over `gemini-3.8-live` (and optionally `gemini-3.8-live-extended-thinking`), supporting barge-in interruption, live transcriptions, context compression, seamless `sessionResumption` / `GoAway` reconnection, and async `NON_BLOCKING` tool calls.

**Out of Scope (Handled in Later Phases):**
- Actual microphone capture & Linux player changes (Phase 3 — this module accepts audio buffers via `pushAudio(pcmBuf)` and outputs audio buffers via `onAudio(pcmBuf)`).
- Active-window privacy rules & `agentcore` tool execution implementation (Phase 4 — this module accepts a `toolDeclarations` list and an `onToolCall(calls)` callback).
- Overlay UI / Tauri shell integration (Phase 5).

---

## 1. Prerequisites & Files to Read First

1. `docs/live-screen-call/README.md` (shared invariants & canonical message contracts)
2. `showcase/tauri/sidecar/gemini.mjs` (existing `GEMINI_LIVE_API`, `GEMINI_LIVE_MODEL`, `GEMINI_VOICES`, `GEMINI_RATE`, `whole()` odd-byte PCM splitter, and Node WebSocket pattern)
3. `showcase/tauri/sidecar/secrets.mjs` (how the user's Gemini API key is stored/loaded)
4. `showcase/tauri/sidecar/lang.mjs` (language detection/helpers)
5. `showcase/tauri/sidecar/test/gemini.test.mjs` (how fake WebSockets are mocked in tests here)

---

## 2. Files to Create & Modify

### Create
- `showcase/tauri/sidecar/live/live-protocol.mjs` — Pure protocol builders & parsers (zero I/O, 100% unit-testable):
  - Setup message builder for `gemini-3.8-live` and `gemini-3.8-live-extended-thinking`
  - `realtimeInput` encoders (`audio`, `video`, `text`, `audioStreamEnd`)
  - `clientContent` injector (for mid-session context updates)
  - `toolResponse` builder
  - Incoming server message parser (handles multi-part `serverContent`, `inputTranscription`, `outputTranscription`, `interrupted`, `turnComplete`, `interactionStatus`, `toolCall`, `toolCallCancellation`, `sessionResumptionUpdate`, `goAway`, `usageMetadata`, `error`)
- `showcase/tauri/sidecar/live/live-call.mjs` — Stateful `LiveCallSession` class managing WebSocket lifecycle, state machine, odd-byte PCM framing, reconnection with `sessionResumption`, `goAway` preemptive reconnect, video frame throttling/queueing, and metrics.
- `showcase/tauri/sidecar/test/live-protocol.test.mjs` — Pure unit tests for every protocol message builder/parser.
- `showcase/tauri/sidecar/test/live-call.test.mjs` — Stateful tests using a mock WebSocket (setup handshake, audio+video streaming, barge-in interruption, `goAway` seamless reconnect, `toolCall` + `toolCallCancellation`, `extended-thinking` `interactionStatus` lifecycle, error handling).

### Modify
- `showcase/tauri/sidecar/package.json` — Add `node test/live-protocol.test.mjs && node test/live-call.test.mjs` to `scripts.test`.

> Note: Keep `showcase/tauri/sidecar/gemini.mjs` intact! Import `GEMINI_LIVE_API`, `GEMINI_LIVE_MODEL`, `GEMINI_DEFAULT_VOICE`, and `GEMINI_RATE` from `./gemini.mjs` (via `../gemini.mjs`) instead of duplicating constants.

---

## 3. Gemini 3.8 Live Wire Protocol Specification (`live-protocol.mjs`)

### 3.1 Supported Models
- Default: `gemini-3.8-live` (low-latency conversational voice + screen vision, no thinking delay).
- Optional high-reasoning mode: `gemini-3.8-live-extended-thinking` (background reasoning with spoken fillers; requires `thinkingConfig` and `interactionStatus` tracking).

### 3.2 Setup Payload (`buildLiveCallSetup`)

```js
export const LIVE_CALL_MODELS = {
  FAST: 'gemini-3.8-live',
  THINKING: 'gemini-3.8-live-extended-thinking',
};
```

Raw WebSocket JSON sent immediately on `ws.onopen`:

```json
{
  "setup": {
    "model": "models/gemini-3.8-live",
    "generationConfig": {
      "responseModalities": ["AUDIO"],
      "speechConfig": {
        "voiceConfig": {
          "prebuiltVoiceConfig": { "voiceName": "Kore" }
        }
      },
      "mediaResolution": "MEDIA_RESOLUTION_MEDIUM"
    },
    "systemInstruction": {
      "parts": [{ "text": "<JARVIS Live Call system prompt>" }]
    },
    "inputAudioTranscription": {},
    "outputAudioTranscription": {},
    "contextWindowCompression": {
      "slidingWindow": {}
    },
    "sessionResumption": {
      "handle": "<optional-previous-handle>"
    },
    "tools": [
      {
        "functionDeclarations": [
          {
            "name": "...",
            "description": "...",
            "behavior": "NON_BLOCKING",
            "parameters": { "type": "OBJECT", "properties": {}, "required": [] }
          }
        ]
      }
    ]
  }
}
```

**Critical Gemini 3.8 Rules (enforce in `buildLiveCallSetup`):**
1. **Thinking config**:
   - If `model === 'gemini-3.8-live'`: **OMIT** `thinkingConfig` completely (setting it causes an error).
   - If `model === 'gemini-3.8-live-extended-thinking'`: include `generationConfig.thinkingConfig = { thinkingLevel: thinkingLevel ?? 'low' }` where allowed values are `'low' | 'medium' | 'high'` (never `'minimal'`).
2. **Tools**:
   - Every function declaration **must** set `behavior: 'NON_BLOCKING'` (required by `extended-thinking` and default for `gemini-3.8-live`).
   - If `functionDeclarations` is empty, omit `tools` cleanly.
3. **Forbidden legacy fields**:
   - Never include `proactiveAudio: false` (proactive audio is always on; setting false returns an error).
   - Never include `enableAffectiveDialog` (removed in 3.8).
4. **Session resumption**:
   - On initial connect: `"sessionResumption": {}` (asks server to issue resumable handles).
   - On reconnect: `"sessionResumption": { "handle": lastHandle }`.
5. **Context window compression**:
   - Always include `"contextWindowCompression": { "slidingWindow": {} }` so audio+video calls are not hard-capped at 2 minutes.
6. **Media resolution**:
   - Default `"MEDIA_RESOLUTION_MEDIUM"` (258 tokens/frame — sharp enough for code/UI while economical). Support `"MEDIA_RESOLUTION_LOW"` and `"MEDIA_RESOLUTION_HIGH"` via config.

### 3.3 System Prompt for Live Screen Call

Write a dedicated `buildLiveCallInstruction({ userName, languageHint, screenEnabled, toolsEnabled })` in `live-protocol.mjs`:
- Identity: JARVIS V2 in a live screen-sharing voice call.
- Concise spoken responses: natural, conversational, short sentences (avoid reading markdown syntax, raw code blocks, or long bullet lists aloud).
- Language matching: automatically reply in the language the user speaks (Arabic, English, or mixed code-switching).
- Vision grounding: describe only what is genuinely visible in the latest screen frames; if text is too small or screen sharing is paused, say so honestly instead of guessing.
- Tool usage (when `toolsEnabled`): acknowledge briefly before/while running async tools; never claim an action succeeded until the tool response confirms it.

### 3.4 Outgoing Realtime Input Messages

**Never use `realtimeInput.media`.** Use the exact typed keys:

- **Audio chunk** (raw 16-bit signed little-endian mono PCM at 16 kHz):
  ```json
  {
    "realtimeInput": {
      "audio": {
        "mimeType": "audio/pcm;rate=16000",
        "data": "<base64-pcm>"
      }
    }
  }
  ```
- **Video / Screen frame** (JPEG):
  ```json
  {
    "realtimeInput": {
      "video": {
        "mimeType": "image/jpeg",
        "data": "<base64-jpeg>"
      }
    }
  }
  ```
- **Text injected during call** (e.g., user typed in HUD):
  ```json
  { "realtimeInput": { "text": "Look at the terminal error" } }
  ```
- **Audio stream end** (when user mutes mic or finishes push-to-talk segment):
  ```json
  { "realtimeInput": { "audioStreamEnd": true } }
  ```
- **Tool response**:
  ```json
  {
    "toolResponse": {
      "functionResponses": [
        {
          "id": "<call.id>",
          "name": "<call.name>",
          "response": { "ok": true, "result": "..." }
        }
      ]
    }
  }
  ```

### 3.5 Incoming Server Message Parsing (`parseLiveMessage`)

A **single** incoming WebSocket message can contain multiple fields and multiple parts simultaneously. `parseLiveMessage(raw)` must extract **all** of them into a normalized structured event object:

```js
{
  error: null | { code, message, status },
  setupComplete: boolean,
  audioChunks: Buffer[],               // all inlineData parts with audio/pcm
  textParts: string[],                 // any non-thought text parts
  inputTranscription: string | null,   // serverContent.inputTranscription?.text
  outputTranscription: string | null,  // serverContent.outputTranscription?.text
  interrupted: boolean,                // serverContent.interrupted === true
  turnComplete: boolean,               // serverContent.turnComplete === true
  interactionStatus: 'IN_PROGRESS' | 'IDLE' | null, // msg.interactionStatus
  toolCalls: Array<{ id, name, args }>,// msg.toolCall?.functionCalls ?? []
  cancelledToolIds: string[],          // msg.toolCallCancellation?.ids ?? []
  resumption: { handle: string | null, resumable: boolean } | null,
  goAway: { timeLeftMs: number | null } | null,
  usage: object | null,
}
```

---

## 4. Stateful Session Engine (`live-call.mjs`)

Design `class LiveCallSession` with clean dependency injection (`WebSocketImpl = globalThis.WebSocket`, `now = () => Date.now()`, `setTimeoutImpl`, `clearTimeoutImpl`):

### 4.1 Constructor Options & Callbacks
```js
new LiveCallSession({
  apiKey,
  model = LIVE_CALL_MODELS.FAST,
  voice = GEMINI_DEFAULT_VOICE,
  thinkingLevel = 'low',
  mediaResolution = 'MEDIA_RESOLUTION_MEDIUM',
  systemInstruction,
  toolDeclarations = [],
  WebSocketImpl = globalThis.WebSocket,
  log = () => {},
  onState = (stateSnapshot) => {},
  onAudio = (pcmBuffer) => {},          // 24 kHz s16le mono PCM (even byte length guaranteed!)
  onInterrupted = () => {},             // MUST immediately flush local audio playback queue
  onTranscript = ({ role, text, final }) => {},
  onToolCall = (calls) => {},           // [{ id, name, args }]
  onToolCancel = (ids) => {},           // string[]
  onError = (err) => {},
})
```

### 4.2 Public Methods
- `connect()` — Transitions `idle -> starting`, opens WebSocket to `${GEMINI_LIVE_API}?key=${encodeURIComponent(apiKey)}`, sends setup on `open`, arms `setupTimeoutMs` (default 15,000 ms). Transitions to `active` upon `setupComplete`.
- `pushAudio(pcmBufferOrBase64)` — Sends `realtimeInput.audio` only when `state === 'active'` and `!micMuted`. Drops silently during `reconnecting` (never queues stale mic audio!).
- `pushVideoFrame(jpegBufferOrBase64)` — Sends `realtimeInput.video` only when `state === 'active'` and `!screenPaused && !privacyPaused`.
  - **Backpressure check:** Check `ws.bufferedAmount`; if `ws.bufferedAmount > 512 * 1024` (512 KB), drop the video frame (audio has priority over video) and increment `stats.videoDroppedBackpressure`.
- `pushText(text)` — Sends `realtimeInput.text`.
- `notifyAudioStreamEnd()` — Sends `realtimeInput.audioStreamEnd: true`.
- `sendToolResponse(functionResponses)` — Sends `toolResponse`. If `reconnecting`, holds pending tool responses and flushes once resumed (unless cancelled).
- `setMicMuted(muted)` — Updates flag; when transitioning `false -> true`, sends `audioStreamEnd: true`.
- `setScreenPaused(paused)` — Updates flag and emits `onState`.
- `setPrivacyPaused(paused, reason = null)` — Updates flag and emits `onState`.
- `close()` — Transitions to `stopping -> idle`, cancels all timers, closes WebSocket cleanly with code `1000`.
- `getSnapshot()` — Returns `{ state, model, micMuted, screenPaused, privacyPaused, privacyReason, speaking, modelThinking, startedAt, reconnectCount, stats }`.

### 4.3 Critical Edge Cases to Handle Properly

1. **Odd-byte PCM framing**: Reuse the exact 1-byte carry buffer logic (`whole(buf)`) from `gemini.mjs` so `onAudio` always receives whole 16-bit samples. Reset carry byte on `interrupted` and on reconnect.
2. **Barge-in / Interruption**:
   - When `parsed.interrupted === true`: set `speaking = false`, reset PCM odd-byte carry, invoke `onInterrupted()`, emit `onState`.
3. **Extended-thinking lifecycle (`interactionStatus`)**:
   - Track `modelThinking`: set `true` when `interactionStatus === 'IN_PROGRESS'` (or when tool calls are in flight), set `false` when `interactionStatus === 'IDLE'`.
   - Never assume `turnComplete === true` means idle when using `gemini-3.8-live-extended-thinking`.
4. **Seamless Reconnection (`sessionResumption` + `goAway`)**:
   - Persist the latest `resumptionHandle` whenever `sessionResumptionUpdate` arrives with `resumable: true && newHandle`.
   - When `goAway` arrives (e.g. `timeLeft: "30s"` before the ~10-minute WebSocket lifetime ends):
     - Wait until current model speech finishes (or max `min(5000ms, timeLeftMs / 2)`), then initiate a clean reconnect using `resumptionHandle` while in `reconnecting` state (without dropping the user's call or ScreenCast session!).
   - On unexpected `ws.onclose` (non-1000 close and not a 4xx auth/config error):
     - Retry up to 3 times with exponential backoff (`500ms, 1500ms, 3000ms`), reusing `resumptionHandle` if available.
     - On 400/401/403 (bad key or invalid setup) or exhausted retries: emit `onError` with clear code (`auth_error`, `connection_lost`) and transition to `idle`.
5. **Security in logs**:
   - Never log the WebSocket URL with `?key=...` or base64 audio/video payloads. Only log byte counts, frame counts, state transitions, and sanitized error messages.

---

## 5. Required Tests & Verification Commands

### `sidecar/test/live-protocol.test.mjs`
1. `buildLiveCallSetup` for `gemini-3.8-live`: includes `contextWindowCompression`, `sessionResumption`, `inputAudioTranscription`, `outputAudioTranscription`, `AUDIO` modality; **omits** `thinkingConfig`, `proactiveAudio`, `enableAffectiveDialog`.
2. `buildLiveCallSetup` for `gemini-3.8-live-extended-thinking`: includes `thinkingConfig.thinkingLevel`, validates `'low'|'medium'|'high'`, forces `behavior: 'NON_BLOCKING'` on all tool declarations.
3. `encodeAudioInput`, `encodeVideoInput`, `encodeTextInput`, `encodeAudioStreamEnd` use typed keys (`audio`, `video`, `text`, `audioStreamEnd`) and never `media`.
4. `parseLiveMessage` extracts multi-part audio + outputTranscription + inputTranscription + interrupted + toolCalls + toolCallCancellation + sessionResumptionUpdate + goAway + interactionStatus from combined messages.

### `sidecar/test/live-call.test.mjs`
Using a deterministic `MockWebSocket`:
1. Full connect handshake (`idle -> starting -> active`), audio chunk in → audio chunk out with odd-byte carry alignment.
2. Video frame sent when active; dropped when `screenPaused`, `privacyPaused`, or `ws.bufferedAmount > 512KB`.
3. `setMicMuted(true)` emits `audioStreamEnd: true` and stops forwarding audio chunks.
4. `interrupted: true` triggers `onInterrupted()` and clears odd-byte carry.
5. `goAway` triggers seamless `reconnecting -> active` using the saved `sessionResumption` handle.
6. Unexpected disconnect retries with backoff and recovers; 401/403 fails immediately without retrying.
7. `toolCall` invokes `onToolCall`, `sendToolResponse` sends matching IDs, and `toolCallCancellation` invokes `onToolCancel`.
8. `gemini-3.8-live-extended-thinking` keeps `modelThinking: true` after `turnComplete` until `interactionStatus === 'IDLE'`.

### Commands to Run & Pass
```sh
cd showcase/tauri/sidecar
node test/live-protocol.test.mjs
node test/live-call.test.mjs
npm test
```

---

## 6. Definition of Done

- [ ] `live-protocol.mjs` and `live-call.mjs` implemented with zero new npm dependencies.
- [ ] All unit tests in `live-protocol.test.mjs`, `live-call.test.mjs`, and existing `npm test` pass.
- [ ] Existing `gemini.mjs` TTS functionality is 100% untouched and passes `test/gemini.test.mjs`.
- [ ] No API keys, raw PCM, or JPEG base64 ever logged or written to disk.

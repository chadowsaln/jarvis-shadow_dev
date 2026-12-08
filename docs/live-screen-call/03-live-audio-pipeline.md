# Phase 3: Full-Duplex Live Audio Pipeline (Mic Streaming, Playback & Echo Cancellation)

**Goal:** Enable continuous, low-latency full-duplex audio for Live Screen Call:
1. Add a continuous 16 kHz mono PCM streaming mode (`stream_start` / `stream_stop`) to the existing Rust voice helper (`src-tauri/voice-win`, binary `roamies-voice`) without breaking turn-based Parakeet/Gemini STT.
2. Upgrade `sidecar/player-linux.mjs` so 24 kHz PCM audio from Gemini Live plays continuously with minimal latency and **instantly flushes (<50 ms)** when the user interrupts (barge-in).
3. Add a clean PipeWire Acoustic Echo Cancellation (AEC) detection + optional half-duplex / ducking safeguard (`sidecar/live/audio-bridge.mjs`) so JARVIS does not hear its own speaker output and interrupt itself.

**Out of Scope:**
- Privacy/safety rules & tool bridge (Phase 4).
- Overlay UI & Tauri `main.rs` routing (Phase 5 — except defining the exact `voice-win` stdin/stdout JSON contract used by `voice.rs` in Phase 5).

---

## 1. Prerequisites & Files to Read First

1. `docs/live-screen-call/README.md`
2. `docs/live-screen-call/02-live-call-engine.md`
3. `showcase/tauri/src-tauri/voice-win/Cargo.toml`
4. `showcase/tauri/src-tauri/voice-win/src/main.rs` (command loop, `Ev` enum, stdin reader, state transitions)
5. `showcase/tauri/src-tauri/voice-win/src/audio.rs` (`Resampler`, `Sink`, `cpal` capture, `--test-audio` WAV mode)
6. `showcase/tauri/sidecar/player-linux.mjs`
7. `showcase/tauri/sidecar/test/player-linux.test.mjs`
8. `showcase/tauri/src-tauri/src/voice.rs` (how Tauri communicates with `roamies-voice`)

---

## 2. Files to Create & Modify

### Modify
- `showcase/tauri/src-tauri/voice-win/Cargo.toml` — Add `base64 = "0.22"` (if not already present) for encoding 16-bit PCM chunks cleanly over JSON lines.
- `showcase/tauri/src-tauri/voice-win/src/audio.rs` — Add a `StreamSink` (or streaming mode on `Sink`) that slices resampled 16 kHz `f32` samples into fixed `chunk_ms` (default 40 ms = 640 samples = 1,280 bytes s16le) chunks and emits them via `Ev::StreamChunk { pcm_s16le: Vec<u8>, level: f64 }`.
- `showcase/tauri/src-tauri/voice-win/src/main.rs` — Handle `{"cmd":"stream_start","chunkMs":40}` and `{"cmd":"stream_stop"}` on `stdin`; emit `{"type":"stream_state","active":true|false,"rate":16000,"chunkMs":40}` and `{"type":"stream_chunk","pcm":"<base64>","level":0.35}` on `stdout`.
- `showcase/tauri/sidecar/player-linux.mjs` — Add `flush()` / `createLiveLinuxPlayer()` with low-latency PipeWire (`pw-play --latency=40ms`) and instant kill-and-rearm flush on barge-in.
- `showcase/tauri/sidecar/package.json` — Add `node test/live-audio-bridge.test.mjs` to `scripts.test`.

### Create
- `showcase/tauri/sidecar/live/audio-bridge.mjs` — Coordinates mic chunk ingestion, playback streaming, barge-in flush, PipeWire AEC detection (`pactl list short modules` / `pw-dump`), and optional auto-attenuation/headphone warning when AEC is absent.
- `showcase/tauri/sidecar/test/live-audio-bridge.test.mjs` — Unit tests for chunk forwarding, barge-in flush latency, AEC detection parsing, and soft-mute echo guard.

---

## 3. Continuous Mic Streaming in `voice-win` (`roamies-voice`)

### 3.1 Why Extend `roamies-voice` Instead of a New Audio Binary?
- `roamies-voice` already owns the user's selected microphone (`--mic`), ALSA/PipeWire/WASAPI `cpal` setup, the 16 kHz `Resampler`, level metering (`-55 dB` to `-15 dB`), and `--test-audio <wav>` for headless testing!
- Putting live streaming in `roamies-voice` also guarantees **mutually exclusive access** between turn-based dictation (Parakeet) and live call streaming (no two processes fighting over the same ALSA device).

### 3.2 `voice-win` Streaming Contract

**Commands on `stdin`:**
```json
{ "cmd": "stream_start", "chunkMs": 40 }
{ "cmd": "stream_stop" }
```

**Events on `stdout`:**
```json
{ "type": "stream_state", "active": true, "rate": 16000, "chunkMs": 40, "device": "default" }
{ "type": "stream_chunk", "pcm": "<base64-s16le-16khz-mono>", "level": 0.41 }
{ "type": "stream_state", "active": false }
{ "type": "stream_error", "message": "No microphone available" }
```

### 3.3 Implementation Details in `voice-win/src/audio.rs` & `main.rs`
1. **Chunker (`PcmChunker` in `audio.rs` — pure, cross-platform, unit-tested):**
   - Input: `&[f32]` 16 kHz mono samples in `[-1.0, 1.0]`.
   - Accumulates samples until `target_samples = (16_000 * chunk_ms) / 1000` (clamp `chunk_ms` to `20..=100`, default `40` → 640 samples → 1,280 bytes).
   - Converts each sample to clamped `i16::to_le_bytes()` (`(s.clamp(-1.0, 1.0) * 32767.0).round() as i16`).
   - Computes chunk RMS level on the exact same `[-55 dB, -15 dB] -> [0.0, 1.0]` scale as existing `Sink::feed`.
2. **Mutual exclusion with turn-based recording:**
   - While `streaming == true`, ignore talk-chord / `toggle` dictation triggers (do not run Parakeet on live call audio).
   - On `stream_start`, if a turn-based recording is active, cancel it first, then open the `cpal` stream (or `--test-audio` replay in debug builds).
   - On `stream_stop` (or `stdin` EOF), drop the `cpal` stream immediately so the OS releases the mic indicator.
3. **Never write audio to disk:** No `.wav` files are created in streaming mode.

---

## 4. Low-Latency Playback & Instant Barge-In (`player-linux.mjs`)

### 4.1 Problem with Existing `createLinuxPlayer` for Live Calls
The existing `createLinuxPlayer` works well for discrete TTS replies, where `end(id)` closes `stdin` after every reply. In a live call:
- Audio chunks arrive across many turns in one session.
- When `interrupted: true` arrives from Gemini Live, any buffered audio in `pw-play` / `paplay` / `aplay` **must stop within ~50 ms**, not keep playing 300–500 ms of stale buffer!

### 4.2 Enhancements to `player-linux.mjs`
Keep `createLinuxPlayer` 100% backwards-compatible, and add `createLiveLinuxPlayer({ rate = 24000, latencyMs = 40, spawnImpl = spawn, log = () => {} } = {})`:
- Candidate commands (ordered by lowest latency & cleanest PipeWire integration):
  1. `pw-play`: `['--raw', '--rate', String(rate), '--channels', '1', '--format', 's16', '--latency', `${latencyMs}ms`, '--media-role', 'Communication', '-']`
     - Notice `--media-role Communication`: tells PipeWire/WirePlumber this is a voice call stream so PipeWire's acoustic echo canceller knows to use it as the playback reference!
  2. `paplay`: `['--raw', `--rate=${rate}`, '--channels=1', '--format=s16le', `--latency-msec=${latencyMs}`, '--property=media.role=phone', '-']`
  3. `aplay`: `['-t', 'raw', '-r', String(rate), '-c', '1', '-f', 'S16_LE', '--buffer-time=40000', '-']`
- Methods:
  - `write(pcmBuf)` — Lazily spawns the player on the first chunk of a model turn and writes `pcmBuf` to `stdin` (handling backpressure/`EPIPE` gracefully).
  - `flush()` — **Instant barge-in clear**: immediately destroys `stdin` and sends `SIGKILL` to the current child process, resets `proc = null` so the next `write()` spawns a fresh low-latency stream immediately.
  - `turnEnd()` — Keeps process alive briefly (or closes cleanly after a short idle timeout like 1500 ms) to avoid audio pops between rapid sentences.
  - `stop()` — Alias for `flush()` + marks closed.
  - `isPlaying()` — Returns whether audio is actively draining.

---

## 5. Audio Bridge & Echo Cancellation Strategy (`sidecar/live/audio-bridge.mjs`)

Echo feedback is the #1 real-world failure mode of full-duplex voice calls on laptops without headphones.

### 5.1 AEC Detection (`detectLinuxAec({ execFileImpl })`)
Best-effort, non-blocking check (timeout 1,500 ms) at call start:
- Run `pactl list short sources` (or `wpctl status`):
  - If an `echo-cancel` source (`echo-cancel-source` / `aec`) or headset/headphones sink (`Headphones`, `headset`, `bluetooth`, `usb-audio`) is active → `{ aec: 'pipewire' | 'headset', safeFullDuplex: true, warning: null }`.
  - Otherwise (laptop built-in speakers + built-in mic without AEC) → `{ aec: 'none', safeFullDuplex: false, warning: 'Using speakers without echo cancellation; headphones recommended to prevent self-interruption.' }`.

### 5.2 `createLiveAudioBridge` Behavior
```js
createLiveAudioBridge({
  session,                 // LiveCallSession (Phase 2)
  player,                  // createLiveLinuxPlayer()
  screenStream = null,     // optional: call forceFrame() when speech onset detected!
  echoGuard = 'auto',      // 'off' | 'auto' | 'strict'
  onLevel = ({ source, level }) => {},
  onWarning = (msg) => {},
  log = () => {},
})
```
1. **Incoming mic chunk (`handleMicChunk({ pcm, level })`)**:
   - Emits `onLevel({ source: 'mic', level })`.
   - **Smart Frame Trigger (Speech Onset)**: Maintain a simple local speech-onset detector (`level > 0.18` after >800 ms of quiet). On speech onset, call `screenStream?.forceFrame()` (debounced to once per 2s) so Gemini always receives an up-to-the-millisecond frame right as the user asks *"what is this?"*!
   - **Echo Guard (when `aec === 'none'` and `echoGuard !== 'off'`)**:
     - While `modelSpeaking === true`, attenuate or gate mic chunks whose `level < bargeInThreshold` (default `0.55` — only loud direct human speech breaks through, preventing quiet speaker echo from triggering false interruptions).
     - When `aec === 'pipewire'` or headphones are detected, pass 100% of mic chunks straight through (true full-duplex barge-in!).
   - Forward raw PCM to `session.pushAudio(pcm)`.
2. **Incoming model audio (`handleModelAudio(pcmBuf)`)**:
   - Set `modelSpeaking = true`, record `lastModelAudioAt = Date.now()`.
   - Compute quick RMS level for overlay orb animation (`onLevel({ source: 'model', level })`).
   - Call `player.write(pcmBuf)`.
3. **Barge-in (`handleInterrupted()`)**:
   - Set `modelSpeaking = false`.
   - Call `player.flush()` immediately.
4. **Model turn end**:
   - After drain grace period (~250 ms after `turnComplete` with no new chunks), set `modelSpeaking = false`.

---

## 6. Required Tests & Verification Commands

### Rust Unit Tests (`voice-win/src/audio.rs`)
1. `PcmChunker` outputs exact 1,280-byte chunks for 40 ms at 16 kHz, carries remainder across calls, clamps samples > 1.0 / < -1.0 without overflow, and computes silence vs loud RMS levels accurately.
2. Command parsing tests for `stream_start` (default and custom `chunkMs`, clamped bounds) and `stream_stop`.

### Node Unit Tests (`sidecar/test/live-audio-bridge.test.mjs`)
1. `createLiveLinuxPlayer` writes PCM chunks, spawns with `--media-role Communication`, and `flush()` immediately kills the child process and allows subsequent `write()` to spawn cleanly.
2. `detectLinuxAec` correctly classifies `echo-cancel-source`, active headset/headphones, and bare laptop speakers.
3. `createLiveAudioBridge`:
   - Full-duplex mode forwards all mic chunks even while model is speaking.
   - Echo-guard mode (`aec: 'none'`) suppresses low-level echo chunks while `modelSpeaking === true`, but lets high-level barge-in (`level >= 0.55`) through.
   - Speech onset triggers `screenStream.forceFrame()` (and respects the 2s debounce).
   - `handleInterrupted()` calls `player.flush()` synchronously.

### Commands to Run & Pass
```sh
cargo test --release --locked --manifest-path showcase/tauri/src-tauri/voice-win/Cargo.toml
cd showcase/tauri/sidecar
node test/player-linux.test.mjs
node test/live-audio-bridge.test.mjs
npm test
```

---

## 7. Definition of Done

- [ ] `roamies-voice` supports `stream_start`/`stream_stop` and emits 16 kHz s16le chunks without breaking existing Parakeet/Gemini STT dictation.
- [ ] `createLiveLinuxPlayer` plays 24 kHz PCM with low latency and flushes immediately on `interrupted: true`.
- [ ] `audio-bridge.mjs` implements AEC detection, echo-guard fallback, and speech-onset `forceFrame()` triggering.
- [ ] All Rust and Node tests pass cleanly.

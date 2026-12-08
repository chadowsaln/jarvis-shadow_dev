# Phase 5: Tauri Shell IPC, Sidecar Orchestration & Overlay Call HUD

**Goal:** Wire Phases 1–4 into the live JARVIS V2 application so the user can start, see, control, and stop a Live Screen Call from the Overlay HUD, system tray, or a global shortcut — with an unmistakable red LIVE indicator and full Linux click-through (`set_hit_rects`) support.

**Out of Scope:**
- CI pipeline updates & full E2E manual test playbook (Phase 6).

---

## 1. Prerequisites & Files to Read First

1. `docs/live-screen-call/README.md` (canonical IPC contracts in §4)
2. `docs/live-screen-call/01-screen-stream-helper.md` through `04-safety-privacy-and-tools.md`
3. `showcase/tauri/src-tauri/src/main.rs` (`handle_sidecar`, `sidecar_send`, tray menu construction, `to_overlays`)
4. `showcase/tauri/src-tauri/src/voice.rs` (`handle_voice`, `to_voice`, `start_voice`)
5. `showcase/tauri/src-tauri/src/linux.rs` (active window / desktop bounds helpers)
6. `showcase/tauri/sidecar/sidekick.mjs` (main message switch, `shellCall`, `emit`, `speaker`, Gemini key retrieval, `agentCore` wiring)
7. `showcase/roamies/host.js` (`__roamieHost`, `set_hit_rects` interval on lines 56–77, `sidecar_send`)
8. `showcase/roamies/orb-state.js` (orb animation states)
9. `showcase/roamies/ask-bar.js` (visual design tokens: Martian Mono, dark glass, notched pixel border, `R.theme?.palette`)
10. `showcase/desktop.html` (script load order for `showcase/roamies/*.js`)

---

## 2. Files to Create & Modify

### Create
- `showcase/tauri/sidecar/live/index.mjs` — High-level `createLiveCallController` orchestrator that composes `screen-stream.mjs` (Phase 1), `live-call.mjs` (Phase 2), `audio-bridge.mjs` + `createLiveLinuxPlayer` (Phase 3), and `privacy-guard.mjs` + `tool-bridge.mjs` (Phase 4) behind a clean 6-method API for `sidekick.mjs`.
- `showcase/roamies/live-call.js` — Overlay Live Call HUD pill & optional live captions strip (exposes `Roamie.liveCall` and `Roamie.liveCallRect()` for Linux click-through).
- `showcase/tauri/sidecar/test/live-controller.test.mjs` — Integration test of `createLiveCallController` wiring all 4 modules together with mocks.

### Modify
- `showcase/tauri/src-tauri/src/voice.rs` — Forward `stream_chunk`, `stream_state`, and `stream_error` events from `roamies-voice` to the sidecar (`to_sidecar`), and expose `start_live_mic(app, chunk_ms)` / `stop_live_mic(app)`.
- `showcase/tauri/src-tauri/src/main.rs`:
  - Handle sidecar commands `live_mic_start`, `live_mic_stop`, and `live_active_window`.
  - Forward `{ "kind": "live_call", ... }` messages from sidecar to overlays via `to_overlays` (and update tray menu item label between `"Start Live Screen Call"` and `"End Live Screen Call 🔴"`).
  - Add a tray menu item to toggle Live Screen Call cleanly.
- `showcase/tauri/sidecar/sidekick.mjs`:
  - Instantiate `liveController = createLiveCallController(...)`.
  - Handle `live_call_start`, `live_call_stop`, `live_call_toggle_mic`, `live_call_toggle_screen`, `live_call_text`, `live_call_clear_screen_token`, and incoming `live_mic_chunk` / `live_mic_status` from shell.
  - While a live call is active, pause/mute the standard turn-based `speaker` so two voices never talk over each other, and clean up the live call on sidecar shutdown (`SIGTERM`/`SIGINT`).
- `showcase/roamies/host.js`:
  - Route `msg.kind === 'live_call'` to `Roamie.liveCall?.onMessage(msg)` and `Roamie.orb?.event(...)`.
  - Include `Roamie.liveCallRect?.()` in the Linux `set_hit_rects` list (lines 60–70) so the HUD buttons (Mute, Pause Screen, End Call) are clickable on Wayland and X11!
  - Wire `Roamie.liveCall.send = send` (just like `Roamie.ink.send = send` and `Roamie.agentHome.send = send`).
- `showcase/roamies/orb-state.js` — Add optional live-call states (`live_listening`, `live_speaking`, `live_thinking`) so the orb visually pulses with mic/model audio levels during a call.
- `showcase/desktop.html` — Include `<script src="roamies/live-call.js"></script>` before `roamies/host.js`.
- `showcase/tauri/sidecar/package.json` — Add `node test/live-controller.test.mjs` to `scripts.test`.

---

## 3. Sidecar Orchestrator (`showcase/tauri/sidecar/live/index.mjs`)

`createLiveCallController` is the single entry point `sidekick.mjs` calls. Keep `sidekick.mjs` changes minimal (<80 lines) by keeping all orchestration here.

### 3.1 Start Sequence (`start({ video = true, audio = true, model, fps = 1 })`)
1. Guard against duplicate start if `state !== 'idle'`.
2. Resolve Gemini API key via existing `secrets.mjs` / `process.env.GEMINI_API_KEY`. If missing, emit `{ kind: 'live_call', type: 'error', code: 'missing_key', message: 'Add a Gemini API key in Settings > Voice to start a Live Screen Call.' }` and abort.
3. Emit `{ kind: 'live_call', type: 'state', state: 'starting', ... }`.
4. If `video === true`:
   - Run `probeScreenStream()`. If `!probe.ok`, emit structured error with `probe.remediation` and abort.
   - Start `screenStream.start({ fps, maxWidth: 1280, maxHeight: 720, quality: 65 })`.
   - If user denies the ScreenCast portal dialog, emit `code: 'portal_denied'` and return to `idle` (never start audio/WebSocket if video was requested and denied!).
5. Open `LiveCallSession.connect()` (with `toolDeclarations` from `toolBridge.declarations()`). Wait for `setupComplete`.
6. If `audio === true`:
   - Start `live_mic_start` via `toShell({ type: 'live_mic_start', rate: 16000, chunkMs: 40 })`.
   - Run `detectLinuxAec()` and emit a non-blocking warning in the HUD if bare speakers are detected without AEC.
7. Start `privacyGuard.start()` (if `video === true`).
8. Connect event pipes:
   - `screenStream.onFrame` → `liveSession.pushVideoFrame(frame.data)`
   - `shell live_mic_chunk` → `audioBridge.handleMicChunk(msg)`
   - `liveSession.onAudio` → `audioBridge.handleModelAudio(pcm)`
   - `liveSession.onInterrupted` → `audioBridge.handleInterrupted()`
   - `liveSession.onToolCall` → `toolBridge.handleCalls(calls)`
   - `liveSession.onToolCancel` → `toolBridge.handleCancel(ids)`
   - `liveSession.onTranscript` → `emit({ kind: 'live_call', type: 'transcript', ... })`

### 3.2 Stop Sequence (`stop()`) — Must Be Idempotent & Leak-Free
Always stop in reverse order inside `try/finally` blocks so partial failures never leak resources:
1. `privacyGuard?.stop()`
2. `toolBridge?.dispose()`
3. `toShell({ type: 'live_mic_stop' })`
4. `audioBridge?.stop()` (flushes & kills `pw-play`)
5. `await screenStream?.stop()` (closes PipeWire & ScreenCast portal session)
6. `liveSession?.close()` (closes WebSocket with code `1000`)
7. Emit `{ kind: 'live_call', type: 'state', state: 'idle' }`.

---

## 4. Tauri Shell Wiring (`src-tauri/src/voice.rs` & `main.rs`)

### 4.1 `voice.rs`
- In `handle_voice(app, msg)`:
  - When `msg["type"] == "stream_chunk"`: forward `{ "type": "live_mic_chunk", "pcm": msg["pcm"], "level": msg["level"] }` directly to `to_sidecar(app, ...)` (do **not** forward raw base64 PCM to the overlay webview — only sidecar needs PCM!).
  - When `msg["type"] == "stream_state"` or `"stream_error"`: forward `{ "type": "live_mic_status", ... }` to `to_sidecar`.
- Expose:
  - `pub(crate) fn live_mic_start(app: &AppHandle, chunk_ms: u32)`: ensure `roamies-voice` is running (`start_voice(app)` if needed), then `to_voice(app, &json!({ "cmd": "stream_start", "chunkMs": chunk_ms }))`.
  - `pub(crate) fn live_mic_stop(app: &AppHandle)`: `to_voice(app, &json!({ "cmd": "stream_stop" }))`.

### 4.2 `main.rs`
- In `handle_sidecar(app, msg)`:
  - `"live_mic_start"` → `crate::voice::live_mic_start(app, msg["chunkMs"].as_u64().unwrap_or(40) as u32);`
  - `"live_mic_stop"` → `crate::voice::live_mic_stop(app);`
  - `"live_active_window"` → query focused window app/title on Linux (via AT-SPI/X11 helper or reuse existing sidecar `computer-control` adapter if preferred — note: sidecar already has `atspi-adapter.mjs`! If sidecar queries active window directly via AT-SPI, document that and keep `live_active_window` as optional fallback for X11).
  - For overlay-bound `{ "kind": "live_call", ... }` messages: forward via `to_overlays(app, &msg)`, and when `msg["type"] == "state"`, update the tray menu item label (`Start Live Screen Call` ↔ `End Live Screen Call 🔴`).
- In tray menu click handler:
  - Clicking the tray item sends `{ "type": "live_call_start", "video": true, "audio": true }` if idle, or `{ "type": "live_call_stop" }` if active, via `to_sidecar`.

---

## 5. Overlay Call HUD (`showcase/roamies/live-call.js`)

Follow the exact visual language of `showcase/roamies/ask-bar.js` and `agent-panel.js` (dark glass, Martian Mono, notched pixel frame, `R.theme?.palette`, `prefers-reduced-motion`, `forced-colors`).

### 5.1 Visual & UX Requirements
1. **Top-center or top-right compact floating pill** (anchored inside `R.safe` bounds, draggable or cleanly positioned so it never covers the Roamie orb or `ask-bar`).
2. **Always-visible Red LIVE indicator** whenever `state === 'active'` and `!screenPaused && !privacyPaused`:
   - Pulsing red dot (`#ff4d5a`) + `"LIVE SCREEN"` badge + call timer (`01:24`).
   - When `privacyPaused === true`: amber dot (`#ffb020`) + `"PAUSED · <privacyReason>"` (e.g., `PAUSED · Bitwarden`).
   - When `screenPaused === true`: gray dot + `"SCREEN PAUSED"`.
   - When `state === 'reconnecting'`: pulsing cyan dot + `"RECONNECTING..."`.
3. **Interactive Controls** (each button has accessible `aria-label` and keyboard support):
   - **Mic Mute/Unmute** button (with tiny live audio level meter bar).
   - **Pause / Resume Screen** button.
   - **End Call** button (high-contrast red accent; also triggered by pressing `Esc` twice or tray toggle).
4. **Optional Collapsible Live Captions Strip** directly below the pill:
   - Shows the last 1–2 lines of live user/JARVIS transcription (`type: 'transcript'`) and any active async tool pill (`type: 'tool'`, e.g., `reading app.ts...`).
   - Auto-fades stale captions after 6 seconds of silence.
5. **Non-blocking Warning / Error Toast**:
   - Displays AEC speaker recommendation ("Tip: use headphones to avoid echo") or actionable error remediation (e.g. missing `pipewiresrc` command).
6. **Linux Click-Through Registration (`Roamie.liveCallRect`)**:
   - When HUD is hidden (`state === 'idle'` and no error toast visible): returns `null`.
   - When HUD is visible: returns `[rect.left, rect.top, rect.width, rect.height]` from `el.getBoundingClientRect()`, which `host.js` feeds into `invoke('set_hit_rects', { rects })` every 120 ms!
   - Also trigger an immediate `set_hit_rects` refresh when HUD opens/closes so clicks work instantaneously on Wayland/X11.

---

## 6. Required Tests & Verification Commands

### `sidecar/test/live-controller.test.mjs`
1. Happy path: `start()` probes → starts screen stream → connects Gemini Live → starts mic → starts privacy guard → emits `active` state.
2. Portal denied during `start()`: emits `portal_denied` error, does **not** open Gemini Live WebSocket or start mic, returns cleanly to `idle`.
3. Missing Gemini API key: emits `missing_key` error without spawning `roamies-screen`.
4. `toggleMic(true)` mutes session and sends `audioStreamEnd`; `toggleScreen(true)` pauses `screenStream` and session.
5. `stop()` cleans up all 5 subsystems in reverse order even if one throws; calling `stop()` twice is a safe no-op.

### Commands to Run & Pass
```sh
cd showcase/tauri/sidecar
node test/live-controller.test.mjs
npm test
npm run build
cd ..
./build.sh dev
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

---

## 7. Definition of Done

- [ ] `live/index.mjs` cleanly orchestrates Phases 1–4 with leak-free `start()`/`stop()`.
- [ ] `sidekick.mjs`, `voice.rs`, and `main.rs` route all live call commands/events cleanly.
- [ ] Overlay HUD (`live-call.js`) displays the red LIVE indicator, controls, captions, and registers `liveCallRect()` in `host.js` for Linux click-through.
- [ ] `./build.sh dev` succeeds on Linux and all Rust + Node tests pass.

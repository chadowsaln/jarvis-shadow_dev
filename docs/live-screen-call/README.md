# JARVIS V2 — Live Screen Call (Real-Time Screen Vision & Voice)

> **ملخص بالعربية:** هذه السلسلة من الملفات هي خطة تنفيذية كاملة ومقسّمة إلى 6 مراحل مستقلة لإضافة ميزة **مكالمة الشاشة المباشرة (Live Screen Call)** إلى JARVIS V2 — بحيث يرى JARVIS شاشتك كبث حي متواصل (وليس لقطة شاشة متكررة)، ويتحدث معك بالصوت في الاتجاهين مع دعم المقاطعة الفورية وتنفيذ أدوات التحكم بالجهاز في الخلفية. كل ملف مصمم ليكون مكتفياً بذاته بحيث يستطيع أي نموذج ذكاء اصطناعي أو مطوّر تنفيذه خطوة بخطوة والتحقق منه قبل الانتقال للمرحلة التالية.

**Status:** Planned (Ready for phased execution)  
**Target Platform:** Linux first (Wayland & X11 via XDG Desktop Portal + PipeWire), designed with clean abstractions for macOS/Windows follow-ups.  
**AI Transport:** Direct WebSocket to Gemini Live API (`gemini-3.8-live` default, `gemini-3.8-live-extended-thinking` optional) using the existing user Google AI Studio API key (`GEMINI_API_KEY` / stored Gemini secret).

---

## 1. End-to-End Architecture

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                              JARVIS V2 LIVE CALL                             │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────────────────┐    JSON lines (stdin/stdout)   ┌────────────────┐  │
│  │  roamies-screen      │ ─── JPEG frames (<=1 FPS, ───► │                │  │
│  │  (Rust helper)       │     diff-filtered, <=720p)     │                │  │
│  │  XDG ScreenCast +    │                                │                │  │
│  │  PipeWire            │                                │    Sidecar     │  │
│  └──────────────────────┘                                │  live-call.mjs │  │
│                                                          │                │  │
│  ┌──────────────────────┐    JSON lines (16 kHz PCM)     │  • Session SM  │  │
│  │  roamies-voice       │ ─── 20–40ms mic chunks ──────► │  • Frame gate  │  │
│  │  (Rust helper,       │                                │  • Privacy     │  │
│  │   stream mode)       │                                │    guard       │  │
│  └──────────────────────┘                                │  • Tool bridge │  │
│                                                          │    (AgentCore) │  │
│  ┌──────────────────────┐    raw 24 kHz s16le PCM        │                │  │
│  │  player-linux.mjs    │ ◄── persistent pw-play / ───── │                │  │
│  │  (instant flush on   │     paplay / aplay stream      └───────┬────────┘  │
│  │   interrupted: true) │                                        │           │
│  └──────────────────────┘                                        │ WebSocket │
│                                                                  ▼           │
│  ┌──────────────────────┐    Tauri IPC (sidecar_send /   ┌────────────────┐  │
│  │  Overlay HUD         │ ◄── __roamieHost events) ───── │  Gemini Live   │  │
│  │  live-call.js        │     • Red LIVE indicator       │  BidiGenerate  │  │
│  │  (click-through via  │     • Mute / Pause / End       │  Content API   │  │
│  │   set_hit_rects)     │     • Live captions            └────────────────┘  │
│  └──────────────────────┘                                                    │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Execution Order & Phase Index

Execute phases **strictly in order** unless explicitly noted. Each phase ends with a passing test suite and a clean git diff before starting the next phase.

| Phase | Document | Deliverable | Primary Files | Depends On |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | [01-screen-stream-helper.md](01-screen-stream-helper.md) | Rust `roamies-screen` helper (XDG `ScreenCast` + PipeWire + JPEG + Frame Diffing) & Node client | `showcase/tauri/src-tauri/screen-linux/*`, `showcase/tauri/sidecar/live/screen-stream.mjs` | None |
| **Phase 2** | [02-live-call-engine.md](02-live-call-engine.md) | Bidirectional Gemini Live WebSocket engine (audio/video in, 24 kHz audio out, resumption, GoAway, barge-in) | `showcase/tauri/sidecar/live/live-protocol.mjs`, `showcase/tauri/sidecar/live/live-call.mjs` | None (can parallel Phase 1; integrates with Phase 1 in Phase 3/5) |
| **Phase 3** | [03-live-audio-pipeline.md](03-live-audio-pipeline.md) | Continuous 16 kHz mic streaming in `roamies-voice`, low-latency barge-in playback in `player-linux.mjs`, AEC strategy | `showcase/tauri/src-tauri/voice-win/src/*`, `showcase/tauri/sidecar/player-linux.mjs`, `showcase/tauri/sidecar/live/audio-bridge.mjs` | Phase 2 |
| **Phase 4** | [04-safety-privacy-and-tools.md](04-safety-privacy-and-tools.md) | `safety.mjs` live screen rules, `HANDS_OFF` auto-pause, zero-persistence guarantee, async `NON_BLOCKING` AgentCore tool bridge | `showcase/tauri/sidecar/safety.mjs`, `showcase/tauri/sidecar/live/privacy-guard.mjs`, `showcase/tauri/sidecar/live/tool-bridge.mjs` | Phase 1, Phase 2 |
| **Phase 5** | [05-overlay-ui-and-ipc.md](05-overlay-ui-and-ipc.md) | Tauri shell wiring (`main.rs`, `sidecar.rs`, `voice.rs`), sidecar integration (`sidekick.mjs`), Overlay HUD (`live-call.js`, `host.js`), tray & hotkey | `showcase/tauri/src-tauri/src/{main,sidecar,voice}.rs`, `showcase/tauri/sidecar/sidekick.mjs`, `showcase/roamies/{live-call,host,orb-state}.js` | Phases 1–4 |
| **Phase 6** | [06-testing-and-verification.md](06-testing-and-verification.md) | Full automated tests (Rust + Node mocks), CI workflow updates, real-desktop E2E checklist & troubleshooting | `showcase/tauri/sidecar/test/live-*.test.mjs`, `.github/workflows/ci.yml` | Phases 1–5 |

---

## 3. Shared Invariants (Non-Negotiable Rules for Every Model)

Every agent or developer implementing any phase **must** follow these invariants:

1. **Preserve Agent Core as the single tool execution pipeline** (ADR-001 in `JARVIS_V2_SPEC.md`):
   - Live Call **never** executes system actions directly. Every tool call requested by Gemini Live must go through the existing `agentcore/` router, permission check, safety preflight, and approval channel.
2. **Never write live frames or live mic audio to disk**:
   - Frames and PCM chunks stay strictly in RAM and travel over pipes/WebSockets. Never save `.jpg` or `.wav` files in `/tmp` or `~/.gg/` during a live call (not even in debug logs). Never log base64 payloads or API keys.
3. **Every new safety rule gets a unit test** (per `AGENTS.md`):
   - Any addition to `showcase/tauri/sidecar/safety.mjs` must include matching assertions in `showcase/tauri/sidecar/test/safety.test.mjs`.
4. **Cross-platform compilability & CI green**:
   - All pure logic in Rust helpers (`logic.rs`) must compile and pass `cargo test` on Linux, macOS, and Windows. Linux-only D-Bus/portal code must be gated behind `#[cfg(target_os = "linux")]`.
   - Do not add heavy C/bindgen build dependencies (`libpipewire-0.3-dev`, `libclang-dev`) unless explicitly added to `.github/workflows/ci.yml` and tested. Phase 1 avoids them by using `ashpd` + `gst-launch-1.0` (`pipewiresrc`) behind a clean `CaptureBackend` trait.
5. **No legacy Gemini Live models or deprecated SDKs**:
   - Use raw Node 22 built-in `WebSocket` (matching existing `showcase/tauri/sidecar/gemini.mjs` — zero extra npm deps required!) with `gemini-3.8-live` (default) and `gemini-3.8-live-extended-thinking` (optional high-reasoning mode).
   - Never use `gemini-2.0-flash-live-001`, `gemini-2.5-flash-native-audio-*`, or `gemini-3.1-flash-live-preview`.
   - Never use `realtimeInput.media` (deprecated); always use explicit `realtimeInput.audio`, `realtimeInput.video`, `realtimeInput.text`, and `realtimeInput.audioStreamEnd`.
   - Never set `proactiveAudio: false` or `enableAffectiveDialog` (errors on Gemini 3.8 Live).
   - Always enable `contextWindowCompression: { slidingWindow: {} }` and `sessionResumption: {}` (without compression, audio+video sessions terminate after 2 minutes).
6. **Always-visible privacy indicator**:
   - Whenever `screenShareActive === true`, the overlay HUD **must** display an unmistakable red live indicator and a 1-click Stop/Pause control.
7. **Zero regression to existing features**:
   - Existing single-shot `screen_capture` / `screen_ocr`, turn-based `roamies-voice` (Parakeet/Gemini STT), and `GeminiLiveVoice` TTS in `gemini.mjs` must keep working untouched when Live Call is not active.

---

## 4. Shared State Machine & Canonical Message Contracts

All phases align on these exact state names and IPC message shapes.

### 4.1 Live Call Lifecycle States

```text
idle ──► starting ──► active ──► reconnecting ──► active
  ▲          │           │             │
  │          ▼           ▼             ▼
  └──────── error ◄── stopping ◄───────┘
```

| State | Meaning |
| :--- | :--- |
| `idle` | No live call running. Normal JARVIS V2 mode (turn-based voice + text). |
| `starting` | Requesting ScreenCast portal consent (if video enabled), opening mic stream, opening Gemini Live WebSocket and waiting for `setupComplete`. |
| `active` | Bidirectional call live. Sub-flags: `micMuted: bool`, `screenPaused: bool`, `privacyPaused: bool`, `privacyReason: string \| null`, `speaking: bool`, `modelThinking: bool`. |
| `reconnecting` | Handling `goAway` or transient socket drop using `sessionResumption.handle`. Screen/mic buffers hold briefly without tearing down the portal session. |
| `stopping` | Closing WebSocket, stopping mic stream, stopping `roamies-screen`, flushing audio player. |
| `error` | Recoverable failure reported to overlay (e.g., missing Gemini key, user denied ScreenCast portal, no `gst-launch-1.0` / `pipewiresrc`), transitions back to `idle`. |

### 4.2 Overlay / Panel → Sidecar Commands (via `sidecar_send`)

```json
{ "type": "live_call_start", "video": true, "audio": true, "model": "gemini-3.8-live", "fps": 1 }
{ "type": "live_call_stop" }
{ "type": "live_call_toggle_mic", "muted": true }
{ "type": "live_call_toggle_screen", "paused": true }
{ "type": "live_call_text", "text": "Look at line 42" }
{ "type": "live_call_clear_screen_token" }
```

### 4.3 Sidecar → Overlay Events (via `emit({ kind: 'live_call', ... })`)

```json
{ "kind": "live_call", "type": "state", "state": "active", "micMuted": false, "screenPaused": false, "privacyPaused": false, "privacyReason": null, "speaking": false, "modelThinking": false, "fpsSent": 0.4, "startedAt": 1764794000000 }
{ "kind": "live_call", "type": "transcript", "role": "user", "text": "ما هذا الخطأ في الكود؟", "final": true }
{ "kind": "live_call", "type": "transcript", "role": "model", "text": "أرى خطأ نوع بيانات في السطر 42...", "final": false }
{ "kind": "live_call", "type": "level", "source": "mic", "level": 0.42 }
{ "kind": "live_call", "type": "tool", "name": "read_file", "status": "running", "detail": "app.ts" }
{ "kind": "live_call", "type": "error", "code": "portal_denied", "message": "Screen sharing permission was declined.", "remediation": "Click Start Call and allow screen sharing in the desktop dialog." }
```

### 4.4 Sidecar ↔ Tauri Shell Messages (`stdio` JSON lines)

Sidecar → Shell:
```json
{ "type": "live_mic_start", "rate": 16000, "chunkMs": 40 }
{ "type": "live_mic_stop" }
{ "type": "live_active_window" }
```

Shell → Sidecar:
```json
{ "type": "live_mic_chunk", "pcm": "<base64-s16le-16khz>", "level": 0.35 }
{ "type": "live_mic_status", "ok": true, "aec": "pipewire", "device": "default" }
{ "type": "live_active_window_res", "id": 12, "ok": true, "app": "code", "title": "main.rs - VS Code" }
```

> Note: `roamies-screen` is spawned directly by the sidecar (exact same pattern as `roamies-input` via `ROAMIES_INPUT` → `ROAMIES_SCREEN` passed by `src-tauri/src/sidecar.rs`), keeping large base64 JPEG frames off the Tauri shell's main stdio control bus!

---

## 5. How to Instruct Any AI Model to Execute a Phase

When delegating a single phase to an AI model, pass this prompt template:

> Implement **Phase N** from `docs/live-screen-call/0N-<name>.md` in `/home/shadow/jarvis-shadow_dev`.
> 1. Read `docs/live-screen-call/README.md` and `docs/live-screen-call/0N-<name>.md` completely first.
> 2. Read every file listed under "Prerequisites & Files to Read First".
> 3. Implement all deliverables strictly following the shared invariants and contracts.
> 4. Write all required unit tests and run the exact verification commands listed in the document until everything passes with zero warnings/regressions.
> 5. Report what was created/modified and the exact test outputs.

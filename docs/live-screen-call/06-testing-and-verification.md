# Phase 6: Automated Verification, CI Wiring & Real-Desktop E2E Playbook

**Goal:** Lock in long-term reliability for Live Screen Call across Linux/macOS/Windows CI runners and verify the complete end-to-end live screen call experience on a real Linux desktop (Wayland + X11).

---

## 1. Prerequisites & Files to Read First

1. `docs/live-screen-call/README.md` and Phases 1–5
2. `.github/workflows/ci.yml`
3. `showcase/tauri/sidecar/package.json`
4. `showcase/tauri/sidecar/bundle.sh`
5. `AGENTS.md` (local build/release rules, CI rules, never commit experiments/secrets)

---

## 2. Files to Modify / Verify

### Modify
- `.github/workflows/ci.yml`:
  1. Add `showcase/tauri/src-tauri/screen-linux -> target` to `Swatinem/rust-cache@v2` `workspaces`.
  2. Add a CI step (matching `Test the Linux input helper`) that runs on **all matrix OSes** so `screen-linux/src/logic.rs` is guaranteed cross-platform:
     ```yaml
     - name: Test the Linux screen stream helper
       run: cargo test --locked --manifest-path src-tauri/screen-linux/Cargo.toml
     ```
- `showcase/tauri/sidecar/bundle.sh`:
  - Verify `esbuild` cleanly bundles `sidecar/live/*.mjs` into `dist/sidekick.mjs` with zero missing-module warnings and zero unintended external dependencies.
- `JARVIS_V2_SPEC.md` (optional status note):
  - Document the Live Screen Call feature status and link to `docs/live-screen-call/README.md`.

---

## 3. Automated Test Matrix (Must All Be Green Before Merging)

Run every command below and verify exit code `0`:

```sh
# 1. Sidecar unit & mock integration tests (includes all live-* and safety tests)
cd showcase/tauri/sidecar
npm test

# 2. Sidecar production bundle check
npm run build
ls -lh dist/sidekick.mjs

# 3. Rust unit tests for all crates
cd ..
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/screen-linux/Cargo.toml
cargo test --release --locked --manifest-path src-tauri/voice-win/Cargo.toml
cargo test --locked --manifest-path src-tauri/input-linux/Cargo.toml

# 4. Full debug build (bundles web UI + sidecar + helpers + Tauri app)
./build.sh dev

# 5. Inline CI script check
cd ../..
node .github/scripts/check-inline-node.mjs
```

### Automated Coverage Checklist
- [ ] `screen-linux/src/logic.rs`: CLI/JSON parser, JPEG SOI/EOI + EXIF-safe splitter, `FrameGate` diff/heartbeat/pause/force logic.
- [ ] `voice-win/src/audio.rs`: `PcmChunker` 16 kHz s16le framing, clamping, RMS metering.
- [ ] `test/live-screen-stream.test.mjs`: `roamies-screen` spawn, probe, pause/resume, backpressure drop-oldest, clean teardown.
- [ ] `test/live-protocol.test.mjs`: Gemini 3.8 Live & Extended Thinking setup payloads, typed `realtimeInput`, multi-part parser.
- [ ] `test/live-call.test.mjs`: WebSocket handshake, odd-byte PCM carry, barge-in interruption, `goAway` + `sessionResumption` reconnect, backoff, `interactionStatus`.
- [ ] `test/live-audio-bridge.test.mjs`: `createLiveLinuxPlayer` flush on barge-in, AEC detection, echo guard, speech-onset `forceFrame()`.
- [ ] `test/safety.test.mjs`: `checkLiveScreenApp` (`1Password`, `Bitwarden`, `Incognito`, `.env`, `id_rsa`) & `redactLiveEvent`.
- [ ] `test/live-privacy-guard.test.mjs`: auto-pause on sensitive window, debounced resume, manual-pause precedence.
- [ ] `test/live-tool-bridge.test.mjs`: `NON_BLOCKING` schema conversion, AgentCore routing, approval denial, `toolCallCancellation`.
- [ ] `test/live-controller.test.mjs`: full lifecycle orchestration, portal denial rollback, idempotent `stop()`.

---

## 4. Real-Desktop End-to-End Verification Playbook (Linux Wayland / X11)

Execute these 10 manual acceptance tests on a real Linux desktop with a Gemini API key configured:

| # | Scenario | Action | Expected Result |
| :--- | :--- | :--- | :--- |
| **E2E-1** | **Probe check** | Run `roamies-screen probe` in terminal | Prints `ok: true`, `portalVersion >= 1`, `pipewiresrc: true`. |
| **E2E-2** | **Start call & consent** | Click tray `"Start Live Screen Call"` | XDG ScreenCast dialog opens once; picking monitor shows red `LIVE SCREEN 🔴` pill on overlay; restore token saved at `0600`. |
| **E2E-3** | **Real-time visual Q&A** | Open a code file or webpage and ask aloud (Arabic or English): *"ماذا ترى على شاشتي الآن؟"* | JARVIS accurately describes the live screen in natural spoken audio within ~1–2s, without taking any portal screenshot popups. |
| **E2E-4** | **Live change tracking** | Scroll or switch to a different tab and ask: *"والآن؟"* | Frame diffing immediately sends the updated frame; JARVIS describes the new screen accurately. |
| **E2E-5** | **Idle screen throttling** | Leave screen completely still for 20s and watch debug logs (`ROAMIES_TRACE=1`) | Frames are suppressed (`reason: unchanged`) except heartbeat every ~8s; bandwidth stays minimal. |
| **E2E-6** | **Barge-in interruption** | Ask JARVIS to explain something long, then interrupt mid-sentence | Audio playback stops within <100 ms (`player.flush()`), and JARVIS listens to the new question immediately. |
| **E2E-7** | **Privacy Guard auto-pause** | Open Bitwarden / KeePassXC or a browser Incognito window during the call | Overlay pill immediately switches to amber `PAUSED · Bitwarden` (or `Incognito`); zero frames transmitted while focused; resumes 800 ms after switching back. |
| **E2E-8** | **Manual pause precedence** | Click Pause Screen in HUD, open Bitwarden, then close Bitwarden | Screen remains paused (does NOT auto-unpause over manual pause). |
| **E2E-9** | **Async `NON_BLOCKING` tool** | Ask JARVIS *"اقرأ ملف README.md ولخّص أول قسم"* during the call | Call stays live (no freeze), HUD shows `read_file` tool pill, AgentCore runs it, JARVIS speaks the summary once returned. |
| **E2E-10** | **Long-call resumption & clean stop** | Keep call open past 2 minutes (verifying `contextWindowCompression`) and past ~10 minutes (verifying `goAway` + `sessionResumption`), then click End Call | Call does not terminate at 2m; `goAway` reconnects smoothly; clicking End Call closes portal indicator, releases mic, kills `roamies-screen`, and leaves zero files in `/tmp`. |

---

## 5. Known Failure Modes & Troubleshooting Reference

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `roamies-screen probe` says `pipewiresrc: false` | Missing PipeWire GStreamer plugin | Install `pipewire-gstreamer` (Fedora) / `gstreamer1.0-pipewire` (Ubuntu/Debian) / `gst-plugin-pipewire` (Arch). |
| ScreenCast dialog re-appears on every call | Compositor portal doesn't support `PersistMode::ExplicitlyRevoked` or token file unreadable | Verify `<data_dir>/screen-restore-token` exists with `0600` perms; some older wlroots portals require per-session consent by design. |
| Call drops after exactly 2 minutes | `contextWindowCompression` omitted in setup | Verify `live-protocol.mjs` sends `contextWindowCompression: { slidingWindow: {} }`. |
| Gemini Live returns 400 on setup | `thinkingConfig` sent to `gemini-3.8-live`, or `proactiveAudio: false`, or blocking tool sent to `extended-thinking` | Check `buildLiveCallSetup` rules in Phase 2 §3.2. |
| JARVIS keeps interrupting itself | Speakers feeding back into mic without AEC | Use headphones, or enable PipeWire `module-echo-cancel`, or ensure `audio-bridge.mjs` echo-guard is active. |
| Overlay HUD buttons don't register clicks on Wayland | `Roamie.liveCallRect()` not included in `host.js` `set_hit_rects` | Run with `ROAMIES_TRACE=1` and verify HUD bounding box appears in `hit rects: [...]`. |
| High latency / choppy audio on slow network | Video frames saturating WebSocket send buffer | Lower `fps` to `0.5`, `mediaResolution` to `MEDIA_RESOLUTION_LOW`, and verify `ws.bufferedAmount` video-drop check in `live-call.mjs`. |

---

## 6. Final Release Checklist

- [ ] All automated tests in §3 pass locally and in GitHub Actions CI.
- [ ] All 10 real-desktop E2E scenarios in §4 verified.
- [ ] `git status` clean of temporary files, experiments, or secrets (per `AGENTS.md`).
- [ ] Built locally via `showcase/tauri/build.sh` (or `./publish-local.sh` when cutting a release).

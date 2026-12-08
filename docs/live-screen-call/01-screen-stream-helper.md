# Phase 1: Linux Screen Stream Helper (`roamies-screen`) & Node Client

**Goal:** Build a dedicated, zero-disk-persistence Linux screen-streaming helper (`src-tauri/screen-linux`, binary `roamies-screen`) using `org.freedesktop.portal.ScreenCast` + PipeWire, plus its Node sidecar client (`sidecar/live/screen-stream.mjs`), emitting diff-filtered, downscaled JPEG frames at `<= 1 FPS`.

**Out of Scope (Handled in Later Phases):**
- Gemini Live WebSocket connection (Phase 2).
- Microphone streaming & audio playback (Phase 3).
- Active-window `HANDS_OFF` privacy auto-pausing (Phase 4 — though this helper exposes a `pause`/`resume` command so Phase 4 can toggle frame emission instantly without closing the portal session).
- Overlay UI / Tauri shell `main.rs` wiring (Phase 5 — except passing `ROAMIES_SCREEN` env var in `sidecar.rs` and bundling in `build.sh` / `tauri.linux.conf.json`).

---

## 1. Prerequisites & Files to Read First

Before writing any code, read these existing files to match exact repo conventions:
1. `docs/live-screen-call/README.md` (shared invariants & contracts)
2. `docs/desktop-operator-portal-input.md` (reference helper pattern)
3. `showcase/tauri/src-tauri/input-linux/Cargo.toml`
4. `showcase/tauri/src-tauri/input-linux/src/main.rs`
5. `showcase/tauri/src-tauri/input-linux/src/logic.rs`
6. `showcase/tauri/src-tauri/input-linux/src/session.rs` (specifically `restore_token` handling lines 210–245 & 740–770)
7. `showcase/tauri/sidecar/computer-control/libei-backend.mjs` (Node helper discovery & JSON-lines client pattern)
8. `showcase/tauri/build.sh`
9. `showcase/tauri/src-tauri/tauri.linux.conf.json`
10. `showcase/tauri/src-tauri/src/sidecar.rs`
11. `.gitignore`

---

## 2. Files to Create & Modify

### Create
- `showcase/tauri/src-tauri/screen-linux/Cargo.toml`
- `showcase/tauri/src-tauri/screen-linux/Cargo.lock` (generated via `cargo generate-lockfile` / `cargo test`)
- `showcase/tauri/src-tauri/screen-linux/src/main.rs` — CLI (`probe`, `serve`, `clear-token`)
- `showcase/tauri/src-tauri/screen-linux/src/logic.rs` — Cross-platform pure logic: command parser, JPEG SOI/EOI stream splitter, downsampled luma-grid frame differ, heartbeat/throttle policy, unit tests
- `showcase/tauri/src-tauri/screen-linux/src/capture.rs` — `#[cfg(target_os = "linux")]` XDG `ScreenCast` portal (`ashpd`), restore token persistence (`0600`), PipeWire FD handoff to `gst-launch-1.0` (`pipewiresrc`), plus clean `CaptureBackend` trait
- `showcase/tauri/sidecar/live/screen-stream.mjs` — Node client managing `roamies-screen` lifecycle, probing, pause/resume, force-frame, backpressure, and frame events
- `showcase/tauri/sidecar/test/live-screen-stream.test.mjs` — Unit tests with a mock helper process (no desktop portal needed in CI)

### Modify
- `showcase/tauri/build.sh` — Build `screen-linux` in `--release --locked` on `*-linux-*` targets and copy to `src-tauri/binaries/roamies-screen-$TRIPLE`
- `showcase/tauri/src-tauri/tauri.linux.conf.json` — Add `"binaries/roamies-screen"` to `bundle.externalBin`
- `showcase/tauri/src-tauri/src/sidecar.rs` — Pass `ROAMIES_SCREEN` env var when `helper_binary("roamies-screen")` exists (next to `ROAMIES_INPUT`)
- `showcase/tauri/sidecar/package.json` — Add `node test/live-screen-stream.test.mjs` to `scripts.test`
- `.gitignore` — Add `showcase/tauri/src-tauri/screen-linux/target/`

---

## 3. Crate Design: `showcase/tauri/src-tauri/screen-linux`

### 3.1 `Cargo.toml` Dependencies (Zero C-Bindgen Overhead)
Keep CI fast and portable without requiring `libpipewire-0.3-dev` or `libclang-dev`:

```toml
[package]
name = "roamies-screen"
version = "0.1.0"
edition = "2021"
license = "AGPL-3.0-only"
publish = false
description = "Linux live screen stream helper for JARVIS V2 via XDG ScreenCast portal and PipeWire"

[dependencies]
serde_json = "=1.0.154"
base64 = "0.22"
image = { version = "0.25", default-features = false, features = ["jpeg"] }

[target.'cfg(target_os = "linux")'.dependencies]
ashpd = { version = "=0.14.3", default-features = false, features = ["screencast", "tokio"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-util", "sync", "time", "process"] }
libc = "0.2"

[profile.release]
lto = true
codegen-units = 1
strip = true
```

> Why `image` with `jpeg` only? It decodes the incoming JPEG frame into a tiny 32×18 grayscale thumbnail in RAM (<0.5 ms) for accurate perceptual frame diffing (luma MAD) without needing any system C libraries.

### 3.2 CLI Subcommands (`main.rs`)

Match `roamies-input` conventions:
- `roamies-screen probe`
  - **Never** opens a consent dialog.
  - Checks:
    1. Is `DBUS_SESSION_BUS_ADDRESS` or `XDG_RUNTIME_DIR` set?
    2. Is `org.freedesktop.portal.ScreenCast` reachable on session D-Bus (and its version)?
    3. Is `gst-launch-1.0` in `PATH` and does `gst-inspect-1.0 pipewiresrc` succeed?
    4. Does a saved restore token exist at `<data_dir>/screen-restore-token`?
  - Prints a single JSON line to stdout and exits 0 (or non-zero only on fatal arg error):
    ```json
    {
      "ok": true,
      "backend": "portal-pipewire-gst",
      "portalVersion": 4,
      "pipewiresrc": true,
      "token": false,
      "remediation": null
    }
    ```
  - If `pipewiresrc` is missing, sets `"ok": false` and populates `"remediation"` with exact distro commands:
    - Fedora: `sudo dnf install gstreamer1-tools gstreamer1-plugins-base gstreamer1-plugins-good pipewire-gstreamer`
    - Debian/Ubuntu: `sudo apt install gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-pipewire`
    - Arch: `sudo pacman -S gstreamer gst-plugins-base gst-plugins-good gst-plugin-pipewire`
- `roamies-screen clear-token`
  - Deletes `<data_dir>/screen-restore-token` (where `<data_dir>` honors `ROAMIES_DATA_DIR`, else `$XDG_DATA_HOME/ai.jarvis.v2`, else `~/.local/share/ai.jarvis.v2`, matching `input-linux/src/session.rs`).
  - Prints `{"ok":true,"cleared":true|false}`.
- `roamies-screen serve [--fps 1.0] [--max-width 1280] [--max-height 720] [--quality 65] [--diff-threshold 0.015] [--heartbeat-ms 8000]`
  - Reads JSON-line commands from `stdin`, writes JSON-line events/replies to `stdout`.

### 3.3 `serve` JSON-Line Protocol (`logic.rs`)

**Commands on `stdin`:**
```json
{ "id": 1, "cmd": "start", "fps": 1.0, "maxWidth": 1280, "maxHeight": 720, "quality": 65, "source": "monitor_or_window" }
{ "id": 2, "cmd": "pause" }
{ "id": 3, "cmd": "resume" }
{ "id": 4, "cmd": "force_frame" }
{ "id": 5, "cmd": "set_config", "fps": 0.5, "diffThreshold": 0.02, "heartbeatMs": 10000 }
{ "id": 6, "cmd": "ping" }
{ "id": 7, "cmd": "stop" }
```

**Replies & Stream Events on `stdout`:**
- Command ack:
  ```json
  { "id": 1, "ok": true, "stream": { "nodeId": 73, "width": 1280, "height": 720, "sourceType": "monitor", "tokenSaved": true } }
  ```
- Frame event (unsolicited, no `id`, emitted only when unpaused AND frame passes diff/heartbeat/force gate):
  ```json
  { "event": "frame", "seq": 14, "ts": 1764794012345, "width": 1280, "height": 720, "bytes": 41280, "diff": 0.082, "reason": "change", "mime": "image/jpeg", "data": "<base64-jpeg>" }
  ```
  `reason` is one of: `"first"`, `"change"`, `"heartbeat"`, `"forced"`.
- Stream health/lifecycle events:
  ```json
  { "event": "paused", "paused": true }
  { "event": "dropped", "count": 3, "reason": "unchanged" }
  { "event": "ended", "reason": "portal_closed" }
  { "event": "error", "code": "portal_denied", "message": "...", "remediation": "..." }
  ```

---

## 4. Core Algorithms (`logic.rs` & `capture.rs`)

### 4.1 Portal + PipeWire Capture (`capture.rs`, `#[cfg(target_os = "linux")]`)

1. Open `ashpd::desktop::screencast::Screencast::new().await`.
2. Call `create_session().await`.
3. Read saved token from `screen-restore-token` if present.
4. Call `select_sources`:
   - `types`: `SourceType::Monitor | SourceType::Window` (based on `source` arg).
   - `multiple`: `false`.
   - `cursor_mode`: `CursorMode::Embedded` (seeing the mouse cursor helps Gemini understand what the user is pointing at!).
   - `persist_mode`: `PersistMode::ExplicitlyRevoked`.
   - `restore_token`: saved token if any.
5. Call `start(&session, None).await`:
   - If user clicks Cancel (`ashpd::Error::Response(ResponseError::Cancelled)`), return structured error `code: "portal_denied"`.
   - If response includes a new `restore_token()`, write it with mode `0600`.
   - Extract `stream = response.streams()[0]` (`node_id`, optional `size`).
6. Call `open_pipe_wire_remote(&session).await` → receives `OwnedFd`.
7. **FD Handoff to `gst-launch-1.0`**:
   - Clear `FD_CLOEXEC` on a `dup`ed copy of the PipeWire FD before `exec` (using `unsafe { pre_exec }` clearing `O_CLOEXEC` on the child FD, or `dup2` to FD 3).
   - Spawn `gst-launch-1.0 -q`:
     ```text
     pipewiresrc fd=<fd> path=<node_id> do-timestamp=true keepalive-time=1000
       ! videoconvert
       ! videoscale method=bilinear
       ! video/x-raw,width=[1,<maxWidth>],height=[1,<maxHeight>],pixel-aspect-ratio=1/1
       ! videorate drop-only=true max-rate=<ceil(fps)>
       ! jpegenc quality=<quality>
       ! fdsink fd=1
     ```
   - Read `gst-launch-1.0`'s `stdout` in an async byte reader loop and feed chunks into `JpegStreamSplitter` (`logic.rs`).
   - Monitor `gst-launch-1.0`'s `stderr` (bounded ring buffer, never stdout) and exit status; if it exits unexpectedly while active, emit `{ "event": "ended", "reason": "pipeline_exited", ... }`.
   - Keep `session` alive for the duration of streaming; on `stop` or stdin EOF, kill the `gst-launch-1.0` child cleanly (`SIGTERM` → 500ms → `SIGKILL`) and drop the portal session.

> **Important:** Use a `CaptureBackend` trait so a future native `pipewire-rs` backend or macOS/Windows backend can plug in without modifying `main.rs` or `logic.rs`.

### 4.2 JPEG Stream Splitter (`logic.rs`)

Because `fdsink` emits concatenated raw JPEG images back-to-back:
- Scan incoming byte buffer for JPEG SOI (`0xFF 0xD8`) and EOI (`0xFF 0xD9`) markers — **respecting JPEG segment lengths** (`0xFF 0xE0..0xEF`, `0xFF 0xDB`, `0xFF 0xC0`, etc., and SOS `0xFF 0xDA` entropy-coded scan where `0xFF 0x00` is byte-stuffed) so an embedded EXIF thumbnail never causes a premature split!
- Enforce a safety cap (`MAX_FRAME_BYTES = 2 * 1024 * 1024`): if a malformed stream exceeds 2 MB without EOI, reset buffer and log an error event.

### 4.3 Perceptual Frame Diffing & Throttling (`logic.rs`)

Implement `FrameGate`:
- Maintains:
  - `last_thumb: Option<[u8; 32 * 18]>` (576-byte luma thumbnail of the last **emitted** frame)
  - `last_emit_ms: u64`
  - `min_interval_ms: u64` (derived from `1000 / fps`, clamped to `[500, 10_000]`)
  - `diff_threshold: f32` (default `0.015` = 1.5% mean absolute luma difference on `[0.0, 1.0]`)
  - `heartbeat_ms: u64` (default `8000` ms)
  - `paused: bool`
  - `force_next: bool`
- On each incoming JPEG frame at timestamp `now_ms`:
  1. If `paused`, drop immediately.
  2. If `!force_next && now_ms - last_emit_ms < min_interval_ms`, drop (rate cap).
  3. Decode JPEG → compute 32×18 grayscale average thumbnail (`thumb`).
  4. Compute `diff = mean_abs_diff(thumb, last_thumb) / 255.0` (or `1.0` if `last_thumb` is `None`).
  5. Decide:
     - `last_thumb.is_none()` → emit (`reason = "first"`)
     - `force_next` → emit (`reason = "forced"`), clear `force_next`
     - `diff >= diff_threshold` → emit (`reason = "change"`)
     - `now_ms - last_emit_ms >= heartbeat_ms` → emit (`reason = "heartbeat"`)
     - otherwise → drop (increment suppressed counter; emit `{"event":"dropped",...}` at most once every 10s for diagnostics).
  6. Update `last_thumb = Some(thumb)` and `last_emit_ms = now_ms` only when emitted.

---

## 5. Node Client: `showcase/tauri/sidecar/live/screen-stream.mjs`

Export:
- `findScreenHelper({ env = process.env } = {})` — Searches in order: `env.ROAMIES_SCREEN`, sibling `binaries/roamies-screen*`, `../src-tauri/screen-linux/target/release/roamies-screen`, `PATH`.
- `probeScreenStream({ bin, execFileImpl } = {})` — Runs `<bin> probe`, returns parsed JSON or `{ ok: false, reason, remediation }`.
- `clearScreenToken({ bin, execFileImpl } = {})` — Runs `<bin> clear-token`.
- `createScreenStream({ bin, spawnImpl, log = () => {}, onFrame, onState, onError } = {})`:
  - Methods:
    - `async start({ fps = 1, maxWidth = 1280, maxHeight = 720, quality = 65, source = 'monitor_or_window' } = {})`
    - `async pause()`
    - `async resume()`
    - `async forceFrame()` — Useful when the user starts speaking so Gemini sees the freshest screen state immediately!
    - `async setConfig({ fps, diffThreshold, heartbeatMs })`
    - `async stop()` — Sends `stop`, waits up to 1.5s, then kills process; idempotent.
    - `isRunning()`, `stats()` (frames received, frames dropped, avg bytes, current fps).
  - **Backpressure rule:** If `onFrame` is async or slow, keep only the **latest** pending frame (drop older queued frames, never accumulate RAM!).
  - **Never write frames to disk or include `data` in logs.**

---

## 6. Build & Shell Wiring

1. In `showcase/tauri/build.sh` under `*-linux-*)`:
   ```bash
   cargo build --release --locked --manifest-path src-tauri/screen-linux/Cargo.toml --target "$TRIPLE"
   cp "src-tauri/screen-linux/target/$TRIPLE/release/roamies-screen" "src-tauri/binaries/roamies-screen-$TRIPLE"
   ```
2. In `showcase/tauri/src-tauri/tauri.linux.conf.json`, add `"binaries/roamies-screen"` to `bundle.externalBin`.
3. In `showcase/tauri/src-tauri/src/sidecar.rs` inside `#[cfg(target_os = "linux")]`:
   ```rust
   if let Some(screen) = helper_binary("roamies-screen") {
       cmd.env("ROAMIES_SCREEN", screen);
   }
   ```
4. Add `showcase/tauri/src-tauri/screen-linux/target/` to `.gitignore`.

---

## 7. Required Tests & Verification Commands

### Rust Unit Tests (`screen-linux/src/logic.rs`)
Write tests covering:
1. Command parsing (valid `start`, `pause`, `resume`, `force_frame`, `set_config`, `ping`, `stop`, invalid JSON, unknown command, clamping out-of-range fps/quality/dimensions).
2. `JpegStreamSplitter`: single JPEG, multiple concatenated JPEGs split across arbitrary chunk sizes (including 1-byte chunks), JPEG containing EXIF APP1 segment with embedded `FF D8 ... FF D9` thumbnail (must NOT split early), byte-stuffed `FF 00` inside entropy data, oversize buffer reset.
3. `FrameGate`: first frame always emits (`"first"`); identical second frame within heartbeat is dropped; changed frame above threshold emits (`"change"`); identical frame after `heartbeat_ms` emits (`"heartbeat"`); `paused` drops all frames even when forced; `force_frame` overrides diff threshold and rate limit when unpaused.

### Node Unit Tests (`sidecar/test/live-screen-stream.test.mjs`)
Using a small inline mock Node script spawned as the fake `roamies-screen` binary:
1. `probeScreenStream` returns parsed capabilities and handles missing binary cleanly.
2. `start` → receives `frame` events → `pause` → `resume` → `forceFrame` → `stop` cleans up child process.
3. Backpressure: emitting 10 frames while `onFrame` is blocked delivers only the latest frame without unbounded queue growth.
4. Error propagation (`portal_denied`) and unexpected child exit emit `onError` and reset state cleanly.

### Commands to Run & Pass
```sh
cargo test --locked --manifest-path showcase/tauri/src-tauri/screen-linux/Cargo.toml
cd showcase/tauri/sidecar && node test/live-screen-stream.test.mjs && npm test
```

On a Linux desktop host, also manually verify:
```sh
showcase/tauri/src-tauri/screen-linux/target/release/roamies-screen probe
```

---

## 8. Definition of Done

- [ ] `cargo test --locked --manifest-path showcase/tauri/src-tauri/screen-linux/Cargo.toml` passes on Linux (and `logic.rs` compiles cleanly on non-Linux targets).
- [ ] `node test/live-screen-stream.test.mjs` and full `npm test` pass in `showcase/tauri/sidecar`.
- [ ] `build.sh`, `tauri.linux.conf.json`, `sidecar.rs`, and `.gitignore` updated.
- [ ] Zero temporary image files written to disk; zero base64 image payloads written to logs.

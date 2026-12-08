# Phase 4: Safety, Privacy Guard & Async `NON_BLOCKING` AgentCore Tool Bridge

**Goal:** Make Live Screen Call safe, privacy-respecting, and genuinely actionable:
1. Extend `showcase/tauri/sidecar/safety.mjs` with explicit Live Screen Call privacy/safety rules (tested in `test/safety.test.mjs`).
2. Build `sidecar/live/privacy-guard.mjs` to monitor the active desktop window and **automatically pause screen frame transmission** whenever a sensitive/hands-off app (password manager, keyring, auth app, private incognito/banking title pattern, or user-configured denylist) comes into focus.
3. Build `sidecar/live/tool-bridge.mjs` to expose safe, allowlisted JARVIS V2 tools to Gemini Live with `behavior: "NON_BLOCKING"`, routing every single execution strictly through **Agent Core** (`sidecar/agentcore/`) so permissions, safety preflight, and user approval dialogs remain enforced (ADR-001).

**Out of Scope:**
- Overlay UI components & Tauri shell wiring (Phase 5 — though Phase 5 connects `askActiveWindow` and approval cards to this layer).

---

## 1. Prerequisites & Files to Read First

1. `docs/live-screen-call/README.md` (especially Invariants #1, #2, #3)
2. `docs/live-screen-call/02-live-call-engine.md` (`onToolCall`, `onToolCancel`, `sendToolResponse`, `setPrivacyPaused`)
3. `showcase/tauri/sidecar/safety.mjs` (especially `LINUX_HANDS_OFF` lines 464–493, `redactArgs` lines 90–98)
4. `showcase/tauri/sidecar/test/safety.test.mjs`
5. `showcase/tauri/sidecar/agentcore/index.mjs`, `router.mjs`, `executor.mjs`, `permissions.mjs`, `approval-channel.mjs`, `preflight.mjs`
6. `showcase/tauri/sidecar/tools.mjs` (tool schemas & metadata)
7. `showcase/tauri/sidecar/computer-control/atspi-adapter.mjs` (or `desktop/` active window lookup on Linux)

---

## 2. Files to Create & Modify

### Modify
- `showcase/tauri/sidecar/safety.mjs` — Add `checkLiveScreenApp(appName, windowTitle, { extraBlockedApps })` and `LIVE_SCREEN_PRIVATE_APPS` / `LIVE_SCREEN_PRIVATE_TITLES` plus `redactLiveEvent(ev)`.
- `showcase/tauri/sidecar/test/safety.test.mjs` — Add comprehensive unit tests for every new rule in `safety.mjs` (mandatory per `AGENTS.md`).
- `showcase/tauri/sidecar/package.json` — Add `node test/live-privacy-guard.test.mjs && node test/live-tool-bridge.test.mjs` to `scripts.test`.

### Create
- `showcase/tauri/sidecar/live/privacy-guard.mjs` — Active-window watcher that calls `checkLiveScreenApp` and toggles `screenStream.pause()/resume()` + `liveSession.setPrivacyPaused(bool, reason)`.
- `showcase/tauri/sidecar/live/tool-bridge.mjs` — Translates allowlisted AgentCore tools into Gemini 3.8 `NON_BLOCKING` function declarations, executes incoming `toolCall` requests via AgentCore, respects `toolCallCancellation` (via `AbortController`), and returns concise, speech-friendly JSON tool responses.
- `showcase/tauri/sidecar/test/live-privacy-guard.test.mjs` — Unit tests for auto-pause, auto-resume, hysteresis, manual-pause precedence, and error fail-safe behavior.
- `showcase/tauri/sidecar/test/live-tool-bridge.test.mjs` — Unit tests for schema conversion (`behavior: 'NON_BLOCKING'`), AgentCore routing, approval rejection handling, cancellation (`toolCallCancellation`), and result truncation.

---

## 3. Safety Rules (`showcase/tauri/sidecar/safety.mjs`)

### 3.1 `checkLiveScreenApp(app, title = '', { extraBlockedApps = [] } = {})`

Note an important distinction from `LINUX_HANDS_OFF`:
- In `LINUX_HANDS_OFF`, **terminals** (`gnome-terminal`, `kitty`, `alacritty`, etc.) are blocked from *automated typing/clicking* so the agent can't type shell commands.
- In a **Live Screen Call**, a developer often *wants* JARVIS to see a terminal error! However, **password managers, keyrings, authenticators, secret editors, and incognito/private windows** must ALWAYS be hidden from live screen vision.

Define pure rules in `safety.mjs`:
1. **`LIVE_SCREEN_PRIVATE_APPS`** (always `BLOCK` for live video frames):
   - Password managers & keyrings: `1password`, `bitwarden`, `keepassxc`, `keepass`, `seahorse`, `kleopatra`, `kwalletmanager`, `authenticator`, `gnome-authenticator`, `ente-auth`, `yubioath`, `proton-pass`, `dashlane`, `lastpass`, `enpass`.
   - Plus any user-configured `extraBlockedApps`.
2. **`LIVE_SCREEN_PRIVATE_TITLES`** (regex matched case-insensitively against `windowTitle`, returns `BLOCK`):
   - Private/Incognito browser windows: `/\b(inprivate|incognito|private browsing|private window)\b/i`
   - Secret files open in an editor/terminal title: `/(\.env(\.[\w-]+)?\b|id_(rsa|ed25519)|\.pem\b|secrets?\.(ya?ml|json|toml)|credentials\b|auth\.json\b)/i`
   - Password/2FA prompts: `/\b(unlock keyring|authentication required|enter password|master password|two-factor|2fa|recovery codes?)\b/i`
3. Return shape: `{ level: SAFE | BLOCK, reason: string }`.
4. **Fail-open vs Fail-closed**:
   - If `app` and `title` are both empty/unknown because window introspection isn't available on a compositor, return `{ level: SAFE, reason: 'unknown_window' }` ONLY if the user explicitly granted ScreenCast consent, OR expose a `strictPrivacyMode` setting that returns `BLOCK` when the active window cannot be identified. Default: `strictPrivacyMode: false` (with warning logged once).

### 3.2 `redactLiveEvent(event)`
Pure helper for activity/debug logs (must recurse cleanly into nested objects/arrays without mutating input):
- Replaces any `.data` / `.pcm` / `.inlineData` base64 string fields with `"[<N> bytes]"`.
- Strips `?key=...`, `&key=...`, and sensitive credential keys (`apiKey`, `api_key`, `token`, `authorization`) from strings/headers/objects.
- Redacts window titles or screenshot metadata matching `LIVE_SCREEN_PRIVATE_TITLES` so private titles never leak into diagnostics or activity logs.

---

## 4. Privacy Guard (`sidecar/live/privacy-guard.mjs`)

```js
export function createPrivacyGuard({
  getActiveWindow,            // async () => { ok, app, title }
  screenStream,               // Phase 1 client (pause/resume/forceFrame)
  liveSession,                // Phase 2 LiveCallSession (setPrivacyPaused)
  pollMs = 600,
  resumeDebounceMs = 800,     // wait 800ms after leaving a private window before resuming
  extraBlockedApps = [],
  strictPrivacyMode = false,  // when true, unknown windows AND tick errors fail closed!
  userPausedRef = null,       // optional () => bool reading authoritative user-pause state
  onPrivacyChange = ({ paused, reason, userPaused }) => {},
  log = () => {},
})
```

### Key State Interaction & Fail-Closed Rules (Crucial!)
Separate **two independent pause flags**:
- `userPaused` (user clicked the Pause Screen button in the HUD)
- `privacyPaused` (Privacy Guard detected a blocked app/title, or failed closed on error)

Effective capture state:
- `screenStream` is **paused** whenever `userPaused || privacyPaused`.
- `screenStream` is **resumed** ONLY when `!userPaused && !privacyPaused`.
- Thus, leaving 1Password while the user manually paused the screen will **never** accidentally unpause screen sharing!
- Conversely, when leaving a blocked app while `!userPaused`, wait `resumeDebounceMs` (800 ms) so brief Alt-Tab flashes don't leak frames, then resume and call `screenStream.forceFrame()`.
- **Error Handling (`getActiveWindow` throws or times out):**
  - If `strictPrivacyMode === true`: **FAIL CLOSED** — cancel any pending `resumeTimer`, set `privacyPaused = true`, `currentReason = 'active_window_error'`, immediately pause `screenStream`, notify `liveSession.setPrivacyPaused(true, 'active_window_error')`, and emit `onPrivacyChange`.
  - If `strictPrivacyMode === false`: log the error once and stay fail-open (never silently unpause an already-paused session).
- **Concurrency & Teardown Safety:**
  - `tick()` **must** be single-flight (ignore or coalesce overlapping ticks while a lookup is in flight) and check a generation/stopped flag after `await getActiveWindow()` so stale or post-`stop()` completions never mutate state.
  - Reuse a persistent AT-SPI / D-Bus session in `getActiveWindow` instead of opening a new D-Bus connection every 600ms.
  - Wrap `screenStream.pause()` / `screenStream.resume()` calls in `Promise.resolve(...).catch(...)` so teardown errors never become unhandled rejections.

---

## 5. Async `NON_BLOCKING` AgentCore Tool Bridge (`sidecar/live/tool-bridge.mjs`)

### 5.1 Which Tools Are Exposed During Live Call?
Start with a deliberate, safe, curated allowlist (`LIVE_CALL_TOOL_ALLOWLIST`) rather than dumping 40+ bulky tool schemas into the Live WebSocket context:

| Category | Tools | Permission Level | Notes |
| :--- | :--- | :--- | :--- |
| Files (read) | `read_file`, `list_files`, `search_files` | `observe` | Let JARVIS inspect the file it sees on screen |
| Files (write) | `write_file` | `trusted` (ask on overwrite) | Goes through AgentCore approval! |
| Diagnostics | `run_diagnostic` | `assist` | Allowlisted safe commands only |
| Web | `web_search`, `web_fetch` | `observe` | Look up docs/errors visible on screen |
| Memory | `memory_save`, `memory_list` | `trusted` | Save notes/commitments from the call |
| Desktop (optional flag `allowDesktopControl`) | `desktop_click`, `desktop_type`, `desktop_key`, `linux_click_element`, `linux_set_text`, `linux_act`, `window_control`, `launch_app` | `sensitive` / `trusted` | Disabled by default (`allowDesktopControl: false`) until user toggles it on in settings/HUD; always gated by AgentCore + approval! Avoid exposing arbitrary shell (`run_command`) unless explicitly gated by `administrative` approval + `safety.mjs`. |

### 5.2 Schema Conversion (`toGeminiLiveDeclarations(tools)`)
Gemini Live API requires standard JSON Schema subset with UPPERCASE `type` enums (`OBJECT`, `STRING`, `NUMBER`, `INTEGER`, `BOOLEAN`, `ARRAY`) and **`behavior: 'NON_BLOCKING'`**:
- Convert each allowlisted AgentCore tool's parameters into Gemini's declaration schema cleanly (strip unsupported keywords like `$schema`, `additionalProperties`, `default` if rejected by Gemini Live).
- Always attach `behavior: 'NON_BLOCKING'` on every `FunctionDeclaration`.

### 5.3 Execution & Cancellation Lifecycle
```js
createLiveToolBridge({
  agentCore,                  // existing AgentCore runtime/executor
  tools,                      // wrapped/guarded tools from AgentCore
  liveSession,                // Phase 2 LiveCallSession
  allowDesktopControl = false,
  maxResultChars = 3000,      // keep spoken tool results concise!
  onToolEvent = ({ id, name, status, detail, error }) => {},
  log = () => {},
})
```
1. When `liveSession` fires `onToolCall(calls)`:
   - For each `call` (`{ id, name, args }`):
     - Verify `name` is in the active allowlist (deny unknown tool names immediately with `{ ok: false, error: 'Tool not enabled in Live Call.' }`).
     - Create an `AbortController` stored in `inFlight.set(call.id, controller)`.
     - Emit `onToolEvent({ id, name, status: 'running', detail })` so the Overlay HUD shows a subtle tool pill.
     - Execute **strictly through `agentCore`** (never bypassing `router.mjs`, `preflight.mjs`, `safety.mjs`, or `approval-channel.mjs`).
     - If the user rejects an approval prompt, return `{ ok: false, denied: true, message: 'User declined this action.' }` to Gemini Live so it acknowledges politely by voice.
     - Truncate large string results to `maxResultChars` and sanitize secrets before calling `liveSession.sendToolResponse([{ id, name, response }])`.
     - Emit `onToolEvent({ id, name, status: 'done' | 'error' })`.
     - Remove `call.id` from `inFlight`.
2. When `liveSession` fires `onToolCancel(ids)`:
   - For each `id` in `ids`: abort `inFlight.get(id)`, remove it from `inFlight`, emit `onToolEvent({ id, status: 'cancelled' })`, and do **not** send a late `toolResponse` for cancelled IDs.
   - **End-to-End Signal Propagation:** `agentcore/executor.mjs` must link/forward the caller's `ctx.signal` (from `runtime.mjs`) into its internal `AbortController` passed to `runTool`, so aborting in `tool-bridge.mjs` actually terminates underlying tool execution (e.g., `run_command` / `web_fetch`).
3. On call end (`dispose()`): abort all remaining `inFlight` controllers cleanly.

---

## 6. Required Tests & Verification Commands

### `sidecar/test/safety.test.mjs` (additions)
1. `checkLiveScreenApp` blocks `1password`, `bitwarden`, `keepassxc`, `seahorse`, `gnome-authenticator`.
2. `checkLiveScreenApp` blocks browser titles containing `Incognito`, `Private Browsing`, `.env`, `id_rsa`, `auth.json`, `Enter Password`.
3. `checkLiveScreenApp` allows normal dev apps (`code`, `firefox` on normal pages, `gnome-terminal` with normal title).
4. `redactLiveEvent` recursively strips base64 `data`/`pcm`/`inlineData`, API `?key=`/`apiKey`/`token`/`authorization` credentials, and sensitive window titles.

### `sidecar/test/live-privacy-guard.test.mjs`
1. Switching active window to `bitwarden` immediately pauses `screenStream` and sets `privacyPaused: true` on `liveSession`.
2. Switching back to `code` waits `resumeDebounceMs` before resuming and calls `forceFrame()`.
3. Leaving `bitwarden` while `userPaused === true` does **not** resume `screenStream`.
4. Rapidly toggling `code -> bitwarden -> code` within `resumeDebounceMs` does not emit a premature resume.
5. When `strictPrivacyMode === true` and `getActiveWindow()` throws or returns an empty/unknown window, the guard **fails closed** (pauses `screenStream` and sets `privacyPaused: true`).

### `sidecar/test/live-tool-bridge.test.mjs`
1. `toGeminiLiveDeclarations` emits `behavior: 'NON_BLOCKING'` and uppercase JSON Schema types, and excludes desktop-control tools when `allowDesktopControl: false`.
2. Tool calls route through the mocked `agentCore` executor, return `{ id, name, response }` via `liveSession.sendToolResponse`, and truncate oversized outputs.
3. Unlisted tool names are rejected without invoking `agentCore`.
4. `toolCallCancellation` aborts the in-flight `AbortController` and suppresses late `sendToolResponse`.
5. Denied approval returns `{ ok: false, denied: true }` cleanly without crashing the call.

### Commands to Run & Pass
```sh
cd showcase/tauri/sidecar
node test/safety.test.mjs
node test/live-privacy-guard.test.mjs
node test/live-tool-bridge.test.mjs
npm test
```

---

## 7. Definition of Done

- [ ] `safety.mjs` rules implemented and fully covered in `test/safety.test.mjs`.
- [ ] `privacy-guard.mjs` protects private apps/titles and respects manual pause precedence.
- [ ] `tool-bridge.mjs` exposes `NON_BLOCKING` tools routed exclusively through `agentcore/`.
- [ ] Zero bypass of Agent Core approval/safety gates.
- [ ] All sidecar tests pass.

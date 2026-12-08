# JARVIS V2 — Executive Master Engineering Plan (v2.0)

**Owner:** JARVIS Labs (`t19` CEO & Chief Architect)  
**Team:** `t1b` (VP Design & UI) · `t1c` (Principal Systems Eng) · `t1d` (Head of QA & Security)  
**Last Verified:** 2026-12-07 (Audited line-by-line against live codebase, 76/76 Node suites, 61/61 Rust tests, `./build.sh dev`)  
**Source of Truth:** `JARVIS_V2_SPEC.md`, `AGENTS.md`, `docs/live-screen-call/README.md`  
**Stack:** Tauri 2 (Rust) + Node.js >=22 Pure ESM Sidecar (`.mjs`, bundled via `esbuild`) + Built-in `node:sqlite` (zero native C++ SQLite addon, zero TypeScript build step).

---

## 1. Executive Dashboard — Current Ground Truth

| Milestone | Status | Runtime Wired | Test Gate | Remaining Scope |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0: Live Screen Call + Rebrand P0** | **✅ Complete & Verified** *(uncommitted)* | **Yes** | **76/76 Node + 61/61 Rust + `./build.sh dev` green** | Clean git commit (excluding `roamies-diagnostics-*.log`) + real-desktop portal consent smoke check. |
| **Sprint 1: V2.3 Verification & V2.1 Desktop Acceptance** | **✅ Complete & Verified** *(Batch 9 manual desktop run remains)* | **Yes** (`executor.mjs` + `tools.mjs`) | **77/77 Node + 61/61 Rust + `./build.sh dev` green** | Real-desktop Wayland Batch 9 manual walkthrough (`docs/desktop-operator-audit.md`). |
| **Sprint 2: V2.2 Browser Intelligence (Playwright)** | **Ready to Execute** | Partial (CDP + Playwright split in `tools.mjs`) | `browser` + `browser-authenticated` pass; 0 Playwright tests | Unify browser tools onto Playwright persistent/ephemeral profiles; delete/replace `browser-use-planner.mjs` placeholder; add browser safety rules + automated Playwright suite. |
| **Sprint 3: V2.4 Skills + V2.5 Unified SQLite Memory** | **Planned** | Partial (`skills/registry.mjs` & `memory.mjs` wired; `memory/*.mjs` split on JSON) | `store.test.mjs` only; 0 `skills`/`memory-v2` tests | Enforce Zod manifests + declarative AgentCore step skills (block unsandboxed JS skill imports); unify `memory/*.mjs` onto `node:sqlite` + FTS5 (`PRAGMA user_version`); wire `MemoryContextAdapter`. |
| **Sprint 4: V2.6 Proactive + Full Rebrand & Release** | **Planned** | Partial (`proactive/scheduler.mjs` imported; `agent.mjs` unwired) | 0 `proactive` tests | Wire `proactive/agent.mjs` behind `JARVIS_PROACTIVE=1`; complete `ROAMIES_*` → `JARVIS_*` env/path migration with compat shims; unify `panel.js` onto `R.theme` tokens; signed local release via `publish-local.sh`. |

---

## 2. Critical Path & Parallel Team Architecture

```mermaid
flowchart LR
  P0["Phase 0: Live Call + Rebrand P0 (DONE)"] --> C0["Clean Git Commit"]
  C0 --> S1A["Sprint 1A (t1c): V2.3 Real Verification/Recovery + V2.1 Post-Conditions"]
  C0 --> S1B["Sprint 1B (t1d): Audit Redaction, Safety Rules & V2.3 Test Suite"]
  C0 --> S1C["Sprint 1C (t1b): Panel Design System & Theme Token Unification"]
  S1A --> G1{"Gate 1: npm test + cargo test + build.sh dev"}
  S1B --> G1
  S1C --> G1
  G1 --> S2A["Sprint 2A (t1c): V2.2 Playwright Unification + Form/Session Flows"]
  G1 --> S2B["Sprint 2B (t1d): Browser Safety Guardrails + Playwright Test Suite"]
  G1 --> S2C["Sprint 2C (t1b): Approval Card & Verification Status UX"]
  S2A --> G2{"Gate 2: Full Suite + Browser E2E"}
  S2B --> G2
  S2C --> G2
  G2 --> S3A["Sprint 3A (t1c): V2.5 Unified node:sqlite + FTS5 Memory & Context Adapter"]
  G2 --> S3B["Sprint 3B (t1d): V2.4 Zod Declarative Skills + Security & Replay Tests"]
  G2 --> S3C["Sprint 3C (t1b): Memory Inspector & Skill Recorder Overlay UI"]
  S3A --> G3{"Gate 3: Full Suite + Migration Check"}
  S3B --> G3
  S3C --> G3
  G3 --> S4["Sprint 4: V2.6 Proactive + Env/Path Rebrand + Local Signed Release"]
```

**Why this order beats the original spec sequence:**
- **V2.3 before V2.2 & V2.4:** Browser automation (V2.2) and Skills replay (V2.4) both depend on `VerificationService` and `AuditLogger`. Hardening V2.3 first prevents building V2.2/V2.4 twice.
- **Parallel 3-track sprints with disjoint file locks:** `t1c` (runtime/Rust), `t1d` (security/QA/tests), and `t1b` (panel/overlay UI) never touch the same file in the same sprint; `t19` reviews every diff, runs cross-crate gates, and integrates `sidekick.mjs` / `agentcore/`.

---

## 3. Codebase-Verified Landmine & Security Register

These exact defects were verified in the existing V2.2–V2.6 files and **must** be eliminated during their respective sprints:

| Severity | Location | Verified Defect | Mandatory Fix |
| :--- | :--- | :--- | :--- |
| **P0 Security** | `sidecar/verification/audit-logger.mjs:23-39` | `AuditLogger.log()` writes raw tool `args` directly to `~/.local/share/jarvis-v2/audit/*.jsonl` **without redaction** — API keys, tokens, and private titles would leak to disk in plaintext. | Route every audit entry through `safety.mjs` (`redactArgs` + `redactLiveEvent`) before buffering/writing; add regression test in `test/safety.test.mjs`. |
| **P0 Security** | `sidecar/skills/executor.mjs:11-50` | Executes arbitrary in-process JS skill modules (`skill.module[toolName]`) with a decorative `allowedImports` array that Node ESM `import()` does not enforce. | Make **declarative AgentCore tool-step manifests** (validated by Zod) the only enabled V2.4 skill execution mode; reject/disable arbitrary JS module execution by default. |
| **P0 Security** | `sidecar/verification/verification-service.mjs:4-7` | Imports raw `child_process.execFile` for `command_succeeds` verification conditions — potential bypass of `safety.mjs` command allowlist. | Gate `command_succeeds` strictly through `safety.mjs` (`checkDiagnosticCommand` / explicit safe allowlist) with unit tests. |
| **P1 Broken Stub** | `sidecar/verification/verification-service.mjs:66-70` & `recovery-engine.mjs:24-50` | `executeTool()` throws `"not directly implemented"` and all recovery strategies return dummy `{ status: '*_pending' }` objects. | Remove duplicate stubs; wire real `runTool` / `executor` callbacks through `createVerifiedRunTool` (`verification/integration.mjs`). |
| **P1 Dead Stub** | `sidecar/browser-intelligence/browser-use-planner.mjs:10` | Contains a placeholder class (`// This is a placeholder for Browser Use integration`). | Replace with a lean DOM/AX action helper or delete unused placeholder to keep bundle lean. |
| **P1 Data Split** | `sidecar/memory.mjs` vs `sidecar/memory/{semantic,episodic}.mjs` | Two incompatible storage backends: `memory.mjs` uses `node:sqlite` (`~/.gg/sidecar/memory.sqlite`), while `memory/*.mjs` write JSON files to `~/.local/share/jarvis-v2/semantic/`. | Unify on a single `node:sqlite` + FTS5 schema with `PRAGMA user_version` migrations and one-time import from `~/.gg/sidekick.json`. |

---

## 4. Sprint-by-Sprint Execution Blueprint

### Phase 0 — Live Screen Call & Rebrand P0 (**✅ DONE — Ready to Commit**)
- [x] **P0.1 (`t1c`):** Per-monitor `Incoming::Ended` in `screen-linux`, `screen-stream.mjs` generation counter, `executor.mjs` ↔ `runtime.mjs` `AbortSignal` linking, shared AT-SPI/D-Bus session, `player-linux.mjs` async `'spawn'` fallback + `openGen`, `live-call.mjs` reconnect buffering, `bundle.sh` `better-sqlite3` cleanup.
- [x] **P0.2 (`t1d`):** `privacy-guard.mjs` `strictPrivacyMode` fail-closed + single-flight/teardown guard + safe pause/resume, hardened recursive `redactLiveEvent` + tests, `package.json` `npm test` typo fix (`browser` & `browser-authenticated` restored).
- [x] **P0.3 (`t1b`):** Full user-facing `Roamies` → `JARVIS V2` / `Hey JARVIS` rebrand in `panel.js` & `host.js`; Live Call HUD a11y (`aria-pressed`, forced-colors borders, shortcut hints, `role="alert"`/`assertive` double-Esc toast, `aria-atomic`/`aria-relevant`, `>=24px` hit targets).
- [x] **P0.4 (`t19`):** Full review + `76/76` Node suites + `61/61` Rust tests + `./build.sh dev` green.
- [x] **P0.5 (`t19`):** Clean commit & signed local release `v0.1.21` *(excluding `roamies-diagnostics-*.log`)*.

---

### Sprint 1 — V2.3 Verification & Recovery + V2.1 Desktop Acceptance + Panel Theme Unification (**✅ DONE — Gate 1 Green**)
*Feature Flag:* `JARVIS_VERIFICATION=1` (default `on` when `step.verify` / `tool.verify` is supplied; rollback: `JARVIS_VERIFICATION=0`).

- [x] **S1-1 (`t1c`):** Replaced throwing stub in `verification-service.mjs` & dummy placeholders in `recovery-engine.mjs` with real runner-injected retry/alternate/escalate/abort chains; gated `command_succeeds` via `safety.mjs` `checkDiagnosticCommand`; wired `createVerifiedRunTool` into `agentcore/executor.mjs`; added AT-SPI `verify` post-conditions (`element_visible`, `text_present`) to `linux_act`, `linux_click_element`, `linux_type_text`, `linux_press_key` and `linux_capture` alias.
- [x] **S1-2 (`t1d`):** Fixed P0 plaintext audit leak in `audit-logger.mjs` (`redactLiveEvent` + `redactArgs` before buffering, `0o600`/`0o700` perms, `ROAMIES_DATA_DIR`/`JARVIS_DATA_DIR`, `exportAudit`); added `checkVerificationCommand` in `safety.mjs` + URL query-param redaction; added `test/verification.test.mjs` to `npm test`.
- [x] **S1-3 (`t1b` + CEO rescue):** Unified `showcase/panel/panel.js` & `panel.css` onto live `window.Roamie.theme.palette` tokens (`--acc`/`--mid`/`--text`/`--dim`/`--glass`/`--edge`), `>=24px` minimum hit targets, and `@media (forced-colors: active)` contrast rules.
- [x] **S1-4 (`t19`):** Gate 1 passed (`77/77` Node suites + `61/61` Rust tests + `./build.sh dev` green in 38s). *(Manual Wayland Batch 9 interactive check remains.)*

**Gate 1 Commands:**
```sh
cd showcase/tauri/sidecar && node test/verification.test.mjs && node test/safety.test.mjs && npm test
cd .. && ./build.sh dev
```

---

### Sprint 2 — V2.2 Browser Intelligence (Playwright Unification)
*Feature Flag:* `JARVIS_BROWSER_PLAYWRIGHT=1` (default `on` when Playwright Chromium is available; fallback: legacy `browser.mjs` / CDP via `JARVIS_BROWSER_PLAYWRIGHT=0`).

| Ticket | Owner | Exclusive File Locks | Concrete Deliverables |
| :--- | :--- | :--- | :--- |
| **S2-1** | **`t1c`** | `sidecar/browser-intelligence/{playwright-adapter,browser-session,form-handler,verification,index}.mjs`, `sidecar/tools.mjs` *(browser tool block only)* | 1. Consolidate `browser_open`, `browser_navigate`, `browser_read_page`, `browser_interact`, and `browser_read_respan_authenticated` onto `BrowserIntelligenceService` (Playwright).<br>2. Support persistent user profile by default (auth survives restart) + `ephemeral: true` isolated context per task.<br>3. Remove dead `browser-use-planner.mjs` placeholder (or replace with minimal structured DOM/AX locator helper).<br>4. Enforce `<3s` cold / `<500ms` warm launch & clean browser teardown on sidecar exit. |
| **S2-2** | **`t1d`** | `sidecar/safety.mjs`, `sidecar/test/{safety,browser-intelligence}.test.mjs`, `sidecar/package.json` | 1. Extend `safety.mjs` with browser form-submission / credential-field / download / origin-boundary guardrails (`ASK` on sensitive submits, `BLOCK` on `file://` & private-IP SSRF) + tests in `test/safety.test.mjs`.<br>2. Create `test/browser-intelligence.test.mjs` covering persistent vs ephemeral sessions, form fill/submit/verify, auth/CAPTCHA wall detection, and cleanup; add to `npm test`. |
| **S2-3** | **`t1b`** | `showcase/roamies/live-call.js`, `showcase/panel/panel.js` | Polish approval cards & tool-activity pills for multi-step verified/browser actions (clear risk badge, target URL/app preview, keyboard approve/deny). |
| **S2-4** | **`t19`** | Integration & E2E verification | Verify Web Research acceptance scenario end-to-end, confirm `bundle.sh` packages Playwright externals cleanly, pass Gate 2 (`npm test` + `./build.sh dev`). |

---

### Sprint 3 — V2.4 Safe Declarative Skills + V2.5 Unified `node:sqlite` Memory
*Feature Flags:* `JARVIS_SKILLS_V2=1` · `JARVIS_MEMORY_SQLITE=1` (rollback: `memory.backend: "file"`).

| Ticket | Owner | Exclusive File Locks | Concrete Deliverables |
| :--- | :--- | :--- | :--- |
| **S3-1** | **`t1c`** | `sidecar/memory.mjs`, `sidecar/memory/{semantic,episodic,consolidation,index}.mjs`, `sidecar/agentcore/context.mjs` | 1. Unify `memory.mjs` and `sidecar/memory/*.mjs` onto ONE `node:sqlite` (`DatabaseSync`) DB with `PRAGMA user_version`, FTS5 (`memories_fts`), `memory_links`, and `consolidation_runs` (zero `better-sqlite3`).<br>2. Implement all 5 types (`fact`, `episode`, `procedure`, `preference`, `commitment`), daily consolidation pipeline, and one-time migration from `~/.gg/sidekick.json`.<br>3. Wire `MemoryContextAdapter` into `agentcore/context.mjs` (`prepareContext`) with `<50ms` FTS5 budget + opt-in remote embeddings (OpenRouter `text-embedding-3-small`). |
| **S3-2** | **`t1d`** | `sidecar/skills/{manifest,registry,executor,recording-engine,index}.mjs`, `sidecar/tools.mjs` *(skills block)*, `sidecar/test/{skills,memory-v2}.test.mjs`, `sidecar/package.json` | 1. Replace `skills/manifest.mjs` plain schema with strict **Zod** validation (`zod ^4.6.7`).<br>2. Enforce **declarative AgentCore tool-step skills** (disable unsandboxed JS module execution by default); wire `VerificationService` into replay; register skills dynamically as `skill_<name>` tools with permission = max of step permissions.<br>3. Implement `recording-engine.mjs` (captures sidecar tool calls + overlay actions) and built-in skills (`web_research`, `file_organize`, `code_review`).<br>4. Add `test/skills.test.mjs` and `test/memory-v2.test.mjs` to `npm test`. |
| **S3-3** | **`t1b`** | `showcase/panel/panel.js`, `showcase/roamies/` | Add panel views/controls for Memory search/browse (by type: facts/preferences/commitments) and Skill list / Record / Replay status indicator. |
| **S3-4** | **`t19`** | Integration, perf benchmarking & Gate 3 | Benchmark FTS5 search (`<50ms`), 100-episode consolidation, and sidecar startup (`<2s`) / idle RAM (`<300 MB`); pass `npm test` + `./build.sh dev`. |

---

### Sprint 4 — V2.6 Proactive Assistance, Full Rebrand & Signed Local Release
*Feature Flag:* `JARVIS_PROACTIVE=1` (default `off` until user enables in panel settings).

| Ticket | Owner | Exclusive File Locks | Concrete Deliverables |
| :--- | :--- | :--- | :--- |
| **S4-1** | **`t1c`** | `sidecar/proactive/{agent,scheduler,index}.mjs`, `sidecar/sidekick.mjs` *(proactive hook)* | Wire `proactive/agent.mjs` + `scheduler.mjs` into `sidekick.mjs` behind `JARVIS_PROACTIVE=1`, including scheduled daily memory consolidation and non-intrusive desktop notifications. |
| **S4-2** | **`t1d`** | `sidecar/test/proactive.test.mjs`, `.github/workflows/ci.yml`, `sidecar/package.json` | Add `test/proactive.test.mjs` (scheduler, quiet hours, rate limits, clean shutdown); verify full GitHub CI workflow parity (`--locked` Rust builds + Node 22 tests). |
| **S4-3** | **`t1b`** | `showcase/panel/`, `showcase/roamies/`, docs/slides | Final visual QA sweep across panel & overlay; optional JARVIS V2 product/investor deck using `slides` skill; verify zero user-facing legacy branding remains. |
| **S4-4** | **`t19`** | Env/path compat migration & local release | Staged `ROAMIES_*` → `JARVIS_*` env/path aliases (backward-compatible fallbacks so existing user data never breaks); full local release build & signed upload via `showcase/tauri/publish-local.sh`. |

---

## 5. Non-Negotiable Engineering & Release Rules

1. **ADR-001 (Single Pipeline):** Every tool—Live Call, Desktop, Browser, Skill, Proactive—executes strictly through `sidecar/agentcore/` (Intent → Plan → Route → Approve → Execute).
2. **Safety Rule = Unit Test:** Every change to `showcase/tauri/sidecar/safety.mjs` ships with matching assertions in `showcase/tauri/sidecar/test/safety.test.mjs`.
3. **Zero Plaintext Secret/Media Leaks:** Live audio/video stays strictly in RAM; every audit/activity log passes through `redactArgs` / `redactLiveEvent`.
4. **Zero Native SQLite Bloat:** Use Node 22 built-in `node:sqlite`; never re-add `better-sqlite3`.
5. **Local Builds & Clean Commits:** Build releases locally (`./build.sh` / `./publish-local.sh`), keep `.github/workflows/ci.yml` green, never commit `--no-verify`, never commit diagnostics logs or local experiments.

---

## 6. Hard Budgets & End-to-End Acceptance Criteria

### Performance Budgets (Linux Laptop, 8–16 GB RAM, No Local LLMs)
- Sidecar startup: `< 2s` · Tool routing: `< 50ms` · AT-SPI2 walk: `< 200ms`
- Verification (`observe`): `< 500ms` · FTS5 memory search: `< 50ms`
- Browser launch: `< 3s` cold / `< 500ms` warm · RAM: `< 300 MB` idle / `< 800 MB` active browser
- Live Screen Call: `<= 1 FPS` diff-filtered JPEG `<= 720p` in RAM · `< 200ms` barge-in audio flush

### Release Acceptance Scenarios
| Scenario | Passing Criteria |
| :--- | :--- |
| **Live Screen Call** | Portal consent → 2-way Gemini 3.8 voice + live screen → auto-pause on password manager (`strictPrivacyMode` fails closed on error) → zero files written to disk → clean stop. |
| **Desktop Control (V2.1)** | Real Wayland click, `EditableText` type, focus, OCR pass; `LINUX_HANDS_OFF` apps blocked. |
| **Verified Recovery (V2.3)** | Simulated tool failure → retry → alternate → success; redacted JSONL audit trail records full chain. |
| **Web Research (V2.2)** | *"Search for best Python image libs, compare, save to Documents"* → Playwright executes & verifies saved comparison file. |
| **Skills (V2.4)** | Record → Zod-validated declarative manifest → replay via `skill_<name>` through AgentCore with verification. |
| **Memory Consolidation (V2.5)** | 100 episodes → deduplicated `node:sqlite`/FTS5 facts retrieved in `< 50ms` via `MemoryContextAdapter`. |

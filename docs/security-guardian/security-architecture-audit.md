# JARVIS Security Guardian — Phase 0 Architecture Audit

**Status:** Phase 0 Audit Complete (Read-only — zero source code modified)  
**Date:** 2026-12-08  
**Audited Repository:** `/home/shadow/jarvis-shadow_dev` (branch `main`, base `v0.1.22` + working tree enhancements)  
**Target Host Audited:** Fedora Linux 45 (KDE Plasma Desktop Edition, Wayland), Kernel `7.3.8-300.fc45.x86_64`, Intel Core i7-7500U (2C/4T), 7.6 GiB RAM

---

## 1. Current JARVIS V2 Runtime & Process Architecture

JARVIS V2 is a multi-process Tauri 2 desktop application with a clear separation between its native Rust shell, its Node.js agent sidecar, WebKitGTK UI views, and single-purpose native helpers:

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Tauri 2 Shell (Rust: showcase/tauri/src-tauri/src/main.rs, linux.rs)     │
│  - Owns system tray, window placement (XWayland), lifecycle log          │
│  - Spawns & supervises Node sidecar + native helpers                     │
│  - Mediates WebKitGTK views: Desktop Overlay + Settings Panel + Onboard  │
└───────────────┬─────────────────────────────────────────┬────────────────┘
                │ stdin / stdout                          │ Tauri IPC / eval
                │ newline-delimited JSON (1 msg/line)     ▼
                ▼                              ┌───────────────────────────┐
┌───────────────────────────────────────┐      │ WebKitGTK Views           │
│ Node.js Sidecar (sidekick.mjs)        │      │ - WebKitWebProcess (x2)   │
│  - Agent Core (Intent/Plan/Route/Exec)│      │ - WebKitNetworkProcess    │
│  - Tools (tools.mjs) + Safety Gate    │      │ - Panel / Overlay / HUD   │
│  - Approval Channel + Memory (SQLite) │      └───────────────────────────┘
│  - Passive Security Guardian (JS)     │
└───────────────┬───────────────────────┘
                │ spawned helpers (JSON lines / CLI)
                ▼
  - roamies-voice  (src-tauri/voice-win — ALSA/PipeWire + Parakeet STT)
  - roamies-input  (src-tauri/input-linux — XDG RemoteDesktop + libei)
  - roamies-screen (src-tauri/screen-linux — XDG ScreenCast + PipeWire/GStreamer)
```

---

## 2. IPC, Sidecar, and Lifecycle Audit

### 2.1 Current IPC Path (`sidecar.rs` ↔ `main.rs` ↔ `sidekick.mjs`)
- **Transport:** Bidirectional stdio (`stdin`/`stdout`) carrying newline-delimited JSON objects between `jarvis_v2` (Rust) and `node sidekick.mjs`. `stderr` is redirected to `~/.gg/sidekick.log`.
- **UI Transport:** Sidecar sends `{ type: "panel", msg: ... }` or `{ type: "ui", msg: ... }` to `main.rs`, which evaluates `window.__panel(...)` / `window.__roamieHost(...)` in the target WebKitGTK window. UI actions return via Tauri command `sidecar_send` → sidecar `stdin`.
- **Lifecycle State Machine (`main.rs` + `sidecar/lifecycle.mjs`):**
  - Tracks `DesktopPhase` (`Starting` → `SidecarReady` → `DesktopReady` | `Error`), `ui_ready`, `menu_ready`, and `ProviderPhase` (`Unknown` | `Ready` | `Unavailable`).
  - Logs transitions to `~/.gg/lifecycle.log` (epoch ms + key/value fields).
  - Sidecar crashes auto-restart with exponential backoff (`1s, 2s, 4s, 8s`) and fall back to a shell-owned lifecycle tray menu until sidecar recovers.
- **Implication for Security Guardian:**
  - Because `sidekick.mjs` exits whenever the desktop app quits, **background security monitoring cannot live inside `sidekick.mjs`**.
  - A standalone Rust daemon (`jarvis-securityd`, managed by `systemd --user` or system `systemd` unit) must own sensors, event storage, and correlation so monitoring continues even when the JARVIS GUI and sidecar are closed.
  - Conversely, if `jarvis-securityd` stops or fails, JARVIS main shell/sidecar must degrade gracefully to a "Guardian offline / degraded" badge without affecting chat, voice, or tray lifecycle.

### 2.2 Agent Core, Tool Router, Permission Manager & Approval Channel Audit

Audited files:
- `showcase/tauri/sidecar/agentcore/permissions.mjs`
- `showcase/tauri/sidecar/agentcore/router.mjs`
- `showcase/tauri/sidecar/agentcore/executor.mjs`
- `showcase/tauri/sidecar/agentcore/approval-channel.mjs`
- `showcase/tauri/sidecar/safety.mjs`

**Verified Existing Strengths (Preserve — Do Not Rewrite):**
1. **Deny-by-default Tool Router (`router.mjs`):** Strict metadata required; missing permission metadata, unknown tool names, or missing host permission levels fail closed.
2. **5-Tier Permission Hierarchy (`permissions.mjs`):** `observe (0)` → `assist (1)` → `trusted (2)` → `sensitive (3)` → `administrative (4)` (plus V2.2+ extended levels mapped into ranks 2–3).
3. **Cryptographic Action Fingerprinting (`fingerprintAction`):** SHA-256 over canonical `stableStringify({ tool, args, ctx })`.
4. **Single-use, TTL-bound Approval Store (`createApprovalStore`):** Tracks `pending | approved | denied | expired | revoked | consumed | failed`, enforces expiry (default 60s), verifies exact `requestId + toolName + fingerprint` at consumption, and denies on timeout/close/channel failure.
5. **Dual Safety Preflight Gate (`executor.mjs`):** Runs `safetyGate('initial', ...)` and `safetyGate('pre_execute', ...)` independently of the router, plus `inFlight` race protection.
6. **Sanitized Approval Channel (`approval-channel.mjs`):** Redacts secret-like keys, clips strings, deduplicates canonical requests (`maxPending = 4`), and fails closed on panel close (`panel_closed` triggers `agentCoreApprovals.denyAll(...)`).

**Critical Gaps vs. Security Guardian v1.0 Requirements:**
| Gap | Current State | Required for Security Guardian v1.0 |
|---|---|---|
| Daemon persistence | Passive `guardian.mjs` polls inside Node sidecar; stops when GUI closes | Independent Rust daemon (`jarvis-securityd`) surviving UI exit |
| Approval authority boundary | Approvals live in Node sidecar RAM (`createApprovalStore`) | Action Broker / Daemon must own approval state, nonce, expiry, and target re-verification independently of AI/UI/Node |
| Target identity binding | Fingerprints tool args only | Must bind `(pid, process_start_time, executable_identity, target_ip_port, action_id, scope, duration)` and reject stale targets |
| Privileged execution separation | No privileged security Action Broker; `safety.mjs` blocks `sudo`/`pkexec`/`iptables`/`nft`/`firewall-cmd` | Dedicated minimal privileged broker (`jarvis-sec-broker`) accepting typed allowlisted actions only — zero shell execution |
| Event store | Passive snapshots only; `memory.sqlite` uses `node:sqlite` WAL | Dedicated SQLite WAL store owned by Rust daemon (`events`, `incidents`, `approvals`, `actions`, `rollbacks`) with bounded retention |
| IPC authentication | Stdio pipe (parent/child trust only) | Unix domain socket with `SO_PEERCRED` UID/PID verification + protocol versioning + session token |

---

## 3. Measured Live Baseline (Host Hardware & JARVIS Runtime)

Measured on **2026-12-08** on the actual target laptop (`shadow-os`, Fedora 45 KDE Plasma Wayland, i7-7500U, 7,799 MiB RAM).

### 3.1 Host Memory State at Audit Time
- **Total RAM:** `7,799 MiB`
- **Used RAM:** `6,472 MiB`
- **Available RAM:** `1,327 MiB`
- **Swap:** `6,625 MiB` used / `7,798 MiB` total (**active swap pressure**)

> **Key Finding:** The host operates under tight RAM headroom (`~1.3 GiB` available, heavy swap usage). Any resident JVM/Elasticsearch/OpenSearch/Local-LLM stack would cause severe thrashing and OOM kills. Minimal resident footprint is a hard engineering survival requirement, not an optimization nicety.

### 3.2 Measured JARVIS Process Footprint (Baseline — `jarvis_0.1.21_amd64.AppImage`)

| Process | PID | RSS (KB) | RSS (MB) | CPU % | Notes |
|---|---:|---:|---:|---:|---|
| `WebKitWebProcess` (Overlay) | 89980 | 46,888 | 45.8 | 7.3% | WebGL 2 orb + overlay DOM |
| `WebKitWebProcess` (Panel) | 90211 | 40,828 | 39.9 | 2.7% | Settings panel webview |
| `jarvis_v2` (Tauri shell) | 89926 | 22,280 | 21.8 | 9.3% | Rust GTK/WebKit shell |
| `node sidekick.mjs` (Sidecar) | 89983 | 8,760* | 8.6* | 0.3% | *Measured 56 MB RSS active earlier; partially swapped |
| `WebKitNetworkProcess` | 89962 | 7,600 | 7.4 | 0.0% | WebKit networking helper |
| `jarvis_0.1.21_amd64.AppImage` | 89930 | 7,260 | 7.1 | 0.1% | AppImage FUSE runtime |
| `roamies-voice` | 90179 | 3,296 | 3.2 | 0.1% | Parakeet/ALSA voice helper |
| **Total JARVIS Baseline** | **7 procs** | **136,912** | **133.7 MB** | **~19.8%** | Pre-Eco-Mode `0.1.21` build |

*(Per Phase 0 policy: no target RAM budgets for Guardian components are guessed here; each Phase 1–2 component will be benchmarked individually against this `133.7 MB` baseline on real/VM runs before setting hard caps.)*

---

## 4. Architectural Decision Records (ADRs)

### ADR-SG-001: Standalone Rust Security Daemon (`jarvis-securityd`)
- **Decision:** Build the Security Guardian daemon as an independent, single-binary Rust service (`jarvis-securityd`) running under systemd, separate from `sidekick.mjs` and `jarvis_v2`.
- **Rationale:** Monitoring must persist when the desktop UI is closed; Rust avoids GC/runtime RAM overhead on an 8 GiB host; isolates crash domains so Guardian failure never crashes JARVIS and vice versa.

### ADR-SG-002: Preserve Agent Core / Tool Router / Lifecycle Unchanged
- **Decision:** Do not rewrite `sidecar/agentcore/*`, `safety.mjs`, or `main.rs` lifecycle handling. Expose Security Guardian to JARVIS UI via authenticated Unix-socket IPC (`jarvis-securityd` ↔ Tauri shell/sidecar bridge) and read-only summary tools in `tools.mjs`.
- **Rationale:** Existing AgentCore approval & router invariants are battle-tested (78 passing suites). Security containment actions belong in the daemon's own Approval Manager + Action Broker, never inside LLM-callable shell tools.

### ADR-SG-003: Zero-Privilege AI Analyst with Strict Schema Validation
- **Decision:** AI Analyst runs strictly on-demand (invoked when an incident crosses a threshold or user requests investigation), receives bounded/redacted evidence summaries with prompt-injection framing, and returns strict schema-validated JSON (`summary`, `severity`, `confidence`, `evidence_ids`, `uncertainties`, `recommended_actions[]`).
- **Rationale:** Prevents prompt injection from malicious process names, file paths, or logs from escalating into system actions. AI holds zero root, zero shell, and zero direct broker access.

### ADR-SG-004: Separate Minimal Privileged Action Broker (`jarvis-sec-broker`)
- **Decision:** Split unprivileged observation/correlation (`jarvis-securityd`) from privileged enforcement (`jarvis-sec-broker`, invoked via polkit/systemd-socket with `SO_PEERCRED` + signed single-use approval token).
- **Rationale:** Minimizes privileged attack surface; broker only accepts a fixed enum of typed operations (e.g., temporary `nftables` drop rule with handle tracking for rollback, OpenSnitch rule API, `SIGSTOP`/`SIGCONT`, file quarantine with metadata manifest) and re-validates `(pid, start_time, exe)` before acting.

### ADR-SG-005: Local SQLite WAL Event Store (No External SIEM/Search DB)
- **Decision:** Use embedded SQLite in WAL mode (already proven in `sidecar/memory.mjs`) with strict table retention limits, bounded ring/queue backpressure, and explicit dropped-event counters.
- **Rationale:** Zero resident DB server overhead; safe crash recovery; fits 8 GiB RAM laptops.

### ADR-SG-006: Fail-Closed Explicit Human Approval for Every Containment Action
- **Decision:** No automatic blocking, isolation, termination, quarantine, or firewall modification under any mode (including `trusted`). Timeout, panel close, IPC drop, or target drift (PID reuse / changed binary / changed destination) automatically invalidates the approval without executing.

---

## 5. Phase 0 Risk Map

| Risk | Likelihood | Impact | Mitigation Verified in Design |
|---|---|---|---|
| RAM exhaustion / swap thrashing on 8 GiB host | High | High | Minimal profile default; no SIEM/Indexer/local LLM; per-sensor VM benchmarks before enabling |
| Kernel 7.3.x eBPF sensor incompatibility (Falco/OpenSnitch) | Medium–High | Medium | Verify CO-RE BTF probes in Fedora 45 VM in Phase 2 before host adoption |
| SELinux (`Enforcing`) denials on daemon/broker sockets or quarantine | High | Medium | Ship scoped SELinux policy/file contexts or place runtime sockets under `$XDG_RUNTIME_DIR` / `/run/jarvis-securityd` with documented audit2allow testing |
| Prompt injection via untrusted process cmdlines / file names / journal logs | High | High | Strict untrusted-data delimiters, length caps, schema validation, allowlisted `action_id` enum, mandatory user click |
| PID reuse race between approval display and execution | Medium | High | Bind approvals to `(pid, /proc/<pid>/stat starttime, real exe path)` and re-check atomically in broker |
| Accidental lockout of system services (`systemd`, `NetworkManager`, `pipewire`, `kwin`) | Medium | Critical | Hardcoded immutable system-process protection list in broker + explicit impact preview + rollback |
| Unauthenticated local process spoofing approval over IPC | Low–Medium | Critical | Unix socket `0600` + `SO_PEERCRED` UID check + broker-verified approval nonce/TTL |

# JARVIS Security Guardian — Phase 0 Engineering Roadmap

**Status:** Phase 0 Complete; Phases 1–6 implemented for Linux — see `implementation-status.md` for what is live, what is deliberately unavailable, and the remaining VM validation  
**Date:** 2026-12-08  
**Governance Rule:** Zero automatic blocking/containment; zero AI root/shell; zero breaking edits to existing AgentCore/ToolRouter/Lifecycle; every sensor gated by real VM RAM/CPU measurement.

---

## 1. Integration Strategy (Non-Destructive to JARVIS V2)

```text
Existing JARVIS V2 (Preserved)                 New Security Guardian Plane
──────────────────────────────                 ───────────────────────────
Panel UI (showcase/panel/)                     Security Center Tab / Views
  └─ IPC via main.rs / sidekick.mjs  ◄───────► Authenticated Unix Socket (0600, SO_PEERCRED)
                                                      │
AgentCore (sidecar/agentcore/)                        ▼
  └─ Read-only query tools only          ┌──────────────────────────────┐
     (never executes containment)        │ jarvis-securityd (Rust)      │
                                         │ - Unprivileged user/service  │
                                         │ - Sensor Adapters            │
                                         │ - Normalizer + Dedup/RateLim │
                                         │ - Correlation + Risk/Conf    │
                                         │ - SQLite WAL Event Store     │
                                         │ - On-demand AI Analyst client│
                                         │ - Approval Manager           │
                                         └──────────────┬───────────────┘
                                                        │ Typed signed request
                                                        │ (nonce + TTL + target bind)
                                                        ▼
                                         ┌──────────────────────────────┐
                                         │ jarvis-sec-broker (Rust)     │
                                         │ - Minimal privileged helper  │
                                         │ - Fixed action enum only     │
                                         │ - Re-verifies PID+start_time │
                                         │ - Rollback & Audit log       │
                                         └──────────────────────────────┘
```

---

## 2. Phased Implementation Plan & Exit Criteria

### Phase 0 — Audit & Baseline ✅ (Completed 2026-12-08)
- **Deliverables:**
  - `docs/security-guardian/security-architecture-audit.md`
  - `docs/security-guardian/sensor-compatibility-matrix.md`
  - `docs/security-guardian/security-roadmap.md`
- **No source files modified; no packages installed.**

---

### Phase 1 — Foundation (`jarvis-securityd` Read-Only Core)
**Scope:**
- New Rust crate `showcase/tauri/src-tauri/security-daemon` (`jarvis-securityd`) + systemd user/system service unit template.
- Versioned canonical Event Schema (`v1`: `event_id`, `timestamp`, `source`, `event_type`, `severity`, `process{pid,ppid,executable,uid,start_time}`, `network`, `evidence`, `correlation_key`).
- Embedded SQLite WAL store (`~/.local/share/ai.jarvis.v2/security/guardian.sqlite` or `/var/lib/jarvis-securityd/`) with bounded retention and automatic pruning.
- Authenticated local Unix socket IPC (`SO_PEERCRED` UID/PID verification, strict message size limits, versioned JSON-RPC/NDJSON protocol).
- Bounded in-memory event queue with backpressure, low-severity shedding/summarization, `dropped_events` counter, and `Sensor Health` endpoint.
- Native zero-dependency collectors only (process/socket baseline + `systemd-journald` cursor reader) — **100% read-only**.
- Read-only Security Center view wired into JARVIS Panel (Live Activity + Sensor Health).

**Exit Criteria:**
- Zero containment/blocking actions implemented.
- Stopping or crashing `jarvis-securityd` produces a clear `degraded/offline` badge in JARVIS without disrupting chat, voice, or tray lifecycle.
- Closing JARVIS UI leaves `jarvis-securityd` running cleanly.
- Measured RSS/CPU delta vs. Phase 0 `133.7 MB` baseline recorded.

---

### Phase 2 — Sensors (Incremental, VM-Verified)
**Scope (in strict order, each gated by Fedora 45 VM measurement):**
1. **OpenSnitch Adapter** (Unix socket / gRPC adapter): ingests per-app outbound connection events and existing rule state; supports Observe-only mode first.
2. **Selective `auditd` / lightweight native FIM Adapter**: monitors critical paths (`~/.ssh`, `~/.gg`, `~/.gnupg`, `~/.config/autostart`, `/etc/sudoers`) and privilege events without flooding.
3. **Falco Adapter (`modern_ebpf`)**: enabled only under `Balanced`/`Extended` profiles after verifying Kernel 7.3.x BTF compatibility, low false positives, and acceptable RSS/CPU in VM.
4. **Optional Evaluation:** Wazuh Agent (only if remote Manager exists; otherwise rely on native Rust FIM + scheduled `dnf` security advisory check) and CrowdSec (Extended profile only). Tetragon remains deferred.

**Exit Criteria:**
- Every sensor reports live health, last event timestamp, and dropped count.
- Deduplication and rate limiting prevent event storms from spiking RAM.
- Measured per-sensor RSS/CPU table documented for `Minimal`, `Balanced`, and `Extended` profiles.

---

### Phase 3 — Deterministic Detection & Incident Correlation
**Scope:**
- Deterministic rule engine (runs 100% offline with zero AI dependency).
- Process-identity correlation keyed on `(pid, start_time, uid, executable_path, ppid)` across configurable time windows — never PID alone.
- Separate **Severity** (potential impact) and **Confidence** (evidence strength) scoring; duplicate events do not inflate severity.
- Trusted-application baseline learning (observe-only recommendations, user-confirmed).
- Safe synthetic test harness (benign test apps, test file modifications, simulated Falco events) to validate false-positive rates.

**Exit Criteria:**
- Every generated incident links directly to raw immutable `evidence_ids` with source and timestamp.
- Works identically with internet and AI completely disconnected.

---

### Phase 4 — On-Demand AI Analyst (Zero Privileges)
**Scope:**
- Pluggable AI Analyst client (reuses configured JARVIS provider or local model **only on-demand** — never resident in RAM).
- Strict prompt-injection isolation: untrusted sensor strings (cmdlines, filenames, log lines) are length-bounded, sanitized, and explicitly fenced as untrusted data.
- Strict JSON schema validator for outputs (`summary`, `severity`, `confidence`, `evidence_ids`, `uncertainties`, `recommended_actions[]`).
- Hard allowlist rejecting any `action_id` not in the static approved action registry; strips any free-form shell strings or paths.
- UI visually separates **Observed Facts** from **AI Analysis & Uncertainties**.

**Exit Criteria:**
- AI outage/timeout leaves detection, correlation, and logging 100% operational.
- Adversarial test cases (unknown `action_id`, prompt injection embedded in filename/log) are deterministically rejected and logged.

---

### Phase 5 — Approval Manager, Privileged Action Broker & Rollback
**Scope:**
- **Approval Manager** inside `jarvis-securityd`:
  - Generates single-use cryptographic `approval_id` + `nonce` + short TTL, bound to exact `(action_id, target_identity, scope, duration)`.
  - Timeout, window close, or target mutation (PID changed/exited, exe changed, connection closed) invalidates the approval automatically (fail closed).
  - Permanent or irreversible actions require a distinct second confirmation step.
- **Privileged Action Broker (`jarvis-sec-broker`)**:
  - Separate minimal Rust binary invoked with least privilege (polkit / scoped socket), verifying `SO_PEERCRED` + approval proof + immutable system-app safelist.
  - Typed allowlisted v1 actions only:
    1. Allow single connection once (OpenSnitch)
    2. Temporary connection/IP block with explicit TTL (dedicated `inet jarvis_guardian` `nftables` table + handle tracking)
    3. Block application (OpenSnitch rule with reversible ID)
    4. Suspend / Resume process (`SIGSTOP` / `SIGCONT` after `(pid, start_time)` re-check)
    5. Terminate process (extra confirmation, `(pid, start_time)` re-check)
    6. Quarantine / Restore file (safe `0600` quarantine directory + JSON metadata manifest with original path/mode/hash)
    7. Run on-demand file/integrity scan
- **Rollback Manager & Immutable Audit Log:** Records pre-state, approver timestamp, execution result, and one-click rollback for every reversible action.

**Exit Criteria:**
- Static + runtime audit proves **zero code path** can execute block/quarantine/terminate/firewall modification without a valid, unexpired, target-matched user approval.

---

### Phase 6 — Security Center UI, RTL, Hardening & Stress Verification
**Scope:**
- Complete JARVIS Security Center tabs (Overview, Live Activity, Network Monitor, Threat Inbox, Incident Detail, Approval Center, Policies, Audit History, Sensor Health) using JARVIS's unified `theme.js` palette, RTL Arabic/English support, keyboard accessibility, and Eco Mode compatibility.
- Full 15-scenario security & acceptance test suite executed inside a Fedora 45 KDE Plasma Wayland VM.
- Final RAM/CPU/stress measurements across idle, normal desktop work, and high-event bursts; install/uninstall/recovery documentation.

---

## 3. Acceptance Test Traceability Matrix

| # | Acceptance / Security Test Scenario (VM) | Verified In |
|---|---|---|
| 1 | Test app opens outbound connection → shows app & destination; **no block before user click** | Phase 2 + Phase 5 |
| 2 | Synthetic Falco event → correlated to exact `(pid, start_time, exe)` | Phase 2 + Phase 3 |
| 3 | Watched test file modified → change & source process recorded | Phase 2 + Phase 3 |
| 4 | AI suggests Block → zero execution until explicit user approval click | Phase 4 + Phase 5 |
| 5 | AI returns unknown `action_id` → rejected & logged | Phase 4 |
| 6 | Target PID / binary changes after approval card shown → approval invalidated | Phase 5 |
| 7 | Approval TTL expires unanswered → zero execution | Phase 5 |
| 8 | AI & internet disconnected → rule detection & SQLite logging continue | Phase 3 + Phase 4 |
| 9 | JARVIS UI closed → `jarvis-securityd` keeps monitoring | Phase 1 |
| 10 | `jarvis-securityd` stopped → main JARVIS app stays healthy & shows offline state | Phase 1 |
| 11 | Sensor crashes/disconnected → Sensor Health shows `degraded`, never claims full protection | Phase 1 + Phase 2 |
| 12 | Rollback triggered → `nftables`/OpenSnitch rule or quarantined file restored cleanly | Phase 5 |
| 13 | High event storm → RAM stays bounded via backpressure; drop/summary counters visible | Phase 1 + Phase 6 |
| 14 | Prompt injection inside filename/log → treated strictly as data, zero unauthorized action | Phase 4 |
| 15 | Untrusted local IPC client attempts action request → rejected via `SO_PEERCRED` & logged | Phase 1 + Phase 5 |

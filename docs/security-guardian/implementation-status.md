# JARVIS Security Guardian — Phases 1–6 Implementation Record

**Status:** Implemented & Live on Fedora 45 KDE Wayland (`systemctl --user` active, ~6.2 MiB RSS), S1–S6 functional plus the privileged install path; root nftables broker install and external optional sensors pending
**Date:** 2026-12-08
**Baseline:** Phase 0 audit (`security-architecture-audit.md`), roadmap (`security-roadmap.md`)
**Governance held:** no automatic containment, no AI shell/root, no rewrite of AgentCore/ToolRouter, fail-closed approvals.

---

## 1. What was built

```text
JARVIS V2 (unchanged)                          Security Guardian plane (new)
─────────────────────                          ──────────────────────────────
sidecar/security/daemon-client.mjs ── 0600 UDS ──────────────────────────────┐
sidecar/security/analyst.mjs                   │                             │
  (on-demand, schema-checked, tool-less)       │   SO_PEERCRED uid check     │
panel Security Center (7 views) ◄── panelState │                             ▼
                                               │   jarvis-securityd  (unprivileged, systemd --user)
                                               │    ├─ sensors: /proc, ss, FIM(hash), journald
                                               │    ├─ rules + correlation (offline, deterministic)
                                               │    ├─ SQLite WAL store (capped, pruned)
                                               │    ├─ Approval Manager (nonce in RAM, hash in DB)
                                               │    └─ typed actions (unprivileged subset)
                                               │                             │
                                               └──── consume_approval ────────┤
                                                                             ▼
                                                     jarvis-sec-broker (root, one action)
                                                       re-verifies (pid,start_time,exe) → nftables
```

### Phase 1 — Foundation (`showcase/tauri/src-tauri/security-daemon`)
- `jarvis-securityd` binary: canonical event schema v1 (`schema.rs`), SQLite WAL store with a 50 000-event cap, age pruning (7 days, 2 days for info/low), 32 MiB FIM hashing budget per pass, `PRAGMA wal_checkpoint` (`store.rs`).
- Unix socket in `$XDG_RUNTIME_DIR/ai.jarvis.v2/security/guardian.sock`, 0700 dir, 0600 socket, `SO_PEERCRED` uid check (owner or root only), 64 KiB frames, protocol version on every message, NDJSON request/response (`ipc.rs`).
- Bounded producer queue (1024) with a `dropped` counter surfaced in status (`daemon.rs`), sensor health rows and a `degraded/offline` state consumed by the panel.
- systemd `--user` unit with `MemoryHigh=64M`, `MemoryMax=96M`, `CPUQuota=5%`, `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only` + `ReadWritePaths` for its own data. Installed from the Security Center (`install_unit`) or the CLI.
- Closing JARVIS leaves the daemon running; stopping the daemon leaves chat/voice/tray untouched and shows an offline card with a one-click install/retry.

### Phase 2 — Sensors (native only, honest about the rest)
| Sensor | What it does | State |
|---|---|---|
| `socket` | `ss -tunap` (falls back to `-tun`), exposed listeners, risky ports, C2-port connections, process identity from procfs | live |
| `proc` | procfs scan; new instances of tunnel/sniffer tools (nc, socat, nmap, tcpdump, chisel, ngrok, …) | live |
| `fim` | hashes `~/.ssh`, `~/.gg`, `~/.gnupg`, `~/.config/autostart`, KWallet/keyring dirs, `/etc/sudoers`; created/modified/deleted | live (60 s cadence, 32 MiB budget) |
| `journal` | `journalctl -o json` cursor reader for sudo/pkexec/polkit/sshd/logind/audit auth lines | live (read-only; no auditd rules are installed) |
| `opensnitch`, `falco`, `wazuh`, `crowdsec` | health probe (`systemctl is-active`) + `ingest` endpoint for a future adapter | reported `unavailable` unless already running; never started or faked |

External sensors are **not** installed by JARVIS, and no Wazuh/Falco/CrowdSec package is added. The `ingest` method accepts ≤100 typed events per call from an allowlisted source so a real adapter can be wired later without changing the daemon.

### Phase 3 — Deterministic detection
- Rules (`rules.rs`): `listener.risky`, `listener.new`, `listener.open`, `network.outbound_suspicious`, `fim.key`, `fim.autostart`, `fim.config`, `auth.burst` (3 failures / 120 s), `process.watchtool`.
- Correlation keyed on `(pid, start_time, exe)` / file path / listening address — never pid alone. 30-minute suppression for persistent findings; repeats increment `count`, not severity.
- Severity and confidence scored separately; every incident cites immutable `evidence_ids` stored alongside it. Everything runs with the network and AI disconnected.

### Phase 4 — On-demand AI analyst (`sidecar/security/analyst.mjs`)
- Runs only when the user clicks **Analyze** on one incident, through the sidecar's existing one-shot provider route (`brain.mjs oneShot`), on the cheaper summary model. Nothing resident, no tools, no shell.
- Prompt: fixed system text + fenced `<<<UNTRUSTED_EVIDENCE … UNTRUSTED_EVIDENCE>>>`, each field clipped, ≤15 evidence items, ≤6 000 chars.
- Strict JSON validation: required summary/severity/confidence; severity enum; confidence 0–1 or 0–100 (normalised); unknown evidence ids dropped with a recorded problem; **any** unknown `action_id` rejects the entire reading; targets reduced to `kind/pid/start_time/exe/path/remote/port`.
- The daemon re-validates the same schema before storing (`save_analysis`), drops actions not in its own registry and evidence ids outside the incident. An outage returns `{ok:false}` and leaves detection/logging untouched.

### Phase 5 — Approval Manager, broker, rollback
- `approvals.rs`: 32-byte nonce from `/dev/urandom`, **only in daemon RAM**; DB stores SHA-256. 120 s TTL, single use, bound to `(action_id, target)`.
- Observe mode (default) cannot even create an approval. Active mode still requires the click; timeout, denial, daemon restart or target drift invalidate it. Re-verification happens twice: when the card is created and immediately before execution.
- Immutable safelist refuses pid 1, systemd/logind/dbus/polkitd, kwin/plasma/gnome-shell/mutter, NetworkManager, pipewire/wireplumber, Xorg/Xwayland, sshd, sddm/gdm, kwalletd/kded, JARVIS itself.
- Typed actions v1: `suspend_process`, `resume_process`, `terminate_process` (second confirmation), `quarantine_file`, `restore_file` (hash-checked), `scan_file`, `block_connection` (temporary nftables rule in a dedicated `inet jarvis_guardian` table, comment-tagged, deleted by handle on rollback).
- `jarvis-sec-broker`: separate binary, started only for privileged actions, proof on **stdin** (not argv), consumes the approval over the socket, checks the envelope against it, re-verifies the target, then performs one typed action. It runs no shell and reads no command string.
- Install path for the privileged half: `sudo jarvis-securityd install-broker` copies the broker to `/usr/local/libexec/jarvis-sec-broker` (root, 0755) and enables a **socket-activated** system service — `jarvis-sec-broker.socket` (root:`<your group>`, 0660, `Accept=yes`) plus `jarvis-sec-broker@.service` (`StandardInput=socket`, root, oneshot). systemd accepts the connection and starts one root process per connection, so the user-unit daemon never needs a password prompt; the approval is still consumed over the 0600 daemon socket first. `print-broker-unit` shows both units without touching the machine, `uninstall-broker` removes them. Nothing is installed by default.
- Rollback Manager: `ResumeProcess`, `RestoreFile` (manifest + hash), `DeleteNftRule` (by comment handle). Irreversible actions are labelled irreversible in the audit history.
- `allow_connection_once` and `block_application` are listed as **planned** and rejected by the validator until an OpenSnitch adapter exists.

### Phase 6 — Security Center UI
- New **Security** page (`showcase/panel/panel.js`, `index.html`, `panel.css`) with seven views: Overview (daemon, policy, posture audit, sensor summary, needs-you), Activity, Network, Inbox (incident list + inline detail + evidence + analyst reading + containment buttons), Approvals (single-use cards with countdown and two-step confirm), Sensors (live/degraded/unavailable + dropped counts), Audit (action records with rollback + audit trail).
- Uses the shared theme tokens (no hardcoded teal), RTL-safe markup, keyboard-accessible buttons, Eco Mode friendly (no new animation, collapsed evidence height).
- Tray menu: **Security Center…** (with open-incident count).
- The page also has sample data in the panel's browser preview (`panel/index.html?tab=security`), so every view can be opened, clicked and laid out without the daemon.

---

## 2. Running it

```sh
# build the daemon (also done by ./build.sh on Linux; ships next to the app)
cd showcase/tauri
cargo build --release --manifest-path src-tauri/security-daemon/Cargo.toml

# one scan, no service
src-tauri/security-daemon/target/release/jarvis-securityd once

# read-only capability probe
…/jarvis-securityd probe

# install/remove the systemd --user unit (also a button in the Security Center)
# install copies the daemon to <data>/bin/jarvis-securityd first, so the unit never points into an AppImage mount
…/jarvis-securityd install-unit
…/jarvis-securityd uninstall-unit
…/jarvis-securityd print-unit

# the privileged half (root): reads the socket-activated units, installs them, removes them again
…/jarvis-securityd print-broker-unit
sudo …/jarvis-securityd install-broker
sudo …/jarvis-securityd uninstall-broker

# end-to-end acceptance (real daemon, real broker, no root needed; see section 3)
cd sidecar && npm run test:security-e2e
```

Paths: data `$XDG_DATA_HOME/ai.jarvis.v2/security` (or `ROAMIES_SECURITY_DIR`), socket
`$XDG_RUNTIME_DIR/ai.jarvis.v2/security/guardian.sock` (or `ROAMIES_SECURITY_SOCKET`).
The sidecar receives `ROAMIES_SECURITYD` from the Tauri shell so the panel can install the unit.

Privileged blocking: `block_connection` needs root. `install-broker` is the shipped way to provide it; it is
never installed automatically, and without it the action returns `needs_privilege` — it does not fail silently
and does not fall back to a shell. The daemon finds the broker in this order: `ROAMIES_SEC_BROKER` (a binary),
`ROAMIES_SEC_BROKER_SOCKET`, the installed socket `/run/ai.jarvis.v2/security/broker.sock`, a broker next to the
daemon, then `/usr/local/libexec/jarvis-sec-broker`.

---

## 3. What is automated vs manual (acceptance matrix)

| # | Scenario | Status | Where |
|---|---|---|---|
| 1 | App opens an outbound connection → shown, no block before a click | automated (detection + policy) / UI manual | `sensors.rs` `socket_events`, `rules.rs`, `approvals.rs` `observe_mode_refuses_to_create_any_approval` |
| 2 | Synthetic Falco event → correlated to `(pid, start_time, exe)` | partially automated | `daemon.rs ingest_rejects_unknown_sources_and_accepts_adapters`; real Falco untested (not installed) |
| 3 | Watched file modified → change and source recorded | automated (change), source is best-effort | `sensors.rs` FIM, `rules.rs fim.key` |
| 4 | AI suggests Block → zero execution until approval click | automated | `security-analyst.test.mjs`, `approvals::*`, `daemon.rs save_analysis` filters |
| 5 | AI returns unknown `action_id` → rejected and logged | automated | `security-analyst.test.mjs`, `save_analysis` re-check |
| 6 | Target pid/binary changes after the card → approval invalidated | automated | `target_drift_burns_the_approval` |
| 7 | TTL expires unanswered → zero execution | automated | `expired_approval_runs_nothing` |
| 8 | AI + internet disconnected → detection/logging continue | automated by construction | all rules are local; analyst is on demand (`offline` test) |
| 9 | JARVIS closed → daemon keeps monitoring | manual (systemd) | unit install + `systemctl --user status jarvis-securityd` |
| 10 | Daemon stopped → JARVIS healthy, offline state | automated (client) / UI manual | `security-client.test.mjs` offline case, panel offline card |
| 11 | Sensor crashes → `degraded`, no full-protection claim | by construction | external adapters report `unavailable`/`degraded`; no unified "protected" claim |
| 12 | Rollback restores rule/file | automated | `quarantine_and_restore_round_trip`, `suspend_then_rollback_resumes`, `npm run test:security-e2e` (real file moved and restored, double rollback refused); the nft rule needs root |
| 13 | Event storm → bounded RAM, dropped counter | automated | `test:security-e2e` fires 40 concurrent ingests of 100 events: 2 839 shed, 1 174 stored, daemon answering afterwards; 1024 queue + `dropped`, 50 000 cap, 32 MiB FIM budget |
| 14 | Prompt injection in filename/log → data only | automated | `security-analyst.test.mjs` hostile-evidence case |
| 15 | Untrusted local IPC → rejected via `SO_PEERCRED` | by construction + unit test | `ipc.rs` uid gate, 0600 socket test, wrong protocol/unknown method refused in `test:security-e2e`; wrong-uid rejected by code path, not simulated |

`npm run test:security-e2e` (sidecar) drives the real daemon and the real broker over the real socket: 36 checks,
all passing on this machine. It covers honest sensor reporting, observe-mode refusal, an approval spent through the
broker (socket stdin/stdout, `needs_privilege` without root), reuse and deny, quarantine + rollback, adapter ingest
allowlist, the storm, incidents with fetchable evidence, restart fail-closed, store survival, bad frames, and the
socket refusing after the daemon stops. It needs the daemon build (`cargo build --manifest-path
src-tauri/security-daemon/Cargo.toml`) but no root.

**Not yet verified (no root, no VM here):** `sudo install-broker` itself (the units, the socket mode and the group),
a real nftables rule added and deleted as root, `systemctl --user enable` for the daemon unit, the 15-scenario suite
in a Fedora 45 KDE Wayland VM, per-sensor RSS/CPU measurements for Minimal/Balanced/Extended, SELinux AVC audit for
the units and socket, Falco `modern_ebpf` compatibility on kernel 7.3, OpenSnitch coexistence with firewalld, and
nftables rollback under `firewalld` reloads. The broker's socket-activated contract is exercised by the e2e test
through a stand-in for systemd's `Accept=yes` (one connection, one process, envelope on stdin), not by systemd itself.

---

## 4. Deliberate deviations from the roadmap

1. **No auditd rules are installed.** The journal reader consumes existing auth events; adding
   `auditctl` rules is a privileged, persistent change and was not shipped silently.
2. **External sensors are not installed.** OpenSnitch/Falco/Wazuh/CrowdSec are probed and reported
   correctly; the `ingest` endpoint is the adapter seam.
3. **The unit runs a copy, not the app's bundled binary.** `install-unit` writes `<data>/bin/jarvis-securityd`
   (0700) and points `ExecStart` there, because an AppImage mount vanishes when the app closes and a package
   update replaces the app directory. `uninstall-unit` removes that copy.
4. **The broker's root service is installed on request, never automatically.** `install-broker` writes a
   socket-activated system unit (no polkit prompt on every action, no password in the daemon's user service, one
   root process per connection) but it is a deliberate `sudo` step, not part of `build.sh` or the app's first run.
5. **FIM is polling+hash, not inotify/fanotify.** Bounded and portable; sub-minute changes are seen on
   the next pass. A fanotify adapter is the natural Phase 2 upgrade.
6. **Policy is a two-state switch (observe/active).** Balanced/Extended profiles wait on their sensors.
7. **UI groups Policies and Incident Detail inside Overview/Inbox** rather than as extra top-level tabs.

**UI check:** the Security Center was rendered in headless Chromium from the panel's own preview data
(`panel/index.html?tab=security`): all seven tabs, the inbox detail card with evidence and the analyst reading, and a
460 px window. No console errors, no clipped rows, no horizontal overflow. Three layout bugs found that way are
fixed: posture severity tags stretched into full-width bars, inbox action buttons dropped onto a second line,
Network's buttons stretched across the page, and the policy switch overflowed the pane at narrow widths.

The app's own webview was still not opened (this machine has no display), so the Tauri window itself is unverified.

## 5. Test inventory added

- Rust: 35 tests across `schema/store/rules/sensors/actions/approvals/ipc/daemon/service`
  (`cargo test --manifest-path src-tauri/security-daemon/Cargo.toml`), including a native-sensor health check, a
  status gate proving a used or denied approval is refused even if a stale proof reappears, the socket transport's
  envelope/reply contract, and the broker unit texts (0660 group-only socket, `StandardInput=socket`, no shell).
- Node: `test/security-analyst.test.mjs` (prompt fencing, schema rejection, outage, injection) and
  `test/security-client.test.mjs` (socket envelopes, offline state, protocol errors, path mirroring).
- End-to-end: `test/security-e2e.mjs` (`npm run test:security-e2e`), opt-in because it builds/runs binaries.
- CI: daemon tests run on Linux; the end-to-end script now runs there too (`npm run test:security-e2e`, after the
  daemon build); both Node files are in `npm test`; `build.sh` builds and bundles `jarvis-securityd` +
  `jarvis-sec-broker` for Linux.

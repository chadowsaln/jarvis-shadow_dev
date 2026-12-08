# JARVIS Security Guardian — Phase 0 Sensor Compatibility Matrix

**Status:** Phase 0 Audit Complete (Read-only probe — zero packages installed)  
**Date:** 2026-12-08  
**Probed Host:** Fedora Linux 45 (KDE Plasma Desktop Edition) · Wayland · Kernel `7.3.8-300.fc45.x86_64` · x86_64

---

## 1. Verified Host Platform Capabilities

| Subsystem | Observed State | Compatibility Impact |
|---|---|---|
| **Distribution** | Fedora Linux 45 (KDE Plasma) | Fast-moving kernel (`7.3.8`); third-party kernel modules break easily — **prefer eBPF CO-RE (BTF)** over DKMS/kmod |
| **Kernel eBPF / BTF** | `/sys/kernel/btf/vmlinux` present (`7.0 MB`), `CONFIG_BPF_SYSCALL=y`, `CONFIG_BPF_LSM=y`, `CONFIG_DEBUG_INFO_BTF=y` | Full CO-RE eBPF and BPF-LSM kernel support available out of the box |
| **Kernel Audit** | `CONFIG_AUDIT=y`, `CONFIG_AUDITSYSCALL=y`, `auditd 4.2.2` **active** | Native Linux audit trail already running; low incremental cost to consume selectively |
| **MAC / SELinux** | **Enforcing** (`getenforce` = `Enforcing`) | All daemons, Unix sockets, quarantine dirs, and third-party sensors must respect SELinux contexts — never disable SELinux |
| **Firewall** | **firewalld active** on **nftables 1.1.6** (`/usr/bin/nft`, `/usr/bin/firewall-cmd`) | Native `nftables` table (e.g., dedicated `inet jarvis_guardian` table with rule handles) enables clean, reversible, non-destructive temporary rules alongside `firewalld` |
| **Init / Logging** | **systemd** + **systemd-journald active** | Native unit supervision (`MemoryMax=`, `CPUQuota=`, sandboxing directives) and structured journal cursor reading |
| **Display Server** | **KDE Plasma Wayland** (`XDG_CURRENT_DESKTOP=KDE`, `XDG_SESSION_TYPE=wayland`) | Security UI and approvals must use authenticated IPC (never Wayland screen scraping or simulated clicks) |
| **RAM Headroom** | `7,799 MiB` total (`1,327 MiB` available, `6,625 MiB` swap used) | **Critical constraint:** minimal resident sensors only; heavy managers/indexers strictly forbidden |

---

## 2. Sensor & Component Compatibility Matrix

| Tool / Source | Capability Covered | In Fedora 45 Base Repo? | Kernel 7.3 / BTF / SELinux Compatibility | Phase Recommendation | Operational Profile |
|---|---|---|---|---|---|
| **Native Linux (`ss`/netlink + `/proc` + `nftables` + `journald`)** | Process/socket inventory, reversible firewall rules, system & auth journal events | **Yes (already installed)** | **Full native support** (`nftables 1.1.6`, `systemd-journald`, SELinux Enforcing) | **Phase 1 (Built-in baseline)** | **Minimal (Default)** |
| **auditd (`audit 4.2.2`)** | Execve, privilege escalation (`sudo`/`pkexec`), sensitive path watches (`~/.ssh`, `/etc/sudoers`) | **Yes (installed & active)** | **Full native support**; requires carefully scoped rules to avoid event floods and SELinux-safe reader (`audispd`/socket) | **Phase 2 (Selective rules)** | **Minimal / Balanced** |
| **OpenSnitch** | Per-application interactive outbound connection visibility & rules | **No** (upstream RPM / COPR required) | Uses eBPF/netfilter (`nftables` backend supported in v1.6+); **must test eBPF probe on Kernel 7.3.8 + SELinux Enforcing in VM** before host use. Integration via gRPC/Unix socket adapter rather than running a second heavy Qt UI | **Phase 2 (First external sensor, after VM test)** | **Minimal (if available) / Balanced** |
| **Falco** | Runtime syscall behavioral detection (shells from browsers, secret reads, unexpected listeners) | **No** (Falco upstream RPM repo required) | Supports **Modern eBPF (`modern_ebpf`)** via BTF (`/sys/kernel/btf/vmlinux`) with zero kmod compilation; **must benchmark RSS/CPU on Kernel 7.3.8 in VM** and run with trimmed desktop-safe ruleset | **Phase 2 (After OpenSnitch & VM benchmark)** | **Balanced** |
| **Wazuh Agent** | File Integrity Monitoring (FIM), package/CVE inventory, SCA benchmarks | **No** (Wazuh upstream RPM repo required) | Agent-only can run standalone/selective, **but** Wazuh Agent expects a Wazuh Manager for most alerting/SCA pipelines unless parsed from local logs. On a standalone 8 GiB desktop, **lightweight native Rust FIM (inotify/fanotify on critical paths) + scheduled `dnf` advisory check** is far lighter than Wazuh Agent | **Evaluate in Phase 2 (Optional; prefer native lightweight FIM unless remote Manager exists)** | **Extended (Optional)** |
| **Wazuh Server / Indexer / Dashboard** | Centralized SIEM & search | No | **Incompatible with 8 GiB RAM laptop budget** (requires 4+ GiB RAM alone) | **Rejected for local host** | **Never locally** |
| **CrowdSec** | Log-based intrusion parsing + community IP reputation / bouncer | **No** (CrowdSec upstream repo required) | Runs cleanly on Fedora/nftables, but highest value is on exposed internet-facing servers; desktop value is mostly optional TI enrichment | **Optional later (Phase 2+/Extended)** | **Extended (Optional)** |
| **Tetragon** | eBPF observability & in-kernel enforcement | **No** (upstream binary/tarball) | Kernel 7.3.8 has `CONFIG_BPF_LSM=y` + BTF, so technically supported, **but** overlaps heavily with Falco and adds kernel enforcement risk if misconfigured | **Deferred (Post-v1.0 evaluation only; never run alongside Falco by default)** | **Deferred** |
| **SQLite (WAL mode)** | Local event, incident, approval, action, and rollback store | **Yes (embedded in Rust `rusqlite`/bundled or system libsqlite3)** | Zero daemon overhead, ACID + WAL, bounded retention & vacuum | **Phase 1 (Core store)** | **All profiles** |

---

## 3. Fedora 45 / KDE / SELinux Integration Checklist (Pre-Phase 2 VM Validation)

Before installing or enabling any external sensor on the primary workstation, verify the following inside a **Fedora 45 KDE Plasma VM** (Kernel 7.3.x, SELinux Enforcing, 8 GiB RAM):

1. **OpenSnitch + firewalld coexistence:** Verify OpenSnitch (`nftables` monitor mode) does not conflict with `firewalld`'s `FedoraWorkstation` zone or drop PipeWire/mDNS/KDE Connect local traffic.
2. **Falco `modern_ebpf` on Kernel 7.3.x:** Verify `falco -o engine.kind=modern_ebpf` loads cleanly against `/sys/kernel/btf/vmlinux`, measure idle + burst RSS/CPU, and measure false-positive rate during normal KDE/browser/IDE usage.
3. **SELinux Audit Check:** Run `ausearch -m avc -ts recent` after starting `jarvis-securityd`, `jarvis-sec-broker`, and each enabled sensor; resolve any AVC denials with minimal policy modules (never `setenforce 0`).
4. **Dedicated `nftables` Table Isolation:** Verify temporary block rules placed in a dedicated `inet jarvis_guardian` table (tracked by rule handle + timeout) survive `firewalld` reloads cleanly and roll back to exact prior state.
5. **Memory & Backpressure Ceiling:** Apply systemd unit caps (e.g., `MemoryHigh=` / `MemoryMax=` determined from Phase 1–2 measurements) and verify graceful event shedding + `Sensor Health` `degraded` reporting rather than OOM kills.

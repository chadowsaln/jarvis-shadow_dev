//! Read-only collectors. No shell is ever executed: commands are spawned with an argument list, a timeout, and a
//! hard output cap. Every string that came from the machine is treated as data and clipped before it is stored.
//!
//! v1 sensors: process/socket inventory (`ss`), a native FIM over the critical paths (hashes kept in the store), the
//! systemd journal (auth/privilege events), and health probes for the external adapters the roadmap names. OpenSnitch,
//! Falco, Wazuh and CrowdSec are never started here; they are reported `unavailable` unless their own unit runs.

#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use crate::store::Store;
#[cfg(unix)]
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::time::{Duration, Instant};

const MAX_OUTPUT: usize = 512 * 1024;
const MAX_HASH_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct SocketEntry {
    pub proto: String,
    pub state: String,
    pub local: String,
    pub peer: String,
    pub port: u16,
    pub process: String,
    pub pid: Option<u32>,
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Snapshot {
    pub taken_at: i64,
    pub listeners: Vec<SocketEntry>,
    pub connections: Vec<SocketEntry>,
    pub processes: usize,
}

/// Spawn one command with a timeout and a capped stdout. `None` on failure (a missing tool is not a crash).
pub fn run(cmd: &str, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("LC_ALL", "C")
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let mut buf = vec![0u8; 64 * 1024];
        while out.len() < MAX_OUTPUT {
            match stdout.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
            }
        }
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// `(pid, start_time, exe, uid, comm, ppid)` straight from procfs, or `None` when the process is gone.
pub fn process_identity(pid: u32) -> Option<ProcessIdentity> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let close = stat.rfind(')')?;
    let rest = stat.get(close + 1..)?.trim();
    let fields: Vec<&str> = rest.split_whitespace().collect();
    // After comm, field 3 is state, so ppid is fields[1] and starttime (field 22) is fields[19].
    let ppid = fields.get(1)?.parse().ok()?;
    let start_time = fields.get(19)?.parse().ok()?;
    let comm = stat.get(stat.find('(')? + 1..close)?.to_string();
    let exe = fs::read_link(format!("/proc/{pid}/exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let uid = fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|s| {
            s.lines().find(|l| l.starts_with("Uid:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok())
        })
        .unwrap_or(0);
    Some(ProcessIdentity { pid, ppid, exe, uid, start_time, comm })
}

pub fn cmdline(pid: u32) -> String {
    fs::read(format!("/proc/{pid}/cmdline"))
        .map(|b| clip(&String::from_utf8_lossy(&b).replace('\0', " "), MAX_CMDLINE))
        .unwrap_or_default()
}

fn parse_ss_line(line: &str) -> Option<SocketEntry> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    if tokens.len() < 5 {
        return None;
    }
    let proto = tokens[0].to_string();
    if !(proto.starts_with("tcp") || proto.starts_with("udp")) {
        return None;
    }
    // `ss` prints a State column for these; keep the offsets honest if a future version omits it.
    let (state, local_i) = if tokens[1].chars().all(|c| c.is_ascii_digit()) {
        (String::new(), 3)
    } else {
        (tokens[1].to_string(), 4)
    };
    let local = tokens.get(local_i)?.to_string();
    let peer = tokens.get(local_i + 1)?.to_string();
    // A listener is identified by the port it listens on; a connection by the peer it is connected to.
    let port_of = |addr: &str| addr.rsplit(':').next().and_then(|p| p.parse::<u16>().ok());
    let port = if state == "ESTAB" { port_of(&peer)? } else { port_of(&local)? };
    let mut process = String::new();
    let mut pid = None;
    if let Some(users) = line.split("users:((").nth(1) {
        if let Some(name) = users.split('"').nth(1) {
            process = clip(name, 80);
        }
        if let Some(pid_part) = users.split("pid=").nth(1) {
            if let Some(v) = pid_part.split(|c: char| !c.is_ascii_digit()).next() {
                pid = v.parse().ok();
            }
        }
    }
    Some(SocketEntry { proto, state, local, peer, port, process, pid })
}

/// One `ss` call for both lists. Falls back to the unprivileged form when process names are not available.
pub fn scan_sockets() -> Snapshot {
    let out = run("ss", &["-tunap"], Duration::from_millis(2500))
        .or_else(|| run("ss", &["-tun"], Duration::from_millis(2500)))
        .unwrap_or_default();
    let mut snap = Snapshot { taken_at: now_ms(), ..Default::default() };
    for line in out.lines() {
        let Some(entry) = parse_ss_line(line) else { continue };
        if line.trim_start().starts_with("Netid") || line.contains("Recv-Q") {
            continue;
        }
        match entry.state.as_str() {
            "LISTEN" | "UNCONN" => snap.listeners.push(entry),
            "ESTAB" => snap.connections.push(entry),
            _ => {}
        }
    }
    snap.processes = fs::read_dir("/proc")
        .map(|d| d.flatten().filter(|e| e.file_name().to_string_lossy().chars().all(|c| c.is_ascii_digit())).count())
        .unwrap_or(0);
    snap
}

pub fn is_exposed(local: &str) -> bool {
    local.starts_with("0.0.0.0:") || local.starts_with("[::]:") || local.starts_with("*:") || local == "*:*"
}

fn socket_identity(entry: &SocketEntry) -> Option<ProcessIdentity> {
    let pid = entry.pid?;
    process_identity(pid)
}

/// Turn a socket snapshot into events. Only findings become events; a quiet desktop writes nothing.
pub fn socket_events(snap: &Snapshot, baseline: &mut Option<std::collections::BTreeSet<String>>) -> Vec<Event> {
    let mut events = Vec::new();
    let mut current = std::collections::BTreeSet::new();
    for l in &snap.listeners {
        current.insert(format!("{} {} {} -> {}", l.proto, l.state, l.local, l.peer));
    }
    let first_run = baseline.is_none();
    if first_run {
        *baseline = Some(current.clone());
    }
    for l in &snap.listeners {
        if !is_exposed(&l.local) {
            continue;
        }
        let mut ev = if let Some(why) = risky_listen_port(l.port) {
            Event::new("socket", "socket.listen", Severity::High).with_evidence(serde_json::json!({
                "port": l.port,
                "service": why,
                "local": clip(&l.local, 80),
                "process": clip(&l.process, 80),
            }))
        } else if matches!(l.port, 22 | 80 | 443 | 5353) {
            continue;
        } else {
            Event::new("socket", "socket.listen", Severity::Low).with_evidence(serde_json::json!({
                "port": l.port,
                "local": clip(&l.local, 80),
                "process": clip(&l.process, 80),
            }))
        };
        if let Some(p) = socket_identity(l) {
            ev = ev.with_process(p);
        }
        if !first_run {
            let key = format!("{} {} {} -> {}", l.proto, l.state, l.local, l.peer);
            if !baseline.as_ref().is_some_and(|b| b.contains(&key)) {
                ev = ev.with_evidence(serde_json::json!({
                    "new_listener": true,
                    "port": l.port,
                    "local": clip(&l.local, 80),
                    "process": clip(&l.process, 80),
                }));
            }
        }
        events.push(ev);
    }
    for c in &snap.connections {
        if !is_suspicious_port(c.port) {
            continue;
        }
        if c.peer.starts_with("127.") || c.peer.starts_with("[::1]") {
            continue;
        }
        let mut ev = Event::new("socket", "socket.connect", Severity::High).with_evidence(serde_json::json!({
            "port": c.port,
            "peer": clip(&c.peer, 80),
            "process": clip(&c.process, 80),
        })).with_network(NetworkInfo {
            proto: c.proto.clone(),
            local: c.local.clone(),
            remote: c.peer.clone(),
            state: c.state.clone(),
            port: c.port,
        });
        if let Some(p) = socket_identity(c) {
            ev = ev.with_process(p);
        }
        events.push(ev);
    }
    if let Some(b) = baseline.as_mut() {
        *b = current;
    }
    events
}

/// Tools whose presence on a personal desktop is worth a look when they start (a reverse shell or a tunnel).
const WATCH_TOOLS: &[&str] = &["nc", "ncat", "netcat", "socat", "nmap", "masscan", "tcpdump", "tshark", "chisel", "ngrok", "ligolo", "iodine", "dnscat2"];

pub fn process_events(seen: &mut std::collections::HashSet<(u32, u64)>) -> Vec<Event> {
    let mut events = Vec::new();
    let mut current = std::collections::HashSet::new();
    let Ok(dir) = fs::read_dir("/proc") else { return events };
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_string_lossy().parse::<u32>().ok() else { continue };
        let Some(p) = process_identity(pid) else { continue };
        current.insert((pid, p.start_time));
        if seen.contains(&(pid, p.start_time)) {
            continue;
        }
        let base = p.exe.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
        if !WATCH_TOOLS.contains(&base.as_str()) {
            continue;
        }
        let ev = Event::new("proc", "process.start", Severity::Medium)
            .with_process(p.clone())
            .with_evidence(serde_json::json!({ "cmdline": cmdline(pid), "tool": base }));
        events.push(ev);
    }
    *seen = current;
    events
}

// ---------- native FIM ----------

fn fingerprinted(path: &Path) -> Option<(i64, i64, String)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
    if meta.len() > MAX_HASH_BYTES {
        return Some((meta.len() as i64, mtime, format!("large:{}:{}", meta.len(), mtime)));
    }
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        match file.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => hasher.update(&buf[..n]),
        }
    }
    Some((meta.len() as i64, mtime, format!("{:x}", hasher.finalize())))
}

fn watch_roots(home: &Path) -> Vec<PathBuf> {
    let mut roots = vec![
        home.join(".ssh"),
        home.join(".gg"),
        home.join(".gnupg"),
        home.join(".config/autostart"),
        home.join(".local/share/kwalletd"),
        home.join(".local/share/keyrings"),
    ];
    roots.retain(|p| p.exists());
    if Path::new("/etc/sudoers").exists() {
        roots.push(PathBuf::from("/etc/sudoers"));
    }
    roots
}

fn sensitive_kind(path: &str) -> &'static str {
    if path.contains("/.ssh/") || path.contains("/.gnupg/") || path.ends_with(".gg/auth.json") || path.contains("tauri-signing") {
        "key"
    } else if path.contains("/autostart/") {
        "autostart"
    } else {
        "config"
    }
}

/// Walk the watched paths, hash what changed, and emit one event per change. First sight is a baseline, not an alarm.
pub fn fim_events(store: &Store, home: &Path) -> Vec<Event> {
    let mut events = Vec::new();
    let now = now_ms();
    let mut seen = std::collections::HashSet::new();
    // A low-spec desktop cannot reread the world every pass: 32 MiB of hashing is the ceiling, then the rest waits.
    let mut budget: u64 = 32 * 1024 * 1024;
    for root in watch_roots(home) {
        let mut stack = vec![root.clone()];
        let mut visited = 0usize;
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                if visited > 600 {
                    break;
                }
                let path = entry.path();
                let Ok(ft) = entry.file_type() else { continue };
                if ft.is_dir() {
                    if path.file_name().is_some_and(|n| n == ".git" || n == "node_modules") {
                        continue;
                    }
                    stack.push(path);
                    continue;
                }
                if !ft.is_file() && !ft.is_symlink() {
                    continue;
                }
                visited += 1;
                let key = path.to_string_lossy().into_owned();
                seen.insert(key.clone());
                if budget == 0 {
                    continue;
                }
                let Some((size, mtime, hash)) = fingerprinted(&path) else { continue };
                budget = budget.saturating_sub(size.max(0) as u64);
                match store.fim_get(&key) {
                    Ok(Some((old_size, old_mtime, old_hash))) => {
                        if old_hash != hash || old_size != size || old_mtime != mtime {
                            let kind = sensitive_kind(&key);
                            let severity = if kind == "key" { Severity::High } else { Severity::Medium };
                            events.push(
                                Event::new("fim", "file.modified", severity).with_evidence(serde_json::json!({
                                    "path": clip(&key, 200),
                                    "kind": kind,
                                    "size_before": old_size,
                                    "size_after": size,
                                })),
                            );
                            let _ = store.fim_put(&key, size, mtime, &hash, now);
                        }
                    }
                    Ok(None) => {
                        let _ = store.fim_put(&key, size, mtime, &hash, now);
                    }
                    Err(_) => {}
                }
            }
        }
    }
    // A watched file that vanished is reported as a change too, from the baseline rows that no longer exist.
    if let Ok(known) = store.fim_paths() {
        for path in known {
            if seen.contains(&path) || !path.starts_with(&home.to_string_lossy().into_owned()) {
                continue;
            }
            let kind = sensitive_kind(&path);
            events.push(
                Event::new("fim", "file.deleted", if kind == "key" { Severity::High } else { Severity::Medium })
                    .with_evidence(serde_json::json!({ "path": clip(&path, 200), "kind": kind })),
            );
        }
    }
    events
}

pub fn fim_watched_summary(home: &Path) -> serde_json::Value {
    let roots: Vec<String> = watch_roots(home).iter().map(|p| p.to_string_lossy().into_owned()).collect();
    serde_json::json!({ "roots": roots })
}

// ---------- journald ----------

fn journal_line_allowed(identifier: &str, message: &str) -> bool {
    const IDS: &[&str] = &["sudo", "sudo-i", "pkexec", "polkitd", "sshd", "systemd-logind", "audit", "gdm-password", "sddm-helper"];
    if IDS.iter().any(|i| identifier.eq_ignore_ascii_case(i)) {
        return true;
    }
    let m = message.to_ascii_lowercase();
    m.contains("authentication failure") || m.contains("failed password") || m.contains("incorrect password")
}

/// Read new journal entries after the stored cursor. Cursor is only advanced when entries were read.
pub fn journal_events(store: &Store) -> (Vec<Event>, u64) {
    let cursor = store.meta_get("journal_cursor").ok().flatten().unwrap_or_default();
    let mut args: Vec<&str> = vec!["--no-pager", "-o", "json", "-n", "200"];
    let after = if cursor.is_empty() { None } else { Some(format!("--after-cursor={cursor}")) };
    if let Some(after) = after.as_deref() {
        args.push(after);
    }
    journal_with_args(store, &args)
}

fn journal_with_args(store: &Store, args: &[&str]) -> (Vec<Event>, u64) {
    let Some(out) = run("journalctl", args, Duration::from_millis(2500)) else { return (Vec::new(), 0) };
    let mut events = Vec::new();
    let mut last_cursor = String::new();
    for line in out.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let get = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
        if let Some(c) = v.get("__CURSOR").and_then(|x| x.as_str()) {
            last_cursor = c.to_string();
        }
        let identifier = get("SYSLOG_IDENTIFIER");
        let message = get("MESSAGE");
        if !journal_line_allowed(&identifier, &message) {
            continue;
        }
        let ts = v
            .get("__REALTIME_TIMESTAMP")
            .and_then(|x| x.as_str())
            .and_then(|s| s.parse::<i64>().ok())
            .map(|us| us / 1000)
            .unwrap_or_else(now_ms);
        let failure = {
            let m = message.to_ascii_lowercase();
            m.contains("authentication failure") || m.contains("failed password") || m.contains("incorrect password")
        };
        let pid = v.get("_PID").and_then(|x| x.as_str()).and_then(|s| s.parse().ok());
        let uid = v.get("_UID").and_then(|x| x.as_str()).and_then(|s| s.parse().ok()).unwrap_or(0);
        let mut ev = Event::new("journal", if failure { "auth.failure" } else { "auth.event" },
            if failure { Severity::Medium } else { Severity::Low })
            .with_evidence(serde_json::json!({
                "identifier": clip(&identifier, 60),
                "message": clip(&message, MAX_TEXT),
            }));
        ev.timestamp = ts;
        if let Some(pid) = pid {
            if let Some(mut p) = process_identity(pid) {
                p.uid = uid;
                ev = ev.with_process(p);
            }
        }
        if !last_cursor.is_empty() {
            let _ = store.meta_set("journal_cursor", &last_cursor);
        }
        events.push(ev);
    }
    let count = events.len() as u64;
    (events, count)
}

// ---------- external adapters ----------

/// Health of the adapters the roadmap names. Never claims protection it does not have.
pub fn adapter_health(store: &Store) -> Vec<SensorHealth> {
    let mut out = Vec::new();
    for (id, label, units, path) in [
        ("opensnitch", "OpenSnitch (per-app connections)", "opensnitchd", "/var/run/opensnitch/opensnitch.sock"),
        ("falco", "Falco (eBPF runtime rules)", "falco", ""),
        ("wazuh", "Wazuh agent (FIM / SCA)", "wazuh-agent", ""),
        ("crowdsec", "CrowdSec (log parsing, reputation)", "crowdsec", ""),
    ] {
        let active = run("systemctl", &["is-active", units], Duration::from_millis(800))
            .map(|s| s.trim() == "active")
            .unwrap_or(false);
        let socket_present = !path.is_empty() && Path::new(path).exists();
        let ingested: i64 = store
            .sensors()
            .ok()
            .and_then(|v| v.into_iter().find(|s| s.id == id))
            .map(|s| s.last_event_ts)
            .unwrap_or(0);
        let (state, detail) = if active || socket_present {
            ("live".to_string(), format!("{} is running", units))
        } else if ingested > 0 {
            ("degraded".to_string(), format!("not running; last event {} ms ago", ingested))
        } else {
            ("unavailable".to_string(), format!("{units} is not installed or not running — JARVIS does not pretend to use it"))
        };
        out.push(SensorHealth { id: id.into(), label: label.into(), state, last_event_ts: ingested, dropped: 0, detail });
    }
    out
}

pub fn rss_kb() -> u64 {
    fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
        .map(|pages| pages * 4)
        .unwrap_or(0)
}

/// Cheap "is this file still what the approval saw" check for the broker.
pub fn verify_file(path: &str) -> Option<(i64, i64, String)> {
    fingerprinted(Path::new(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ss_lines_parse_with_and_without_process_names() {
        let with = r#"tcp   LISTEN 0      128    0.0.0.0:6379       0.0.0.0:*    users:(("redis-server",pid=4242,fd=6))"#;
        let e = parse_ss_line(with).expect("parsed");
        assert_eq!(e.port, 6379);
        assert_eq!(e.process, "redis-server");
        assert_eq!(e.pid, Some(4242));
        assert_eq!(e.state, "LISTEN");

        let without = "tcp   ESTAB  0      0      192.168.1.5:51234  45.33.32.156:4444";
        let e = parse_ss_line(without).expect("parsed");
        assert_eq!(e.port, 4444);
        assert_eq!(e.state, "ESTAB");
        assert_eq!(e.pid, None);
    }

    #[test]
    fn exposed_addresses_are_not_loopback() {
        assert!(is_exposed("0.0.0.0:111"));
        assert!(is_exposed("[::]:22"));
        assert!(!is_exposed("127.0.0.1:111"));
        assert!(!is_exposed("[::1]:631"));
    }

    #[test]
    fn journal_filter_keeps_auth_and_drops_the_rest() {
        assert!(journal_line_allowed("sudo", "any"));
        assert!(journal_line_allowed("random", "Failed password for root"));
        assert!(!journal_line_allowed("chromium", "page loaded"));
    }
}

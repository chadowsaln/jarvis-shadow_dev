//! Versioned types shared by the daemon, the broker, and the sidecar's JSON protocol.
//!
//! The rule from the Phase 0 audit holds here: nothing in this crate trusts a string. Untrusted values (command
//! lines, paths, remote addresses, log lines) are clipped on the way in and are only ever data, never instructions.

#[cfg(unix)]
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(unix)]
use std::time::{SystemTime, UNIX_EPOCH};

/// Longest untrusted string kept in an event or an incident. Anything longer is clipped (and marked).
pub const MAX_TEXT: usize = 400;
/// Longest command line kept as evidence.
pub const MAX_CMDLINE: usize = 300;

pub const EVENT_SCHEMA_VERSION: u32 = 1;

#[cfg(unix)]
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// A local, sortable id: no uuid dependency, no machine time in the prefix beyond what is already logged.
#[cfg(unix)]
pub fn new_id(prefix: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{:x}-{}", now_ms(), n)
}

/// Clip an untrusted string to `max` characters, keeping a marker so a reader knows it was cut.
#[cfg(unix)]
pub fn clip(s: &str, max: usize) -> String {
    let mut out = String::with_capacity(s.len().min(max));
    for (i, ch) in s.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(if ch.is_control() && ch != '\t' { ' ' } else { ch });
    }
    out
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Info,
    Low,
    Medium,
    High,
    Critical,
}

#[cfg(unix)]
impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Info => "info",
            Severity::Low => "low",
            Severity::Medium => "medium",
            Severity::High => "high",
            Severity::Critical => "critical",
        }
    }
    pub fn parse(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "critical" => Severity::Critical,
            "high" => Severity::High,
            "medium" => Severity::Medium,
            "low" => Severity::Low,
            _ => Severity::Info,
        }
    }
    pub fn rank(self) -> u8 {
        match self {
            Severity::Info => 0,
            Severity::Low => 1,
            Severity::Medium => 2,
            Severity::High => 3,
            Severity::Critical => 4,
        }
    }
}

/// A process's identity is `(pid, start_time, executable)` — never the pid alone, because pids are reused.
#[cfg(unix)]
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub ppid: u32,
    pub exe: String,
    pub uid: u32,
    pub start_time: u64,
    pub comm: String,
}

#[cfg(unix)]
impl ProcessIdentity {
    /// The correlation key: what makes two events "the same process" across a time window.
    pub fn key(&self) -> String {
        format!("{}:{}:{}", self.pid, self.start_time, self.exe)
    }
    /// The line the approval card and the audit log show.
    pub fn label(&self) -> String {
        let name = if self.comm.is_empty() { self.exe.rsplit('/').next().unwrap_or("process") } else { &self.comm };
        format!("{} (pid {})", clip(name, 60), self.pid)
    }
}

#[cfg(unix)]
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct NetworkInfo {
    pub proto: String,
    pub local: String,
    pub remote: String,
    pub state: String,
    pub port: u16,
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub event_id: String,
    pub timestamp: i64,
    pub source: String,
    pub event_type: String,
    pub severity: Severity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process: Option<ProcessIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkInfo>,
    #[serde(default)]
    pub evidence: serde_json::Value,
    #[serde(default)]
    pub correlation_key: String,
}

#[cfg(unix)]
impl Event {
    pub fn new(source: &str, event_type: &str, severity: Severity) -> Self {
        Event {
            event_id: new_id("evt"),
            timestamp: now_ms(),
            source: source.into(),
            event_type: event_type.into(),
            severity,
            process: None,
            network: None,
            evidence: serde_json::Value::Null,
            correlation_key: String::new(),
        }
    }
    pub fn with_process(mut self, p: ProcessIdentity) -> Self {
        self.correlation_key = p.key();
        self.process = Some(p);
        self
    }
    pub fn with_network(mut self, n: NetworkInfo) -> Self {
        self.network = Some(n);
        self
    }
    pub fn with_evidence(mut self, v: serde_json::Value) -> Self {
        self.evidence = v;
        self
    }
}

/// The finished product of the rule engine and the evidence it points at, in the user's words.
#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Incident {
    pub id: String,
    pub rule_id: String,
    pub title: String,
    pub summary: String,
    pub severity: Severity,
    /// 0–100. Kept apart from severity: a loud title with thin evidence is not a strong finding.
    pub confidence: u8,
    pub status: String,
    pub correlation_key: String,
    pub first_ts: i64,
    pub last_ts: i64,
    pub count: u32,
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analysis: Option<Analysis>,
}

/// An on-demand AI reading of one incident. Every field is bounded and schema-checked before it is stored.
#[cfg(unix)]
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Analysis {
    pub summary: String,
    pub severity: Severity,
    pub confidence: f32,
    pub evidence_ids: Vec<String>,
    pub uncertainties: Vec<String>,
    pub recommended_actions: Vec<RecommendedAction>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub ts: i64,
}

#[cfg(unix)]
impl Default for Severity {
    fn default() -> Self {
        Severity::Info
    }
}

#[cfg(unix)]
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RecommendedAction {
    pub action_id: String,
    #[serde(default)]
    pub target: Option<ActionTarget>,
    #[serde(default)]
    pub why: String,
}

/// What an action would touch. Bound into the approval: if this stops being true, the approval dies.
#[cfg(unix)]
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionTarget {
    /// process | file | connection
    pub kind: String,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub start_time: Option<u64>,
    #[serde(default)]
    pub exe: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub remote: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    /// nftables rule TTL in seconds, where the action takes one.
    #[serde(default)]
    pub ttl_secs: Option<u32>,
}

#[cfg(unix)]
impl ActionTarget {
    pub fn process(p: &ProcessIdentity) -> Self {
        ActionTarget {
            kind: "process".into(),
            pid: Some(p.pid),
            start_time: Some(p.start_time),
            exe: Some(p.exe.clone()),
            ..Default::default()
        }
    }
    pub fn file(path: &str) -> Self {
        ActionTarget { kind: "file".into(), path: Some(path.to_string()), ..Default::default() }
    }
    pub fn connection(remote: &str, port: u16) -> Self {
        ActionTarget {
            kind: "connection".into(),
            remote: Some(remote.to_string()),
            port: Some(port),
            ttl_secs: Some(600),
            ..Default::default()
        }
    }

    /// One plain line for the approval card. No raw shell syntax is ever shown as something runnable.
    pub fn summary(&self) -> String {
        match self.kind.as_str() {
            "process" => format!(
                "{} (pid {})",
                clip(self.exe.as_deref().unwrap_or("process"), 80),
                self.pid.unwrap_or(0)
            ),
            "file" => clip(self.path.as_deref().unwrap_or("file"), 200),
            "connection" => format!(
                "{} port {} for {} s",
                clip(self.remote.as_deref().unwrap_or("destination"), 80),
                self.port.unwrap_or(0),
                self.ttl_secs.unwrap_or(600)
            ),
            _ => self.kind.clone(),
        }
    }
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    pub action_id: String,
    pub target: ActionTarget,
    pub impact: String,
    pub created_ts: i64,
    pub expires_ts: i64,
    pub status: String,
    #[serde(default)]
    pub reason: String,
    /// True when the action cannot be undone (end process) and needs a second, distinct confirmation.
    pub confirm_required: bool,
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActionRecord {
    pub id: String,
    pub ts: i64,
    pub approval_id: String,
    pub action_id: String,
    pub target: ActionTarget,
    /// executed | failed | rolled_back
    pub result: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub rollback: Option<Rollback>,
    #[serde(default)]
    pub rolled_back_ts: Option<i64>,
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Rollback {
    ResumeProcess { pid: u32, start_time: u64, exe: String },
    RestoreFile { quarantined: String, original: String },
    DeleteNftRule { table: String, comment: String },
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditEntry {
    pub id: String,
    pub ts: i64,
    pub actor: String,
    pub action: String,
    pub target: String,
    pub result: String,
    #[serde(default)]
    pub detail: String,
}

#[cfg(unix)]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SensorHealth {
    pub id: String,
    pub label: String,
    /// live | degraded | unavailable
    pub state: String,
    pub last_event_ts: i64,
    pub dropped: u64,
    #[serde(default)]
    pub detail: String,
}

/// Actions the broker can actually perform today, and the gates on each.
/// `confirm`: irreversible, needs the second step. `privileged`: needs root / CAP_NET_ADMIN.
#[cfg(unix)]
pub const ACTIONS: &[(&str, &str, bool, bool)] = &[
    ("suspend_process", "Freeze a process", false, false),
    ("resume_process", "Resume a frozen process", false, false),
    ("terminate_process", "End a process", true, false),
    ("quarantine_file", "Quarantine a file", false, false),
    ("restore_file", "Restore a quarantined file", false, false),
    ("scan_file", "Scan a file", false, false),
    ("block_connection", "Block a destination (nftables, temporary)", true, true),
];

/// Named in the roadmap, deliberately not executable yet: OpenSnitch owns per-connection rules, and pretending
/// otherwise would be a lie in the approval card.
#[cfg(unix)]
pub const PLANNED_ACTIONS: &[(&str, &str)] = &[
    ("allow_connection_once", "Allow one connection (needs the OpenSnitch adapter)"),
    ("block_application", "Block an application (needs the OpenSnitch adapter)"),
];

#[cfg(unix)]
pub fn action_meta(id: &str) -> Option<(&'static str, bool, bool)> {
    ACTIONS.iter().find(|(a, _, _, _)| *a == id).map(|(_, label, confirm, privileged)| (*label, *confirm, *privileged))
}

/// System processes JARVIS must never touch. Immutable on purpose: a compromise of the daemon or a bad approval
/// still cannot freeze the desktop, the session bus, or the user's own JARVIS.
#[cfg(unix)]
pub fn protected_process(p: &ProcessIdentity) -> Option<&'static str> {
    if p.pid <= 1 {
        return Some("the init process");
    }
    let comm = p.comm.to_ascii_lowercase();
    let exe = p.exe.to_ascii_lowercase();
    let base = exe.rsplit('/').next().unwrap_or("");
    const NAMES: &[&str] = &[
        "systemd", "systemd-logind", "dbus-daemon", "dbus-broker", "polkitd", "kwin_wayland", "kwin_x11",
        "plasmashell", "gnome-shell", "mutter", "NetworkManager", "pipewire", "wireplumber", "pulseaudio",
        "Xorg", "Xwayland", "sshd", "sddm", "gdm", "gdm3", "kwalletd5", "kwalletd6", "kded5", "kded6",
        "jarvis_v2", "jarvis-securityd", "jarvis-sec-broker", "sidekick.mjs",
    ];
    let hit = NAMES.iter().find(|n| {
        let n = n.to_ascii_lowercase();
        comm == n || base == n || exe.ends_with(&format!("/{n}"))
    });
    hit.copied()
}

#[cfg(unix)]
pub fn is_suspicious_port(port: u16) -> bool {
    matches!(port, 4444 | 1337 | 31337 | 6667 | 6697 | 9001 | 9050)
}

#[cfg(unix)]
pub fn risky_listen_port(port: u16) -> Option<&'static str> {
    Some(match port {
        21 => "FTP (cleartext)",
        23 => "Telnet (cleartext)",
        445 => "SMB file sharing",
        2375 => "Docker API (unencrypted)",
        3306 => "MySQL",
        5432 => "PostgreSQL",
        5900 => "VNC",
        6000 => "X11",
        6379 => "Redis",
        27017 => "MongoDB",
        _ => return None,
    })
}

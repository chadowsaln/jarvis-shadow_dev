//! The daemon's runtime: collectors on one thread, the rule engine on another, a bounded queue between them, and the
//! request handlers the IPC layer calls. It holds no approval state it cannot prove, and it never touches the AI.

#[cfg(unix)]
use crate::actions;
#[cfg(unix)]
use crate::approvals;
#[cfg(unix)]
use crate::rules::{incident_for, RuleEngine};
#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use crate::sensors::{self, Snapshot};
#[cfg(unix)]
use crate::store::{R, Store};
#[cfg(unix)]
use crate::{PROTOCOL_VERSION, VERSION};
#[cfg(unix)]
use std::collections::{BTreeSet, HashMap, HashSet};
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
#[cfg(unix)]
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, Sender, SyncSender};
#[cfg(unix)]
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::time::Duration;

const QUEUE: usize = 1024;
const ADAPTER_EVERY_MS: i64 = 60_000;
const PRUNE_EVERY_MS: i64 = 300_000;
const MAX_INGEST: usize = 100;

pub struct Guardian {
    pub store: Arc<Store>,
    pub data_dir: PathBuf,
    pub socket: PathBuf,
    pub exe: PathBuf,
    pub started_at: i64,
    dropped: AtomicU64,
    last_scan: AtomicI64,
    bus: SyncSender<Event>,
    scan_tx: Mutex<Option<Sender<()>>>,
    sensors: Mutex<Vec<SensorHealth>>,
    sensor_last: Mutex<HashMap<String, i64>>,
    snapshot: Mutex<Snapshot>,
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// Default data dir: `$XDG_DATA_HOME/ai.jarvis.v2/security` (the same app id as the bundle).
pub fn default_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("ROAMIES_SECURITY_DIR") {
        return PathBuf::from(dir);
    }
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local/share"))
        .join("ai.jarvis.v2/security")
}

/// Default socket: the session runtime dir (0700, per-user). Falls back to a 0600 socket in /tmp keyed by uid.
pub fn default_socket_path() -> PathBuf {
    if let Some(sock) = std::env::var_os("ROAMIES_SECURITY_SOCKET") {
        return PathBuf::from(sock);
    }
    match std::env::var_os("XDG_RUNTIME_DIR") {
        Some(dir) => PathBuf::from(dir).join("ai.jarvis.v2/security/guardian.sock"),
        None => PathBuf::from(format!("/tmp/jarvis-securityd-{}.sock", actions::own_uid())),
    }
}

/// The installed root broker first (a socket systemd accepts), then a broker binary we can start ourselves:
/// `ROAMIES_SEC_BROKER`, one shipped next to the daemon, or the libexec copy from `install-broker`.
fn broker_endpoint(exe: &Path) -> Option<approvals::BrokerEndpoint> {
    use approvals::BrokerEndpoint;
    if let Some(p) = std::env::var_os("ROAMIES_SEC_BROKER") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(BrokerEndpoint::Exec(p));
        }
    }
    if let Some(p) = std::env::var_os("ROAMIES_SEC_BROKER_SOCKET") {
        let p = PathBuf::from(p);
        if p.exists() {
            return Some(BrokerEndpoint::Socket(p));
        }
    }
    let installed = crate::service::broker_socket_path();
    if installed.exists() {
        return Some(BrokerEndpoint::Socket(installed));
    }
    let next_to_exe = exe.parent()?.join("jarvis-sec-broker");
    if next_to_exe.is_file() {
        return Some(BrokerEndpoint::Exec(next_to_exe));
    }
    let libexec = PathBuf::from(crate::service::BROKER_LIBEXEC);
    libexec.is_file().then(|| BrokerEndpoint::Exec(libexec))
}

impl Guardian {
    pub fn open(data_dir: &Path, socket: &Path) -> R<Arc<Guardian>> {
        let store = Arc::new(Store::open(&data_dir.join("guardian.sqlite"))?);
        if store.policy_get("mode")?.is_none() {
            store.policy_set("mode", approvals::POLICY_OBSERVE)?;
        }
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("jarvis-securityd"));
        let (bus, bus_rx) = sync_channel::<Event>(QUEUE);
        let (scan_tx, scan_rx) = std::sync::mpsc::channel::<()>();
        let g = Arc::new(Guardian {
            store: store.clone(),
            data_dir: data_dir.to_path_buf(),
            socket: socket.to_path_buf(),
            exe,
            started_at: now_ms(),
            dropped: AtomicU64::new(0),
            last_scan: AtomicI64::new(0),
            bus,
            scan_tx: Mutex::new(Some(scan_tx)),
            sensors: Mutex::new(Vec::new()),
            sensor_last: Mutex::new(HashMap::new()),
            snapshot: Mutex::new(Snapshot::default()),
        });
        store.audit("daemon", "daemon.start", data_dir.to_string_lossy().as_ref(), "ok", &format!("v{VERSION}"))?;
        std::thread::Builder::new().name("guardian-rules".into()).spawn({
            let g = g.clone();
            move || engine_loop(g, bus_rx)
        }).map_err(|e| e.to_string())?;
        std::thread::Builder::new().name("guardian-sensors".into()).spawn({
            let g = g.clone();
            move || collector_loop(g, scan_rx)
        }).map_err(|e| e.to_string())?;
        Ok(g)
    }

    pub fn queue_depth(&self) -> usize {
        // A bounded SyncSender does not expose its fill; the capacity is what matters to the reader, the drop count
        // is what tells the truth about loss.
        QUEUE
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    pub fn status(&self) -> serde_json::Value {
        let now = now_ms();
        let counts = self.store.counts(now).unwrap_or_default();
        let sensors = self.sensor_list();
        serde_json::json!({
            "kind": "jarvis-securityd",
            "version": VERSION,
            "protocol": PROTOCOL_VERSION,
            "state": "live",
            "uid": actions::own_uid(),
            "socket": self.socket.to_string_lossy(),
            "db": self.data_dir.join("guardian.sqlite").to_string_lossy(),
            "dbBytes": self.store.db_bytes(),
            "startedAt": self.started_at,
            "uptimeMs": now.saturating_sub(self.started_at),
            "rssKb": sensors::rss_kb(),
            "queue": { "capacity": self.queue_depth(), "dropped": self.dropped() },
            "lastScanAt": self.last_scan.load(Ordering::Relaxed),
            "counts": counts,
            "policy": { "mode": approvals::policy_mode(&self.store) },
            "sensors": sensors,
            "actions": ACTIONS.iter().map(|(id, label, confirm, privileged)| serde_json::json!({
                "id": id, "label": label, "confirm": confirm, "privileged": privileged
            })).collect::<Vec<_>>(),
            "plannedActions": PLANNED_ACTIONS.iter().map(|(id, why)| serde_json::json!({ "id": id, "why": why })).collect::<Vec<_>>(),
            "fim": sensors::fim_watched_summary(&home()),
        })
    }

    fn sensor_list(&self) -> Vec<SensorHealth> {
        let last = self.sensor_last.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut list: Vec<SensorHealth> = self.store.sensors().unwrap_or_default();
        for s in list.iter_mut() {
            if let Some(ts) = last.get(&s.id) {
                s.last_event_ts = s.last_event_ts.max(*ts);
            }
        }
        list
    }

    fn enqueue(&self, ev: Event) {
        if self.bus.try_send(ev).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn note_sensor(&self, id: &str, ts: i64) {
        let mut last = self.sensor_last.lock().unwrap_or_else(|e| e.into_inner());
        let slot = last.entry(id.to_string()).or_insert(0);
        if ts > *slot {
            *slot = ts;
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        self.snapshot.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn scan_now(&self) -> R<serde_json::Value> {
        let tx = self.scan_tx.lock().unwrap_or_else(|e| e.into_inner());
        match tx.as_ref() {
            Some(tx) => tx.send(()).map_err(|e| e.to_string())?,
            None => return Err("daemon is shutting down".into()),
        }
        Ok(serde_json::json!({ "queued": true }))
    }

    pub fn events(&self, limit: usize, min: Option<&str>) -> Vec<Event> {
        let min = min.map(Severity::parse);
        self.store.recent_events(limit.clamp(1, 500), min).unwrap_or_default()
    }

    pub fn incidents(&self, limit: usize, status: Option<&str>) -> Vec<Incident> {
        self.store.incidents(limit.clamp(1, 200), status).unwrap_or_default()
    }

    pub fn incident_detail(&self, id: &str) -> R<serde_json::Value> {
        let inc = self.store.incident(id)?.ok_or("unknown incident")?;
        let evidence = self.store.events_by_ids(&inc.evidence_ids)?;
        Ok(serde_json::json!({
            "incident": inc,
            "evidence": evidence,
            "availableActions": ACTIONS.iter().map(|(id, label, confirm, privileged)| serde_json::json!({
                "id": id, "label": label, "confirm": confirm, "privileged": privileged
            })).collect::<Vec<_>>(),
        }))
    }

    pub fn set_incident_status(&self, id: &str, status: &str) -> R<serde_json::Value> {
        if !matches!(status, "open" | "acknowledged" | "dismissed") {
            return Err("status must be open, acknowledged or dismissed".into());
        }
        if !self.store.set_incident_status(id, status)? {
            return Err("unknown incident".into());
        }
        self.store.audit("user", "incident.status", id, status, "")?;
        Ok(serde_json::json!({ "ok": true }))
    }

    /// Store an AI reading, after the daemon's own schema check (the sidecar checked it too; neither trusts the other).
    pub fn save_analysis(&self, id: &str, mut analysis: Analysis) -> R<serde_json::Value> {
        if self.store.incident(id)?.is_none() {
            return Err("unknown incident".into());
        }
        analysis.summary = clip(&analysis.summary, 2000);
        analysis.uncertainties = analysis.uncertainties.into_iter().take(10).map(|u| clip(&u, 300)).collect();
        if !(0.0..=1.0).contains(&analysis.confidence) {
            return Err("confidence must be between 0 and 1".into());
        }
        let known: Vec<String> = self.store.incident(id)?.map(|i| i.evidence_ids).unwrap_or_default();
        analysis.evidence_ids.retain(|e| known.contains(e));
        analysis.evidence_ids.truncate(60);
        analysis.recommended_actions.retain(|a| action_meta(&a.action_id).is_some());
        analysis.recommended_actions.truncate(4);
        analysis.ts = now_ms();
        if !self.store.save_analysis(id, &analysis)? {
            return Err("unknown incident".into());
        }
        self.store.audit("analyst", "incident.analysis", id, "ok", analysis.model.as_str())?;
        Ok(serde_json::json!({ "saved": true, "actions": analysis.recommended_actions.len() }))
    }

    pub fn approvals(&self) -> Vec<Approval> {
        self.store.pending_approvals(now_ms()).unwrap_or_default()
    }

    pub fn request_action(&self, action_id: &str, target: ActionTarget, reason: &str) -> R<Approval> {
        let a = approvals::request(&self.store, action_id, &target, reason, now_ms())?;
        self.scan_now().ok();
        Ok(a)
    }

    pub fn approve(&self, id: &str) -> R<serde_json::Value> {
        let approval = self.store.approval(id)?.ok_or("unknown approval")?;
        let Some((_, _, privileged)) = action_meta(&approval.action_id) else {
            return Err("action is not in the allowlist".into());
        };
        if !privileged {
            let record = approvals::execute_approved(&self.store, &self.data_dir, id, now_ms())?;
            return Ok(serde_json::json!({ "record": record, "mode": "direct" }));
        }
        if actions::is_root() {
            let record = approvals::execute_privileged_local(&self.store, &self.data_dir, id, now_ms())?;
            return Ok(serde_json::json!({ "record": record, "mode": "direct-root" }));
        }
        let broker = broker_endpoint(&self.exe).ok_or_else(|| {
            "this action needs root and no privileged broker is installed (run `sudo jarvis-securityd install-broker`)".to_string()
        })?;
        let reply = approvals::run_via_broker(&broker, &self.socket, &approval.id, &approval.action_id, &approval.target, &self.data_dir)?;
        let record = approvals::record_broker_result(&self.store, &approval, reply);
        Ok(serde_json::json!({ "record": record, "mode": "broker" }))
    }

    pub fn deny(&self, id: &str) -> R<Approval> {
        approvals::deny(&self.store, id, now_ms())
    }

    pub fn rollback(&self, record_id: &str) -> R<String> {
        approvals::rollback(&self.store, &self.data_dir, record_id)
    }

    pub fn set_policy(&self, mode: &str) -> R<serde_json::Value> {
        let mode = approvals::set_policy(&self.store, mode, "user")?;
        Ok(serde_json::json!({ "mode": mode }))
    }

    pub fn audit(&self, limit: usize) -> Vec<AuditEntry> {
        self.store.audit_tail(limit.clamp(1, 500)).unwrap_or_default()
    }

    pub fn actions(&self, limit: usize) -> Vec<ActionRecord> {
        self.store.actions(limit.clamp(1, 200)).unwrap_or_default()
    }

    /// Consume an approval for the broker. Only the owner (or root) may call this; the IPC layer enforces that.
    pub fn consume_for_broker(&self, id: &str, nonce: &str) -> R<Approval> {
        approvals::consume_for_broker(&self.store, id, nonce, now_ms())
    }

    /// Adapters push canonical events here (OpenSnitch/Falco adapters when they exist). Strictly typed and capped.
    pub fn ingest(&self, events: Vec<Event>) -> R<serde_json::Value> {
        if events.len() > MAX_INGEST {
            return Err(format!("at most {MAX_INGEST} events per call"));
        }
        const SOURCES: &[&str] = &["opensnitch", "falco", "crowdsec", "wazuh", "adapter"];
        let mut accepted = 0;
        let now = now_ms();
        for mut ev in events {
            if !SOURCES.contains(&ev.source.as_str()) {
                return Err(format!("source {} is not an adapter", clip(&ev.source, 40)));
            }
            if ev.timestamp <= 0 || ev.timestamp > now + 60_000 {
                ev.timestamp = now;
            }
            let size = serde_json::to_string(&ev.evidence).map(|s| s.len()).unwrap_or(0);
            if size > 4096 {
                ev.evidence = serde_json::json!({ "clipped": true, "bytes": size });
            }
            self.note_sensor(&ev.source, ev.timestamp);
            let _ = self.store.upsert_sensor(
                &SensorHealth {
                    id: ev.source.clone(),
                    label: ev.source.clone(),
                    state: "live".into(),
                    last_event_ts: ev.timestamp,
                    dropped: 0,
                    detail: "pushed by an adapter".into(),
                },
                now,
            );
            self.enqueue(ev);
            accepted += 1;
        }
        Ok(serde_json::json!({ "accepted": accepted }))
    }

    pub fn install_service(&self) -> R<String> {
        service::install(&self.exe, &self.data_dir)
    }

    pub fn uninstall_service(&self) -> R<String> {
        service::uninstall(&self.data_dir)
    }
}

#[cfg(unix)]
use crate::service;

fn engine_loop(g: Arc<Guardian>, rx: Receiver<Event>) {
    let mut engine = RuleEngine::default();
    let mut last_prune = 0i64;
    while let Ok(ev) = rx.recv() {
        let now = now_ms();
        let _ = g.store.insert_event(&ev);
        g.note_sensor(&ev.source, ev.timestamp);
        for finding in engine.evaluate(&ev, now) {
            let existing = g.store.open_incident(finding.rule_id, &finding.correlation_key).ok().flatten();
            let (incident, new) = incident_for(&finding, existing);
            let _ = g.store.save_incident(&incident, new);
        }
        if now - last_prune > PRUNE_EVERY_MS {
            last_prune = now;
            let _ = g.store.prune(now);
            approvals::expire(&g.store, now);
        }
    }
}

fn collector_loop(g: Arc<Guardian>, rx: Receiver<()>) {
    let interval = std::env::var("ROAMIES_SECURITY_INTERVAL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_millis(15_000));
    let mut state = CollectorState::default();
    loop {
        // The first scan happens immediately: opening the daemon is not a reason to wait a whole interval.
        state.scan_once(&g);
        match rx.recv_timeout(interval) {
            Ok(()) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

#[derive(Default)]
struct CollectorState {
    baseline: Option<BTreeSet<String>>,
    seen_proc: HashSet<(u32, u64)>,
    last_adapters: i64,
}

impl CollectorState {
    fn scan_once(&mut self, g: &Arc<Guardian>) {
        let now = now_ms();
        let snap = sensors::scan_sockets();
        g.last_scan.store(now, Ordering::Relaxed);
        *g.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = snap.clone();

        let socket_events = sensors::socket_events(&snap, &mut self.baseline);
        let socket_count = socket_events.len();
        for ev in socket_events {
            g.note_sensor("socket", ev.timestamp);
            g.enqueue(ev);
        }
        let proc_events = sensors::process_events(&mut self.seen_proc);
        let proc_count = proc_events.len();
        for ev in proc_events {
            g.note_sensor("proc", ev.timestamp);
            g.enqueue(ev);
        }
        let fim_events = sensors::fim_events(&g.store, &home());
        let fim_count = fim_events.len();
        for ev in fim_events {
            g.note_sensor("fim", ev.timestamp);
            g.enqueue(ev);
        }
        let (journal, journal_count) = sensors::journal_events(&g.store);
        for ev in journal {
            g.note_sensor("journal", ev.timestamp);
            g.enqueue(ev);
        }

        for (id, label, detail, count) in [
            ("socket", "Sockets & listeners", format!("{} listeners, {} established", snap.listeners.len(), snap.connections.len()), socket_count),
            ("proc", "Process starts", format!("{} processes seen", snap.processes), proc_count),
            ("fim", "File integrity", "critical paths watched by hash".to_string(), fim_count),
            ("journal", "Auth journal", "systemd-journald, auth and privilege lines".to_string(), journal_count as usize),
        ] {
            let _ = count;
            let last = g.sensor_last.lock().unwrap_or_else(|e| e.into_inner()).get(id).copied().unwrap_or(0);
            let health = SensorHealth {
                id: id.into(),
                label: label.into(),
                state: "live".into(),
                last_event_ts: last,
                dropped: g.dropped(),
                detail,
            };
            let _ = g.store.upsert_sensor(&health, now);
            let mut list = g.sensors.lock().unwrap_or_else(|e| e.into_inner());
            list.retain(|s| s.id != id);
            list.push(health);
        }

        if now - self.last_adapters > ADAPTER_EVERY_MS {
            self.last_adapters = now;
            for health in sensors::adapter_health(&g.store) {
                let _ = g.store.upsert_sensor(&health, now);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_observes_and_reports_without_any_sensor_installed() {
        let dir = tempfile::tempdir().unwrap();
        let g = Guardian::open(dir.path(), &dir.path().join("guardian.sock")).unwrap();
        let status = g.status();
        assert_eq!(status["state"], "live");
        assert_eq!(status["policy"]["mode"], "observe");
        assert_eq!(status["protocol"], PROTOCOL_VERSION);
    }

    #[test]
    fn every_native_sensor_reports_live_and_the_rest_does_not_claim_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let g = Guardian::open(dir.path(), &dir.path().join("guardian.sock")).unwrap();
        let mut rows = Vec::new();
        for _ in 0..200 {
            rows = g.store.sensors().unwrap();
            if rows.len() >= 4 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        for id in ["socket", "proc", "fim", "journal"] {
            let row = rows.iter().find(|r| r.id == id).unwrap_or_else(|| panic!("{id} never announced itself: {rows:?}"));
            assert_eq!(row.state, "live", "{id}: {row:?}");
        }
        // Everything else must be honest: no installed adapter, no claimed protection.
        for id in ["opensnitch", "falco", "wazuh", "crowdsec"] {
            if let Some(row) = rows.iter().find(|r| r.id == id) {
                assert!(row.state != "live" || !row.detail.is_empty());
            }
        }
    }

    #[test]
    fn ingest_rejects_unknown_sources_and_accepts_adapters() {
        let dir = tempfile::tempdir().unwrap();
        let g = Guardian::open(dir.path(), &dir.path().join("s.sock")).unwrap();
        let mut ev = Event::new("made-up", "file.modified", Severity::High);
        assert!(g.ingest(vec![ev.clone()]).is_err());
        ev.source = "opensnitch".into();
        assert_eq!(g.ingest(vec![ev]).unwrap()["accepted"], 1);
    }

    #[test]
    fn analysis_from_the_analyst_is_checked_again_and_trimmed() {
        let dir = tempfile::tempdir().unwrap();
        let g = Guardian::open(dir.path(), &dir.path().join("s.sock")).unwrap();
        let (incident, _) = incident_for(
            &crate::rules::Finding {
                rule_id: "fim.key",
                title: "t".into(),
                summary: "s".into(),
                severity: Severity::High,
                confidence: 90,
                correlation_key: "fim:/x".into(),
                event: Event::new("fim", "file.modified", Severity::High),
            },
            None,
        );
        g.store.save_incident(&incident, true).unwrap();
        let mut analysis = Analysis {
            summary: "ok".into(),
            severity: Severity::High,
            confidence: 0.7,
            evidence_ids: vec!["not-an-evidence-id".into()],
            uncertainties: vec!["maybe".into()],
            recommended_actions: vec![
                RecommendedAction { action_id: "terminate_process".into(), target: None, why: "".into() },
                RecommendedAction { action_id: "rm -rf /".into(), target: None, why: "".into() },
            ],
            model: "test".into(),
            ts: 0,
        };
        g.save_analysis(&incident.id, analysis.clone()).unwrap();
        let saved = g.store.incident(&incident.id).unwrap().unwrap().analysis.unwrap();
        assert!(saved.evidence_ids.is_empty(), "evidence ids not in the incident were dropped");
        assert_eq!(saved.recommended_actions.len(), 1);
        assert_eq!(saved.recommended_actions[0].action_id, "terminate_process");
        analysis.confidence = 3.0;
        assert!(g.save_analysis(&incident.id, analysis).is_err());
    }
}

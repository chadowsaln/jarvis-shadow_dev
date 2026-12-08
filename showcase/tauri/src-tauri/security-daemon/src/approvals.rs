//! The Approval Manager. Every containment action passes through here, and nothing leaves here without a valid,
//! unexpired, single-use approval whose target still matches when it is consumed.
//!
//! The proof is a 32-byte nonce that only lives in this process's memory (never in the database, never on the wire to
//! the UI). The database stores its SHA-256. A daemon restart therefore invalidates every pending approval instead of
//! resurrecting it: fail closed.

#[cfg(unix)]
use crate::actions::{self, Outcome};
#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use crate::store::{R, Store};
#[cfg(unix)]
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::collections::HashMap;
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::Mutex;

pub const APPROVAL_TTL_MS: i64 = 120_000;
pub const POLICY_OBSERVE: &str = "observe";
pub const POLICY_ACTIVE: &str = "active";

static NONCES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn with_nonces<T>(f: impl FnOnce(&mut HashMap<String, String>) -> T) -> T {
    let mut guard = NONCES.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    f(map)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn random_nonce() -> Result<String, String> {
    let mut buf = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| format!("random: {e}"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

pub fn policy_mode(store: &Store) -> String {
    store.policy_get("mode").ok().flatten().unwrap_or_else(|| POLICY_OBSERVE.to_string())
}

pub fn set_policy(store: &Store, mode: &str, actor: &str) -> R<String> {
    let mode = match mode {
        POLICY_ACTIVE => POLICY_ACTIVE,
        POLICY_OBSERVE => POLICY_OBSERVE,
        other => return Err(format!("unknown policy mode {other}")),
    };
    store.policy_set("mode", mode)?;
    store.audit(actor, "policy.set", "containment mode", mode, "")?;
    Ok(mode.to_string())
}

fn impact_for(action_id: &str, target: &ActionTarget) -> String {
    let what = target.summary();
    match action_id {
        "suspend_process" => format!("Freezes {what}. It stops responding until resumed; its work is kept."),
        "resume_process" => format!("Lets {what} run again."),
        "terminate_process" => format!("Ends {what}. Unsaved work is lost and this cannot be undone."),
        "quarantine_file" => format!("Moves {what} into JARVIS's quarantine folder (0600). Restorable from Audit History."),
        "restore_file" => format!("Puts {what} back where it came from."),
        "scan_file" => format!("Reads {what} to hash it and report its permissions. Changes nothing."),
        "block_connection" => format!("Drops traffic to {what} with a temporary nftables rule. Removable in one click."),
        _ => format!("Acts on {what}."),
    }
}

/// Create a pending approval. Returns the card the UI shows; the nonce stays here.
pub fn request(store: &Store, action_id: &str, target: &ActionTarget, reason: &str, now: i64) -> Result<Approval, String> {
    if policy_mode(store) != POLICY_ACTIVE {
        return Err("observe mode: JARVIS watches and reports, it does not contain. Switch the policy to active in the Security Center first.".into());
    }
    let Some((_, confirm_required, _)) = action_meta(action_id) else {
        return Err(format!("action {action_id} is not in the allowlist"));
    };
    actions::verify_target(target)?; // a doomed target never becomes a card
    let nonce = random_nonce()?;
    let id = new_id("apr");
    let approval = Approval {
        id: id.clone(),
        action_id: action_id.to_string(),
        target: target.clone(),
        impact: impact_for(action_id, target),
        created_ts: now,
        expires_ts: now + APPROVAL_TTL_MS,
        status: "pending".into(),
        reason: clip(reason, MAX_TEXT),
        confirm_required,
    };
    store.insert_approval(&approval, &sha256_hex(nonce.as_bytes()))?;
    with_nonces(|m| m.insert(id.clone(), nonce));
    store.audit("user", "approval.requested", &format!("{action_id} {}", target.summary()), "pending", &approval.reason)?;
    Ok(approval)
}

/// The user answered no. The proof is dropped and the approval can never be consumed.
pub fn deny(store: &Store, id: &str, now: i64) -> Result<Approval, String> {
    let approval = store.approval(id)?.ok_or("unknown approval")?;
    if approval.expires_ts <= now {
        store.expire_approvals(now)?;
        return Err("approval already expired".into());
    }
    if !store.decide_approval(id, "denied", now)? {
        return Err(format!("approval is {}", approval.status));
    }
    with_nonces(|m| m.remove(id));
    store.audit("user", "approval.denied", &format!("{} {}", approval.action_id, approval.target.summary()), "denied", "")?;
    Ok(approval)
}

fn record(store: &Store, approval: &Approval, outcome: Result<Outcome, String>) -> ActionRecord {
    let now = now_ms();
    let record = match outcome {
        Ok(o) => ActionRecord {
            id: new_id("act"),
            ts: now,
            approval_id: approval.id.clone(),
            action_id: approval.action_id.clone(),
            target: approval.target.clone(),
            result: o.result,
            detail: o.detail,
            rollback: o.rollback,
            rolled_back_ts: None,
        },
        Err(e) => ActionRecord {
            id: new_id("act"),
            ts: now,
            approval_id: approval.id.clone(),
            action_id: approval.action_id.clone(),
            target: approval.target.clone(),
            result: "failed".into(),
            detail: clip(&e, MAX_TEXT),
            rollback: None,
            rolled_back_ts: None,
        },
    };
    let _ = store.insert_action(&record);
    let _ = store.audit(
        "user",
        &format!("action.{}", record.action_id),
        &record.target.summary(),
        &record.result,
        &record.detail,
    );
    record
}

/// Consume an approval for an unprivileged action and run it. Caller must have checked policy and identity.
pub fn execute_approved(store: &Store, data_dir: &Path, id: &str, now: i64) -> Result<ActionRecord, String> {
    let approval = store.approval(id)?.ok_or("unknown approval")?;
    if approval.status != "pending" {
        return Err(format!("approval is already {}", approval.status));
    }
    if approval.expires_ts <= now {
        store.expire_approvals(now)?;
        return Err("approval expired".into());
    }
    if policy_mode(store) != POLICY_ACTIVE {
        return Err("policy is back in observe mode; nothing was run".into());
    }
    let Some((_, _, privileged)) = action_meta(&approval.action_id) else {
        return Err("action is not in the allowlist".into());
    };
    if privileged {
        return Err("this action needs the privileged broker".into());
    }
    let nonce = with_nonces(|m| m.remove(id)).ok_or("approval proof is no longer held (daemon restarted?)")?;
    // Consume first: a failed re-verification burns the approval instead of leaving it armed.
    let consumed = store.consume_approval(id, &sha256_hex(nonce.as_bytes()), now)?;
    let outcome = actions::verify_target(&consumed.target).and_then(|_| actions::execute(&consumed.action_id, &consumed.target, data_dir));
    let record = record(store, &consumed, outcome);
    store
        .finish_approval(id, if record.result == "executed" { "executed" } else { "failed" }, &serde_json::json!({ "record": record.id, "detail": record.detail }))
        .ok();
    Ok(record)
}

/// The same path when the daemon itself runs as root (a system unit): still single-use, still re-verified, still
/// recorded. `block_connection` re-checks `euid` inside the action, so this cannot silently run unprivileged.
pub fn execute_privileged_local(store: &Store, data_dir: &Path, id: &str, now: i64) -> Result<ActionRecord, String> {
    let approval = store.approval(id)?.ok_or("unknown approval")?;
    if approval.status != "pending" {
        return Err(format!("approval is already {}", approval.status));
    }
    if approval.expires_ts <= now {
        store.expire_approvals(now)?;
        return Err("approval expired".into());
    }
    if policy_mode(store) != POLICY_ACTIVE {
        return Err("policy is back in observe mode; nothing was run".into());
    }
    let nonce = with_nonces(|m| m.remove(id)).ok_or("approval proof is no longer held (daemon restarted?)")?;
    let consumed = store.consume_approval(id, &sha256_hex(nonce.as_bytes()), now)?;
    let outcome = actions::verify_target(&consumed.target).and_then(|_| actions::execute(&consumed.action_id, &consumed.target, data_dir));
    let record = record(store, &consumed, outcome);
    store
        .finish_approval(id, if record.result == "executed" { "executed" } else { "failed" }, &serde_json::json!({ "record": record.id }))
        .ok();
    Ok(record)
}

/// Turn the broker's one-line reply into the same action record every other path writes.
pub fn record_broker_result(store: &Store, approval: &Approval, reply: serde_json::Value) -> ActionRecord {
    let ok = reply.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let outcome: Result<Outcome, String> = if ok {
        Ok(Outcome {
            result: reply.get("result").and_then(|v| v.as_str()).unwrap_or("executed").to_string(),
            detail: reply.get("detail").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            rollback: reply.get("rollback").cloned().and_then(|v| serde_json::from_value(v).ok()),
        })
    } else {
        Err(reply.get("error").and_then(|v| v.as_str()).unwrap_or("broker failed").to_string())
    };
    let record = record(store, approval, outcome);
    store
        .finish_approval(
            &approval.id,
            if record.result == "executed" { "executed" } else { "failed" },
            &serde_json::json!({ "record": record.id, "via": "broker" }),
        )
        .ok();
    record
}

/// Consume an approval on behalf of the privileged broker, whose proof came from the daemon over stdin.
/// The broker re-verifies the target itself before acting, so this is the second check, not the only one.
pub fn consume_for_broker(store: &Store, id: &str, nonce: &str, now: i64) -> Result<Approval, String> {
    if policy_mode(store) != POLICY_ACTIVE {
        return Err("policy is not active".into());
    }
    let approval = store.approval(id)?.ok_or("unknown approval")?;
    let Some((_, _, privileged)) = action_meta(&approval.action_id) else {
        return Err("action is not in the allowlist".into());
    };
    if !privileged {
        return Err("that approval is for an unprivileged action".into());
    }
    let expected = with_nonces(|m| m.remove(id)).ok_or("approval proof is no longer held (daemon restarted?)")?;
    if expected != nonce {
        store.audit("broker", "approval.rejected", id, "denied", "proof mismatch")?;
        return Err("approval proof mismatch".into());
    }
    let consumed = store.consume_approval(id, &sha256_hex(nonce.as_bytes()), now)?;
    actions::verify_target(&consumed.target)?;
    store.audit("broker", "approval.consumed", &format!("{} {}", consumed.action_id, consumed.target.summary()), "ok", "")?;
    Ok(consumed)
}

/// Where the privileged half lives: a broker binary we can start ourselves, or the installed root socket that
/// systemd accepts (one process per connection). Either way the envelope goes over a pipe or socket, never argv.
#[derive(Clone, Debug)]
pub enum BrokerEndpoint {
    Exec(PathBuf),
    Socket(PathBuf),
}

impl BrokerEndpoint {
    pub fn describe(&self) -> String {
        match self {
            BrokerEndpoint::Exec(p) => format!("{} (process)", p.display()),
            BrokerEndpoint::Socket(p) => format!("{} (root socket)", p.display()),
        }
    }
}

/// Hand one privileged action to the broker. The nonce goes over stdin (or the socket), never argv.
pub fn run_via_broker(
    broker: &BrokerEndpoint,
    socket: &Path,
    approval_id: &str,
    action_id: &str,
    target: &ActionTarget,
    data_dir: &Path,
) -> Result<serde_json::Value, String> {
    use std::io::Write;
    let Some(nonce) = with_nonces(|m| m.get(approval_id).cloned()) else {
        return Err("approval proof is no longer held".into());
    };
    let payload = serde_json::json!({
        "approval_id": approval_id,
        "nonce": nonce,
        "action_id": action_id,
        "target": target,
        "socket": socket.to_string_lossy(),
        "data_dir": data_dir.to_string_lossy(),
    })
    .to_string();
    match broker {
        BrokerEndpoint::Exec(bin) => {
            use std::process::{Command, Stdio};
            let mut child = Command::new(bin)
                .arg("--from-daemon")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("broker: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(payload.as_bytes()).map_err(|e| e.to_string())?;
            }
            let out = child.wait_with_output().map_err(|e| e.to_string())?;
            let text = String::from_utf8_lossy(&out.stdout);
            parse_broker_reply(text.trim())
        }
        BrokerEndpoint::Socket(path) => {
            use std::io::Read;
            use std::net::Shutdown;
            use std::os::unix::net::UnixStream;
            use std::time::Duration;
            let mut conn = UnixStream::connect(path).map_err(|e| format!("broker socket {}: {e}", path.display()))?;
            conn.set_read_timeout(Some(Duration::from_secs(30))).map_err(|e| e.to_string())?;
            conn.set_write_timeout(Some(Duration::from_secs(10))).map_err(|e| e.to_string())?;
            conn.write_all(payload.as_bytes()).map_err(|e| format!("broker socket: {e}"))?;
            // Half-close so the one-shot process reads to EOF instead of waiting for more input.
            let _ = conn.shutdown(Shutdown::Write);
            let mut out = String::new();
            conn.read_to_string(&mut out).map_err(|e| format!("broker reply: {e}"))?;
            parse_broker_reply(out.trim())
        }
    }
}

fn parse_broker_reply(text: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str(text).map_err(|e| format!("broker reply: {e}"))
}

pub fn rollback(store: &Store, data_dir: &Path, record_id: &str) -> Result<String, String> {
    let record = store.action(record_id)?.ok_or("unknown action record")?;
    if record.rolled_back_ts.is_some() {
        return Err("already rolled back".into());
    }
    let rb = record.rollback.clone().ok_or("this action has nothing to roll back")?;
    let detail = actions::rollback(&rb, data_dir)?;
    store.mark_rolled_back(record_id, now_ms())?;
    store.audit("user", "action.rollback", &record.target.summary(), "executed", &detail)?;
    Ok(detail)
}

pub fn expire(store: &Store, now: i64) {
    let _ = store.expire_approvals(now);
    let pending = store.pending_approvals(now).unwrap_or_default();
    let live: Vec<String> = pending.into_iter().map(|a| a.id).collect();
    with_nonces(|m| m.retain(|id, _| live.contains(id)));
}

pub fn data_dir_from(socket: &Path) -> PathBuf {
    socket.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sensors;
    use crate::store::Store;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("g.sqlite")).unwrap();
        set_policy(&store, POLICY_ACTIVE, "test").unwrap();
        (dir, store)
    }

    fn spawn_sleeper() -> std::process::Child {
        std::process::Command::new("sleep").arg("30").spawn().unwrap()
    }

    /// SIGSTOP/SIGCONT are asynchronous: wait for procfs to agree instead of racing the scheduler.
    fn wait_for_state(pid: u32, stopped: bool) -> String {
        let mut state = String::new();
        for _ in 0..100 {
            state = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            let is_stopped = state.contains(") T ");
            if is_stopped == stopped {
                return state;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        state
    }

    #[test]
    fn observe_mode_refuses_to_create_any_approval() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("g.sqlite")).unwrap();
        set_policy(&store, POLICY_OBSERVE, "test").unwrap();
        let t = ActionTarget { kind: "file".into(), path: Some(dir.path().join("x").to_string_lossy().into_owned()), ..Default::default() };
        assert!(request(&store, "scan_file", &t, "", now_ms()).unwrap_err().contains("observe mode"));
    }

    #[test]
    fn protected_processes_never_become_a_card() {
        let (_d, store) = store();
        assert!(protected_process(&ProcessIdentity { pid: 1, comm: "systemd".into(), exe: "/usr/lib/systemd/systemd".into(), ..Default::default() }).is_some());
        assert!(protected_process(&ProcessIdentity { pid: 900, comm: "kwin_wayland".into(), ..Default::default() }).is_some());
        assert!(protected_process(&ProcessIdentity { pid: 901, comm: "redis-server".into(), ..Default::default() }).is_none());
        // The live check refuses the same identity when this host really runs it as pid 1.
        #[cfg(target_os = "linux")]
        if let Some(p) = sensors::process_identity(1) {
            assert!(request(&store, "suspend_process", &ActionTarget::process(&p), "", now_ms()).is_err());
        }
    }

    #[test]
    fn approval_is_single_use_and_expires() {
        let (d, store) = store();
        let file = d.path().join("note.txt");
        std::fs::write(&file, b"x").unwrap();
        let t = ActionTarget::file(&file.to_string_lossy());
        let a = request(&store, "scan_file", &t, "test", now_ms()).unwrap();
        assert_eq!(store.pending_approvals(now_ms()).unwrap().len(), 1);
        execute_approved(&store, d.path(), &a.id, now_ms()).unwrap();
        assert!(execute_approved(&store, d.path(), &a.id, now_ms()).is_err());
    }

    #[test]
    fn expired_approval_runs_nothing() {
        let (d, store) = store();
        let file = d.path().join("note.txt");
        std::fs::write(&file, b"x").unwrap();
        let a = request(&store, "scan_file", &ActionTarget::file(&file.to_string_lossy()), "", now_ms()).unwrap();
        let later = a.expires_ts + 1;
        assert!(execute_approved(&store, d.path(), &a.id, later).is_err());
        assert!(store.actions(10).unwrap().is_empty());
    }

    #[test]
    fn target_drift_burns_the_approval() {
        let (d, store) = store();
        let mut child = spawn_sleeper();
        let pid = child.id();
        let p = sensors::process_identity(pid).unwrap();
        let t = ActionTarget::process(&p);
        let a = request(&store, "terminate_process", &t, "", now_ms()).unwrap();
        let _ = child.kill();
        let _ = child.wait();
        let record = execute_approved(&store, d.path(), &a.id, now_ms()).unwrap();
        assert_eq!(record.result, "failed", "a target that vanished must not be acted on");
        let rec = store.actions(10).unwrap();
        assert_eq!(rec.len(), 1);
        assert_eq!(rec[0].result, "failed");
        // And it cannot be retried.
        assert!(execute_approved(&store, d.path(), &a.id, now_ms()).is_err());
    }

    #[test]
    fn suspend_then_rollback_resumes() {
        let (d, store) = store();
        let child = spawn_sleeper();
        let pid = child.id();
        let p = sensors::process_identity(pid).unwrap();
        let a = request(&store, "suspend_process", &ActionTarget::process(&p), "", now_ms()).unwrap();
        let rec = execute_approved(&store, d.path(), &a.id, now_ms()).unwrap();
        assert_eq!(rec.result, "executed");
        // A stopped process is still visible in /proc.
        let state = wait_for_state(pid, true);
        assert!(state.contains(") T "), "expected a stopped state, got {state}");
        rollback(&store, d.path(), &rec.id).unwrap();
        let state = wait_for_state(pid, false);
        assert!(!state.contains(") T "), "expected a running process, got {state}");
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
    }

    #[test]
    fn deny_makes_the_proof_unusable() {
        let (d, store) = store();
        let file = d.path().join("n.txt");
        std::fs::write(&file, b"x").unwrap();
        let a = request(&store, "scan_file", &ActionTarget::file(&file.to_string_lossy()), "", now_ms()).unwrap();
        deny(&store, &a.id, now_ms()).unwrap();
        assert!(execute_approved(&store, d.path(), &a.id, now_ms()).is_err());
        assert_eq!(store.audit_tail(10).unwrap().iter().filter(|e| e.action == "approval.denied").count(), 1);
    }

    #[test]
    fn a_used_or_denied_approval_is_refused_by_status_not_just_by_proof() {
        let (d, store) = store();
        let file = d.path().join("n.txt");
        std::fs::write(&file, b"x").unwrap();
        let a = request(&store, "scan_file", &ActionTarget::file(&file.to_string_lossy()), "", now_ms()).unwrap();
        execute_approved(&store, d.path(), &a.id, now_ms()).unwrap();
        // Even if a stale copy of the proof came back, the record itself is finished.
        with_nonces(|m| m.insert(a.id.clone(), "stale-proof".into()));
        let err = execute_approved(&store, d.path(), &a.id, now_ms()).unwrap_err();
        assert!(err.contains("already executed"), "{err}");

        let b = request(&store, "scan_file", &ActionTarget::file(&file.to_string_lossy()), "", now_ms()).unwrap();
        deny(&store, &b.id, now_ms()).unwrap();
        with_nonces(|m| m.insert(b.id.clone(), "stale-proof".into()));
        let err = execute_approved(&store, d.path(), &b.id, now_ms()).unwrap_err();
        assert!(err.contains("already denied"), "{err}");
        assert!(store.actions(10).unwrap().len() == 1, "only the first action ran");
    }

    #[test]
    fn the_root_socket_path_hands_the_envelope_over_and_reads_one_reply() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("broker.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let seen = std::sync::Arc::new(Mutex::new(String::new()));
        let sink = seen.clone();
        let server = std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut buf = String::new();
            conn.read_to_string(&mut buf).unwrap();
            *sink.lock().unwrap() = buf;
            conn.write_all(br#"{"ok":true,"result":"executed","detail":"rule added"}"#).unwrap();
        });
        let id = "apr_socket_test";
        with_nonces(|m| m.insert(id.to_string(), "proof-abc".into()));
        let t = ActionTarget { kind: "connection".into(), remote: Some("203.0.113.9".into()), port: Some(443), ..Default::default() };
        let reply = run_via_broker(&BrokerEndpoint::Socket(path.clone()), &d.path().join("daemon.sock"), id, "block_connection", &t, d.path()).unwrap();
        server.join().unwrap();
        assert_eq!(reply["result"], "executed");
        let envelope: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()).unwrap();
        assert_eq!(envelope["approval_id"], id);
        assert_eq!(envelope["nonce"], "proof-abc");
        assert_eq!(envelope["action_id"], "block_connection");
    }

    #[test]
    fn broker_consumes_only_privileged_proofs() {
        let (d, store) = store();
        let file = d.path().join("n.txt");
        std::fs::write(&file, b"x").unwrap();
        let a = request(&store, "scan_file", &ActionTarget::file(&file.to_string_lossy()), "", now_ms()).unwrap();
        assert!(consume_for_broker(&store, &a.id, "nope", now_ms()).is_err());
        let _ = d;
    }
}

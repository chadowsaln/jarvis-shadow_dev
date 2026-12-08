//! Authenticated local IPC: one Unix socket, mode 0600, inside a 0700 directory, and `SO_PEERCRED` on every accepted
//! connection. Newline-delimited JSON, a protocol version on every message, a 64 KiB frame cap and a per-connection
//! request budget. There is no network listener and no TCP fallback.

#[cfg(unix)]
use crate::daemon::Guardian;
#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use crate::VERSION;
#[cfg(unix)]
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(unix)]
use std::path::Path;
#[cfg(unix)]
use std::sync::Arc;

const MAX_FRAME: u64 = 64 * 1024;

fn peer_uid(stream: &UnixStream) -> std::io::Result<u32> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut _ as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(cred.uid)
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::io::AsRawFd;
        let mut uid: libc::uid_t = 0;
        let mut gid: libc::gid_t = 0;
        let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(uid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = stream;
        Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "no peer credentials on this platform"))
    }
}

/// Bind the socket, refusing to reuse one that something else is still serving.
pub fn bind(socket: &Path) -> Result<UnixListener, String> {
    if let Some(dir) = socket.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("socket dir: {e}"))?;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    if socket.exists() {
        // Only remove a socket nobody answers on; a live daemon keeps its own.
        match UnixStream::connect(socket) {
            Ok(_) => return Err(format!("another guardian is already listening on {}", socket.display())),
            Err(_) => {
                let _ = std::fs::remove_file(socket);
            }
        }
    }
    let listener = UnixListener::bind(socket).map_err(|e| format!("bind {}: {e}", socket.display()))?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600)).map_err(|e| format!("chmod socket: {e}"))?;
    Ok(listener)
}

pub fn serve(guardian: Arc<Guardian>) -> Result<(), String> {
    let listener = bind(&guardian.socket)?;
    let own_uid = crate::actions::own_uid();
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let Ok(uid) = peer_uid(&stream) else { continue };
        if uid != own_uid && uid != 0 {
            continue; // not the owner and not root: no answer at all
        }
        let guardian = guardian.clone();
        let _ = std::thread::Builder::new().name("guardian-ipc".into()).spawn(move || {
            let _ = handle_connection(stream, guardian, uid);
        });
    }
    Ok(())
}

fn handle_connection(stream: UnixStream, guardian: Arc<Guardian>, uid: u32) -> Result<(), String> {
    let read = stream.try_clone().map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(read);
    let mut writer = stream;
    let mut count = 0u32;
    loop {
        let mut buf = Vec::new();
        let n = (&mut reader).take(MAX_FRAME).read_until(b'\n', &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(());
        }
        if buf.last() != Some(&b'\n') {
            let _ = writeln!(writer, "{}", error_response(None, "bad_request", "frame too large"));
            return Ok(());
        }
        count += 1;
        if count > 2000 {
            let _ = writeln!(writer, "{}", error_response(None, "rate_limited", "too many requests"));
            return Ok(());
        }
        let text = String::from_utf8_lossy(&buf);
        let response = match serde_json::from_str::<serde_json::Value>(text.trim()) {
            Ok(v) => dispatch(&guardian, &v, uid),
            Err(_) => error_response(None, "bad_request", "expected one JSON object per line"),
        };
        writeln!(writer, "{response}").map_err(|e| e.to_string())?;
    }
}

fn ok_response(id: Option<&str>, result: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "v": crate::PROTOCOL_VERSION, "id": id, "ok": true, "result": result })
}

fn error_response(id: Option<&str>, code: &str, message: &str) -> serde_json::Value {
    serde_json::json!({ "v": crate::PROTOCOL_VERSION, "id": id, "ok": false, "error": { "code": code, "message": clip(message, 500) } })
}

fn param<'a>(v: &'a serde_json::Value, key: &str) -> Option<&'a serde_json::Value> {
    v.get("params").and_then(|p| p.get(key))
}

fn dispatch(g: &Guardian, req: &serde_json::Value, uid: u32) -> serde_json::Value {
    let id = req.get("id").and_then(|v| v.as_str()).map(|s| clip(s, 64));
    let id_ref = id.as_deref();
    if req.get("v").and_then(|v| v.as_u64()) != Some(crate::PROTOCOL_VERSION as u64) {
        return error_response(id_ref, "protocol", "unsupported protocol version");
    }
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let result: Result<serde_json::Value, (String, String)> = match method {
        "ping" => Ok(serde_json::json!({ "pong": true, "version": VERSION, "uid": crate::actions::own_uid() })),
        "status" => Ok(g.status()),
        "network" => Ok(serde_json::json!({ "snapshot": g.snapshot() })),
        "events" => {
            let limit = param(req, "limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            let min = param(req, "minSeverity").and_then(|v| v.as_str());
            Ok(serde_json::json!({ "events": g.events(limit, min) }))
        }
        "incidents" => {
            let limit = param(req, "limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            let status = param(req, "status").and_then(|v| v.as_str());
            Ok(serde_json::json!({ "incidents": g.incidents(limit, status) }))
        }
        "incident" => {
            let incident_id = param(req, "id").and_then(|v| v.as_str()).unwrap_or("");
            g.incident_detail(incident_id).map_err(|e| ("not_found".into(), e))
        }
        "incident_status" => {
            let incident_id = param(req, "id").and_then(|v| v.as_str()).unwrap_or("");
            let status = param(req, "status").and_then(|v| v.as_str()).unwrap_or("");
            g.set_incident_status(incident_id, status).map_err(|e| ("bad_request".into(), e))
        }
        "save_analysis" => {
            let incident_id = param(req, "incidentId").and_then(|v| v.as_str()).unwrap_or("");
            let Some(analysis) = param(req, "analysis").cloned().and_then(|v| serde_json::from_value::<Analysis>(v).ok()) else {
                return error_response(id_ref, "bad_request", "analysis did not parse");
            };
            g.save_analysis(incident_id, analysis).map_err(|e| ("bad_request".into(), e))
        }
        "approvals" => Ok(serde_json::json!({ "approvals": g.approvals() })),
        "request_action" => {
            let action_id = param(req, "actionId").and_then(|v| v.as_str()).unwrap_or("");
            let Some(target) = param(req, "target").cloned().and_then(|v| serde_json::from_value::<ActionTarget>(v).ok()) else {
                return error_response(id_ref, "bad_request", "target did not parse");
            };
            let reason = param(req, "reason").and_then(|v| v.as_str()).unwrap_or("");
            g.request_action(action_id, target, reason).map(|a| serde_json::json!({ "approval": a })).map_err(|e| {
                let code = if e.contains("observe mode") { "policy" } else { "bad_request" };
                (code.into(), e)
            })
        }
        "approve" => {
            let approval_id = param(req, "id").and_then(|v| v.as_str()).unwrap_or("");
            g.approve(approval_id).map_err(|e| ("bad_request".into(), e))
        }
        "deny" => {
            let approval_id = param(req, "id").and_then(|v| v.as_str()).unwrap_or("");
            g.deny(approval_id).map(|a| serde_json::json!({ "approval": a })).map_err(|e| ("bad_request".into(), e))
        }
        "rollback" => {
            let record_id = param(req, "recordId").and_then(|v| v.as_str()).unwrap_or("");
            g.rollback(record_id).map(|d| serde_json::json!({ "detail": d })).map_err(|e| ("bad_request".into(), e))
        }
        "set_policy" => {
            let mode = param(req, "mode").and_then(|v| v.as_str()).unwrap_or("");
            g.set_policy(mode).map_err(|e| ("bad_request".into(), e))
        }
        "audit" => {
            let limit = param(req, "limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            Ok(serde_json::json!({ "audit": g.audit(limit), "actions": g.actions(20) }))
        }
        "sensors" => Ok(serde_json::json!({ "sensors": g.status()["sensors"].clone() })),
        "scan_now" => g.scan_now().map_err(|e| ("unavailable".into(), e)),
        "ingest" => {
            let Some(events) = param(req, "events").cloned().and_then(|v| serde_json::from_value::<Vec<Event>>(v).ok()) else {
                return error_response(id_ref, "bad_request", "events did not parse");
            };
            g.ingest(events).map_err(|e| ("bad_request".into(), e))
        }
        "install_service" => g.install_service().map(|d| serde_json::json!({ "detail": d })).map_err(|e| ("unavailable".into(), e)),
        "uninstall_service" => g.uninstall_service().map(|d| serde_json::json!({ "detail": d })).map_err(|e| ("unavailable".into(), e)),
        // Broker-only: the proof travels over stdin to the broker, then here, and is consumed in one step.
        "consume_approval" => {
            if uid != 0 && uid != crate::actions::own_uid() {
                return error_response(id_ref, "denied", "not allowed");
            }
            let approval_id = param(req, "id").and_then(|v| v.as_str()).unwrap_or("");
            let nonce = param(req, "nonce").and_then(|v| v.as_str()).unwrap_or("");
            g.consume_for_broker(approval_id, nonce)
                .map(|a| serde_json::json!({ "approval": a }))
                .map_err(|e| ("denied".into(), e))
        }
        _ => Err(("bad_request".into(), format!("unknown method {}", clip(method, 60)))),
    };
    match result {
        Ok(v) => ok_response(id_ref, v),
        Err((code, message)) => error_response(id_ref, &code, &message),
    }
}

/// One request from a local client (the sidecar, the CLI). Owner-only by the socket's own permissions.
pub fn request(socket: &Path, method: &str, params: serde_json::Value) -> Result<serde_json::Value, String> {
    let mut stream = UnixStream::connect(socket).map_err(|e| format!("connect {}: {e}", socket.display()))?;
    stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).ok();
    stream.set_write_timeout(Some(std::time::Duration::from_secs(5))).ok();
    let payload = serde_json::json!({ "v": crate::PROTOCOL_VERSION, "id": "cli", "method": method, "params": params });
    writeln!(stream, "{payload}").map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
        Ok(v.get("result").cloned().unwrap_or(serde_json::Value::Null))
    } else {
        Err(v
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("request failed")
            .to_string())
    }
}

/// Kept public for the broker's proof check and for tests of the approval envelope.
pub fn approval_matches(a: &Approval, action_id: &str, target: &ActionTarget) -> bool {
    a.action_id == action_id && &a.target == target
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_real_socket_answers_status_and_rejects_bad_protocol() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("g.sock");
        let g = Guardian::open(dir.path(), &socket).unwrap();
        let listener = bind(&socket).unwrap();
        let guard = g.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(2) {
                let _ = handle_connection(stream, guard.clone(), crate::actions::own_uid());
            }
        });
        let status = request(&socket, "status", serde_json::json!({})).unwrap();
        assert_eq!(status["state"], "live");

        // A stale protocol version gets a clean error, not a panic.
        let mut s = UnixStream::connect(&socket).unwrap();
        writeln!(s, "{}", serde_json::json!({"v": 99, "id": "x", "method": "status"})).unwrap();
        let mut line = String::new();
        BufReader::new(s).read_line(&mut line).unwrap();
        assert!(line.contains("\"ok\":false"));
    }

    #[test]
    fn malformed_input_does_not_kill_the_connection_handler() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("g.sock");
        let g = Guardian::open(dir.path(), &socket).unwrap();
        let listener = bind(&socket).unwrap();
        let guard = g.clone();
        std::thread::spawn(move || {
            if let Ok((stream, _)) = listener.accept() {
                let _ = handle_connection(stream, guard, crate::actions::own_uid());
            }
        });
        let mut s = UnixStream::connect(&socket).unwrap();
        writeln!(s, "not json").unwrap();
        let mut line = String::new();
        BufReader::new(s).read_line(&mut line).unwrap();
        assert!(line.contains("bad_request"));
    }

    #[test]
    fn socket_is_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("g.sock");
        let _listener = bind(&socket).unwrap();
        let mode = std::fs::metadata(&socket).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn approval_envelope_is_bound_to_action_and_target() {
        let a = Approval {
            id: "a".into(),
            action_id: "suspend_process".into(),
            target: ActionTarget::default(),
            impact: String::new(),
            created_ts: 0,
            expires_ts: 0,
            status: "pending".into(),
            reason: String::new(),
            confirm_required: false,
        };
        assert!(approval_matches(&a, "suspend_process", &ActionTarget::default()));
        assert!(!approval_matches(&a, "terminate_process", &ActionTarget::default()));
    }
}

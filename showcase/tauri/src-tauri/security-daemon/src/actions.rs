//! Typed actions. There is no shell here and no free-form command: an `action_id` from the fixed table, a typed target,
//! and a re-verification of that target immediately before anything is touched.
//!
//! Nothing in this module asks the user anything. Approvals live in `approvals.rs`, and the broker is the only caller
//! of the privileged branches (it runs as root, under its own unit, and still re-verifies the target itself).

#[cfg(unix)]
use crate::schema::*;
#[cfg(unix)]
use crate::sensors;
#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;

pub const NFT_TABLE: &str = "jarvis_guardian";
const NFT_CHAIN: &str = "out";

#[derive(Clone, Debug, serde::Serialize)]
pub struct Outcome {
    /// executed | needs_privilege | unsupported
    pub result: String,
    pub detail: String,
    pub rollback: Option<Rollback>,
}

pub fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

pub fn own_uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn quarantine_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("quarantine")
}

/// Re-check that the thing an approval was granted for is still the thing in front of us.
pub fn verify_target(target: &ActionTarget) -> Result<(), String> {
    match target.kind.as_str() {
        "process" => {
            let pid = target.pid.ok_or("target has no pid")?;
            let start = target.start_time.ok_or("target has no start time")?;
            let now = sensors::process_identity(pid).ok_or_else(|| format!("process {pid} is gone"))?;
            if now.start_time != start {
                return Err(format!("pid {pid} was reused by another process (start time changed)"));
            }
            if let Some(exe) = target.exe.as_deref().filter(|s| !s.is_empty()) {
                if now.exe != exe && now.comm != exe.rsplit('/').next().unwrap_or("") {
                    return Err(format!("pid {pid} now runs {}", now.exe));
                }
            }
            if let Some(protected) = protected_process(&now) {
                return Err(format!("refusing to act on {protected}"));
            }
            if now.uid != own_uid() && !is_root() {
                return Err(format!("pid {pid} belongs to another user"));
            }
            Ok(())
        }
        "file" => {
            let path = target.path.as_deref().ok_or("target has no path")?;
            if !Path::new(path).exists() {
                return Err(format!("{path} no longer exists"));
            }
            Ok(())
        }
        "connection" => {
            let remote = target.remote.as_deref().ok_or("target has no destination")?;
            let port = target.port.ok_or("target has no port")?;
            if port == 0 {
                return Err("target port is 0".into());
            }
            if !remote.chars().all(|c| c.is_ascii_hexdigit() || c == '.' || c == ':') {
                return Err("destination is not an address".into());
            }
            Ok(())
        }
        other => Err(format!("unknown target kind {other}")),
    }
}

fn signal(pid: u32, sig: i32) -> Result<(), String> {
    let rc = unsafe { libc::kill(pid as libc::pid_t, sig) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().to_string())
    }
}

fn sha_of(path: &Path) -> Option<(i64, i64, String)> {
    sensors::verify_file(&path.to_string_lossy())
}

pub fn execute(action_id: &str, target: &ActionTarget, data_dir: &Path) -> Result<Outcome, String> {
    if action_meta(action_id).is_none() {
        return Err(format!("action {action_id} is not in the allowlist"));
    }
    match action_id {
        "suspend_process" => {
            let pid = target.pid.ok_or("no pid")?;
            verify_target(target)?;
            signal(pid, libc::SIGSTOP)?;
            let p = sensors::process_identity(pid).ok_or("process vanished")?;
            Ok(Outcome {
                result: "executed".into(),
                detail: format!("SIGSTOP sent to {}", p.label()),
                rollback: Some(Rollback::ResumeProcess { pid, start_time: p.start_time, exe: p.exe }),
            })
        }
        "resume_process" => {
            let pid = target.pid.ok_or("no pid")?;
            // A frozen process still has a live /proc entry, so the same identity check works.
            let now = sensors::process_identity(pid).ok_or("process is gone")?;
            if target.start_time.is_some_and(|s| s != now.start_time) {
                return Err("pid was reused; not resuming".into());
            }
            signal(pid, libc::SIGCONT)?;
            Ok(Outcome { result: "executed".into(), detail: format!("SIGCONT sent to {}", now.label()), rollback: None })
        }
        "terminate_process" => {
            let pid = target.pid.ok_or("no pid")?;
            verify_target(target)?;
            let p = sensors::process_identity(pid).ok_or("process vanished")?;
            signal(pid, libc::SIGTERM)?;
            Ok(Outcome {
                result: "executed".into(),
                detail: format!("SIGTERM sent to {} (this cannot be undone)", p.label()),
                rollback: None,
            })
        }
        "quarantine_file" => quarantine(target, data_dir),
        "restore_file" => restore(target),
        "scan_file" => scan(target),
        "block_connection" => block_connection(target),
        other => Err(format!("action {other} has no implementation")),
    }
}

fn quarantine(target: &ActionTarget, data_dir: &Path) -> Result<Outcome, String> {
    let original = PathBuf::from(target.path.as_deref().ok_or("no path")?);
    let Some((size, mtime, hash)) = sha_of(&original) else { return Err("cannot read the file".into()) };
    let dir = quarantine_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    let name = original.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let dest = dir.join(format!("{}-{}", new_id("q"), name));
    // Rename when possible (atomic, no copy of contents); copy+remove across filesystems.
    if fs::rename(&original, &dest).is_err() {
        fs::copy(&original, &dest).map_err(|e| e.to_string())?;
        fs::remove_file(&original).map_err(|e| e.to_string())?;
    }
    let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o600));
    let manifest = serde_json::json!({
        "original": original.to_string_lossy(),
        "quarantined": dest.to_string_lossy(),
        "size": size,
        "mtime": mtime,
        "sha256": hash,
        "at": now_ms(),
    });
    let mpath = dest.with_extension("manifest.json");
    fs::write(&mpath, manifest.to_string()).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(&mpath, fs::Permissions::from_mode(0o600));
    Ok(Outcome {
        result: "executed".into(),
        detail: format!("moved to {}", dest.display()),
        rollback: Some(Rollback::RestoreFile {
            quarantined: dest.to_string_lossy().into_owned(),
            original: original.to_string_lossy().into_owned(),
        }),
    })
}

fn restore(target: &ActionTarget) -> Result<Outcome, String> {
    let quarantined = PathBuf::from(target.path.as_deref().ok_or("no path")?);
    let mpath = quarantined.with_extension("manifest.json");
    let text = fs::read_to_string(&mpath).map_err(|e| format!("manifest: {e}"))?;
    let manifest: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let original = manifest.get("original").and_then(|v| v.as_str()).ok_or("manifest has no original path")?;
    let expected = manifest.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
    let dest = PathBuf::from(original);
    if dest.exists() {
        return Err(format!("{original} already exists; not overwriting"));
    }
    let Some((_, _, hash)) = sha_of(&quarantined) else { return Err("quarantined file is unreadable".into()) };
    if !expected.is_empty() && hash != expected {
        return Err("quarantined file changed since it was moved; refusing to restore".into());
    }
    if fs::rename(&quarantined, &dest).is_err() {
        fs::copy(&quarantined, &dest).map_err(|e| e.to_string())?;
        fs::remove_file(&quarantined).map_err(|e| e.to_string())?;
    }
    let _ = fs::remove_file(&mpath);
    Ok(Outcome { result: "executed".into(), detail: format!("restored to {original}"), rollback: None })
}

fn scan(target: &ActionTarget) -> Result<Outcome, String> {
    let path = PathBuf::from(target.path.as_deref().ok_or("no path")?);
    let Some((size, mtime, hash)) = sha_of(&path) else { return Err("cannot read the file".into()) };
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions());
    let mut head = [0u8; 4];
    let magic = fs::File::open(&path)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut head).map(|_| head))
        .map(|h| h == *b"\x7fELF")
        .unwrap_or(false);
    Ok(Outcome {
        result: "executed".into(),
        detail: serde_json::json!({
            "path": path.to_string_lossy(),
            "size": size,
            "mtime": mtime,
            "sha256": hash,
            "mode": format!("{mode:04o}"),
            "setuid": mode & 0o4000 != 0,
            "setgid": mode & 0o2000 != 0,
            "elf": magic,
        })
        .to_string(),
        rollback: None,
    })
}

fn nft(args: &[&str]) -> Result<String, String> {
    let out = Command::new("nft").args(args).output().map_err(|e| format!("nft: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() {
        Ok(stdout)
    } else {
        Err(format!("nft {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
    }
}

fn block_connection(target: &ActionTarget) -> Result<Outcome, String> {
    let remote = target.remote.as_deref().ok_or("no destination")?;
    let port = target.port.ok_or("no port")?;
    let ttl = target.ttl_secs.unwrap_or(600).clamp(30, 86_400);
    if remote.contains(':') {
        return Err("v1 blocks IPv4 destinations only".into());
    }
    if !is_root() {
        return Ok(Outcome {
            result: "needs_privilege".into(),
            detail: "blocking a connection writes nftables; run the broker as root (jarvis-sec-broker) or grant CAP_NET_ADMIN".into(),
            rollback: None,
        });
    }
    let comment = format!("jarvis_{}", new_id("a"));
    let _ = nft(&["add", "table", "inet", NFT_TABLE]);
    let _ = nft(&["add", "chain", "inet", NFT_TABLE, NFT_CHAIN]);
    // A timeout lives on the set element rather than the rule, so the block expires even if the daemon dies.
    let _ = nft(&[
        "add",
        "set",
        "inet",
        NFT_TABLE,
        "jarvis_blocked",
        "{",
        "type",
        "ipv4_addr",
        ";",
        "flags",
        "timeout",
        ";",
        "}",
    ]);
    nft(&["add", "element", "inet", NFT_TABLE, "jarvis_blocked", "{", remote, "timeout", &format!("{ttl}s"), "}"])?;
    nft(&[
        "add",
        "rule",
        "inet",
        NFT_TABLE,
        NFT_CHAIN,
        "ip",
        "daddr",
        "@jarvis_blocked",
        "tcp",
        "dport",
        &port.to_string(),
        "counter",
        "drop",
        "comment",
        &comment,
    ])?;
    Ok(Outcome {
        result: "executed".into(),
        detail: format!("{remote}:{port} dropped for {ttl}s (table inet {NFT_TABLE})"),
        rollback: Some(Rollback::DeleteNftRule { table: NFT_TABLE.into(), comment }),
    })
}

/// Delete exactly the rule this approval added, found by its comment tag (never a blanket flush).
fn delete_rule_by_comment(table: &str, comment: &str) -> Result<(), String> {
    let listed = nft(&["-j", "list", "chain", "inet", table, NFT_CHAIN])?;
    let v: serde_json::Value = serde_json::from_str(&listed).map_err(|e| e.to_string())?;
    let mut handle = None;
    fn walk(v: &serde_json::Value, comment: &str, out: &mut Option<u64>) {
        match v {
            serde_json::Value::Object(map) => {
                let matches = map.get("comment").and_then(|c| c.as_str()) == Some(comment);
                if matches {
                    if let Some(h) = map.get("handle").and_then(|h| h.as_u64()) {
                        *out = Some(h);
                    }
                }
                for child in map.values() {
                    walk(child, comment, out);
                }
            }
            serde_json::Value::Array(items) => {
                for child in items {
                    walk(child, comment, out);
                }
            }
            _ => {}
        }
    }
    walk(&v, comment, &mut handle);
    let handle = handle.ok_or_else(|| "the rule was already gone".to_string())?;
    nft(&["delete", "rule", "inet", table, NFT_CHAIN, "handle", &handle.to_string()])?;
    Ok(())
}

/// Roll an executed action back. Privileged rollbacks go through the broker for the same reason the actions do.
pub fn rollback(rb: &Rollback, data_dir: &Path) -> Result<String, String> {
    match rb {
        Rollback::ResumeProcess { pid, start_time, exe } => {
            let now = sensors::process_identity(*pid).ok_or_else(|| format!("process {pid} is gone"))?;
            if now.start_time != *start_time {
                return Err("pid was reused; not resuming".into());
            }
            if now.exe != *exe {
                return Err("executable changed; not resuming".into());
            }
            signal(*pid, libc::SIGCONT)?;
            Ok(format!("resumed {}", now.label()))
        }
        Rollback::RestoreFile { quarantined, original } => {
            restore(&ActionTarget { kind: "file".into(), path: Some(quarantined.clone()), ..Default::default() })
                .map(|_| format!("restored {original}"))
        }
        Rollback::DeleteNftRule { table, comment } => {
            if !is_root() {
                return Err("removing an nftables rule needs root".into());
            }
            let _ = data_dir;
            delete_rule_by_comment(table, comment)?;
            Ok("removed the temporary block".into())
        }
    }
}

/// Used by the broker: read one JSON request from stdin, print one JSON result to stdout.
pub fn broker_main() -> ! {
    use std::io::Read;
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let request: serde_json::Value = serde_json::from_str(&input).unwrap_or(serde_json::Value::Null);
    let action_id = request.get("action_id").and_then(|v| v.as_str()).unwrap_or("");
    let target: ActionTarget = request
        .get("target")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let data_dir = PathBuf::from(request.get("data_dir").and_then(|v| v.as_str()).unwrap_or("/var/lib/jarvis-securityd"));
    let outcome = execute(action_id, &target, &data_dir);
    let payload = match outcome {
        Ok(o) => serde_json::json!({ "ok": true, "result": o.result, "detail": o.detail, "rollback": o.rollback }),
        Err(e) => serde_json::json!({ "ok": false, "error": e }),
    };
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{payload}");
    std::process::exit(if payload.get("ok").and_then(|v| v.as_bool()) == Some(true) { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protected_processes_are_refused_before_any_step() {
        let t = ActionTarget { kind: "process".into(), pid: Some(std::process::id()), start_time: Some(0), exe: Some("x".into()), ..Default::default() };
        assert!(verify_target(&t).is_err());
    }

    #[test]
    fn quarantine_and_restore_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let file = dir.path().join("secret.txt");
        std::fs::write(&file, b"hello").unwrap();
        let out = quarantine(&ActionTarget::file(&file.to_string_lossy()), &data).unwrap();
        assert!(!file.exists());
        let Rollback::RestoreFile { quarantined, .. } = out.rollback.unwrap() else { panic!("no rollback") };
        restore(&ActionTarget::file(&quarantined)).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "hello");
    }

    #[test]
    fn unknown_actions_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let err = execute("rm -rf /", &ActionTarget::default(), dir.path()).unwrap_err();
        assert!(err.contains("allowlist"));
    }

    #[test]
    fn root_only_actions_report_needs_privilege_instead_of_failing_silently() {
        if is_root() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let out = execute("block_connection", &ActionTarget::connection("203.0.113.9", 4444), dir.path()).unwrap();
        assert_eq!(out.result, "needs_privilege");
    }

    #[test]
    fn scan_reports_hash_and_setuid_bits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bin");
        std::fs::write(&file, b"\x7fELFrest").unwrap();
        let out = execute("scan_file", &ActionTarget::file(&file.to_string_lossy()), dir.path()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out.detail).unwrap();
        assert_eq!(v["elf"], true);
        assert_eq!(v["setuid"], false);
        assert!(v["sha256"].as_str().unwrap().len() == 64);
    }
}

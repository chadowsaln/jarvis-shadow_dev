//! The systemd user unit. Monitoring has to outlive the JARVIS window, so the daemon belongs to the session manager,
//! not to the app: closing the panel must never stop observation, and stopping the daemon must never disturb JARVIS.

#[cfg(unix)]
use crate::sensors;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

pub const UNIT: &str = "jarvis-securityd.service";

pub fn unit_path() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into())).join(".config")
    });
    base.join("systemd/user").join(UNIT)
}

fn quote(p: &Path) -> String {
    let s = p.to_string_lossy();
    if s.contains(' ') {
        format!("\"{s}\"")
    } else {
        s.into()
    }
}

/// A deliberately small, sandboxed unit: no new privileges, read-only system, writes only to its own data and runtime socket folder.
pub fn unit_text(exe: &Path, data_dir: &Path) -> String {
    format!(
        "# JARVIS V2 Security Guardian. Written by `jarvis-securityd install-unit`; remove with `jarvis-securityd uninstall-unit`.\n\
[Unit]\n\
Description=JARVIS V2 Security Guardian (observe, correlate, approve)\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={exe} run\n\
Restart=on-failure\n\
RestartSec=3\n\
MemoryHigh=64M\n\
MemoryMax=96M\n\
CPUQuota=5%\n\
NoNewPrivileges=yes\n\
PrivateTmp=yes\n\
ProtectSystem=strict\n\
ProtectHome=read-only\n\
RuntimeDirectory=ai.jarvis.v2/security\n\
RuntimeDirectoryMode=0700\n\
ReadWritePaths={data} %t/ai.jarvis.v2/security\n\
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK\n\
SystemCallFilter=@system-service\n\
SystemCallArchitectures=native\n\
\n\
[Install]\n\
WantedBy=default.target\n",
        exe = quote(exe),
        data = quote(data_dir),
    )
}

/// The daemon the unit runs. Never the path we were started from: an AppImage mount disappears when the app closes
/// and a package update replaces the app directory, either of which would leave the unit pointing at nothing.
pub fn stable_exe(exe: &Path, data_dir: &Path) -> Result<PathBuf, String> {
    let bin = data_dir.join("bin");
    std::fs::create_dir_all(&bin).map_err(|e| format!("create {}: {e}", bin.display()))?;
    let target = bin.join("jarvis-securityd");
    if exe != target {
        std::fs::copy(exe, &target).map_err(|e| format!("copy daemon: {e}"))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(target)
}

pub fn install(exe: &Path, data_dir: &Path) -> Result<String, String> {
    let path = unit_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let stable = stable_exe(exe, data_dir)?;
    std::fs::write(&path, unit_text(&stable, data_dir)).map_err(|e| format!("write unit: {e}"))?;
    let mut log = format!("daemon copied to {}\nunit written to {}\n", stable.display(), path.display());
    for args in [vec!["--user", "daemon-reload"], vec!["--user", "enable", "--now", UNIT]] {
        let out = sensors::run("systemctl", &args, Duration::from_secs(10))
            .ok_or_else(|| "systemctl is unavailable (this build targets systemd desktops)".to_string())?;
        log.push_str(&format!("systemctl {}: {}\n", args.join(" "), out.trim()));
    }
    Ok(log)
}

/// The privileged broker, installed by `install-broker` (root) as a socket-activated system service: systemd
/// accepts the connection, starts one root process per connection, and hands it the socket on stdin/stdout. The
/// daemon never needs a password prompt from its user unit, and an approval is still consumed over the 0600
/// daemon socket before anything runs.
pub const BROKER_LIBEXEC: &str = "/usr/local/libexec/jarvis-sec-broker";
pub const BROKER_SOCKET_UNIT: &str = "jarvis-sec-broker.socket";
pub const BROKER_SERVICE_UNIT: &str = "jarvis-sec-broker@.service";
const SYSTEMD_SYSTEM: &str = "/etc/systemd/system";

/// Root-owned, 0660 and group-restricted to the installing user, so only that user's daemon can ask for an action.
pub fn broker_socket_path() -> PathBuf {
    if let Some(p) = std::env::var_os("ROAMIES_SEC_BROKER_SOCKET") {
        return PathBuf::from(p);
    }
    PathBuf::from("/run/ai.jarvis.v2/security/broker.sock")
}

pub fn broker_socket_text(socket: &Path, group: &str) -> String {
    format!(
        "# JARVIS V2 Security Guardian broker socket. Written by `jarvis-securityd install-broker`;\n\
# remove with `sudo jarvis-securityd uninstall-broker`.\n\
[Unit]\n\
Description=JARVIS V2 Security Guardian broker socket (owner and group only)\n\
\n\
[Socket]\n\
ListenStream={socket}\n\
SocketMode=0660\n\
SocketUser=root\n\
SocketGroup={group}\n\
DirectoryMode=0750\n\
RemoveOnStop=yes\n\
Accept=yes\n\
\n\
[Install]\n\
WantedBy=sockets.target\n",
        socket = quote(socket),
        group = group,
    )
}

pub fn broker_service_text(exe: &Path) -> String {
    format!(
        "# One connection, one typed action, one process. StandardInput=socket is the envelope the daemon wrote.\n\
[Unit]\n\
Description=JARVIS V2 Security Guardian privileged broker (one approved action)\n\
\n\
[Service]\n\
Type=oneshot\n\
ExecStart={exe} --stdio\n\
StandardInput=socket\n\
StandardOutput=socket\n\
User=root\n\
Group=root\n\
MemoryMax=128M\n\
NoNewPrivileges=yes\n\
PrivateTmp=yes\n\
ProtectSystem=full\n\
ProtectHome=no\n\
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK\n\
SystemCallFilter=@system-service\n\
SystemCallArchitectures=native\n\
TimeoutStartSec=30\n\
\n\
[Install]\n\
WantedBy=multi-user.target\n",
        exe = quote(exe),
    )
}

/// The group that may connect: the human who ran sudo, not root — a root-only socket would never answer the daemon.
fn broker_group() -> Result<String, String> {
    let user = std::env::var("SUDO_USER")
        .ok()
        .filter(|u| !u.is_empty() && u != "root")
        .or_else(|| std::env::var("USER").ok())
        .ok_or("cannot tell which user's daemon should reach the broker (set SUDO_USER)")?;
    let group = sensors::run("id", &["-gn", &user], Duration::from_secs(5))
        .ok_or_else(|| format!("id -gn {user}: unavailable"))?
        .trim()
        .to_string();
    if group.is_empty() || group == "root" {
        return Err(format!("{user}'s group is root; run install-broker with sudo as the desktop user"));
    }
    Ok(group)
}

/// Write the two system units and start the socket. Needs root; the daemon itself never runs privileged.
pub fn install_broker(exe: &Path) -> Result<String, String> {
    use crate::actions;
    if !actions::is_root() {
        return Err("install-broker needs root: run `sudo jarvis-securityd install-broker`".into());
    }
    let group = broker_group()?;
    let target = Path::new(BROKER_LIBEXEC);
    if target.exists() {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(target).map_err(|e| e.to_string())?;
        if meta.uid() != 0 || !meta.is_file() {
            return Err(format!("{} exists and is not a root-owned file; refusing to replace it", target.display()));
        }
    }
    if exe != target {
        std::fs::copy(exe, target).map_err(|e| format!("copy broker to {}: {e}", target.display()))?;
    }
    { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?; }
    std::fs::create_dir_all(SYSTEMD_SYSTEM).map_err(|e| e.to_string())?;
    let socket = broker_socket_path();
    std::fs::write(Path::new(SYSTEMD_SYSTEM).join(BROKER_SOCKET_UNIT), broker_socket_text(&socket, &group))
        .map_err(|e| format!("write socket unit: {e}"))?;
    std::fs::write(Path::new(SYSTEMD_SYSTEM).join(BROKER_SERVICE_UNIT), broker_service_text(target))
        .map_err(|e| format!("write service unit: {e}"))?;
    let mut log = format!("broker copied to {}\nunits written to {SYSTEMD_SYSTEM}/{BROKER_SOCKET_UNIT} and {BROKER_SERVICE_UNIT}\nsocket {} (root:{group}, 0660)\n", target.display(), socket.display());
    for args in [vec!["daemon-reload"], vec!["enable", "--now", BROKER_SOCKET_UNIT]] {
        let out = sensors::run("systemctl", &args, Duration::from_secs(20))
            .ok_or_else(|| "systemctl is unavailable (this build targets systemd desktops)".to_string())?;
        log.push_str(&format!("systemctl {}: {}\n", args.join(" "), out.trim()));
    }
    Ok(log)
}

pub fn uninstall_broker() -> Result<String, String> {
    use crate::actions;
    if !actions::is_root() {
        return Err("uninstall-broker needs root: run `sudo jarvis-securityd uninstall-broker`".into());
    }
    let mut log = String::new();
    if let Some(out) = sensors::run("systemctl", &["disable", "--now", BROKER_SOCKET_UNIT], Duration::from_secs(20)) {
        log.push_str(&format!("systemctl disable: {}\n", out.trim()));
    }
    for name in [BROKER_SOCKET_UNIT, BROKER_SERVICE_UNIT] {
        let path = Path::new(SYSTEMD_SYSTEM).join(name);
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| format!("remove {name}: {e}"))?;
            log.push_str(&format!("removed {}\n", path.display()));
        }
    }
    if let Some(out) = sensors::run("systemctl", &["daemon-reload"], Duration::from_secs(20)) {
        log.push_str(&format!("systemctl daemon-reload: {}\n", out.trim()));
    }
    if Path::new(BROKER_LIBEXEC).exists() {
        std::fs::remove_file(BROKER_LIBEXEC).map_err(|e| format!("remove broker: {e}"))?;
        log.push_str(&format!("removed {BROKER_LIBEXEC}\n"));
    }
    Ok(log)
}

pub fn uninstall(data_dir: &Path) -> Result<String, String> {
    let path = unit_path();
    let mut log = String::new();
    if let Some(out) = sensors::run("systemctl", &["--user", "disable", "--now", UNIT], Duration::from_secs(10)) {
        log.push_str(&format!("systemctl disable: {}\n", out.trim()));
    }
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("remove unit: {e}"))?;
        log.push_str(&format!("removed {}\n", path.display()));
    }
    if let Some(out) = sensors::run("systemctl", &["--user", "daemon-reload"], Duration::from_secs(10)) {
        log.push_str(&format!("systemctl daemon-reload: {}\n", out.trim()));
    }
    // The stable copy is ours; the broker, if the operator installed one as root, is not touched.
    let stable = data_dir.join("bin/jarvis-securityd");
    if stable.exists() {
        let _ = std::fs::remove_file(&stable);
        log.push_str(&format!("removed {}\n", stable.display()));
    }
    Ok(log)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_runs_a_stable_copy_not_the_app_image_mount() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("jarvis-securityd-src");
        std::fs::write(&src, b"#!/bin/sh\nexit 0\n").unwrap();
        let data = d.path().join("data");
        let stable = stable_exe(&src, &data).unwrap();
        assert_eq!(stable, data.join("bin/jarvis-securityd"));
        assert_eq!(std::fs::read(&stable).unwrap(), b"#!/bin/sh\nexit 0\n");
        // Re-installing from the copy must not truncate it.
        assert_eq!(stable_exe(&stable, &data).unwrap(), stable);
        assert_eq!(std::fs::read(&stable).unwrap(), b"#!/bin/sh\nexit 0\n");
        assert!(unit_text(&stable, &data).contains(stable.to_string_lossy().as_ref()));
    }

    #[test]
    fn broker_units_are_group_only_socket_activated_and_never_run_a_shell() {
        let sock = broker_socket_text(Path::new("/run/ai.jarvis.v2/security/broker.sock"), "shadow");
        assert!(sock.contains("ListenStream=/run/ai.jarvis.v2/security/broker.sock"));
        assert!(sock.contains("SocketMode=0660"));
        assert!(sock.contains("SocketGroup=shadow"));
        assert!(sock.contains("Accept=yes"));
        assert!(sock.contains("WantedBy=sockets.target"));
        let svc = broker_service_text(Path::new(BROKER_LIBEXEC));
        assert!(svc.contains("ExecStart=/usr/local/libexec/jarvis-sec-broker --stdio"));
        assert!(svc.contains("StandardInput=socket"));
        assert!(svc.contains("User=root"));
        assert!(svc.contains("NoNewPrivileges=yes"));
        assert!(svc.contains("ProtectSystem=full"));
        assert!(!svc.contains("/bin/sh") && !svc.contains("bash -c"));
    }

    #[test]
    fn broker_install_refuses_to_run_unprivileged() {
        #[cfg(unix)]
        if !crate::actions::is_root() {
            let err = install_broker(Path::new("/nonexistent/jarvis-sec-broker")).unwrap_err();
            assert!(err.contains("needs root"), "{err}");
            assert!(err.contains("install-broker"), "{err}");
        }
    }

    #[test]
    fn unit_is_sandboxed_and_has_no_unbounded_memory() {
        let text = unit_text(Path::new("/opt/JARVIS V2/jarvis-securityd"), Path::new("/home/x/.local/share/ai.jarvis.v2/security"));
        assert!(text.contains("NoNewPrivileges=yes"));
        assert!(text.contains("MemoryMax=96M"));
        assert!(text.contains("ExecStart=\"/opt/JARVIS V2/jarvis-securityd\" run"));
        assert!(text.contains("ProtectHome=read-only"));
        assert!(text.contains("RuntimeDirectory=ai.jarvis.v2/security"));
        assert!(text.contains("ReadWritePaths=/home/x/.local/share/ai.jarvis.v2/security %t/ai.jarvis.v2/security"));
    }
}

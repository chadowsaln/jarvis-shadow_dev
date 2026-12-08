//! `jarvis-securityd`: the Security Guardian daemon.
//!
//! Commands: `run` (default), `once`, `status`, `probe`, `print-unit`, `install-unit`, `uninstall-unit`,
//! `print-broker-unit`, `install-broker`, `uninstall-broker`, `version`.

#[cfg(unix)]
fn main() {
    std::process::exit(run());
}

#[cfg(not(unix))]
fn main() {
    eprintln!("jarvis-securityd runs on Linux (and builds on other Unixes for its portable core).");
    std::process::exit(1);
}

/// The broker ships next to the daemon. `install-broker` copies that binary, never itself.
#[cfg(unix)]
fn broker_binary() -> Result<std::path::PathBuf, String> {
    if let Some(p) = std::env::var_os("ROAMIES_SEC_BROKER") {
        let p = std::path::PathBuf::from(p);
        if p.is_file() {
            return Ok(p);
        }
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let next = exe.parent().map(|p| p.join("jarvis-sec-broker"));
    match next.filter(|p| p.is_file()) {
        Some(p) => Ok(p),
        None => Err(format!("jarvis-sec-broker not found next to {} (set ROAMIES_SEC_BROKER)", exe.display())),
    }
}

#[cfg(unix)]
fn run() -> i32 {
    use jarvis_securityd::daemon::{default_data_dir, default_socket_path, Guardian};
    use jarvis_securityd::{ipc, service, VERSION};

    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("run");
    match cmd {
        "run" => {
            let data_dir = default_data_dir();
            let socket = default_socket_path();
            match Guardian::open(&data_dir, &socket).and_then(|g| {
                eprintln!("jarvis-securityd {VERSION} listening on {} (data {})", socket.display(), data_dir.display());
                ipc::serve(g)
            }) {
                Ok(()) => 0,
                Err(e) => {
                    eprintln!("jarvis-securityd: {e}");
                    1
                }
            }
        }
        "once" => {
            let data_dir = default_data_dir();
            let socket = default_socket_path();
            match Guardian::open(&data_dir, &socket) {
                Ok(g) => {
                    // Let the collector's first pass land, then report what it saw.
                    for _ in 0..40 {
                        if g.status()["lastScanAt"].as_i64().unwrap_or(0) > 0 {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    println!("{}", serde_json::to_string_pretty(&g.status()).unwrap_or_default());
                    0
                }
                Err(e) => {
                    eprintln!("jarvis-securityd once: {e}");
                    1
                }
            }
        }
        "status" => match ipc::request(&default_socket_path(), "status", serde_json::json!({})) {
            Ok(v) => {
                println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                0
            }
            Err(e) => {
                eprintln!("jarvis-securityd is not answering: {e}");
                3
            }
        },
        "probe" => {
            use jarvis_securityd::{actions, sensors};
            let exe = std::env::current_exe().unwrap_or_default();
            let tools: Vec<(&str, bool)> = ["ss", "journalctl", "nft", "systemctl", "getenforce", "ausearch"]
                .iter()
                .map(|t| (*t, sensors::run(t, &["--version"], std::time::Duration::from_millis(800)).is_some()))
                .collect();
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "version": VERSION,
                    "exe": exe.to_string_lossy(),
                    "uid": actions::own_uid(),
                    "root": actions::is_root(),
                    "dataDir": default_data_dir().to_string_lossy(),
                    "socket": default_socket_path().to_string_lossy(),
                    "unit": service::unit_path().to_string_lossy(),
                    "tools": tools,
                    "selinux": std::fs::read_to_string("/sys/fs/selinux/enforce").ok().map(|s| s.trim().to_string()),
                    "btf": std::path::Path::new("/sys/kernel/btf/vmlinux").exists(),
                }))
                .unwrap_or_default()
            );
            0
        }
        "print-unit" => {
            println!("{}", service::unit_text(&std::env::current_exe().unwrap_or_default(), &default_data_dir()));
            0
        }
        "install-unit" => match service::install(&std::env::current_exe().unwrap_or_default(), &default_data_dir()) {
            Ok(log) => {
                println!("{log}");
                0
            }
            Err(e) => {
                eprintln!("install-unit: {e}");
                1
            }
        },
        "uninstall-unit" => match service::uninstall(&default_data_dir()) {
            Ok(log) => {
                println!("{log}");
                0
            }
            Err(e) => {
                eprintln!("uninstall-unit: {e}");
                1
            }
        },
        "print-broker-unit" => {
            let socket = service::broker_socket_path();
            println!("# {} — {}", service::BROKER_SOCKET_UNIT, socket.display());
            println!("{}", service::broker_socket_text(&socket, "<your-group>"));
            println!("# {} — {}", service::BROKER_SERVICE_UNIT, service::BROKER_LIBEXEC);
            println!("{}", service::broker_service_text(std::path::Path::new(service::BROKER_LIBEXEC)));
            0
        }
        "install-broker" => match broker_binary() {
            Ok(bin) => match service::install_broker(&bin) {
                Ok(log) => {
                    println!("{log}");
                    0
                }
                Err(e) => {
                    eprintln!("install-broker: {e}");
                    1
                }
            },
            Err(e) => {
                eprintln!("install-broker: {e}");
                1
            }
        },
        "uninstall-broker" => match service::uninstall_broker() {
            Ok(log) => {
                println!("{log}");
                0
            }
            Err(e) => {
                eprintln!("uninstall-broker: {e}");
                1
            }
        },
        "version" | "--version" | "-V" => {
            println!("jarvis-securityd {VERSION}");
            0
        }
        "help" | "--help" | "-h" => {
            println!(
                "jarvis-securityd {VERSION}\n\n\
                 Usage: jarvis-securityd [run|once|status|probe|print-unit|install-unit|uninstall-unit|\n                                          print-broker-unit|install-broker|uninstall-broker|version]\n\n\
                 run            observe in the background on its Unix socket (the systemd user unit calls this)\n\
                 once           one scan, print the status JSON, exit\n\
                 status         ask a running daemon for its status\n\
                 probe          what this machine offers this build (read-only)\n\
                 install-unit   write and enable the systemd --user unit\n\
                 uninstall-unit disable and remove it\n\
                 install-broker (sudo) install the root broker, its socket unit and the polkit-free socket path\n\
                 uninstall-broker (sudo) stop and remove the root broker and its units\n\
                 print-broker-unit print both system units without touching the machine"
            );
            0
        }
        other => {
            eprintln!("unknown command {other:?}; try --help");
            2
        }
    }
}

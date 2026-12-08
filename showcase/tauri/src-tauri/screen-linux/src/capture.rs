//! The desktop side of the screen helper: an XDG `ScreenCast` portal session, its PipeWire
//! remote file descriptor, and a `gst-launch-1.0` pipeline that turns that stream into JPEG
//! frames on its stdout.
//!
//! Everything here is Linux-only and behind `CaptureBackend`-shaped functions in `Capture`, so a
//! future native `pipewire-rs` backend (or a macOS/Windows one) replaces this file without
//! touching `main.rs` or `logic.rs`.
//!
//! Nothing is written to disk: the frames exist in memory between the pipe and the JSON line that
//! carries them. Only the portal's restore token is persisted (mode 0600).

#![cfg(target_os = "linux")]

use std::io::Read;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::logic::{self, CompositeLayout, Config, Incoming, ScreenMode, Source, StreamGeometry};

#[derive(Debug, Clone)]
pub struct StreamDescriptor {
    pub node_id: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub source_type: String,
}

pub struct StreamInfo {
    pub node_id: u32,
    pub width: u32,
    pub height: u32,
    pub source_type: String,
    pub token_saved: bool,
    pub screen_mode: ScreenMode,
    pub streams: Vec<StreamDescriptor>,
    pub layout: Option<CompositeLayout>,
}

#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
    pub remediation: Option<String>,
}

impl Failure {
    fn plain(code: &'static str, message: impl Into<String>) -> Failure {
        Failure { code, message: message.into(), remediation: None }
    }
    fn with(code: &'static str, message: impl Into<String>, remediation: impl Into<String>) -> Failure {
        Failure { code, message: message.into(), remediation: Some(remediation.into()) }
    }
}

const PORTALS: &str = "Install the portal for your desktop: xdg-desktop-portal-gnome (GNOME), xdg-desktop-portal-kde (Plasma) or xdg-desktop-portal-wlr (sway/wlroots), plus xdg-desktop-portal.";

const GST_FIX: &str = "Install the GStreamer PipeWire source:\n  Fedora: sudo dnf install gstreamer1-tools gstreamer1-plugins-base gstreamer1-plugins-good pipewire-gstreamer\n  Debian/Ubuntu: sudo apt install gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-pipewire\n  Arch: sudo pacman -S gstreamer gst-plugins-base gst-plugins-good gst-plugin-pipewire";

fn portal_failure(doing: &str, error: ashpd::Error) -> Failure {
    use ashpd::desktop::ResponseError;
    if matches!(error, ashpd::Error::Response(ResponseError::Cancelled)) {
        return Failure::with(
            "portal_denied",
            "screen sharing was declined",
            "Start the call again and allow screen sharing in the desktop dialog.",
        );
    }
    let text = error.to_string();
    if matches!(error, ashpd::Error::PortalNotFound(_)) || text.contains("ServiceUnknown") || text.contains("not found") {
        return Failure::with("portal_missing", format!("this desktop has no screen-cast portal ({doing})"), PORTALS);
    }
    Failure::with(
        "portal_failed",
        format!("could not {doing}: {text}"),
        "Check that xdg-desktop-portal and the backend for your desktop are running: systemctl --user status xdg-desktop-portal.",
    )
}

// ------------------------------------------------------------------ probe

/// What this desktop can do, without asking the user for anything: no session is created and no
/// consent dialog appears.
pub fn probe() -> Value {
    let session_bus = std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() || std::env::var_os("XDG_RUNTIME_DIR").is_some();
    let gst = command_ok("gst-launch-1.0", &["--version"]);
    let pipewiresrc = command_ok("gst-inspect-1.0", &["pipewiresrc"]);
    let single_token = logic::token_path_for(ScreenMode::Single).exists();
    let all_token = logic::token_path_for(ScreenMode::All).exists();
    let token = single_token || all_token;
    if !session_bus {
        return json!({
            "ok": false,
            "backend": "portal-pipewire-gst",
            "portalVersion": Value::Null,
            "pipewiresrc": pipewiresrc,
            "token": token,
            "tokens": { "single": single_token, "all": all_token },
            "supportsAllScreens": true,
            "remediation": "No desktop session bus: screen sharing needs a running desktop (DBUS_SESSION_BUS_ADDRESS or XDG_RUNTIME_DIR).",
        });
    }
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            return json!({
                "ok": false,
                "backend": "portal-pipewire-gst",
                "portalVersion": Value::Null,
                "pipewiresrc": pipewiresrc,
                "token": token,
                "tokens": { "single": single_token, "all": all_token },
                "supportsAllScreens": true,
                "remediation": format!("could not start the portal runtime: {e}"),
            })
        }
    };
    let portal = rt.block_on(ashpd::desktop::screencast::Screencast::new());
    let version = match portal {
        Ok(proxy) => Some(proxy.version()),
        Err(_) => None,
    };
    let remediation = if !gst || !pipewiresrc {
        Some(GST_FIX.to_string())
    } else if version.is_none() {
        Some(PORTALS.to_string())
    } else {
        None
    };
    json!({
        "ok": version.is_some() && gst && pipewiresrc,
        "backend": "portal-pipewire-gst",
        "portalVersion": version,
        "pipewiresrc": pipewiresrc,
        "token": token,
        "tokens": { "single": single_token, "all": all_token },
        "supportsAllScreens": true,
        "remediation": remediation,
    })
}

/// When running inside an AppImage (`APPIMAGE` or `APPDIR` set), AppRun exports `LD_LIBRARY_PATH`
/// and GStreamer plugin paths pointing at the bundled AppDir. Scrub those before spawning the host's
/// system `gst-launch-1.0` / `gst-inspect-1.0` so PipeWire (`pipewiresrc`) resolves cleanly against
/// host libraries instead of failing inside the AppImage sandbox.
fn scrub_appimage_env(cmd: &mut Command) {
    if std::env::var_os("APPIMAGE").is_some() || std::env::var_os("APPDIR").is_some() {
        for var in [
            "LD_LIBRARY_PATH",
            "GST_PLUGIN_SYSTEM_PATH",
            "GST_PLUGIN_SYSTEM_PATH_1_0",
            "GST_PLUGIN_PATH",
            "GST_PLUGIN_PATH_1_0",
            "GST_PLUGIN_SCANNER",
            "GST_PLUGIN_SCANNER_1_0",
        ] {
            cmd.env_remove(var);
        }
    }
}

fn command_ok(program: &str, args: &[&str]) -> bool {
    let mut cmd = Command::new(program);
    scrub_appimage_env(&mut cmd);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn read_token(mode: ScreenMode) -> Option<String> {
    std::fs::read_to_string(logic::token_path_for(mode))
        .ok()
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
}

fn write_token(mode: ScreenMode, token: &str) {
    let path = logic::token_path_for(mode);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(&path, token);
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
}

// ------------------------------------------------------------------ capture

/// A running capture: the portal session, one `gst-launch-1.0` child per selected stream, and the
/// reader threads that feed their frame bytes to the serve loop.
pub struct Capture {
    info: StreamInfo,
    children: Vec<Child>,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
    stopped: bool,
    // Dropped in this order: children first (in `stop`), then PipeWire FDs, then the session,
    // then the runtime that owns its D-Bus connection.
    _pipewires: Vec<OwnedFd>,
    _portal: ashpd::desktop::screencast::Screencast,
    _session: ashpd::desktop::Session<ashpd::desktop::screencast::Screencast>,
    _runtime: tokio::runtime::Runtime,
}

impl Capture {
    /// Ask the portal (one consent dialog per mode, remembered by the restore token), then start
    /// one pipeline per selected stream. Frame chunks and pipeline ends arrive on `out`.
    pub fn open(config: &Config, source: Source, screen_mode: ScreenMode, out: Sender<Incoming>) -> Result<Capture, Failure> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| Failure::plain("portal_failed", format!("could not start the portal runtime: {e}")))?;

        let portal = runtime
            .block_on(ashpd::desktop::screencast::Screencast::new())
            .map_err(|e| portal_failure("open the desktop portal's screen-cast interface", e))?;
        let session = runtime
            .block_on(portal.create_session(Default::default()))
            .map_err(|e| portal_failure("create a screen-cast session", e))?;

        let saved = read_token(screen_mode);
        let mut options = ashpd::desktop::screencast::SelectSourcesOptions::default()
            .set_sources(effective_source_types(source, screen_mode))
            .set_multiple(screen_mode.allows_multiple())
            .set_cursor_mode(ashpd::desktop::screencast::CursorMode::EMBEDDED)
            .set_persist_mode(ashpd::desktop::PersistMode::ExplicitlyRevoked);
        if let Some(token) = saved.as_deref() {
            options = options.set_restore_token(Some(token));
        }
        runtime
            .block_on(portal.select_sources(&session, options))
            .map_err(|e| portal_failure("choose what to share", e))?
            .response()
            .map_err(|e| portal_failure("choose what to share", e))?;

        let started = runtime
            .block_on(portal.start(&session, None, Default::default()))
            .map_err(|e| portal_failure("start screen sharing", e))?
            .response()
            .map_err(|e| portal_failure("start screen sharing", e))?;

        let raw_streams = started.streams();
        if raw_streams.is_empty() {
            return Err(Failure::with(
                "portal_failed",
                "the portal started a screen cast with no stream",
                "Pick one or more monitors in the dialog, then try again.",
            ));
        }

        let mut token_saved = saved.is_some();
        if let Some(token) = started.restore_token() {
            write_token(screen_mode, token);
            token_saved = true;
        }

        let descriptors: Vec<StreamDescriptor> = raw_streams
            .iter()
            .map(|stream| {
                let (x, y) = stream.position().unwrap_or((0, 0));
                let (w, h) = stream.size().unwrap_or((0, 0));
                let st = match stream.source_type() {
                    Some(ashpd::desktop::screencast::SourceType::MONITOR) => "monitor",
                    Some(ashpd::desktop::screencast::SourceType::WINDOW) => "window",
                    Some(_) => "virtual",
                    None => "unknown",
                };
                StreamDescriptor {
                    node_id: stream.pipe_wire_node_id(),
                    x,
                    y,
                    width: w.max(0) as u32,
                    height: h.max(0) as u32,
                    source_type: st.to_string(),
                }
            })
            .collect();

        let multi = descriptors.len() > 1;
        let layout = if multi {
            let geometries: Vec<StreamGeometry> = raw_streams
                .iter()
                .map(|s| StreamGeometry { position: s.position(), size: s.size() })
                .collect();
            Some(CompositeLayout::compute(&geometries, config.max_width, config.max_height))
        } else {
            None
        };

        let stderr_tail = Arc::new(Mutex::new(Vec::new()));
        let mut children = Vec::with_capacity(descriptors.len());
        let mut pipewires = Vec::with_capacity(descriptors.len());

        for (index, desc) in descriptors.iter().enumerate() {
            let pipewire = runtime
                .block_on(portal.open_pipe_wire_remote(&session, Default::default()))
                .map_err(|e| {
                    stop_children(&mut children);
                    portal_failure("open the screen stream", e)
                })?;

            let (bound_w, bound_h) = match &layout {
                Some(l) => {
                    let tile = l.tiles[index];
                    (tile.width, tile.height)
                }
                None => (config.max_width, config.max_height),
            };
            let args = pipeline_args_with_bounds(bound_w, bound_h, config.gst_rate(), config.quality, desc.node_id);

            let mut command = Command::new("gst-launch-1.0");
            scrub_appimage_env(&mut command);
            command
                .arg("-q")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let raw_fd = pipewire.as_raw_fd();
            // Hand this stream's dedicated PipeWire remote socket to the child as fd 3, readable across exec.
            unsafe {
                command.pre_exec(move || {
                    if libc::dup2(raw_fd, 3) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    libc::fcntl(3, libc::F_SETFD, 0);
                    Ok(())
                });
            }
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(e) => {
                    stop_children(&mut children);
                    return Err(Failure::with(
                        "gst_missing",
                        format!("gst-launch-1.0 could not be started: {e}"),
                        GST_FIX,
                    ));
                }
            };

            let stdout = child.stdout.take();
            let stderr = child.stderr.take();

            if let Some(mut stdout) = stdout {
                let out = out.clone();
                std::thread::spawn(move || {
                    let mut buffer = vec![0u8; 64 * 1024];
                    loop {
                        match stdout.read(&mut buffer) {
                            Ok(0) => break,
                            Ok(bytes) => {
                                if out
                                    .send(Incoming::Chunk {
                                        stream_index: index,
                                        data: buffer[..bytes].to_vec(),
                                    })
                                    .is_err()
                                {
                                    break;
                                }
                            }
                            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                    let _ = out.send(Incoming::Ended {
                        stream_index: index,
                        reason: "pipeline_exited".to_string(),
                    });
                });
            }
            if let Some(mut stderr) = stderr {
                let tail = stderr_tail.clone();
                std::thread::spawn(move || {
                    let mut buffer = [0u8; 4096];
                    loop {
                        match stderr.read(&mut buffer) {
                            Ok(0) | Err(_) => break,
                            Ok(bytes) => {
                                let mut tail = tail.lock().unwrap();
                                tail.extend_from_slice(&buffer[..bytes]);
                                let len = tail.len();
                                if len > 4096 {
                                    tail.drain(..len - 4096);
                                }
                            }
                        }
                    }
                });
            }

            children.push(child);
            pipewires.push(pipewire);
        }

        let first = &descriptors[0];
        let (out_width, out_height) = match &layout {
            Some(l) => (l.canvas_width, l.canvas_height),
            None => (first.width, first.height),
        };

        Ok(Capture {
            info: StreamInfo {
                node_id: first.node_id,
                width: out_width,
                height: out_height,
                source_type: first.source_type.clone(),
                token_saved,
                screen_mode,
                streams: descriptors,
                layout,
            },
            children,
            stderr_tail,
            stopped: false,
            _pipewires: pipewires,
            _portal: portal,
            _session: session,
            _runtime: runtime,
        })
    }

    pub fn info(&self) -> &StreamInfo {
        &self.info
    }

    /// The pipeline's last words, for an error event (never frame data).
    pub fn stderr_tail(&self) -> String {
        String::from_utf8_lossy(&self.stderr_tail.lock().unwrap()).trim().to_string()
    }

    /// End every pipeline: `SIGTERM`, then `SIGKILL` if any is still alive after half a second.
    pub fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        stop_children(&mut self.children);
    }
}

fn stop_children(children: &mut [Child]) {
    if children.is_empty() {
        return;
    }
    for child in children.iter() {
        let pid = child.id() as i32;
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        let mut all_done = true;
        for child in children.iter_mut() {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => {}
                Ok(None) => all_done = false,
            }
        }
        if all_done || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    for child in children.iter_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            let pid = child.id() as i32;
            unsafe { libc::kill(pid, libc::SIGKILL) };
            let _ = child.wait();
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop();
    }
}

fn source_types(source: Source) -> ashpd::desktop::screencast::SourceType {
    use ashpd::desktop::screencast::SourceType as T;
    match source {
        Source::Monitor => T::MONITOR,
        Source::Window => T::WINDOW,
        Source::MonitorOrWindow => T::MONITOR | T::WINDOW,
    }
}

/// In "All screens" mode, focus the desktop portal on monitors (unless the caller explicitly asked
/// for windows) so multi-monitor selection is straightforward on both 1-screen and multi-screen PCs.
fn effective_source_types(source: Source, mode: ScreenMode) -> ashpd::desktop::screencast::SourceType {
    use ashpd::desktop::screencast::SourceType as T;
    match (mode, source) {
        (ScreenMode::All, Source::MonitorOrWindow) => T::MONITOR,
        _ => source_types(source),
    }
}

/// `pipewiresrc` → scaled raw video → at most `fps` a second → JPEG on stdout.
/// Returned as individual argv tokens because `gst-launch-1.0` parses each argument separately
/// (passing the whole pipeline as one argv string fails with `WARNING: erroneous pipeline: syntax error`).
fn pipeline_args_with_bounds(max_width: u32, max_height: u32, gst_rate: u32, quality: u8, node_id: u32) -> Vec<String> {
    vec![
        "pipewiresrc".to_string(),
        "fd=3".to_string(),
        format!("path={node_id}"),
        "do-timestamp=true".to_string(),
        "keepalive-time=1000".to_string(),
        "!".to_string(),
        "videoconvert".to_string(),
        "!".to_string(),
        "videoscale".to_string(),
        "method=bilinear".to_string(),
        "!".to_string(),
        format!("video/x-raw,width=[1,{max_width}],height=[1,{max_height}],pixel-aspect-ratio=1/1"),
        "!".to_string(),
        "videorate".to_string(),
        "drop-only=true".to_string(),
        format!("max-rate={gst_rate}"),
        "!".to_string(),
        "jpegenc".to_string(),
        format!("quality={quality}"),
        "!".to_string(),
        "fdsink".to_string(),
        "fd=1".to_string(),
    ]
}

#[cfg(test)]
fn pipeline(config: &Config, node_id: u32) -> String {
    pipeline_args_with_bounds(config.max_width, config.max_height, config.gst_rate(), config.quality, node_id).join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pipeline_carries_the_fd_the_node_and_the_limits() {
        let config = Config { fps: 1.0, max_width: 1280, max_height: 720, quality: 65, ..Config::default() };
        let args = pipeline_args_with_bounds(config.max_width, config.max_height, config.gst_rate(), config.quality, 73);
        assert!(args.len() > 10, "pipeline must be split into separate gst-launch-1.0 argv tokens");
        assert!(args.iter().all(|a| !a.contains(' ')), "no single argv token should contain spaces: {args:?}");
        assert_eq!(args.iter().filter(|a| a.as_str() == "!").count(), 6, "each '!' must be its own argv token");
        let line = pipeline(&config, 73);
        assert!(line.contains("fd=3"), "{line}");
        assert!(line.contains("path=73"), "{line}");
        assert!(line.contains("width=[1,1280]"), "{line}");
        assert!(line.contains("height=[1,720]"), "{line}");
        assert!(line.contains("max-rate=1"), "{line}");
        assert!(line.contains("jpegenc quality=65"), "{line}");
        assert!(line.contains("fdsink fd=1"), "{line}");
        assert!(!line.contains("filesink"), "a frame is never written to a file");
        assert!(!line.contains("multifilesink"), "a frame is never written to a file");
    }

    #[test]
    fn a_source_maps_to_the_portal_types_it_needs() {
        use ashpd::desktop::screencast::SourceType as T;
        assert_eq!(source_types(Source::Monitor), T::MONITOR);
        assert_eq!(source_types(Source::Window), T::WINDOW);
        assert_eq!(source_types(Source::MonitorOrWindow), T::MONITOR | T::WINDOW);
        assert_eq!(effective_source_types(Source::MonitorOrWindow, ScreenMode::All), T::MONITOR);
        assert_eq!(effective_source_types(Source::MonitorOrWindow, ScreenMode::Single), T::MONITOR | T::WINDOW);
        assert_eq!(effective_source_types(Source::Window, ScreenMode::All), T::WINDOW);
    }
}

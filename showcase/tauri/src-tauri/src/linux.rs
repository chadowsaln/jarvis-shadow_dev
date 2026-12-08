// Linux: which kind of session this is, and the parts of the shell that are GTK, X11 or D-Bus underneath.
//
// Every window is an X11 window, also on Wayland (through XWayland): a Wayland app can't place a window, keep it
// on top or see the cursor over other apps, and the overlay needs all three. So on a Wayland session GTK is told to
// use X11 before it starts, and the code that places windows is the same everywhere. What Wayland still takes away
// (the cursor over other apps, global shortcuts, grabbing the screen) is handled per feature below.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Session {
    X11,
    Wayland,
}

impl Session {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Session::X11 => "x11",
            Session::Wayland => "wayland",
        }
    }
}

/// Wayland when the session says so or a Wayland display is set (XWayland's DISPLAY is set there too, so it can't
/// decide). The voice helper uses the same rule (voice-win/src/keys.rs).
fn session_from(session_type: Option<&str>, wayland_display: Option<&str>) -> Session {
    let wayland = session_type.is_some_and(|s| s.eq_ignore_ascii_case("wayland")) || wayland_display.is_some_and(|s| !s.is_empty());
    if wayland { Session::Wayland } else { Session::X11 }
}

static SESSION: OnceLock<Session> = OnceLock::new();

pub(crate) fn session() -> Session {
    *SESSION.get().unwrap_or(&Session::X11)
}

/// Whether global shortcuts can be held in this session. X11 only: Wayland gives apps no global key grabs, so
/// there the user binds `roamies --summon` and the other commands in the desktop's keyboard settings instead
/// (the sidecar reports the same rule as hotkeys:false and the setup guide shows the commands).
pub(crate) fn hotkeys_usable(session: Session) -> bool {
    matches!(session, Session::X11)
}

/// First thing in main, before GTK starts and before any other thread exists.
pub(crate) fn init() {
    let env = |k: &str| std::env::var(k).ok();
    let s = session_from(env("XDG_SESSION_TYPE").as_deref(), env("WAYLAND_DISPLAY").as_deref());
    let _ = SESSION.set(s);
    if s == Session::Wayland {
        if env("DISPLAY").is_some_and(|d| !d.is_empty()) {
            std::env::set_var("GDK_BACKEND", "x11");
        } else {
            eprintln!(
                "JARVIS V2 needs XWayland on this Wayland session, but DISPLAY is not set: windows can't be placed or kept on top without it.\n\
                 Hyprland: add `exec-once = Xwayland` to ~/.config/hypr/hyprland.conf and restart the session.\n\
                 Other compositors: enable XWayland if it is off, or start the app with `DISPLAY=:0 jarvis_v2`.\n\
                 The app keeps running with reduced window control until then."
            );
        }
    }
}

fn trace() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("ROAMIES_TRACE").is_some())
}

// ---------- click-through by region ----------

/// The page's click areas ([x, y, w, h, …] in CSS px) as whole-pixel rectangles: bad numbers and empty ones are
/// dropped, and a runaway list is cut off (a shape with thousands of pieces helps nobody).
fn hit_rects(flat: &[f64]) -> Vec<(i32, i32, i32, i32)> {
    const MAX: usize = 600;
    const LIMIT: f64 = 100_000.0;
    flat.chunks_exact(4)
        .filter(|r| r.iter().all(|v| v.is_finite() && v.abs() < LIMIT) && r[2] >= 1.0 && r[3] >= 1.0)
        .map(|r| (r[0].floor() as i32, r[1].floor() as i32, r[2].ceil() as i32, r[3].ceil() as i32))
        .take(MAX)
        .collect()
}

/// Makes the rectangles the overlay's input shape: clicks land on them and pass through everywhere else. No cursor
/// tracking is involved, so it works on Wayland too, where the cursor can't be seen over other apps.
pub(crate) fn set_hit_rects(window: &tauri::WebviewWindow, flat: &[f64]) {
    use gtk::cairo::{RectangleInt, Region};
    use gtk::prelude::WidgetExt;
    let rects = hit_rects(flat);
    // ROAMIES_TRACE=1: the shape goes to stderr, for checking click-through from outside (and for bug reports).
    if trace() {
        eprintln!("hit rects: {rects:?}");
    }
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Some(win) = w.gtk_window().ok().and_then(|g| g.window()) else { return };
        // GDK works in the same logical pixels as the page.
        let list: Vec<RectangleInt> = rects.iter().map(|&(x, y, w, h)| RectangleInt::new(x, y, w, h)).collect();
        let region = Region::create_rectangles(&list);
        win.input_shape_combine_region(&region, 0, 0);
        // No compositor (a bare X11 window manager): the transparent parts would draw black over the whole screen,
        // so the window is cut down to the same rectangles.
        if !win.screen().is_composited() {
            win.shape_combine_region(Some(&region), 0, 0);
        }
    });
}

// ---------- keyboard focus ----------

/// _NET_ACTIVE_WINDOW's data for a request from a pager or taskbar (source 2), with no timestamp. GTK sends one
/// from the app (source 1), which KWin's focus-stealing prevention turns down once another app has had a keypress,
/// such as the shortcut that ran `roamies --ask`: the field shows but its keys go to the other app.
fn activation_request() -> [u32; 5] {
    [2, 0, 0, 0, 0]
}

/// Ask the window manager to give the overlay the keyboard, as a taskbar click would. Wayland sessions too: the
/// window is XWayland's.
pub(crate) fn activate(window: &tauri::WebviewWindow) {
    use gtk::glib::prelude::ObjectExt;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::WidgetExt;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ClientMessageEvent, ConnectionExt, EventMask};
    extern "C" {
        fn gdk_x11_window_get_xid(window: *mut gtk::gdk::ffi::GdkWindow) -> std::os::raw::c_ulong;
    }
    static CONN: OnceLock<Option<(x11rb::rust_connection::RustConnection, u32, u32)>> = OnceLock::new();
    let Some(win) = window.gtk_window().ok().and_then(|g| g.window()) else { return };
    if win.display().type_().name() != "GdkX11Display" {
        return;
    }
    // SAFETY: an X11 GdkWindow (checked above), alive for the call.
    let xid = unsafe { gdk_x11_window_get_xid(win.to_glib_none().0) };
    let Some((conn, root, atom)) = CONN
        .get_or_init(|| {
            let (conn, screen) = x11rb::connect(None).ok()?;
            let root = conn.setup().roots.get(screen)?.root;
            let atom = conn.intern_atom(false, b"_NET_ACTIVE_WINDOW").ok()?.reply().ok()?.atom;
            Some((conn, root, atom))
        })
        .as_ref()
    else {
        return;
    };
    // GTK's connection must have told the server the window now takes focus before ours asks for it.
    if let Some(d) = gtk::gdk::Display::default() {
        d.sync();
    }
    let ev = ClientMessageEvent::new(32, xid as u32, *atom, activation_request());
    let _ = conn.send_event(false, *root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, ev);
    let _ = conn.flush();
}

// ---------- the pointer (X11 sessions) ----------

/// One X connection for the pointer and the keys: its root window and the keycodes of the modifier keys. None on
/// Wayland, where neither can be seen over other apps (the sidecar asks for no click waits and no tap shortcut there).
struct X {
    conn: x11rb::rust_connection::RustConnection,
    root: u32,
    modifiers: Vec<u8>,
}

fn x() -> Option<&'static X> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt;
    static X11: OnceLock<Option<X>> = OnceLock::new();
    if session() != Session::X11 {
        return None;
    }
    X11.get_or_init(|| {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let modifiers = conn.get_modifier_mapping().ok().and_then(|c| c.reply().ok()).map(|r| r.keycodes).unwrap_or_default();
        Some(X { conn, root, modifiers })
    })
    .as_ref()
}

/// The pointer's button and modifier state, whichever window has the keyboard (0 when it can't be read).
fn pointer_mask() -> u16 {
    use x11rb::protocol::xproto::ConnectionExt;
    x().and_then(|x| x.conn.query_pointer(x.root).ok()?.reply().ok()).map_or(0, |r| u16::from(r.mask))
}

/// Whether the left mouse button is down right now, anywhere on screen: a drawing waiting for a click polls it.
/// X11 sessions only. On Wayland the pointer can't be seen over other apps, and the sidecar asks for no such waits.
pub(crate) fn left_button_down() -> bool {
    // Button1 in the pointer's button and modifier state.
    pointer_mask() & 0x100 != 0
}

/// X11's modifier state (Shift 1, Control 4, Mod1 = Alt 8, Mod4 = Super 64) as tap.rs bits. Mod5 (AltGr) is a
/// modifier no pair uses; Lock and Num Lock (Mod2) are states, not keys held.
fn mods_from_x11(mask: u16) -> u8 {
    use crate::tap::{COMMAND, CONTROL, OPTION, OTHER_MOD, SHIFT};
    [(0x04, CONTROL), (0x08, OPTION), (0x01, SHIFT), (0x40, COMMAND), (0x80, OTHER_MOD)]
        .iter()
        .filter(|(bit, _)| mask & bit != 0)
        .fold(0, |m, (_, b)| m | b)
}

/// Any key held that isn't a modifier: X11's key bitmap (one bit per keycode), less the keycodes in its modifier map.
fn other_key(keymap: &[u8], modifiers: &[u8]) -> bool {
    (8..keymap.len() * 8).any(|k| keymap[k / 8] & (1 << (k % 8)) != 0 && !modifiers.contains(&(k as u8)))
}

/// For the type-to-ask tap (tap.rs): the modifiers held, and whether a mouse button is down or, when `keys` is
/// set (one more round trip, so only while a tap is under way), any other key. X11 sessions only.
pub(crate) fn keys_state(keys: bool) -> (u8, bool) {
    use x11rb::protocol::xproto::ConnectionExt;
    let mask = pointer_mask();
    // Buttons 1 to 5 are bits 8 to 12 of the state.
    let other = mask & 0x1f00 != 0
        || (keys && x().is_some_and(|x| x.conn.query_keymap().ok().and_then(|c| c.reply().ok()).is_some_and(|r| other_key(&r.keys, &x.modifiers))));
    (mods_from_x11(mask), other)
}

/// Parse X11 WM_CLASS (`instance\0Class\0`) into the class name (falling back to instance).
fn parse_wm_class(bytes: &[u8]) -> String {
    let parts: Vec<&str> = bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .filter_map(|s| std::str::from_utf8(s).ok())
        .collect();
    parts.last().or_else(|| parts.first()).copied().unwrap_or("").to_string()
}

/// Optional X11 fallback for Live Screen Call privacy guard: reads _NET_ACTIVE_WINDOW's WM_CLASS and title.
/// On Wayland the sidecar queries AT-SPI directly first and only falls back here when needed.
pub(crate) fn active_window() -> Option<(String, String)> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt};
    let (conn, screen) = x11rb::connect(None).ok()?;
    let root = conn.setup().roots.get(screen)?.root;
    let active_atom = conn.intern_atom(false, b"_NET_ACTIVE_WINDOW").ok()?.reply().ok()?.atom;
    let prop = conn.get_property(false, root, active_atom, AtomEnum::WINDOW, 0, 1).ok()?.reply().ok()?;
    let win = prop.value32()?.next().filter(|&w| w != 0)?;
    let class_prop = conn.get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 256).ok()?.reply().ok();
    let app = class_prop.map(|p| parse_wm_class(&p.value)).unwrap_or_default();
    let utf8_atom = conn.intern_atom(false, b"UTF8_STRING").ok().and_then(|c| c.reply().ok()).map(|r| r.atom);
    let net_name_atom = conn.intern_atom(false, b"_NET_WM_NAME").ok().and_then(|c| c.reply().ok()).map(|r| r.atom);
    let title = net_name_atom
        .and_then(|a| utf8_atom.and_then(|u| conn.get_property(false, win, a, u, 0, 512).ok()?.reply().ok()))
        .and_then(|p| String::from_utf8(p.value).ok())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn.get_property(false, win, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 512)
                .ok()?
                .reply()
                .ok()
                .map(|p| String::from_utf8_lossy(&p.value).into_owned())
        })
        .unwrap_or_default();
    if app.is_empty() && title.is_empty() {
        None
    } else {
        Some((app, title))
    }
}

// ---------- screenshots ----------

/// Claude's own cap on a picture's long side: a bigger one is shrunk again on its way and its coordinates drift.
const SHOT_MAX: i32 = 1568;

/// A picture's size shrunk to fit `max` on its long side (never enlarged).
fn fit(w: i32, h: i32, max: i32) -> (i32, i32) {
    let long = w.max(h);
    if long <= max || long <= 0 {
        return (w, h);
    }
    let k = max as f64 / long as f64;
    (((w as f64 * k).round() as i32).max(1), ((h as f64 * k).round() as i32).max(1))
}

/// The rectangle round every screen, from each one's [x, y, w, h].
fn union_bounds(screens: &[[f64; 4]]) -> [f64; 4] {
    let Some(first) = screens.first() else { return [0.0; 4] };
    let (mut x0, mut y0, mut x1, mut y1) = (first[0], first[1], first[0] + first[2], first[1] + first[3]);
    for s in &screens[1..] {
        x0 = x0.min(s[0]);
        y0 = y0.min(s[1]);
        x1 = x1.max(s[0] + s[2]);
        y1 = y1.max(s[1] + s[3]);
    }
    [x0, y0, x1 - x0, y1 - y0]
}

/// The whole desktop in the overlay's points (the units of safe_js's origin): what a screenshot covers, so the
/// sidecar can turn a pixel of the picture into a place on screen.
fn desktop_bounds(app: &AppHandle) -> [f64; 4] {
    let screens: Vec<[f64; 4]> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            [m.position().x as f64 / s, m.position().y as f64 / s, m.size().width as f64 / s, m.size().height as f64 / s]
        })
        .collect();
    union_bounds(&screens)
}

/// Where the desktop portal will answer a request made with this token: the caller's bus name (":1.42") without
/// its colon and with dots as underscores, then the token.
fn portal_request_path(unique_name: &str, token: &str) -> String {
    format!("/org/freedesktop/portal/desktop/request/{}/{token}", unique_name.trim_start_matches(':').replace('.', "_"))
}

/// The file a file:// link names (the portal answers with one), percent-escapes undone. None for anything else.
fn file_uri_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    // An empty host or "localhost", then an absolute path.
    let path = rest.strip_prefix("localhost").unwrap_or(rest);
    if !path.starts_with('/') {
        return None;
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(a), Some(b)) => {
                out.push((a * 16 + b) as u8);
                i += 3;
            }
            (c, _, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok().map(PathBuf::from)
}

/// Shrinks the picture to Claude's cap and writes it as a JPEG. Returns its final size in pixels.
fn save_fitted(shot: &gtk::gdk_pixbuf::Pixbuf, file: &str) -> Result<(i32, i32), String> {
    let (w, h) = fit(shot.width(), shot.height(), SHOT_MAX);
    let out = if (w, h) == (shot.width(), shot.height()) { Some(shot.clone()) } else { shot.scale_simple(w, h, gtk::gdk_pixbuf::InterpType::Bilinear) };
    let out = out.ok_or("the screenshot couldn't be resized")?;
    out.savev(file, "jpeg", &[("quality", "85")]).map_err(|e| e.to_string())?;
    Ok((w, h))
}

/// X11: the root window holds the whole screen as the user sees it. Main thread only.
fn grab_root() -> Result<gtk::gdk_pixbuf::Pixbuf, String> {
    use gtk::gdk::prelude::WindowExtManual;
    let root = gtk::gdk::Window::default_root_window();
    root.pixbuf(0, 0, root.width(), root.height()).ok_or_else(|| "the X server didn't hand over the screen".to_string())
}

/// Wayland/XDG: only the desktop's own portal may read the screen. It writes a picture and answers with a link to
/// it; some desktops ask the user first, each time or once. interactive=true lets the user pick screen/window/area
/// when the portal supports it.
fn portal_screenshot(interactive: bool) -> Result<PathBuf, String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value as V};
    static N: AtomicU32 = AtomicU32::new(0);
    const NO_PORTAL: &str = "This desktop has no screenshot portal (install xdg-desktop-portal and the one for your desktop, e.g. xdg-desktop-portal-gnome, xdg-desktop-portal-kde, xdg-desktop-portal-wlr or xdg-desktop-portal-hyprland).";
    let err = |e: zbus::Error| e.to_string();
    let conn = Connection::session().map_err(err)?;
    let token = format!("roamies_{}_{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
    let me = conn.unique_name().map(|n| n.to_string()).ok_or("no session bus name")?;
    // Listen for the answer before asking, so a quick one isn't missed.
    let request = Proxy::new(&conn, "org.freedesktop.portal.Desktop", portal_request_path(&me, &token), "org.freedesktop.portal.Request").map_err(err)?;
    let mut answers = request.receive_signal("Response").map_err(err)?;
    let portal = Proxy::new(&conn, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Screenshot").map_err(err)?;
    let mut options: HashMap<&str, V> = HashMap::new();
    options.insert("handle_token", V::from(token.as_str()));
    options.insert("interactive", V::from(interactive));
    options.insert("modal", V::from(interactive));
    let _handle: OwnedObjectPath = portal.call("Screenshot", &("", options)).map_err(|e| match e {
        zbus::Error::MethodError(..) | zbus::Error::InterfaceNotFound => NO_PORTAL.to_string(),
        e => format!("{NO_PORTAL} ({e})"),
    })?;
    // The answer can take as long as the user takes with the desktop's "allow this?" dialog.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(answers.next());
    });
    let timeout = if interactive { 120 } else { 60 };
    let msg = rx.recv_timeout(Duration::from_secs(timeout)).map_err(|_| "The desktop didn't answer the screenshot request.".to_string())?.ok_or("The screenshot request was dropped.")?;
    let (code, results): (u32, HashMap<String, OwnedValue>) = msg.body().deserialize().map_err(err)?;
    if code != 0 {
        return Err(if code == 1 { "The screenshot wasn't allowed (the desktop asked, and the answer was no).".into() } else { "The desktop couldn't take the screenshot.".into() });
    }
    let uri = results.get("uri").and_then(|v| v.downcast_ref::<&str>().ok()).ok_or("the portal sent no picture")?;
    file_uri_path(uri).ok_or_else(|| "the portal sent a link that isn't a file".to_string())
}

/// Overlays go clear for a moment so the Roamie isn't in its own screenshot (macOS and Windows leave them out of
/// captures instead). Main thread only.
fn fade_overlays(app: &AppHandle, opacity: f64) {
    use gtk::prelude::WidgetExt;
    for (label, w) in app.webview_windows() {
        if crate::is_overlay(&label) {
            if let Ok(g) = w.gtk_window() {
                g.set_opacity(opacity);
            }
        }
    }
}

/// The sidecar's screenshot: into `file` (a JPEG, shrunk to Claude's cap). Replies screenshot_done with the
/// picture's size in pixels and the part of the desktop it covers, or with what went wrong.
/// On Wayland/XDG sessions this uses the Screenshot portal (interactive lets the user pick screen/window/area when supported).
pub(crate) fn screenshot(app: &AppHandle, id: Value, file: String, interactive: bool) {
    let done = |app: &AppHandle, id: &Value, r: Result<(i32, i32), String>| {
        let msg = match r {
            Ok((w, h)) => json!({ "type": "screenshot_done", "id": id, "ok": true, "pixels": [w, h], "bounds": desktop_bounds(app) }),
            Err(e) => json!({ "type": "screenshot_done", "id": id, "ok": false, "error": e }),
        };
        crate::to_sidecar(app, &msg);
    };
    // Long enough for the compositor to draw a frame without the overlays.
    const CLEAR: Duration = Duration::from_millis(150);
    fade_overlays(app, 0.0);
    let app = app.clone();
    if session() == Session::X11 && !interactive {
        gtk::glib::timeout_add_local_once(CLEAR, move || {
            let shot = grab_root();
            fade_overlays(&app, 1.0);
            done(&app, &id, shot.and_then(|p| save_fitted(&p, &file)));
        });
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(CLEAR);
        // Prefer portal on Wayland and for interactive/window picks; also works on X11 sessions with a portal.
        let shot = portal_screenshot(interactive);
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || fade_overlays(&app2, 1.0));
        let r = shot.and_then(|path| {
            let loaded = gtk::gdk_pixbuf::Pixbuf::from_file(&path).map_err(|e| e.to_string());
            // The portal keeps its picture (in Pictures, on most desktops): this one was only for the question asked.
            remove_portal_file(&path);
            loaded.and_then(|p| save_fitted(&p, &file))
        });
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || done(&app2, &id, r));
    });
}

fn remove_portal_file(path: &Path) {
    if path.is_file() {
        let _ = std::fs::remove_file(path);
    }
}

// ---------- clipboard ----------

/// Copies text through GTK (no xclip or wl-copy needed; XWayland hands it on to Wayland apps). Main thread only.
pub(crate) fn set_clipboard(text: &str) {
    let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    clipboard.set_text(text);
    clipboard.store();
}

// ---------- Open at Login, updates ----------

/// The AppImage this copy runs from (the AppImage runtime sets APPIMAGE to the file), if it is one.
pub(crate) fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file())
}

/// A program path as one quoted argument of a desktop entry's Exec line. Inside the quotes, `"`, `` ` ``, `$` and
/// `\` take a backslash, and every backslash is doubled again because Exec is a string value; `%` starts a field
/// code, so it's doubled too. None for a path a desktop entry can't hold (a line break).
fn exec_quoted(path: &str) -> Option<String> {
    if path.is_empty() || path.contains(['\n', '\r']) {
        return None;
    }
    let mut out = String::from("\"");
    for c in path.chars() {
        match c {
            '"' | '`' | '$' => {
                out.push_str("\\\\");
                out.push(c);
            }
            '\\' => out.push_str("\\\\\\\\"),
            '%' => out.push_str("%%"),
            c => out.push(c),
        }
    }
    out.push('"');
    Some(out)
}

/// The XDG autostart entry that starts JARVIS V2 when the user logs in.
fn autostart_entry(program: &str) -> Option<String> {
    let exec = exec_quoted(program)?;
    Some(format!("[Desktop Entry]\nType=Application\nName=JARVIS V2\nComment=AI Agent + Computer Control + Perception + Memory + Skills + Security\nExec={exec}\nIcon=jarvis-v2\nTerminal=false\nX-GNOME-Autostart-enabled=true\nX-KDE-autostart-after=panel\n"))
}

/// Whether an autostart entry is switched on: desktops' own "startup apps" settings switch one off by adding
/// Hidden=true (or GNOME's own key) rather than deleting it.
fn autostart_on(entry: &str) -> bool {
    !entry.lines().map(|l| l.trim().to_ascii_lowercase().replace(' ', "")).any(|l| l == "hidden=true" || l == "x-gnome-autostart-enabled=false")
}

fn autostart_file() -> Option<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p| p.is_absolute()).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(config.join("autostart").join("jarvis-v2.desktop"))
}

/// Open at Login: an entry in ~/.config/autostart, which GNOME, KDE and the other XDG desktops all run. It starts
/// the AppImage file when this is one (its inner binary lives in a mount that's gone after it quits), else this
/// binary. `set`: None just reports. Returns (supported, on).
pub(crate) fn login_item(set: Option<bool>, installed: bool) -> (bool, bool) {
    let program = appimage().or_else(|| std::env::current_exe().ok());
    let (Some(file), Some(entry)) = (autostart_file(), program.and_then(|p| autostart_entry(&p.to_string_lossy()))) else { return (false, false) };
    if !installed {
        return (false, false);
    }
    match set {
        Some(true) => {
            if let Some(dir) = file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(e) = std::fs::write(&file, entry) {
                eprintln!("open at login: {e}");
            }
        }
        Some(false) => {
            let _ = std::fs::remove_file(&file);
        }
        None => {}
    }
    (true, std::fs::read_to_string(&file).is_ok_and(|e| autostart_on(&e)))
}

/// The program as a shell word, for commands people bind to keys (`<this> --talk`): plain `roamies` when that's
/// what the package installed on PATH, else the AppImage or binary's full path, single-quoted if it needs it.
fn launch_word(program: &str) -> String {
    if program == "/usr/bin/jarvis_v2" || program == "/usr/local/bin/jarvis_v2" {
        return "jarvis_v2".into();
    }
    if program == "/usr/bin/roamies" || program == "/usr/local/bin/roamies" {
        return "roamies".into();
    }
    if program.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+".contains(c)) {
        return program.into();
    }
    format!("'{}'", program.replace('\'', "'\\''"))
}

pub(crate) fn launch_command() -> String {
    let program = appimage().or_else(|| std::env::current_exe().ok()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "roamies".into());
    launch_word(&program)
}

// ---------- self-managed AppImage ----------
// A copy installed from a .deb or .rpm can't swap itself: the package manager owns those files. It keeps an AppImage
// of its own instead, in the user's data folder, and starts that after an update; from then on it is an AppImage and
// every later update is the same in-place swap (and restart) an AppImage always does.

fn home_data_dir() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
}

/// The AppImage a .deb/.rpm copy keeps for itself, or None when there's no home folder to put it in.
pub(crate) fn managed_appimage() -> Option<PathBuf> {
    home_data_dir().map(|d| d.join("jarvis-v2").join("jarvis.AppImage"))
}

/// The version written beside that AppImage, so a startup can tell whether it is the newer one.
fn managed_version_file(appimage: &Path) -> PathBuf {
    appimage.with_extension("version")
}

/// Is `a` a later dotted version than `b`? (`0.1.10` is later than `0.1.9`.)
pub(crate) fn newer(a: &str, b: &str) -> bool {
    let pa: Vec<u64> = a.trim().split('.').map(|n| n.parse().unwrap_or(0)).collect();
    let pb: Vec<u64> = b.trim().split('.').map(|n| n.parse().unwrap_or(0)).collect();
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (*pa.get(i).unwrap_or(&0), *pb.get(i).unwrap_or(&0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// Where per-user desktop entries live: one there shadows the package's entry of the same name.
fn applications_dir() -> Option<PathBuf> {
    home_data_dir().map(|d| d.join("applications"))
}

fn app_menu_entry(program: &str) -> Option<String> {
    let exec = exec_quoted(program)?;
    Some(format!("[Desktop Entry]\nType=Application\nName=JARVIS V2\nComment=AI Agent + Computer Control + Perception + Memory + Skills + Security\nExec={exec}\nIcon=jarvis_v2\nTerminal=false\nStartupWMClass=jarvis_v2\n"))
}

/// Writes a downloaded, signature-checked AppImage as this copy's own: it lands in the user's data folder, the app
/// menu points at it (a user-level entry shadows the package's own), and Open at Login follows it too. Returns the
/// file, ready to start with [`relaunch_after_exit`].
pub(crate) fn install_managed_appimage(bytes: &[u8], version: &str) -> std::io::Result<PathBuf> {
    let dir = managed_appimage()
        .and_then(|f| f.parent().map(Path::to_path_buf))
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "there's no home folder to install into"))?;
    let file = write_appimage(&dir, bytes, version)?;
    if let (Some(dir), Some(entry)) = (applications_dir(), app_menu_entry(&file.to_string_lossy())) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("JARVIS V2.desktop"), entry);
    }
    // The autostart entry aims at whatever this copy starts from; left alone it would keep starting the package's.
    if let Some(entry_file) = autostart_file() {
        if std::fs::read_to_string(&entry_file).is_ok_and(|e| autostart_on(&e)) {
            if let Some(entry) = autostart_entry(&file.to_string_lossy()) {
                let _ = std::fs::write(&entry_file, entry);
            }
        }
    }
    Ok(file)
}

/// Puts `bytes` at `<dir>/jarvis.AppImage`, executable, with the version beside it. Written next to it and renamed
/// over it, so a half-written file is never started.
fn write_appimage(dir: &Path, bytes: &[u8], version: &str) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(dir)?;
    let file = dir.join("jarvis.AppImage");
    let tmp = dir.join("jarvis.AppImage.new");
    std::fs::write(&tmp, bytes)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&tmp, &file)?;
    std::fs::write(managed_version_file(&file), version)?;
    Ok(file)
}

/// Starts `file` once this process has let go of the single-instance lock: a second launch inside that second would
/// hand its arguments to the old copy and quit, so the new one waits for the old one to go. Detached from this one.
pub(crate) fn relaunch_after_exit(file: &Path) {
    let _ = std::process::Command::new("sh")
        .arg("-c")
        .arg("sleep 1; exec \"$0\"")
        .arg(file)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// When this is a .deb/.rpm copy and its own AppImage is newer, that file: a launch of the old copy (a pinned icon,
/// Open at Login, the package's menu entry) hands over to the update instead of asking to download again.
pub(crate) fn managed_handoff(running: &str) -> Option<PathBuf> {
    if appimage().is_some() {
        return None;
    }
    let file = managed_appimage()?;
    let version = std::fs::read_to_string(managed_version_file(&file)).ok()?;
    (file.is_file() && newer(&version, running)).then_some(file)
}

/// What to change so a program from the system (Node running the sidecar, and everything it starts) doesn't run with
/// the AppImage's environment. The AppImage launcher points LD_LIBRARY_PATH, PATH, GTK_*, GST_*, PYTHON* and more at
/// its mount; the system Node then loads the bundled libcrypto, fails (`OPENSSL_3.4.0 not found`) before saying a
/// word, and the shell waits out its handshake. Each variable that names a mount loses those entries, or goes when
/// nothing else is left. Mounts are this copy's APPDIR and any `/.mount_` dir (an AppImage started from another one).
fn host_env_changes(vars: impl Iterator<Item = (String, String)>, appdir: Option<&str>) -> Vec<(String, Option<String>)> {
    let appdir = appdir.map(|d| d.trim_end_matches('/')).filter(|d| !d.is_empty());
    let in_mount = |p: &str| p.contains("/.mount_") || appdir.is_some_and(|d| p == d || p.starts_with(&format!("{d}/")));
    vars.filter(|(_, v)| v.split(':').any(in_mount))
        .map(|(k, v)| {
            let kept: Vec<&str> = v.split(':').filter(|p| !p.is_empty() && !in_mount(p)).collect();
            (k, (!kept.is_empty()).then(|| kept.join(":")))
        })
        .collect()
}

pub(crate) fn host_env(cmd: &mut std::process::Command) {
    let appdir = std::env::var("APPDIR").ok();
    for (k, v) in host_env_changes(std::env::vars(), appdir.as_deref()) {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
}

// ---------- Wayland GlobalShortcuts portal (KDE Plasma / GNOME / Hyprland) ----------

/// Whether the desktop offers `org.freedesktop.portal.GlobalShortcuts` on the session bus.
/// Checked once and cached: lets Wayland sessions bind the talk function key (e.g. F8) natively
/// without X11 key grabs.
pub(crate) fn portal_global_shortcuts_available() -> bool {
    static AVAIL: OnceLock<bool> = OnceLock::new();
    *AVAIL.get_or_init(|| {
        use zbus::blocking::{Connection, Proxy};
        let Ok(conn) = Connection::session() else { return false };
        let Ok(proxy) = Proxy::new(
            &conn,
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.GlobalShortcuts",
        ) else {
            return false;
        };
        proxy.get_property::<u32>("version").is_ok()
    })
}

struct WaylandShortcutState {
    accel: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    session_path: Option<String>,
}

static WAYLAND_TALK: std::sync::Mutex<Option<WaylandShortcutState>> = std::sync::Mutex::new(None);

fn close_portal_session(path: &str) {
    use zbus::blocking::{Connection, Proxy};
    if let Ok(conn) = Connection::session() {
        if let Ok(p) = Proxy::new(&conn, "org.freedesktop.portal.Desktop", path, "org.freedesktop.portal.Session") {
            let _: Result<(), _> = p.call("Close", &());
        }
    }
}

/// Registers (or clears) the talk function key (e.g. "F8") via `org.freedesktop.portal.GlobalShortcuts`.
/// Runs asynchronously on a dedicated D-Bus signal thread so the GTK main thread never blocks.
pub(crate) fn set_wayland_talk_key(app: &AppHandle, accel: &str) -> Result<(), String> {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let accel = accel.trim().to_string();
    {
        let mut slot = WAYLAND_TALK.lock().unwrap();
        if let Some(cur) = slot.as_ref() {
            if cur.accel == accel {
                return Ok(());
            }
            cur.stop.store(true, Ordering::SeqCst);
            if let Some(sp) = cur.session_path.as_deref() {
                close_portal_session(sp);
            }
        }
        if accel.is_empty() {
            *slot = None;
            return Ok(());
        }
    }
    if !portal_global_shortcuts_available() {
        return Err("Desktop GlobalShortcuts portal is unavailable".to_string());
    }
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut slot = WAYLAND_TALK.lock().unwrap();
        *slot = Some(WaylandShortcutState {
            accel: accel.clone(),
            stop: stop.clone(),
            session_path: None,
        });
    }
    let app = app.clone();
    let accel_owned = accel.clone();
    std::thread::Builder::new()
        .name("jarvis-portal-shortcuts".into())
        .spawn(move || {
            if let Err(e) = run_wayland_talk_shortcut(&app, &accel_owned, &stop) {
                if !stop.load(Ordering::SeqCst) {
                    eprintln!("wayland talkKey {accel_owned}: {e}");
                    let mut slot = WAYLAND_TALK.lock().unwrap();
                    if slot.as_ref().is_some_and(|s| Arc::ptr_eq(&s.stop, &stop)) {
                        *slot = None;
                    }
                    crate::to_sidecar(
                        &app,
                        &json!({ "type": "keybind_error", "which": "talkKey", "accel": accel_owned, "error": e }),
                    );
                }
            }
        })
        .map_err(|e| format!("failed to spawn shortcut thread: {e}"))?;
    Ok(())
}

fn portal_session_path(unique_name: &str, token: &str) -> String {
    format!("/org/freedesktop/portal/desktop/session/{}/{token}", unique_name.trim_start_matches(':').replace('.', "_"))
}

fn run_wayland_talk_shortcut(
    app: &AppHandle,
    accel: &str,
    stop: &std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<(), String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU32, Ordering};
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value as V};

    static SEQ: AtomicU32 = AtomicU32::new(0);
    let err = |e: zbus::Error| e.to_string();
    let conn = Connection::session().map_err(err)?;
    let me = conn.unique_name().map(|n| n.to_string()).ok_or("no session bus name")?;
    let portal = Proxy::new(
        &conn,
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.GlobalShortcuts",
    )
    .map_err(err)?;

    let next_tok = |prefix: &str| format!("jarvis_{prefix}_{}_{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));

    // 1. CreateSession
    let req_tok = next_tok("gs_create");
    let sess_tok = next_tok("gs_sess");
    let req = Proxy::new(&conn, "org.freedesktop.portal.Desktop", portal_request_path(&me, &req_tok), "org.freedesktop.portal.Request").map_err(err)?;
    let mut answers = req.receive_signal("Response").map_err(err)?;
    let mut create_opts: HashMap<&str, V> = HashMap::new();
    create_opts.insert("handle_token", V::from(req_tok.as_str()));
    create_opts.insert("session_handle_token", V::from(sess_tok.as_str()));
    let _handle: OwnedObjectPath = portal.call("CreateSession", &(create_opts,)).map_err(err)?;
    let msg = answers.next().ok_or("CreateSession request dropped")?;
    let (code, results): (u32, HashMap<String, OwnedValue>) = msg.body().deserialize().map_err(err)?;
    if code != 0 {
        return Err(format!("CreateSession refused (code {code})"));
    }
    let session_handle = results
        .get("session_handle")
        .and_then(|v| v.downcast_ref::<&str>().ok().map(str::to_owned).or_else(|| v.downcast_ref::<zbus::zvariant::ObjectPath>().ok().map(|p| p.as_str().to_owned())))
        .unwrap_or_else(|| portal_session_path(&me, &sess_tok));

    if stop.load(Ordering::SeqCst) {
        close_portal_session(&session_handle);
        return Ok(());
    }
    {
        let mut slot = WAYLAND_TALK.lock().unwrap();
        if let Some(s) = slot.as_mut().filter(|s| std::sync::Arc::ptr_eq(&s.stop, stop)) {
            s.session_path = Some(session_handle.clone());
        }
    }

    // 2. Check ListShortcuts first so restarts with F8 already bound do not re-open a KDE dialog.
    let mut already_bound = false;
    {
        let list_tok = next_tok("gs_list");
        let lreq = Proxy::new(&conn, "org.freedesktop.portal.Desktop", portal_request_path(&me, &list_tok), "org.freedesktop.portal.Request").map_err(err)?;
        let mut lanswers = lreq.receive_signal("Response").map_err(err)?;
        let mut list_opts: HashMap<&str, V> = HashMap::new();
        list_opts.insert("handle_token", V::from(list_tok.as_str()));
        let sess_obj = zbus::zvariant::ObjectPath::try_from(session_handle.as_str()).map_err(|e| e.to_string())?;
        if portal.call::<_, _, OwnedObjectPath>("ListShortcuts", &(sess_obj, list_opts)).is_ok() {
            if let Some(lmsg) = lanswers.next() {
                if let Ok((0, lres)) = lmsg.body().deserialize::<(u32, HashMap<String, OwnedValue>)>() {
                    if let Some(sc_val) = lres.get("shortcuts") {
                        if let Ok(list) = Vec::<(String, HashMap<String, OwnedValue>)>::try_from(sc_val.clone()) {
                            already_bound = list.iter().any(|(id, meta)| {
                                id == "talk"
                                    && meta
                                        .get("trigger_description")
                                        .and_then(|v| v.downcast_ref::<&str>().ok())
                                        .is_some_and(|t| t.eq_ignore_ascii_case(accel))
                            });
                        }
                    }
                }
            }
        }
    }

    // Subscribe to Activated/Deactivated signals before binding so nothing is missed.
    let mut signals = portal.receive_all_signals().map_err(err)?;

    // 3. BindShortcuts if not already bound to `accel`.
    if !already_bound {
        let bind_tok = next_tok("gs_bind");
        let breq = Proxy::new(&conn, "org.freedesktop.portal.Desktop", portal_request_path(&me, &bind_tok), "org.freedesktop.portal.Request").map_err(err)?;
        let mut banswers = breq.receive_signal("Response").map_err(err)?;
        let mut meta: HashMap<&str, V> = HashMap::new();
        meta.insert("description", V::from("Talk to JARVIS V2 (hold or tap)"));
        meta.insert("preferred_trigger", V::from(accel));
        let shortcuts: Vec<(&str, HashMap<&str, V>)> = vec![("talk", meta)];
        let mut bind_opts: HashMap<&str, V> = HashMap::new();
        bind_opts.insert("handle_token", V::from(bind_tok.as_str()));
        let sess_obj = zbus::zvariant::ObjectPath::try_from(session_handle.as_str()).map_err(|e| e.to_string())?;
        let _bh: OwnedObjectPath = portal.call("BindShortcuts", &(sess_obj, shortcuts, "", bind_opts)).map_err(err)?;
        let bmsg = banswers.next().ok_or("BindShortcuts request dropped")?;
        let (bcode, _bres): (u32, HashMap<String, OwnedValue>) = bmsg.body().deserialize().map_err(err)?;
        if bcode != 0 {
            close_portal_session(&session_handle);
            return Err(if bcode == 1 {
                "Shortcut binding was cancelled in the desktop prompt".to_string()
            } else {
                format!("BindShortcuts failed (code {bcode})")
            });
        }
    }

    eprintln!("wayland talkKey bound via GlobalShortcuts portal: {accel}");

    // 4. Listen for Activated (press) and Deactivated (release).
    for sig in &mut signals {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let member = sig.header().member().map(|m| m.as_str().to_string());
        match member.as_deref() {
            Some("Activated") => {
                if let Ok((sh, id, _ts, _opts)) = sig.body().deserialize::<(OwnedObjectPath, String, u64, HashMap<String, OwnedValue>)>() {
                    if sh.as_str() == session_handle && id == "talk" {
                        let app2 = app.clone();
                        let _ = app.run_on_main_thread(move || crate::to_voice(&app2, &json!({ "cmd": "talk_press" })));
                    }
                }
            }
            Some("Deactivated") => {
                if let Ok((sh, id, _ts, _opts)) = sig.body().deserialize::<(OwnedObjectPath, String, u64, HashMap<String, OwnedValue>)>() {
                    if sh.as_str() == session_handle && id == "talk" {
                        let app2 = app.clone();
                        let _ = app.run_on_main_thread(move || crate::to_voice(&app2, &json!({ "cmd": "end" })));
                    }
                }
            }
            _ => {}
        }
    }
    close_portal_session(&session_handle);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_programs_get_no_appimage_paths() {
        let vars = [
            ("LD_LIBRARY_PATH", "/tmp/.mount_jarvisA/usr/lib/:/tmp/.mount_jarvisA/lib64/:/tmp/.mount_jarvisB/usr/lib/:"),
            ("PATH", "/tmp/.mount_jarvisA/usr/bin/:/home/kai/.local/bin:/usr/bin"),
            ("XDG_DATA_DIRS", "/tmp/.mount_jarvisA/usr/share/:/usr/share:/usr/local/share/"),
            ("PYTHONHOME", "/tmp/.mount_jarvisA/usr/"),
            ("GTK_PATH", "/opt/app//usr/lib/gtk-3.0"),
            ("APPDIR", "/opt/app"),
            ("HOME", "/home/kai"),
            ("APPIMAGE", "/home/kai/.local/share/jarvis-v2/jarvis.AppImage"),
            ("GDK_BACKEND", "x11"),
        ];
        let mut got = host_env_changes(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())), Some("/opt/app/"));
        got.sort();
        let want = |k: &str, v: Option<&str>| (k.to_string(), v.map(str::to_string));
        assert_eq!(got, vec![
            want("APPDIR", None),
            want("GTK_PATH", None),
            want("LD_LIBRARY_PATH", None),
            want("PATH", Some("/home/kai/.local/bin:/usr/bin")),
            want("PYTHONHOME", None),
            want("XDG_DATA_DIRS", Some("/usr/share:/usr/local/share/")),
        ]);
        // A path that merely shares the APPDIR's prefix is not inside it; nothing outside an AppImage changes.
        let other = [("PATH".to_string(), "/opt/application/bin:/usr/bin".to_string())];
        assert!(host_env_changes(other.into_iter(), Some("/opt/app")).is_empty());
        assert!(host_env_changes([("HOME".to_string(), "/home/kai".to_string())].into_iter(), None).is_empty());
    }

    #[test]
    fn global_shortcuts_are_x11_only() {
        assert!(hotkeys_usable(Session::X11));
        assert!(!hotkeys_usable(Session::Wayland), "a Wayland app gets no global key grabs");
    }

    #[test]
    fn x11_key_state_maps_to_the_tap_bits() {
        use crate::tap::{COMMAND, CONTROL, OPTION, OTHER_MOD, SHIFT};
        assert_eq!(mods_from_x11(0x04 | 0x01), CONTROL | SHIFT);
        assert_eq!(mods_from_x11(0x08 | 0x40), OPTION | COMMAND);
        assert_eq!(mods_from_x11(0x04 | 0x80), CONTROL | OTHER_MOD, "AltGr is a modifier no pair uses");
        // Caps Lock (2), Num Lock (16) and the mouse buttons (0x100 and up) are not modifiers held.
        assert_eq!(mods_from_x11(0x02 | 0x10 | 0x100), 0);
        // Keycode 37 (left Control) is in the modifier map; keycode 38 ("a") is not.
        let mut keymap = [0u8; 32];
        keymap[37 / 8] |= 1 << (37 % 8);
        assert!(!other_key(&keymap, &[37, 50]));
        keymap[38 / 8] |= 1 << (38 % 8);
        assert!(other_key(&keymap, &[37, 50]));
    }

    #[test]
    fn the_autostart_entry_quotes_the_program() {
        let e = autostart_entry("/home/kai/Apps/JARVIS V2.AppImage").expect("an entry");
        assert!(e.starts_with("[Desktop Entry]\nType=Application\nName=JARVIS V2\n"));
        assert!(e.contains("\nExec=\"/home/kai/Apps/JARVIS V2.AppImage\"\n"), "{e}");
        assert_eq!(exec_quoted("/usr/bin/jarvis-v2").as_deref(), Some("\"/usr/bin/jarvis-v2\""));
        // Characters a shell or the desktop would act on stay literal.
        assert_eq!(exec_quoted("/opt/a$b/50%/q\"t/b`t").as_deref(), Some("\"/opt/a\\\\$b/50%%/q\\\\\"t/b\\\\`t\""));
        assert_eq!(exec_quoted("/opt/back\\slash").as_deref(), Some("\"/opt/back\\\\\\\\slash\""));
        assert_eq!(exec_quoted("/opt/two\nlines"), None);
        assert_eq!(autostart_entry(""), None);
    }

    #[test]
    fn the_command_to_bind_names_this_copy() {
        assert_eq!(launch_word("/usr/bin/jarvis_v2"), "jarvis_v2", "the package's own command");
        assert_eq!(launch_word("/usr/bin/roamies"), "roamies", "legacy package command");
        assert_eq!(launch_word("/home/kai/Apps/JARVIS_V2_0.1.0_amd64.AppImage"), "/home/kai/Apps/JARVIS_V2_0.1.0_amd64.AppImage");
        assert_eq!(launch_word("/home/kai/My Apps/JARVIS V2.AppImage"), "'/home/kai/My Apps/JARVIS V2.AppImage'");
        assert_eq!(launch_word("/home/kai/it's/JARVIS V2"), "'/home/kai/it'\\''s/JARVIS V2'");
    }

    #[test]
    fn an_entry_the_desktop_switched_off_counts_as_off() {
        assert!(autostart_on(&autostart_entry("/usr/bin/jarvis_v2").unwrap()));
        assert!(!autostart_on("[Desktop Entry]\nExec=jarvis_v2\nHidden=true\n"));
        assert!(!autostart_on("[Desktop Entry]\nExec=jarvis_v2\nX-GNOME-Autostart-enabled=false\n"));
        assert!(!autostart_on("[Desktop Entry]\nHidden = True\n"));
        assert!(autostart_on("[Desktop Entry]\nHidden=false\n"));
    }

    #[test]
    fn updates_compare_version_numbers_not_text() {
        assert!(newer("0.1.10", "0.1.9"), "a dotted number, not a string");
        assert!(newer("0.2.0", "0.1.99"));
        assert!(newer("1.0", "0.9.9"), "a short version still compares");
        assert!(!newer("0.1.4", "0.1.4"));
        assert!(!newer("0.1.3", "0.1.4"));
        assert!(!newer("", "0.1.0"), "an unreadable version never looks newer");
    }

    #[test]
    fn the_menu_entry_starts_the_appimage_this_copy_installed() {
        let e = app_menu_entry("/home/kai/.local/share/jarvis-v2/jarvis.AppImage").expect("an entry");
        assert!(e.contains("\nExec=\"/home/kai/.local/share/jarvis-v2/jarvis.AppImage\"\n"), "{e}");
        assert!(e.contains("\nName=JARVIS V2\n"), "{e}");
        assert!(e.contains("\nStartupWMClass=jarvis_v2\n"), "{e}");
        assert!(app_menu_entry("a\nb").is_none(), "a line break can't go in Exec");
    }

    #[test]
    fn an_installed_appimage_keeps_its_version_and_runs() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("jarvis-managed-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = write_appimage(&dir, b"\x7fELF pretend AppImage", "0.1.4").expect("written");
        assert_eq!(std::fs::read(&file).unwrap(), b"\x7fELF pretend AppImage");
        assert!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o111 != 0, "it has to run");
        assert_eq!(std::fs::read_to_string(managed_version_file(&file)).unwrap(), "0.1.4");
        // The one written over it is whole, not a mix of both.
        let again = write_appimage(&dir, b"new", "0.1.5").expect("rewritten");
        assert_eq!(std::fs::read(&again).unwrap(), b"new");
        assert_eq!(std::fs::read_to_string(managed_version_file(&again)).unwrap(), "0.1.5");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn screenshots_shrink_to_the_cap_and_never_grow() {
        assert_eq!(fit(1920, 1080, 1568), (1568, 882));
        assert_eq!(fit(3840, 2160, 1568), (1568, 882));
        assert_eq!(fit(1080, 2400, 1568), (706, 1568), "a tall one is capped by its height");
        assert_eq!(fit(1568, 900, 1568), (1568, 900));
        assert_eq!(fit(800, 600, 1568), (800, 600), "small ones stay as they are");
        assert_eq!(fit(5000, 1, 1568), (1568, 1), "never down to nothing");
        assert_eq!(fit(0, 0, 1568), (0, 0));
    }

    #[test]
    fn the_desktop_is_the_rectangle_round_every_screen() {
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0]]), [0.0, 0.0, 1920.0, 1080.0]);
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0], [1920.0, 0.0, 2560.0, 1440.0]]), [0.0, 0.0, 4480.0, 1440.0]);
        assert_eq!(union_bounds(&[[0.0, 0.0, 1920.0, 1080.0], [-1280.0, 56.0, 1280.0, 1024.0]]), [-1280.0, 0.0, 3200.0, 1080.0], "a screen to the left");
        assert_eq!(union_bounds(&[]), [0.0; 4]);
    }

    #[test]
    fn the_portal_answers_on_a_path_made_from_the_bus_name_and_token() {
        assert_eq!(portal_request_path(":1.42", "roamies_7_0"), "/org/freedesktop/portal/desktop/request/1_42/roamies_7_0");
        assert_eq!(portal_request_path(":1.1024", "t"), "/org/freedesktop/portal/desktop/request/1_1024/t");
    }

    #[test]
    fn wm_class_picks_the_application_class_name() {
        assert_eq!(parse_wm_class(b"bitwarden\0Bitwarden\0"), "Bitwarden");
        assert_eq!(parse_wm_class(b"code\0"), "code");
        assert_eq!(parse_wm_class(b""), "");
    }

    #[test]
    fn only_file_links_become_paths() {
        assert_eq!(file_uri_path("file:///home/kai/Pictures/Screenshot%20from%202026.png"), Some(PathBuf::from("/home/kai/Pictures/Screenshot from 2026.png")));
        assert_eq!(file_uri_path("file://localhost/tmp/a.png"), Some(PathBuf::from("/tmp/a.png")));
        assert_eq!(file_uri_path("file:///tmp/100%.png"), Some(PathBuf::from("/tmp/100%.png")), "a stray percent sign stays");
        assert_eq!(file_uri_path("file:///tmp/caf%C3%A9.png"), Some(PathBuf::from("/tmp/café.png")));
        assert_eq!(file_uri_path("https://example.com/a.png"), None);
        assert_eq!(file_uri_path("file://otherhost/tmp/a.png"), None);
        assert_eq!(file_uri_path("/tmp/a.png"), None);
    }

    #[test]
    fn click_areas_become_whole_pixel_rectangles() {
        assert_eq!(hit_rects(&[10.4, 20.6, 30.2, 40.0, 0.0, 0.0, 5.0, 5.0]), vec![(10, 20, 31, 40), (0, 0, 5, 5)]);
        assert_eq!(hit_rects(&[]), vec![]);
        // A trailing partial rectangle, an empty one and bad numbers are dropped.
        assert_eq!(hit_rects(&[1.0, 2.0, 3.0, 4.0, 9.0, 9.0]), vec![(1, 2, 3, 4)]);
        assert_eq!(hit_rects(&[1.0, 2.0, 0.0, 4.0, f64::NAN, 0.0, 5.0, 5.0, 0.0, 0.0, f64::INFINITY, 5.0, 0.0, 0.0, 1e9, 5.0]), vec![]);
        assert_eq!(hit_rects(&[-8.0, -8.0, 40.0, 40.0]), vec![(-8, -8, 40, 40)], "a pad can reach past the edge");
        assert_eq!(hit_rects(&[1.0; 4 * 1000]).len(), 600);
    }

    #[test]
    fn focus_is_asked_for_as_a_taskbar_would() {
        assert_eq!(activation_request()[0], 2, "source 2 (pager), which focus-stealing prevention lets through");
        assert_eq!(activation_request()[1], 0, "no timestamp");
    }

    #[test]
    fn the_session_is_wayland_when_either_sign_says_so() {
        assert_eq!(session_from(Some("x11"), None), Session::X11);
        assert_eq!(session_from(None, None), Session::X11, "Xvfb and bare X servers set nothing");
        assert_eq!(session_from(Some("x11"), Some("")), Session::X11);
        assert_eq!(session_from(Some("wayland"), Some("wayland-0")), Session::Wayland);
        assert_eq!(session_from(None, Some("wayland-1")), Session::Wayland);
        assert_eq!(session_from(Some("Wayland"), None), Session::Wayland);
        assert_eq!(session_from(Some("tty"), Some("wayland-0")), Session::Wayland, "a compositor started from a console");
    }
}

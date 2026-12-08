// XDG Desktop Portal integration. The Screenshot portal is the Wayland-safe way to read the screen:
// it asks the desktop (once, or each time, depending on the compositor) and answers with a file URI.
// This client registers the Response listener before asking (so a fast answer is never missed), calls
// Screenshot with the real two-argument signature, and returns the picture's bytes as well as its URI.
import dbus from 'dbus-next';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PORTAL_BUS = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const REQUEST_IFACE = 'org.freedesktop.portal.Request';
const SCREENSHOT_IFACE = 'org.freedesktop.portal.Screenshot';

// The request object only exists after Screenshot() is called, so introspection would fail. Supply
// the interface by hand: getProxyObject then skips Introspect and the Response subscription adds
// its D-Bus match rule before the call, so an immediate answer is not missed.
const REQUEST_XML = `
<node>
  <interface name="${REQUEST_IFACE}">
    <method name="Close" />
    <signal name="Response">
      <arg type="u" name="response" />
      <arg type="a{sv}" name="results" />
    </signal>
  </interface>
</node>`;

function unwrap(v) {
  return v && typeof v === 'object' && 'value' in v ? v.value : v;
}

/** The portal builds a D-Bus object path from the handle token, so it may only hold [A-Za-z0-9_].
 * A token like `jarvis-1795…` makes the request path invalid and every capture fails. */
export function portalToken(token) {
  const clean = String(token ?? '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 120);
  return clean && !/^_*$/.test(clean) ? clean : `jarvis_${Date.now()}`;
}

function fileUriPath(uri) {
  const s = String(uri || '');
  if (!s.startsWith('file://')) return null;
  const rest = s.slice('file://'.length).replace(/^localhost/, '');
  if (!rest.startsWith('/')) return null;
  try { return decodeURIComponent(rest); } catch { return rest; }
}

class DBusIntegration {
  constructor() { this.bus = null; }

  async connect() {
    if (!this.bus) {
      this.bus = dbus.sessionBus();
      // A bus closed mid-handshake emits 'error'; keep that from crashing the sidecar.
      try { this.bus.on?.('error', () => {}); } catch { /* not an emitter */ }
    }
    return this;
  }

  async disconnect() {
    if (this.bus) {
      try { this.bus.disconnect(); } catch { /* already gone */ }
      this.bus = null;
    }
  }

  /** Does this desktop actually export the Screenshot portal? Reads its `version` property. */
  async portalInfo() {
    try {
      if (!this.bus) await this.connect();
      const obj = await this.bus.getProxyObject(PORTAL_BUS, PORTAL_PATH);
      const props = obj.getInterface('org.freedesktop.DBus.Properties');
      const v = unwrap(await props.Get(SCREENSHOT_IFACE, 'version'));
      return { ok: true, version: Number(v) || 0 };
    } catch (e) {
      return { ok: false, error: `No screenshot portal (${String(e?.message || e)}). Install xdg-desktop-portal and the backend for your desktop.` };
    }
  }

  /**
   * Ask the desktop for a screenshot.
   * @param {string} handleToken unique token for the request
   * @param {boolean} interactive let the user pick screen/window/area
   * @param {boolean} cursor include the pointer (the portal may ignore it)
   * @returns {Promise<{ok:boolean, uri?:string, file?:string, dataUrl?:string, buffer?:Buffer, error?:string}>}
   */
  async requestScreenshot(handleToken = `jarvis_${Date.now()}`, interactive = true, cursor = false) {
    if (!this.bus) await this.connect();
    const token = portalToken(handleToken);
    const sender = String(this.bus.name || ':1.0').replace(/^:/, '').replace(/\./g, '_');
    const requestPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;

    let requestIface;
    try {
      const requestObj = await this.bus.getProxyObject(PORTAL_BUS, requestPath, REQUEST_XML);
      requestIface = requestObj.getInterface(REQUEST_IFACE);
    } catch (e) {
      return { ok: false, error: `The screenshot portal is not available (${String(e?.message || e)}). Install xdg-desktop-portal and the backend for your desktop.` };
    }

    // Listen before asking, as the portal may answer before the method call returns.
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ code: 2, results: {}, error: 'The desktop did not answer the screenshot request in time.' }), interactive ? 120_000 : 60_000);
      timer.unref?.();
      requestIface.on('Response', (code, results) => {
        clearTimeout(timer);
        resolve({ code, results: results || {} });
      });
    });

    try {
      const portalObj = await this.bus.getProxyObject(PORTAL_BUS, PORTAL_PATH);
      const portal = portalObj.getInterface(SCREENSHOT_IFACE);
      const options = {
        handle_token: new dbus.Variant('s', token),
        interactive: new dbus.Variant('b', !!interactive),
        modal: new dbus.Variant('b', !!interactive),
      };
      if (cursor) options.cursor = new dbus.Variant('b', true);
      // The real signature is Screenshot(parent_window, options) -> handle, not app_id + parent + options.
      await portal.Screenshot('', options);
    } catch (e) {
      return { ok: false, error: `The screenshot portal refused the request (${String(e?.message || e)}).` };
    }

    const { code, results, error } = await answer;
    if (code === 1) return { ok: false, error: 'The screenshot was not allowed: the desktop asked, and the answer was no.' };
    if (code !== 0) return { ok: false, error: error || 'The desktop could not take the screenshot.' };

    const uri = String(unwrap(results?.uri) ?? '');
    if (!uri) return { ok: false, error: 'The portal answered without a picture.' };
    const file = fileUriPath(uri);
    if (!file) return { ok: false, error: `The portal answered with a link that is not a local file: ${uri}` };

    try {
      const buffer = await fs.readFile(file);
      return { ok: true, uri, file, buffer, dataUrl: `data:image/png;base64,${buffer.toString('base64')}` };
    } catch (e) {
      return { ok: false, error: `The portal's picture could not be read (${String(e?.message || e)}).` };
    }
  }
}

let instance = null;
export function createDBusIntegration() { return new DBusIntegration(); }
export async function getDBusIntegration() {
  if (!instance) { instance = new DBusIntegration(); await instance.connect().catch(() => {}); }
  return instance;
}
export { DBusIntegration };
export { fileUriPath };

// ---------- KDE Plasma 6 KWin Wayland Scripting & GNOME Shell D-Bus Window Bridge ----------

const KWIN_CB_IFACE = 'ai.jarvis.v2.KWinBridge';
let kwinSeq = 0;

class KWinCallbackInterface extends dbus.interface.Interface {
  constructor(onPayload) {
    super(KWIN_CB_IFACE);
    this._onPayload = onPayload;
  }
  Report(jsonStr) {
    this._onPayload(String(jsonStr ?? ''));
  }
}
KWinCallbackInterface.configureMembers({
  methods: {
    Report: { inSignature: 's', outSignature: '' },
  },
});

async function ensureBusHello(bus) {
  if (bus.name) return bus.name;
  try {
    await bus.call(new dbus.Message({
      destination: 'org.freedesktop.DBus',
      path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus',
      member: 'Hello',
    }));
  } catch {
    // Already greeted or mock bus
  }
  return bus.name;
}

/**
 * Run a short ephemeral KWin 6 script over D-Bus and receive its JSON response via a one-shot callback object.
 * Works on KDE Plasma 6 Wayland (Fedora 45+) without AT-SPI, without XWayland, and without extra binaries.
 */
async function evalKWinScript(bus, scriptBodyBuilder, timeoutMs = 1500) {
  const myName = await ensureBusHello(bus);
  if (!myName || typeof bus.call !== 'function' || typeof bus.export !== 'function') return null;

  const seq = `${Date.now()}_${++kwinSeq}`;
  const cbPath = `/ai/jarvis/v2/KWinBridge_${seq}`;
  const plugin = `jarvis_kwin_${seq}`;
  const scriptFile = path.join(os.tmpdir(), `${plugin}.js`);

  let resolvePayload;
  const payloadPromise = new Promise((resolve) => { resolvePayload = resolve; });
  const cbObj = new KWinCallbackInterface((str) => resolvePayload(str));
  bus.export(cbPath, cbObj);

  const js = scriptBodyBuilder({
    busName: myName,
    objectPath: cbPath,
    ifaceName: KWIN_CB_IFACE,
  });

  try {
    await fs.writeFile(scriptFile, js, { mode: 0o600 });
    const loadReply = await bus.call(new dbus.Message({
      destination: 'org.kde.KWin',
      path: '/Scripting',
      interface: 'org.kde.kwin.Scripting',
      member: 'loadScript',
      signature: 'ss',
      body: [scriptFile, plugin],
    }));
    const scriptId = loadReply?.body?.[0];
    if (scriptId === undefined || scriptId === null || Number(scriptId) < 0) return null;

    let started = false;
    for (const sp of [`/Scripting/Script${scriptId}`, `/${scriptId}`]) {
      const ok = await bus.call(new dbus.Message({
        destination: 'org.kde.KWin',
        path: sp,
        interface: 'org.kde.kwin.Script',
        member: 'run',
      })).then(() => true, () => false);
      if (ok) { started = true; break; }
    }
    if (!started) return null;

    const raw = await Promise.race([
      payloadPromise,
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), timeoutMs);
        t.unref?.();
      }),
    ]);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  } finally {
    try { bus.unexport(cbPath, cbObj); } catch {}
    await bus.call(new dbus.Message({
      destination: 'org.kde.KWin',
      path: '/Scripting',
      interface: 'org.kde.kwin.Scripting',
      member: 'unloadScript',
      signature: 's',
      body: [plugin],
    })).catch(() => {});
    await fs.unlink(scriptFile).catch(() => {});
  }
}

export async function queryKWinWindows(bus) {
  const rows = await evalKWinScript(bus, ({ busName, objectPath, ifaceName }) => `
    (function() {
      var list = workspace.windowList ? workspace.windowList() : (workspace.clientList ? workspace.clientList() : []);
      var active = workspace.activeWindow || workspace.activeClient || null;
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var w = list[i];
        if (!w || w.specialWindow || w.desktopWindow || w.dock || w.splash || w.utility || w.notification || w.onScreenDisplay || w.popupWindow) continue;
        var cls = String(w.resourceClass || w.resourceName || "");
        if (cls === "kwin_wayland" || cls === "kwin_x11" || cls === "plasmashell" || cls === "xwaylandvideobridge") continue;
        var g = w.frameGeometry || { x: 0, y: 0, width: 0, height: 0 };
        if (Number(g.width || 0) <= 1 || Number(g.height || 0) <= 1) continue;
        var isAct = active ? (w === active || String(w.internalId) === String(active.internalId)) : Boolean(w.active);
        out.push({
          id: String(w.internalId || ""),
          title: String(w.caption || ""),
          appName: String(w.resourceClass || w.resourceName || w.desktopFileName || ""),
          desktopFile: String(w.desktopFileName || ""),
          pid: Number(w.pid || 0),
          active: isAct,
          minimized: Boolean(w.minimized),
          maximized: Boolean(w.maximizable && (w.maximizeMode === 3)),
          bounds: {
            x: Math.round(Number(g.x || 0)),
            y: Math.round(Number(g.y || 0)),
            width: Math.round(Number(g.width || 0)),
            height: Math.round(Number(g.height || 0))
          }
        });
      }
      // If KWin's internal surface temporarily holds workspace.activeWindow while a real top-level window is open,
      // promote the last-stacked non-minimized user window so focus/safety tracking always names the foreground app.
      var hasActive = false;
      for (var j = 0; j < out.length; j++) { if (out[j].active) { hasActive = true; break; } }
      if (!hasActive && out.length > 0) {
        for (var k = out.length - 1; k >= 0; k--) {
          if (!out[k].minimized) { out[k].active = true; break; }
        }
      }
      callDBus(${JSON.stringify(busName)}, ${JSON.stringify(objectPath)}, ${JSON.stringify(ifaceName)}, "Report", JSON.stringify(out));
    })();
  `);
  if (!Array.isArray(rows)) return null;
  return rows.map((w) => {
    const states = [];
    if (w.active) states.push('STATE_ACTIVE', 'STATE_FOCUSED', 'active');
    if (w.minimized) states.push('minimized');
    if (w.maximized) states.push('maximized');
    return {
      id: w.id,
      title: w.title,
      appName: w.appName,
      desktopFile: w.desktopFile,
      pid: w.pid,
      active: Boolean(w.active),
      bounds: w.bounds,
      role: 'ROLE_FRAME',
      states,
    };
  });
}

export async function controlKWinWindow(bus, target, op, geom = {}) {
  const needle = String(target ?? '').toLowerCase().trim();
  if (!needle) return { ok: false, error: 'Window target is required' };
  const res = await evalKWinScript(bus, ({ busName, objectPath, ifaceName }) => `
    (function() {
      var needle = ${JSON.stringify(needle)};
      var op = ${JSON.stringify(op)};
      var geom = ${JSON.stringify(geom)};
      var list = workspace.windowList ? workspace.windowList() : (workspace.clientList ? workspace.clientList() : []);
      var hit = null;
      for (var i = 0; i < list.length; i++) {
        var w = list[i];
        if (!w || w.specialWindow || w.desktopWindow || w.dock) continue;
        var id = String(w.internalId || "").toLowerCase();
        var title = String(w.caption || "").toLowerCase();
        var app = String(w.resourceClass || w.resourceName || w.desktopFileName || "").toLowerCase();
        if (id === needle || title.indexOf(needle) !== -1 || app.indexOf(needle) !== -1) {
          hit = w;
          break;
        }
      }
      if (!hit) {
        callDBus(${JSON.stringify(busName)}, ${JSON.stringify(objectPath)}, ${JSON.stringify(ifaceName)}, "Report", JSON.stringify({ ok: false, error: "Window not found" }));
        return;
      }
      if (op === "focus") {
        if (hit.minimized) hit.minimized = false;
        workspace.activeWindow = hit;
      } else if (op === "minimize") {
        hit.minimized = true;
      } else if (op === "maximize") {
        if (typeof hit.setMaximize === "function") hit.setMaximize(true, true);
      } else if (op === "restore") {
        hit.minimized = false;
        if (typeof hit.setMaximize === "function") hit.setMaximize(false, false);
      } else if (op === "move") {
        var fg = hit.frameGeometry;
        hit.frameGeometry = { x: Number(geom.x), y: Number(geom.y), width: fg.width, height: fg.height };
      } else if (op === "resize") {
        var fg2 = hit.frameGeometry;
        hit.frameGeometry = { x: fg2.x, y: fg2.y, width: Number(geom.width), height: Number(geom.height) };
      }
      callDBus(${JSON.stringify(busName)}, ${JSON.stringify(objectPath)}, ${JSON.stringify(ifaceName)}, "Report", JSON.stringify({
        ok: true,
        id: String(hit.internalId || ""),
        title: String(hit.caption || ""),
        appName: String(hit.resourceClass || hit.resourceName || "")
      }));
    })();
  `);
  return res || { ok: false, error: 'KWin scripting unavailable' };
}

// Window listing via D-Bus (KDE KWin 6 Scripting / GNOME Shell / legacy KWin)
async function listWindowsViaDBus(bus) {
  // 1. KDE Plasma 6 KWin Scripting (Wayland + X11)
  const kwin6 = await queryKWinWindows(bus);
  if (Array.isArray(kwin6) && kwin6.length > 0) return kwin6;

  // 2. GNOME Shell
  try {
    const obj = await bus.getProxyObject('org.gnome.Shell', '/org/gnome/Shell');
    const iface = obj.getInterface('org.gnome.Shell');
    const windows = await iface.GetWindows();
    return (windows || []).map(w => ({
      id: String(w[0]),
      title: String(w[1] || ''),
      appName: String(w[2] || ''),
      bounds: { x: Number(w[3] || 0), y: Number(w[4] || 0), width: Number(w[5] || 0), height: Number(w[6] || 0) },
      states: (w[7] || []).map(String),
    }));
  } catch {}

  // 3. Legacy KWin 5 fallback
  try {
    const obj = await bus.getProxyObject('org.kde.KWin', '/org/kde/KWin');
    const iface = obj.getInterface('org.kde.KWin');
    const windows = await iface.getWindows();
    return (windows || []).map(w => ({
      id: String(w.id || ''),
      title: String(w.title || ''),
      appName: String(w.resourceClass || w.resourceName || ''),
      bounds: { x: Number(w.x || 0), y: Number(w.y || 0), width: Number(w.width || 0), height: Number(w.height || 0) },
      states: Array.isArray(w.states) ? w.states.map(String) : [],
    }));
  } catch {}

  return Array.isArray(kwin6) ? kwin6 : [];
}

DBusIntegration.prototype.listWindows = async function() {
  if (!this.bus) await this.connect();
  return listWindowsViaDBus(this.bus);
};

DBusIntegration.prototype.getActiveWindow = async function() {
  if (!this.bus) await this.connect();
  const wins = await listWindowsViaDBus(this.bus);
  const active = wins.find((w) => w.active || (w.states || []).includes('STATE_ACTIVE') || (w.states || []).includes('active'));
  return active ? { app: active.appName || '', title: active.title || '', pid: active.pid || 0, bounds: active.bounds } : null;
};

DBusIntegration.prototype.controlWindow = async function(target, op, geom = {}) {
  if (!this.bus) await this.connect();
  return controlKWinWindow(this.bus, target, op, geom);
};

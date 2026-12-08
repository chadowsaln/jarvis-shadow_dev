// Computer Control Module - Main Entry Point
// Linux desktop automation using AT-SPI2, D-Bus, and input simulation

export * from './atspi-adapter.mjs';
export * from './dbus-integration.mjs';
export * from './input-simulation.mjs';
export * from './ocr-adapter.mjs';
export * from './verification.mjs';

import { ATSPIDriver, createATSPIDriver } from './atspi-adapter.mjs';
import { DBusIntegration, createDBusIntegration, getDBusIntegration } from './dbus-integration.mjs';
import { createInputSimulator, getInputSimulator, selectInputBackend } from './input-simulation.mjs';
import { createOCREngine, getOCREngine } from './ocr-adapter.mjs';
import { createDesktopVerification } from './verification.mjs';
import { detectTesseract } from '../screen.mjs';

class ComputerControlServiceImpl {
  constructor() {
    this.atspi = new ATSPIDriver();
    this.dbus = new DBusIntegration();
    this.input = createInputSimulator();
    this.ocr = createOCREngine();
    this.verification = createDesktopVerification({ atspi: this.atspi, input: this.input, ocr: this.ocr });
    this.initialized = false;
  }

  async initialize() {
    if (this.initialized) return;
    try { await this.atspi.connect(); } catch (e) { console.error('[ComputerControl] AT-SPI unavailable:', e?.message || e); }
    try { await this.dbus.connect(); } catch (e) { console.error('[ComputerControl] D-Bus unavailable:', e?.message || e); }
    // Use whichever input backend actually works here (the desktop portal's libei, xdotool on X11, or ydotool
    // when its socket answers).
    try { this.input = (await selectInputBackend()) || createInputSimulator(); } catch { /* keep the ydotool object; its calls explain why */ }
    try { await this.ocr.initialize('eng'); } catch {}
    this.initialized = true;
  }

  async shutdown() {
    await this.atspi.disconnect().catch(() => {});
    await this.dbus.disconnect().catch(() => {});
    await this.ocr.terminate().catch(() => {});
    this.initialized = false;
  }

  async findElement(criteria) { return this.atspi.findElement(criteria); }
  async findElements(criteria) { return this.atspi.findElements(criteria); }
  async clickElement(criteria) {
    const element = await this.atspi.findElement(criteria);
    if (!element || !element.coordinates) throw new Error(`Element not found or no coordinates: ${JSON.stringify(criteria)}`);
    const cx = element.coordinates.x + element.coordinates.width / 2;
    const cy = element.coordinates.y + element.coordinates.height / 2;
    await this.input.click(cx, cy);
    return element;
  }
  async typeIntoElement(criteria, text) { await this.clickElement(criteria); await this.input.type(text); }
  async listWindows() { return this.atspi.getWindowList(); }
  async listApplications() { return this.atspi.getApplicationList(); }
  async captureScreen(interactive = true) { const dbus = await getDBusIntegration(); return dbus.requestScreenshot(`jarvis_${Date.now()}`, interactive, false); }
  async verify(conditions) { return this.verification.verify(conditions); }
}

let serviceInstance = null;
export function createComputerControl() { return new ComputerControlServiceImpl(); }
export async function getComputerControl() {
  if (!serviceInstance) { serviceInstance = new ComputerControlServiceImpl(); await serviceInstance.initialize(); }
  return serviceInstance;
}

export async function detectCapabilities() {
  const caps = {
    atspi: false, atspiReason: '',
    dbus: false,
    input: 'none', inputReady: false, inputReason: '', inputRemediation: '',
    ocr: false, ocrEngine: 'none', ocrReason: '',
    portal: 'none', portalReason: '',
    wayland: !!process.env.WAYLAND_DISPLAY || /wayland/i.test(process.env.XDG_SESSION_TYPE || ''),
  };
  try { const a = createATSPIDriver(); await a.connect(); await a.disconnect(); caps.atspi = true; } catch (e) { caps.atspiReason = String(e?.message || e); }
  try { const d = createDBusIntegration(); await d.connect(); await d.disconnect(); caps.dbus = true; } catch {}
  try {
    const i = await selectInputBackend();
    const p = i ? await i.probe() : { ok: false, reason: 'no input backend applies to this platform' };
    caps.input = p.ok ? i.getBackend() : 'none';
    caps.inputReady = !!p.ok;
    caps.inputReason = p.reason || '';
    caps.inputRemediation = p.remediation || '';
  } catch (e) { caps.inputReason = String(e?.message || e); }
  try {
    const det = await detectTesseract();
    if (det.ok) { caps.ocr = true; caps.ocrEngine = 'tesseract'; }
    else { caps.ocr = false; caps.ocrEngine = 'tesseract.js'; caps.ocrReason = det.reason; }
  } catch (e) { caps.ocr = false; caps.ocrReason = String(e?.message || e); }
  try {
    const d = createDBusIntegration();
    const info = await d.portalInfo();
    await d.disconnect().catch(() => {});
    if (info.ok) caps.portal = `screenshot-v${info.version}`;
    else caps.portalReason = info.error;
  } catch (e) { caps.portalReason = String(e?.message || e); }
  return caps;
}

// CLI diagnostic mode: `node computer-control/index.mjs --doctor`
if (process.argv.includes('--doctor')) {
  (async () => {
    const checks = [];
    const ok = (name, pass, hint) => checks.push({ name, pass: !!pass, hint: hint || '' });
    // Distro-aware install hints: Omarchy/Arch uses pacman, not Fedora's dnf (the old text was wrong there).
    let osRelease = '';
    try { osRelease = (await import('node:fs')).readFileSync('/etc/os-release', 'utf8'); } catch {}
    const archLike = /^(ID|ID_LIKE)=.*\b(arch|omarchy)\b/mi.test(osRelease);
    const fedoraLike = /^ID(_LIKE)?=.*\b(fedora|rhel|centos)\b/mi.test(osRelease);
    const pm = archLike ? 'pacman -S' : fedoraLike ? 'dnf install' : 'apt install';
    const pkg = (what) => archLike
      ? `Install: ${pm} ${what === 'eng' ? 'tesseract tesseract-data-eng' : what === 'ara' ? 'tesseract tesseract-data-ara' : what}`
      : fedoraLike
        ? `Install: ${pm} ${what === 'eng' ? 'tesseract tesseract-langpack-eng' : what === 'ara' ? 'tesseract tesseract-langpack-ara' : what}`
        : `Install: ${pm} ${what === 'eng' ? 'tesseract-ocr tesseract-ocr-eng' : what === 'ara' ? 'tesseract-ocr tesseract-ocr-ara' : what === 'tesseract' ? 'tesseract-ocr' : what}`;
    // AT-SPI accessibility (check real org.a11y.Status.IsEnabled first — works on KDE Plasma 6 & GNOME)
    try {
      const { execSync } = await import('node:child_process');
      const isKde = /kde|plasma/i.test(`${process.env.XDG_CURRENT_DESKTOP || ''} ${process.env.DESKTOP_SESSION || ''}`);
      let busEnabled = null;
      try {
        const out = execSync('busctl --user get-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (out === 'b true') busEnabled = true;
        else if (out === 'b false') busEnabled = false;
      } catch {}
      let gsettingsAcc = false;
      try { gsettingsAcc = execSync('gsettings get org.gnome.desktop.interface toolkit-accessibility', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true'; } catch {}
      const acc = busEnabled !== null ? busEnabled : gsettingsAcc;
      const hint = isKde
        ? 'Enable in KDE System Settings → Accessibility, or run: busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true'
        : 'Run: gsettings set org.gnome.desktop.interface toolkit-accessibility true';
      ok(`AT-SPI accessibility enabled (${busEnabled !== null ? 'org.a11y.Status.IsEnabled' : 'gsettings toolkit-accessibility'})`, acc, hint);
    } catch (e) { ok('AT-SPI accessibility', false, e?.message); }
    // AT-SPI bus reachable
    try {
      const { createATSPIDriver } = await import('./atspi-adapter.mjs');
      const d = createATSPIDriver(); await d.connect(); await d.disconnect();
      ok('AT-SPI bus reachable', true, '');
    } catch (e) { ok('AT-SPI bus reachable', false, 'Install at-spi2-core and ensure DBUS_SESSION_BUS_ADDRESS is set; ' + (e?.message || e)); }
    // Input through the desktop portal (libei): the Wayland path with no root and no daemon.
    let libeiReady = false;
    try {
      const { LibeiBackend, findInputHelper } = await import('./libei-backend.mjs');
      const helper = findInputHelper();
      ok('input helper installed (roamies-input)', !!helper, 'Run ./build.sh in showcase/tauri to build it, or set ROAMIES_INPUT to its path');
      if (helper) {
        const probe = await new LibeiBackend({ helper }).probe();
        libeiReady = !!probe.ok;
        ok('RemoteDesktop portal (libei input)', probe.ok, probe.ok ? `backend ${probe.backend}, portal v${probe.portalVersion}` : `${probe.reason || ''} ${probe.remediation || ''}`.trim());
      }
    } catch (e) { ok('portal input checks', false, e?.message); }
    // KDE KWin 6 Wayland / GNOME compositor window bridge (tracks active window even when AT-SPI is off)
    try {
      const { createDBusIntegration } = await import('./dbus-integration.mjs');
      const d = createDBusIntegration();
      const wins = await d.listWindows();
      const active = await d.getActiveWindow();
      await d.disconnect().catch(() => {});
      ok(`Compositor D-Bus window tracking (${wins.length} windows${active?.app ? `, active: ${active.app}` : ''})`, wins.length > 0 || !process.env.WAYLAND_DISPLAY, 'Ensure KWin Scripting or GNOME Shell D-Bus is reachable');
    } catch (e) { ok('Compositor D-Bus window tracking', false, e?.message); }
    // Wayland clipboard (wl-clipboard)
    if (process.env.WAYLAND_DISPLAY) {
      try {
        const { execSync } = await import('node:child_process');
        let wl = false;
        try { execSync('command -v wl-copy && command -v wl-paste', { stdio: 'ignore' }); wl = true; } catch {}
        ok('Wayland clipboard (wl-copy / wl-paste)', wl, pkg('wl-clipboard'));
      } catch (e) { ok('Wayland clipboard', false, e?.message); }
    }
    // ydotool (strictly optional when libei portal input is ready)
    try {
      const { execSync } = await import('node:child_process');
      let ydotool = false, daemon = false, uinput = false;
      try { execSync('command -v ydotool', { stdio: 'ignore' }); ydotool = true; } catch {}
      try { execSync('pgrep -x ydotoold', { stdio: 'ignore' }); daemon = true; } catch {}
      try { const fs = await import('node:fs'); fs.accessSync('/dev/uinput', fs.constants.W_OK); uinput = true; } catch {}
      ok('ydotool installed (optional fallback; the portal/libei path is primary)', ydotool || libeiReady, pkg('ydotool'));
      ok('ydotoold running (optional fallback when portal/libei is ready)', daemon || libeiReady, 'Start: systemctl --user enable --now ydotoold');
      ok('/dev/uinput writable', uinput || libeiReady, 'Add udev rule: echo \'KERNEL=="uinput", GROUP="input", MODE="0660"\' | sudo tee /etc/udev/rules.d/80-uinput.rules; sudo udevadm control --reload-rules');
    } catch (e) { ok('ydotool checks', false, e?.message); }
    // portals
    try {
      const { createDBusIntegration } = await import('./dbus-integration.mjs');
      const d = createDBusIntegration();
      const info = await d.portalInfo();
      await d.disconnect().catch(() => {});
      ok('Screenshot portal answers (org.freedesktop.portal.Screenshot)', info.ok, info.error || `version ${info.version}`);
    } catch (e) { ok('Screenshot portal', false, e?.message); }
    // tesseract
    try {
      const { execSync } = await import('node:child_process');
      let t = false, eng = false, ara = false;
      try { execSync('command -v tesseract', { stdio: 'ignore' }); t = true; } catch {}
      try { const out = execSync('tesseract --list-langs 2>/dev/null', { encoding: 'utf8' }); eng = /eng/.test(out); ara = /ara/.test(out); } catch {}
      ok('tesseract installed', t, pkg('tesseract'));
      ok('tesseract eng language data', eng, pkg('eng'));
      // Arabic is optional: English OCR must not be reported as broken when only ara is missing,
      // and never imply ara is present when tesseract itself is missing.
      ok(`tesseract ara language data (${t && ara ? 'installed' : 'not installed'}, optional)`, true, t && ara ? '' : pkg('ara'));
    } catch (e) { ok('tesseract checks', false, e?.message); }
    // env
    ok('DBUS_SESSION_BUS_ADDRESS set', !!process.env.DBUS_SESSION_BUS_ADDRESS, 'Export DBUS_SESSION_BUS_ADDRESS in the sidecar environment');
    ok('XDG_RUNTIME_DIR set', !!process.env.XDG_RUNTIME_DIR, 'Export XDG_RUNTIME_DIR in the sidecar environment');
    ok('YDOTOOL_SOCKET set (optional)', true, process.env.YDOTOOL_SOCKET ? process.env.YDOTOOL_SOCKET : 'Not set; ydotool uses its default socket');
    // Wayland note
    console.log('Wayland:', !!process.env.WAYLAND_DISPLAY);
    console.log('Global input uses the libei/portal path (primary) or ydotool; Wayland compositors (GNOME, Hyprland, KDE) may show a permission prompt.');
    for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}: ${c.name}${c.pass ? '' : ' -- ' + c.hint}`);
    const failed = checks.filter(c => !c.pass).length;
    process.exit(failed ? 1 : 0);
  })();
}

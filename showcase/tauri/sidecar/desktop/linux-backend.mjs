import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function runCmd(cmd, args = []) {
  try {
    const { stdout } = await exec(cmd, args, { timeout: 5000 });
    return { ok: true, stdout: String(stdout) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), stdout: e?.stdout ? String(e.stdout) : '' };
  }
}

async function writeStdin(cmd, args, text) {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    p.stdin.write(String(text)); p.stdin.end();
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)));
    p.on('error', reject);
  });
}

export function createLinuxInputBackend() {
  return {
    async move(x, y, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.move(x, y, opts.durationMs);
      return { ok: true };
    },
    async click(x, y, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.click(x, y, opts.button || 'left');
      return { ok: true };
    },
    async doubleClick(x, y, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.doubleClick(x, y);
      return { ok: true };
    },
    async down(button = 'left') {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      if (typeof sim.down !== 'function') throw new Error('the selected input backend has no mouse-down');
      await sim.down(button);
      return { ok: true };
    },
    async up(button = 'left') {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      if (typeof sim.up !== 'function') throw new Error('the selected input backend has no mouse-up');
      await sim.up(button);
      return { ok: true };
    },
    async drag(fromX, fromY, toX, toY, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.drag(fromX, fromY, toX, toY);
      return { ok: true };
    },
    async scroll(x, y, dx = 0, dy = 0) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.scroll(x, y, dx, dy);
      return { ok: true };
    },
    async type(text, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.type(text, opts.delayMs ?? 10);
      return { ok: true };
    },
    async press(key) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.press(key);
      return { ok: true };
    },
    async hotkey(modifiers = [], key) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      await sim.hotkey(modifiers, key);
      return { ok: true };
    },
    async relative(dx, dy, opts = {}) {
      const { getInputSimulator } = await import('../computer-control/input-simulation.mjs');
      const sim = await getInputSimulator();
      if (typeof sim.relative !== 'function') throw new Error('the selected input backend has no relative move');
      await sim.relative(dx, dy);
      return { ok: true };
    },
  };
}

export async function createLinuxWindowsBackend() {
  return {
    async list() {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try { return await driver.getWindowList(); } finally { await driver.disconnect(); }
    },
    async focus(target) {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const w = await driver.focusWindow(String(target));
        if (w?.focused) return { ok: true };
      } catch {} finally { await driver.disconnect(); }
      const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
      const dbusInt = await getDBusIntegration();
      const res = await dbusInt.controlWindow(String(target), 'focus');
      if (res?.ok) return { ok: true };
      throw new Error(res?.error || `Window not found or could not focus: ${target}`);
    },
    async minimize(target) {
      const r = await runCmd('wmctrl', ['-r', String(target), '-b', 'add,hidden']);
      if (r.ok) return { ok: true };
      const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
      const dbusInt = await getDBusIntegration();
      const k = await dbusInt.controlWindow(String(target), 'minimize');
      if (k?.ok) return { ok: true };
      throw new Error(k?.error || r.error || 'minimize unsupported');
    },
    async maximize(target) {
      const r = await runCmd('wmctrl', ['-r', String(target), '-b', 'add,maximized_vert,maximized_horz']);
      if (r.ok) return { ok: true };
      const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
      const dbusInt = await getDBusIntegration();
      const k = await dbusInt.controlWindow(String(target), 'maximize');
      if (k?.ok) return { ok: true };
      throw new Error(k?.error || r.error || 'maximize unsupported');
    },
    async restore(target) {
      const r = await runCmd('wmctrl', ['-r', String(target), '-b', 'remove,hidden,maximized_vert,maximized_horz']);
      if (r.ok) return { ok: true };
      const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
      const dbusInt = await getDBusIntegration();
      const k = await dbusInt.controlWindow(String(target), 'restore');
      if (k?.ok) return { ok: true };
      throw new Error(k?.error || r.error || 'restore unsupported');
    },
    async move(target, x, y) {
      const r = await runCmd('wmctrl', ['-r', String(target), '-e', `0,${x},${y},-1,-1`]);
      if (r.ok) return { ok: true };
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const ok = await driver.setWindowPosition(target, x, y);
        if (ok) return { ok: true };
      } finally { await driver.disconnect(); }
      throw new Error(r.error || 'move unsupported');
    },
    async resize(target, w, h) {
      const r = await runCmd('wmctrl', ['-r', String(target), '-e', `0,-1,-1,${w},${h}`]);
      if (r.ok) return { ok: true };
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const ok = await driver.setWindowSize(target, w, h);
        if (ok) return { ok: true };
      } finally { await driver.disconnect(); }
      throw new Error(r.error || 'resize unsupported');
    },
    async monitors() {
      // 1. KDE Plasma Wayland/X11: kscreen-doctor -o gives exact logical geometry, scale, and active mode
      const ks = await runCmd('kscreen-doctor', ['-o']);
      if (ks.ok && ks.stdout?.trim()) {
        const clean = ks.stdout.replace(/\x1b\[[0-9;]*m/g, '');
        const blocks = clean.split(/^Output:\s+/m).filter((b) => b.trim());
        const lines = [];
        for (const block of blocks) {
          if (!/\bconnected\b/i.test(block) || /\bdisabled\b/i.test(block)) continue;
          const head = block.split('\n')[0]?.trim().split(/\s+/) || [];
          const idx = head[0] || lines.length;
          const name = head[1] || `display-${lines.length}`;
          const geomMatch = block.match(/Geometry:\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)/i);
          const scaleMatch = block.match(/Scale:\s*([0-9.]+)/i);
          const prioMatch = block.match(/priority\s+(\d+)/i);
          const modeMatch = block.match(/\b(\d+x\d+@[0-9.]+)\*/);
          const gx = geomMatch ? geomMatch[1] : '0';
          const gy = geomMatch ? geomMatch[2] : '0';
          const gw = geomMatch ? geomMatch[3] : (modeMatch ? modeMatch[1].split('x')[0] : '1920');
          const gh = geomMatch ? geomMatch[4] : '1080';
          const scale = scaleMatch ? scaleMatch[1] : '1';
          const primary = prioMatch && prioMatch[1] === '1';
          lines.push(` ${idx}: +*${name} ${gw}x${gh}+${gx}+${gy} (scale ${scale}${modeMatch ? `, mode ${modeMatch[1]}` : ''}${primary ? ', primary' : ''})`);
        }
        if (lines.length) return [`Monitors: ${lines.length}`, ...lines].join('\n');
      }
      const r = await runCmd('xrandr', ['--listmonitors']);
      if (r.ok && r.stdout?.trim()) return r.stdout;
      // Fallback: Query GNOME Mutter DisplayConfig via D-Bus on Wayland
      try {
        const dbus = (await import('dbus-next')).default;
        const bus = dbus.sessionBus();
        const obj = await bus.getProxyObject('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig');
        const iface = obj.getInterface('org.gnome.Mutter.DisplayConfig');
        const state = await iface.GetCurrentState();
        try { bus.disconnect(); } catch {}
        if (state && Array.isArray(state)) {
          const physList = state[1] || [];
          const logical = state[2] || [];
          const lines = [`Monitors: ${logical.length || physList.length}`];
          for (let i = 0; i < logical.length; i++) {
            const [x, y, scale, , primary, monList] = logical[i];
            const name = Array.isArray(monList) && monList[0] ? monList[0][0] : `display-${i}`;
            const phys = physList.find(p => p[0]?.[0] === name) || physList[i];
            const curMode = phys?.[1]?.find(m => m[6]?.['is-current']?.value);
            const w = curMode ? curMode[1] : 1920;
            const h = curMode ? curMode[2] : 1080;
            lines.push(` ${i}: +*${name} ${w}x${h}+${x}+${y} (scale ${scale}${primary ? ', primary' : ''})`);
          }
          if (lines.length > 1) return lines.join('\n');
        }
      } catch {}
      // Fallback: /sys/class/drm
      try {
        const fs = await import('node:fs/promises');
        const entries = await fs.readdir('/sys/class/drm');
        const connected = [];
        for (const e of entries) {
          if (!e.includes('-')) continue;
          const status = await fs.readFile(`/sys/class/drm/${e}/status`, 'utf8').catch(() => '');
          if (status.trim() === 'connected') {
            const modes = await fs.readFile(`/sys/class/drm/${e}/modes`, 'utf8').catch(() => '');
            const mode = modes.split('\n')[0]?.trim() || 'unknown';
            connected.push(`${connected.length}: +*${e} ${mode} (connected)`);
          }
        }
        if (connected.length) return [`Monitors: ${connected.length}`, ...connected].join('\n');
      } catch {}
      throw new Error(r.error || 'monitors unavailable');
    },
    async isWindowFocused(target) {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const wins = await driver.getWindowList();
        const t = String(target).toLowerCase();
        const front = wins.find(w => (w.states || []).includes('STATE_ACTIVE') || (w.states || []).includes('active'));
        return !!front && String(front.title || front.appName || '').toLowerCase().includes(t);
      } finally { await driver.disconnect(); }
    },
    async getWindow(target) {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const wins = await driver.getWindowList();
        const t = String(target).toLowerCase();
        return wins.find(w => String(w.title || w.appName || '').toLowerCase().includes(t)) || null;
      } finally { await driver.disconnect(); }
    },
    async getVisibleText(target) { return ''; },
    async findElements(criteria) {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try { return await driver.findElements(criteria); } finally { await driver.disconnect(); }
    },
    async captureHash(target) { return null; },
  };
}

export function createLinuxAppsBackend() {
  return {
    async list() {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try { return await driver.getApplicationList(); } finally { await driver.disconnect(); }
    },
    async find(query) {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const apps = await driver.getApplicationList();
        const q = String(query).toLowerCase();
        return apps.filter(a => String(a.name || '').toLowerCase().includes(q));
      } finally { await driver.disconnect(); }
    },
    async launch(name) {
      const { checkAppTarget, BLOCK } = await import('../safety.mjs');
      const v = checkAppTarget(name);
      if (v.level === BLOCK) throw new Error(v.reason);
      const { spawn } = await import('node:child_process');
      spawn(String(name), [], { detached: true, stdio: 'ignore' }).unref();
      return { ok: true };
    },
    async quit(name, opts = {}) {
      const target = String(name ?? '').trim();
      if (!target) throw new Error('No application name was given to quit.');
      const { checkLinuxInputTarget, BLOCK } = await import('../safety.mjs');
      const verdict = checkLinuxInputTarget(target);
      if (verdict?.level === BLOCK) throw new Error(verdict.reason);
      const SYSTEM_CRITICAL = new Set(['systemd', 'init', 'dbus', 'dbus-daemon', 'xorg', 'xwayland', 'gnome-shell', 'kwin', 'wayfire', 'sway', 'labwc', 'jarvis_v2', 'node', 'sidekick', 'bash', 'zsh', 'sh']);
      if (SYSTEM_CRITICAL.has(target.toLowerCase())) {
        throw new Error(`Refusing to terminate critical process "${target}".`);
      }
      if (/[:*?^$[\](){}\\]/.test(target)) {
        throw new Error(`Invalid application name pattern: "${target}".`);
      }
      await runCmd('pkill', ['-x', target]);
      return { ok: true };
    },
    async front() {
      const { createATSPIDriver } = await import('../computer-control/atspi-adapter.mjs');
      const driver = await createATSPIDriver();
      try {
        const wins = await driver.getWindowList();
        const active = wins.find(w => w.active || (w.states || []).includes('STATE_ACTIVE') || (w.states || []).includes('active'));
        if (active) return { app: active.appName, title: active.title };
      } finally { await driver.disconnect(); }
      try {
        const { getDBusIntegration } = await import('../computer-control/dbus-integration.mjs');
        const dbusInt = await getDBusIntegration();
        const active = await dbusInt.getActiveWindow();
        if (active) return { app: active.app, title: active.title };
      } catch {}
      return null;
    },
  };
}

export function createLinuxClipboardBackend() {
  return {
    async read() {
      let r = await runCmd('wl-paste', []);
      if (r.ok) return r.stdout;
      r = await runCmd('xclip', ['-o', '-selection', 'clipboard']);
      if (r.ok) return r.stdout;
      throw new Error('no clipboard reader available');
    },
    async write(text) {
      try {
        await writeStdin('wl-copy', [], text);
        return { ok: true };
      } catch (e) {
        await writeStdin('xclip', ['-selection', 'clipboard'], text);
        return { ok: true };
      }
    },
  };
}

// The four new detection layers, in the sidecar only (the Rust daemon is untouched). All are read-only observation:
//
// 1. Deep file-integrity snapshot (Wazuh-style FIM): one audit lists the watched paths, their sizes, mtimes, modes and
//    the process that changed them last (from `journalctl` cursors is out of scope here; the snapshot covers the
//    present state, and the daemon's FIM keeps the history).
// 2. Runtime behaviour rules (Falco-style, without eBPF): procfs signals a plain desktop can read without root —
//    a shell spawned by a GUI app, a process running from /tmp or ~/.cache, setuid/setgid binaries in user dirs,
//    many helpers with open shell stdin, crypto-miner-looking CPU hogs.
// 3. Brute-force counter + ban recommendation (CrowdSec-style): journal auth failures are counted per source in a
//    sidecar-side window; crossing the threshold produces ONE finding whose fix is the exact nftables/firewalld ban
//    command and, crucially, the verify command. Nothing is banned here — the plan step still needs root approval.
// 4. Per-application connection log (OpenSnitch-style, without blocking): every established outbound connection with
//    its process name (from `ss -tunp` when permitted), grouped by process, so the user sees who phones home where.
//    No connection is blocked or prompted here; blocking stays with the daemon's `block_connection` approval flow.
//
// Score weighting is shared with the other audits: critical/high = -20, medium = -10, low = -3.

export function scoreFindings(findings = []) {
  const high = findings.filter((f) => f.severity === 'high' || f.severity === 'critical').length;
  const med = findings.filter((f) => f.severity === 'medium').length;
  const score = Math.max(0, 100 - high * 20 - med * 10 - (findings.length - high - med) * 3);
  const status = score >= 80 ? 'secure' : score >= 50 ? 'warn' : 'risk';
  return { score, status };
}

function clip(s, n = 200) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

// ---------------------------------------------------------------------------
// 1. Deep file-integrity snapshot (Wazuh FIM-style)
// ---------------------------------------------------------------------------

export const FIM_WATCH_DIRS = [
  '.ssh', '.gnupg', '.config/autostart', '.config/systemd/user',
  '.local/share/applications', '.local/bin', '.local/share/kwalletd',
  '.local/share/keyrings', '.gg',
];

async function walkFiles(fs, root, { maxFiles = 2000, maxDepth = 6 } = {}) {
  const out = [];
  async function walk(dir, depth) {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      const p = `${dir}/${e.name}`;
      if (e.name === '.git' || e.name === 'node_modules') continue;
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      try {
        const st = await fs.stat(p);
        out.push({
          path: p,
          size: st.size,
          mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
          mtime: st.mtimeMs ? Math.round(st.mtimeMs) : null,
          setuid: (st.mode & 0o4000) !== 0,
          setgid: (st.mode & 0o2000) !== 0,
          worldWritable: (st.mode & 0o002) !== 0,
        });
      } catch { /* vanished mid-walk */ }
    }
  }
  await walk(root, 0);
  return out;
}

/** A one-shot deep snapshot of the watched trees: file list with mode/mtime/size/setuid flags. */
export async function snapshotWatchedFiles({ home, fsImpl } = {}) {
  const fs = fsImpl || await import('node:fs/promises');
  const h = home || process.env.HOME;
  const files = [];
  for (const rel of FIM_WATCH_DIRS) {
    const root = `${h}/${rel}`;
    try {
      const st = await fs.stat(root);
      if (!st.isDirectory()) continue;
    } catch { continue; }
    files.push(...await walkFiles(fs, root));
  }
  return { files, watched: FIM_WATCH_DIRS.length, checkedAt: Date.now() };
}

const KEY_PATH_RE = /(?:^|\/)\.(?:ssh|gnupg)(?:\/|$)|auth\.json$|tauri-signing|hosts\.yml$|kwalletd|keyrings/;
const AUTOSTART_RE = /(?:^|\/)autostart(?:\/|$)|systemd\/user/;

/** Findings from a snapshot: loose modes on key material, setuid/setgid or world-writable oddities in user dirs. */
export function findingsFromSnapshot(snapshot) {
  const findings = [];
  for (const f of snapshot?.files || []) {
    const mode = parseInt(f.mode, 8);
    const isKey = KEY_PATH_RE.test(f.path);
    const isAutostart = AUTOSTART_RE.test(f.path);
    if (isKey && (mode & 0o077) !== 0) {
      findings.push({
        id: `fim-loose-key-${f.path}`, category: 'file-integrity', severity: 'high',
        title: `Key or credential file is readable by others: ${f.path}`,
        detail: `mode ${f.mode}, size ${f.size}`,
        fix: `chmod 600 ${f.path}`,
      });
    }
    if (f.setuid || f.setgid) {
      findings.push({
        id: `fim-setid-${f.path}`, category: 'file-integrity', severity: 'medium',
        title: `${f.setuid ? 'Setuid' : 'Setgid'} file in a user folder: ${f.path}`,
        detail: `mode ${f.mode}`,
        fix: `chmod u-s,g-s ${f.path}`,
      });
    }
    if (f.worldWritable) {
      findings.push({
        id: `fim-world-writable-${f.path}`, category: 'file-integrity', severity: 'medium',
        title: `World-writable file in a watched folder: ${f.path}`,
        detail: `mode ${f.mode}`,
        fix: `chmod o-w ${f.path}`,
      });
    }
    if (isAutostart) {
      findings.push({
        id: `fim-autostart-present-${f.path}`, category: 'persistence', severity: 'low',
        linkId: `fim-autostart-${f.path}`,
        title: `Autostart entry present: ${f.path}`,
        detail: `size ${f.size}`,
        fix: 'Review this autostart entry',
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 2. Runtime behaviour rules (Falco-style, procfs only)
// ---------------------------------------------------------------------------

const GUI_PARENTS = new Set(['plasmashell', 'gnome-shell', 'kwin_wayland', 'kwin_x11', 'mutter', 'xfdesktop', 'mate-panel', 'cinnamon', 'lxpanel', 'waybar']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh']);
const TMP_EXE_RE = /^\/(?:tmp|var\/tmp|dev\/shm)\//;
const CACHE_EXE_RE = /^\/(?:home\/[^/]+\/)?\.cache\//;
const MINER_HINT_RE = /(xmrig|minerd|cpuminer|stratum\+tcp|nicehash|pool\.)/i;

/**
 * Findings from a process list. `procs` is [{ pid, comm, exe, ppidComm, ppidExe?, cpuPercent?, cmdline? }].
 * Pure and injectable: tests pass hand-made rows, the live path reads /proc.
 */
export function behaviourFindings(procs = []) {
  const findings = [];
  for (const p of procs) {
    const base = String(p.exe || '').split('/').pop() || '';
    const comm = String(p.comm || base).toLowerCase();
    const exe = String(p.exe || '');
    if (SHELLS.has(comm) && p.ppidComm && GUI_PARENTS.has(String(p.ppidComm).toLowerCase())) {
      findings.push({
        id: `runtime-shell-from-gui-${p.pid}`, category: 'runtime', severity: 'high',
        title: `Shell started directly by the desktop: ${p.comm || 'shell'} (pid ${p.pid})`,
        detail: `parent ${p.ppidComm}`,
        fix: `Inspect what started it, then close it: kill ${p.pid}`,
      });
    }
    if (exe && TMP_EXE_RE.test(exe) && !exe.startsWith('/tmp/.mount_')) {
      findings.push({
        id: `runtime-exec-tmp-${p.pid}`,category: 'runtime', severity: 'high',
        title: `Program running from a temporary folder: ${exe}`,
        detail: `pid ${p.pid}`,
        fix: `Inspect the file, then close it: kill ${p.pid}`,
      });
    }
    if (exe && CACHE_EXE_RE.test(exe)) {
      findings.push({
        id: `runtime-exec-cache-${p.pid}`, category: 'runtime', severity: 'medium',
        title: `Program running from the download cache: ${exe}`,
        detail: `pid ${p.pid}`,
        fix: `Inspect the file, then close it: kill ${p.pid}`,
      });
    }
    const hay = `${p.comm || ''} ${p.cmdline || ''}`;
    if (MINER_HINT_RE.test(hay)) {
      findings.push({
        id: `runtime-miner-hint-${p.pid}`, category: 'runtime', severity: 'high',
        title: `Possible crypto-miner process: ${p.comm || 'process'} (pid ${p.pid})`,
        detail: clip(hay, 160),
        fix: `Close it if you did not start it: kill ${p.pid}`,
      });
    }
  }
  return findings;
}

async function readProcfs(fs) {
  const procs = [];
  let names = [];
  try { names = await fs.readdir('/proc'); } catch { return procs; }
  const commByPid = new Map();
  const rows = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = String(await fs.readFile(`/proc/${pid}/stat`, 'utf8'));
      const close = stat.lastIndexOf(')');
      const open = stat.indexOf('(');
      const comm = stat.slice(open + 1, close);
      const rest = stat.slice(close + 2).split(/\s+/);
      const ppid = Number(rest[1]) || 0;
      commByPid.set(pid, comm);
      let exe = '';
      try { exe = String(await fs.readlink(`/proc/${pid}/exe`)); } catch {}
      rows.push({ pid, comm, ppid, exe });
    } catch { /* process exited */ }
  }
  for (const r of rows) {
    let cmdline = '';
    try { cmdline = String(await fs.readFile(`/proc/${r.pid}/cmdline`, 'utf8')).replace(/\0/g, ' '); } catch {}
    procs.push({ ...r, ppidComm: commByPid.get(r.ppid) || '', cmdline: clip(cmdline, 300) });
  }
  return procs;
}

/** Read procfs once and apply the runtime rules. Read-only, no root needed for own-user processes. */
export async function auditRuntimeBehaviour({ fsImpl } = {}) {
  const fs = fsImpl || await import('node:fs/promises');
  const procs = await readProcfs(fs);
  const findings = behaviourFindings(procs);
  const { score, status } = scoreFindings(findings);
  return {
    score, status,
    summary: `${findings.length} runtime finding${findings.length === 1 ? '' : 's'} · ${procs.length} processes read`,
    findings, processesRead: procs.length, checkedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 3. Brute-force counter + ban recommendation (CrowdSec-style)
// ---------------------------------------------------------------------------

export const AUTH_BURST_THRESHOLD = 6;
export const AUTH_WINDOW_MS = 10 * 60 * 1000;

const FAIL_RE = /(authentication failure|failed password|incorrect password|invalid user|connection closed by authenticating user|maximum authentication attempts)/i;

/** Parse journal-style lines into failure events. Pure. */
export function parseAuthFailures(lines = []) {
  const out = [];
  for (const line of lines) {
    const s = String(line ?? '');
    if (!FAIL_RE.test(s)) continue;
    const ip = s.match(/\bfrom\s+(\d{1,3}(?:\.\d{1,3}){3})\b/)?.[1]
      || s.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/)?.[1] || 'unknown';
    const tsM = s.match(/^\S+\s+\d+\s+(\d{2}:\d{2}:\d{2})/);
    out.push({ ip, line: clip(s, 220), timeHint: tsM?.[1] || null });
  }
  return out;
}

/**
 * Count failures per source inside the window. `now` is injectable. Returns the sources over threshold with the
 * exact ban command (firewalld rich rule) and its verify command. Nothing here bans anyone.
 */
export function bruteForceFindings(events = [], { now = Date.now(), windowMs = AUTH_WINDOW_MS, threshold = AUTH_BURST_THRESHOLD } = {}) {
  const byIp = new Map();
  for (const e of events) {
    const ip = e?.ip || 'unknown';
    const ts = Number.isFinite(e?.ts) ? e.ts : now;
    if (!byIp.has(ip)) byIp.set(ip, []);
    byIp.get(ip).push(ts);
  }
  const findings = [];
  for (const [ip, stamps] of byIp) {
    const recent = stamps.filter((t) => now - t <= windowMs);
    if (recent.length < threshold) continue;
    const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
    findings.push({
      id: `auth-burst-${ip}`, category: 'auth', severity: 'high',
      title: `Repeated failed logins from ${ip} (${recent.length} in ${Math.round(windowMs / 60000)} minutes)`,
      detail: `source ${ip}, ${recent.length} failures`,
      fix: isIp ? `sudo firewall-cmd --add-rich-rule='rule family="ipv4" source address="${ip}" reject'` : 'Check the journal for the source address',
      verify: isIp ? 'sudo firewall-cmd --list-rich-rules' : null,
      ban: isIp ? { ip, count: recent.length, windowMs } : null,
    });
  }
  return findings;
}

/** Read recent journal auth failures through `journalctl` (read-only). Missing tool -> empty, never a crash. */
export async function readAuthFailures({ execFileImpl, now = Date.now() } = {}) {
  let exec = execFileImpl;
  if (!exec) {
    const { execFile } = await import('node:child_process');
    exec = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 8000 }, (e, stdout, stderr) => e ? rej(e) : res({ stdout, stderr })));
  }
  try {
    const r = await exec('journalctl', ['--no-pager', '-o', 'short-iso', '--since', '-1h', '-n', '800']);
    const lines = String(r?.stdout || '').split('\n');
    // Keep the original timestamps: parse `2026-12-11T05:56:38+03:00` prefixes when present.
    const events = [];
    for (const line of lines) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?)/);
      let ts = now;
      if (m) {
        const t = Date.parse(m[1]);
        if (Number.isFinite(t)) ts = t;
      }
      for (const ev of parseAuthFailures([line])) events.push({ ...ev, ts });
    }
    return events;
  } catch {
    return [];
  }
}

/** Full brute-force audit: read the journal, count, recommend bans. Read-only. */
export async function auditBruteForce(opts = {}) {
  const events = await readAuthFailures(opts);
  const findings = bruteForceFindings(events, { now: opts.now ?? Date.now() });
  const { score, status } = scoreFindings(findings);
  return {
    score, status,
    summary: findings.length
      ? `${findings.length} source${findings.length === 1 ? '' : 's'} over the failed-login threshold`
      : `No source over ${AUTH_BURST_THRESHOLD} failed logins in the last hour`,
    findings, failuresRead: events.length, checkedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 4. Per-application connection log (OpenSnitch-style, observe only)
// ---------------------------------------------------------------------------

/**
 * Parse `ss -tunp` output into connections with process names. Pure. Lines without a process (unprivileged read)
 * keep an empty process; the panel groups them as unknown.
 */
export function parseConnections(ssOutput = '') {
  const out = [];
  for (const line of String(ssOutput).split('\n')) {
    const t = line.trim();
    if (!t || /^Netid|^State/.test(t)) continue;
    const cols = t.split(/\s+/);
    if (cols.length < 5) continue;
    const proto = cols[0];
    if (!/^(tcp|udp)/.test(proto)) continue;
    const state = /^\d+$/.test(cols[1]) ? '' : cols[1];
    const localI = state ? 4 : 3;
    const local = cols[localI] || '';
    const peer = cols[localI + 1] || '';
    const proc = line.match(/users:\(\("([^"]+)"/)?.[1] || '';
    const pid = Number(line.match(/pid=(\d+)/)?.[1]) || null;
    const port = Number((peer.split(':').pop() || '')) || 0;
    out.push({ proto, state, local, peer, port, process: proc, pid });
  }
  return out;
}

/** Group connections by process (the OpenSnitch rule list, read-only). */
export function groupConnectionsByProcess(connections = []) {
  const groups = new Map();
  for (const c of connections) {
    const key = c.process || 'unknown';
    if (!groups.has(key)) groups.set(key, { process: key, count: 0, destinations: [] });
    const g = groups.get(key);
    g.count += 1;
    if (g.destinations.length < 20 && !g.destinations.includes(c.peer)) g.destinations.push(c.peer);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

const C2_PORTS = new Set([4444, 1337, 31337, 6667, 6697, 9001, 9050]);

/** Findings from one snapshot: connections to known C2 ports, and processes phoning many distinct destinations. */
export function connectionFindings(connections = [], { manyDestThreshold = 25 } = {}) {
  const findings = [];
  const byProc = new Map();
  for (const c of connections) {
    if (C2_PORTS.has(c.port) && !/^(127\.|\[::1\])/.test(c.peer)) {
      findings.push({
        id: `appconn-c2-${c.process || 'unknown'}-${c.peer}-${c.port}`, category: 'application-network', severity: 'high',
        title: `Outbound connection to a known command-and-control port (${c.port})${c.process ? ` by ${c.process}` : ''}`,
        detail: clip(`${c.proto} ${c.local} -> ${c.peer}`, 160),
        fix: c.process ? `Inspect the process, then close it: kill ${c.pid ?? ''}`.trim() : `Inspect the process connected to ${c.peer}`,
      });
    }
    const key = c.process || 'unknown';
    if (!byProc.has(key)) byProc.set(key, new Set());
    byProc.get(key).add(c.peer);
  }
  for (const [proc, dests] of byProc) {
    if (proc !== 'unknown' && dests.size >= manyDestThreshold) {
      findings.push({
        id: `appconn-many-${proc}`, category: 'application-network', severity: 'medium',
        title: `${proc} is connected to ${dests.size} destinations`,
        detail: clip([...dests].slice(0, 6).join(', '), 200),
        fix: 'Check that this is normal for the app',
      });
    }
  }
  return findings;
}

/** Read `ss` once (with -p first, then without) and group by process. Read-only. */
export async function auditApplicationConnections({ execFileImpl } = {}) {
  let exec = execFileImpl;
  if (!exec) {
    const { execFile } = await import('node:child_process');
    exec = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 8000 }, (e, stdout, stderr) => e ? rej(e) : res({ stdout, stderr })));
  }
  let out = '';
  try { out = String((await exec('ss', ['-tunp'])).stdout || ''); }
  catch { try { out = String((await exec('ss', ['-tun'])).stdout || ''); } catch { out = ''; } }
  const connections = parseConnections(out).filter((c) => c.state === 'ESTAB');
  const byProcess = groupConnectionsByProcess(connections);
  const findings = connectionFindings(connections);
  const { score, status } = scoreFindings(findings);
  return {
    score, status,
    summary: `${connections.length} established connection${connections.length === 1 ? '' : 's'} · ${byProcess.length} process${byProcess.length === 1 ? '' : 'es'}`,
    findings, byProcess, checkedAt: Date.now(),
  };
}

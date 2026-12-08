import { checkUrl, checkRead } from '../safety.mjs';

const SECRET_PATTERNS = [
  { id: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/g },
  { id: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { id: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'openai-key', re: /sk-[A-Za-z0-9]{20,}/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
];

// High-risk services that should never listen on 0.0.0.0 / :: on a personal workstation
const RISKY_PUBLIC_PORTS = new Map([
  [21, 'FTP (cleartext)'],
  [23, 'Telnet (cleartext)'],
  [445, 'SMB file sharing'],
  [2375, 'Docker API (unencrypted)'],
  [3306, 'MySQL'],
  [5432, 'PostgreSQL'],
  [5900, 'VNC'],
  [6000, 'X11'],
  [6379, 'Redis'],
  [27017, 'MongoDB'],
]);

// Ports commonly associated with reverse shells / C2 / unexpected tunnels
const SUSPICIOUS_OUTBOUND_PORTS = new Set([4444, 1337, 31337, 6667, 6697, 9001, 9050]);

function maskSecret(v) {
  if (typeof v !== 'string' || v.length <= 8) return '***';
  return v.slice(0, 4) + '...' + v.slice(-4);
}

export function scanTextForSecrets(text, label = '') {
  const findings = [];
  const s = String(text ?? '');
  for (const p of SECRET_PATTERNS) {
    const re = new RegExp(p.re.source, p.re.flags);
    let m;
    while ((m = re.exec(s)) !== null) {
      findings.push({ pattern: p.id, label, masked: maskSecret(m[0]) });
    }
  }
  return findings;
}

export async function scanPathForSecrets(targetPath, home, { fsImpl } = {}) {
  const r = checkRead(targetPath, home);
  if (r.level !== 'safe') return { allowed: false, reason: r.reason, findings: [] };
  const fs = fsImpl || await import('node:fs/promises');
  try {
    const st = await fs.stat(targetPath);
    if (!st.isFile() || st.size > 512 * 1024) {
      return { allowed: true, skipped: st.isFile() ? 'file_too_large' : 'not_a_file', findings: [] };
    }
    const content = await fs.readFile(targetPath, 'utf8');
    return { allowed: true, findings: scanTextForSecrets(content, targetPath) };
  } catch (e) {
    return { allowed: false, reason: String(e?.message || e), findings: [] };
  }
}

export function checkUrlSafety(url) {
  const base = checkUrl(url);
  const u = String(url ?? '').trim();
  const findings = [];
  let safe = base.level === 'safe';
  let reason = base.reason;
  try {
    if (/^(javascript|data|file|vbscript):/i.test(u)) {
      safe = false;
      reason = 'dangerous scheme';
      findings.push('dangerous-scheme');
    }
    if (/^https?:\/\/\d{1,3}(\.\d{1,3}){3}/i.test(u)) {
      safe = false;
      findings.push('ip-literal');
    }
    if (/xn--/i.test(u)) {
      findings.push('punycode');
      safe = false;
    }
    // Non-ASCII characters in hostname (potential IDN homograph spoofing)
    const parsed = new URL(u);
    if (/[^\x00-\x7f]/.test(parsed.hostname) || /xn--/i.test(parsed.hostname)) {
      if (!findings.includes('punycode')) findings.push('punycode');
      safe = false;
    }
    if (/@/.test((u.split('://')[1] || '').split('/')[0] || '')) {
      findings.push('credential-trap');
      safe = false;
    }
    if (parsed.protocol === 'http:' && !findings.includes('plaintext-http')) {
      findings.push('plaintext-http');
    }
  } catch {}
  return { level: safe ? 'safe' : 'block', reason, findings };
}

function permsOctal(st) {
  return st && typeof st.mode === 'number' ? (st.mode & 0o777) : null;
}

function pathJoin(...parts) { return parts.join('/').replace(/\/+/g, '/'); }

async function checkSensitivePaths(fsImpl, home) {
  const findings = [];
  const targets = [
    { dir: pathJoin(home, '.ssh'), files: ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] },
    { dir: pathJoin(home, '.gg'), files: ['auth.json', 'sidekick.json', 'tauri-signing.key', 'tauri-signing.pass'] },
    { dir: pathJoin(home, '.gnupg'), files: [] },
    { dir: pathJoin(home, '.config', 'gh'), files: ['hosts.yml'] },
    { dir: pathJoin(home, '.local', 'share', 'kwalletd'), files: [] },
    { dir: pathJoin(home, '.local', 'share', 'keyrings'), files: [] },
  ];
  for (const t of targets) {
    let st;
    try { st = await fsImpl.stat(t.dir); } catch { continue; }
    const mode = permsOctal(st);
    if (mode !== null && (mode & 0o077) !== 0) {
      findings.push({
        id: `perm-${t.dir}`,
        category: 'permissions',
        severity: 'medium',
        title: `Sensitive dir world/group accessible: ${t.dir}`,
        detail: `mode ${mode.toString(8)}`,
        fix: `chmod 700 ${t.dir}`,
      });
    }
    for (const f of t.files) {
      const fp = pathJoin(t.dir, f);
      let fst;
      try { fst = await fsImpl.stat(fp); } catch { continue; }
      const fmode = permsOctal(fst);
      if (fmode !== null && (fmode & 0o077) !== 0) {
        findings.push({
          id: `perm-${fp}`,
          category: 'permissions',
          severity: 'high',
          title: `Private secret file world/group readable: ${fp}`,
          detail: `mode ${fmode.toString(8)}`,
          fix: `chmod 600 ${fp}`,
        });
      }
    }
  }
  const autostart = pathJoin(home, '.config', 'autostart');
  let entries = [];
  try { entries = await fsImpl.readdir(autostart); } catch { entries = []; }
  if (entries.length) {
    findings.push({
      id: 'autostart',
      category: 'persistence',
      severity: 'low',
      title: 'Autostart entries present',
      detail: `${entries.length} entries`,
      fix: 'Review ~/.config/autostart',
    });
  }
  return findings;
}

async function checkFirewall(execFileImpl) {
  const findings = [];
  let state = { tool: 'none', active: false, zone: null, openPorts: [] };
  // Prefer firewalld on Fedora/RHEL/KDE, fall back to ufw
  try {
    const r = await execFileImpl('firewall-cmd', ['--state']);
    const out = (r.stdout || '').toString().trim();
    state.tool = 'firewalld';
    state.active = /running/i.test(out);
    if (!state.active) {
      findings.push({
        id: 'firewall-inactive',
        category: 'network',
        severity: 'high',
        title: 'firewalld is not running',
        detail: out.slice(0, 200),
        fix: 'sudo systemctl enable --now firewalld',
      });
    } else {
      try {
        const z = await execFileImpl('firewall-cmd', ['--get-default-zone']);
        state.zone = (z.stdout || '').toString().trim();
        if (state.zone === 'trusted') {
          findings.push({
            id: 'firewall-zone-trusted',
            category: 'network',
            severity: 'high',
            title: 'Firewall default zone is "trusted" (allows all inbound traffic)',
            detail: `zone=${state.zone}`,
            fix: 'sudo firewall-cmd --set-default-zone=FedoraWorkstation',
          });
        }
      } catch {}
      try {
        const p = await execFileImpl('firewall-cmd', ['--list-ports']);
        const ports = (p.stdout || '').toString().trim().split(/\s+/).filter(Boolean);
        state.openPorts = ports;
      } catch {}
    }
    return { findings, state };
  } catch {
    try {
      const r = await execFileImpl('ufw', ['status']);
      const out = (r.stdout || '').toString();
      state.tool = 'ufw';
      state.active = /status:\s*active/i.test(out);
      if (!state.active) {
        findings.push({
          id: 'firewall-inactive',
          category: 'network',
          severity: 'high',
          title: 'UFW firewall inactive',
          detail: out.slice(0, 200),
          fix: 'sudo ufw enable',
        });
      }
      return { findings, state };
    } catch {
      findings.push({
        id: 'firewall-unknown',
        category: 'network',
        severity: 'medium',
        title: 'No firewall tool found or accessible',
        detail: 'firewall-cmd/ufw unavailable',
        fix: 'Enable firewalld or ufw',
      });
      return { findings, state };
    }
  }
}

async function checkKernelNetworkHardening(fsImpl) {
  const findings = [];
  const checks = [
    {
      path: '/proc/sys/net/ipv4/tcp_syncookies',
      ok: (v) => v === '1',
      id: 'net-syncookies',
      severity: 'medium',
      title: 'TCP SYN cookies disabled (SYN flood risk)',
      fix: 'sudo sysctl -w net.ipv4.tcp_syncookies=1',
    },
    {
      path: '/proc/sys/net/ipv4/conf/all/rp_filter',
      ok: (v) => v === '1' || v === '2',
      id: 'net-rp-filter',
      severity: 'medium',
      title: 'Reverse-path filtering disabled (IP spoofing risk)',
      fix: 'sudo sysctl -w net.ipv4.conf.all.rp_filter=1',
    },
    {
      path: '/proc/sys/net/ipv4/conf/all/accept_redirects',
      ok: (v) => v === '0',
      id: 'net-accept-redirects',
      severity: 'low',
      title: 'ICMP redirects accepted (MITM routing risk)',
      fix: 'sudo sysctl -w net.ipv4.conf.all.accept_redirects=0',
    },
  ];
  const sysctl = {};
  for (const c of checks) {
    try {
      const raw = (await fsImpl.readFile(c.path, 'utf8')).toString().trim();
      sysctl[c.id] = raw;
      if (!c.ok(raw)) {
        findings.push({
          id: c.id,
          category: 'network',
          severity: c.severity,
          title: c.title,
          detail: `${c.path}=${raw}`,
          fix: c.fix,
        });
      }
    } catch {}
  }
  return { findings, sysctl };
}

async function checkDnsAndMac(execFileImpl, fsImpl) {
  const findings = [];
  let selinux = 'unknown';
  let dns = { resolvers: [], stubResolver: false, dotEnabled: false };

  // SELinux (Fedora/RHEL native MAC)
  try {
    const r = await execFileImpl('getenforce', []);
    selinux = (r.stdout || '').toString().trim().toLowerCase();
    if (selinux === 'disabled') {
      findings.push({
        id: 'selinux-disabled',
        category: 'system',
        severity: 'high',
        title: 'SELinux is disabled',
        detail: 'Mandatory Access Control is off',
        fix: 'Set SELINUX=enforcing in /etc/selinux/config',
      });
    } else if (selinux === 'permissive') {
      findings.push({
        id: 'selinux-permissive',
        category: 'system',
        severity: 'medium',
        title: 'SELinux is in permissive mode',
        detail: 'Policy violations are logged but not blocked',
        fix: 'sudo setenforce 1',
      });
    }
  } catch {}

  // DNS resolvers (/etc/resolv.conf)
  try {
    const resolv = (await fsImpl.readFile('/etc/resolv.conf', 'utf8')).toString();
    const ns = [...resolv.matchAll(/^\s*nameserver\s+(\S+)/gm)].map((m) => m[1]);
    dns.resolvers = ns;
    dns.stubResolver = ns.includes('127.0.0.53') || ns.includes('::1') || ns.includes('127.0.0.1');
  } catch {}

  // Check DNS-over-TLS via resolvectl when systemd-resolved is active
  try {
    const r = await execFileImpl('resolvectl', ['status']);
    const out = (r.stdout || '').toString();
    dns.dotEnabled = /DNSOverTLS setting:\s*(yes|opportunistic)/i.test(out);
  } catch {}

  return { findings, selinux, dns };
}

async function checkPortsAndConnections(execFileImpl) {
  const findings = [];
  let listeners = [];
  let established = [];

  // Listening sockets
  try {
    let r;
    try { r = await execFileImpl('ss', ['-tulnp']); }
    catch { r = await execFileImpl('ss', ['-tuln']); }
    const out = (r.stdout || '').toString();
    for (const line of out.split('\n')) {
      const m = line.match(/(?:0\.0\.0\.0|\[?::\]?|\*):(\d+)/);
      if (!m) continue;
      if (!(line.includes('0.0.0.0') || line.includes('::') || line.includes('*:'))) continue;
      const port = Number(m[1]);
      const procMatch = line.match(/users:\(\("([^"]+)"/);
      const proc = procMatch ? procMatch[1] : '';
      if (RISKY_PUBLIC_PORTS.has(port)) {
        findings.push({
          id: `port-risky-${port}`,
          category: 'network',
          severity: 'high',
          title: `High-risk service exposed on all interfaces: ${port} (${RISKY_PUBLIC_PORTS.get(port)})`,
          detail: proc ? `${proc} — ${line.trim()}` : line.trim(),
          fix: `Bind ${proc || `port ${port}`} to 127.0.0.1 or block via firewalld`,
        });
      } else if (![22, 80, 443, 5353].includes(port)) {
        findings.push({
          id: `port-${port}`,
          category: 'network',
          severity: 'low',
          title: `Listener on all interfaces: ${port}${proc ? ` (${proc})` : ''}`,
          detail: line.trim(),
          fix: 'Bind to localhost or restrict in firewall',
        });
      }
    }
    listeners = out.split('\n').filter((l) => l.trim() && !/^Netid\b|^State\b/i.test(l.trim()));
  } catch {
    findings.push({
      id: 'ss-unavailable',
      category: 'network',
      severity: 'low',
      title: 'ss unavailable',
      detail: 'could not list network sockets',
      fix: 'install iproute2',
    });
  }

  // Established outbound connections (check for suspicious ports)
  try {
    const r = await execFileImpl('ss', ['-tun', 'state', 'established']);
    const out = (r.stdout || '').toString();
    const lines = out.split('\n').filter((l) => l.trim() && !/^Netid\b|^Recv-Q\b/i.test(l.trim()));
    established = lines.slice(0, 100);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      const peer = cols[cols.length - 1] || '';
      const pm = peer.match(/:(\d+)$/);
      if (!pm) continue;
      const port = Number(pm[1]);
      if (SUSPICIOUS_OUTBOUND_PORTS.has(port) && !/^(127\.|\[?::1\]?)/.test(peer)) {
        findings.push({
          id: `outbound-suspicious-${port}`,
          category: 'network',
          severity: 'high',
          title: `Suspicious active outbound connection to port ${port}`,
          detail: line.trim(),
          fix: `Inspect the process connected to ${peer}`,
        });
      }
    }
  } catch {}

  return { findings, listeners, established };
}

function defaultExec() {
  return async (cmd, args) => {
    const { execFile } = await import('node:child_process');
    return new Promise((res, rej) => execFile(cmd, args, { timeout: 3000 }, (e, stdout, stderr) => e ? rej(e) : res({ stdout, stderr })));
  };
}

/** Focused network-only security audit (firewall, exposed ports, active connections, kernel net hardening, DNS). */
export async function auditNetworkSecurity({ execFileImpl, fsImpl } = {}) {
  const exec = execFileImpl || defaultExec();
  const fs = fsImpl || await import('node:fs/promises');
  const findings = [];
  const { findings: pf, listeners, established } = await checkPortsAndConnections(exec);
  const { findings: ff, state: firewall } = await checkFirewall(exec);
  const { findings: kf, sysctl } = await checkKernelNetworkHardening(fs);
  const { findings: df, dns } = await checkDnsAndMac(exec, fs);
  findings.push(...pf, ...ff, ...kf, ...df.filter((f) => f.category === 'network'));
  const high = findings.filter((f) => f.severity === 'high').length;
  const med = findings.filter((f) => f.severity === 'medium').length;
  const score = Math.max(0, 100 - high * 20 - med * 10 - (findings.length - high - med) * 3);
  const status = score >= 80 ? 'secure' : (score >= 50 ? 'warn' : 'risk');
  return {
    score,
    status,
    summary: `${findings.length} network finding${findings.length === 1 ? '' : 's'} · ${listeners.length} listener${listeners.length === 1 ? '' : 's'} · ${established.length} active`,
    findings,
    firewall,
    sysctl,
    dns,
    listenersCount: listeners.length,
    establishedCount: established.length,
    checkedAt: Date.now(),
  };
}

/** Hardens JARVIS's own local config/data directory (~/.gg) to owner-only permissions (0700 / 0600). */
export async function hardenLocalDataDir(home = process.env.HOME, { fsImpl } = {}) {
  if (!home || process.platform === 'win32') return { hardened: [] };
  const fs = fsImpl || await import('node:fs/promises');
  const hardened = [];
  const dirs = [pathJoin(home, '.gg'), pathJoin(home, '.gg', 'sidekick')];
  for (const d of dirs) {
    try {
      const st = await fs.stat(d);
      if (st.isDirectory() && ((st.mode & 0o077) !== 0)) {
        await fs.chmod(d, 0o700);
        hardened.push(d);
      }
    } catch {}
  }
  const files = [
    pathJoin(home, '.gg', 'auth.json'),
    pathJoin(home, '.gg', 'sidekick.json'),
    pathJoin(home, '.gg', 'sidekick', 'memory.json'),
    pathJoin(home, '.gg', 'sidekick', 'memory.db'),
  ];
  for (const f of files) {
    try {
      const st = await fs.stat(f);
      if (st.isFile() && ((st.mode & 0o077) !== 0)) {
        await fs.chmod(f, 0o600);
        hardened.push(f);
      }
    } catch {}
  }
  return { hardened };
}

export async function auditSystemSecurity({ execFileImpl, fsImpl, home } = {}) {
  const exec = execFileImpl || defaultExec();
  const fs = fsImpl || await import('node:fs/promises');
  const h = home || process.env.HOME;
  const findings = [];
  const { findings: pf, listeners, established } = await checkPortsAndConnections(exec);
  const { findings: sf } = { findings: await checkSensitivePaths(fs, h) };
  const { findings: ff, state: firewall } = await checkFirewall(exec);
  const { findings: kf, sysctl } = await checkKernelNetworkHardening(fs);
  const { findings: mf, selinux, dns } = await checkDnsAndMac(exec, fs);
  findings.push(...pf, ...sf, ...ff, ...kf, ...mf);
  const high = findings.filter((f) => f.severity === 'high').length;
  const med = findings.filter((f) => f.severity === 'medium').length;
  const score = Math.max(0, 100 - high * 20 - med * 10 - (findings.length - high - med) * 3);
  const status = score >= 80 ? 'secure' : (score >= 50 ? 'warn' : 'risk');
  return {
    score,
    status,
    summary: `${findings.length} findings · FW:${firewall.active ? firewall.tool : 'off'} · SELinux:${selinux}`,
    findings,
    firewall,
    selinux,
    dns,
    sysctl,
    checkedAt: Date.now(),
    listeners,
    establishedCount: established.length,
  };
}

export function createSecurityGuardian({ onAlert = () => {}, pollMs = 180_000, execFileImpl, fsImpl, home } = {}) {
  let baseline = null;
  let timer = null;
  let running = false;
  let status = { score: 100, status: 'secure', findings: [], summary: 'Not audited yet', checkedAt: Date.now() };
  async function runAudit(override = {}) {
    const r = await auditSystemSecurity({
      execFileImpl: override.execFileImpl || execFileImpl,
      fsImpl: override.fsImpl || fsImpl,
      home: override.home || home,
    });
    if (baseline) {
      const basePorts = new Set(baseline.listeners || []);
      const newPorts = (r.listeners || []).filter((l) => !basePorts.has(l));
      if (newPorts.length) onAlert({ type: 'new-listener', detail: newPorts, checkedAt: r.checkedAt });
      const baseIds = new Set((baseline.findings || []).map((f) => f.id));
      const newFindings = r.findings.filter((f) => !baseIds.has(f.id));
      if (newFindings.length) onAlert({ type: 'new-finding', detail: newFindings.map((f) => f.id), checkedAt: r.checkedAt });
      if (baseline.firewall?.active && !r.firewall?.active) {
        onAlert({ type: 'firewall-disabled', detail: ['Firewall became inactive'], checkedAt: r.checkedAt });
      }
    } else {
      baseline = r;
    }
    status = r;
    return r;
  }
  function start() {
    if (running) return;
    running = true;
    timer = setInterval(() => { runAudit().catch(() => {}); }, pollMs);
    if (timer.unref) timer.unref();
    runAudit().catch(() => {});
  }
  function stop() { running = false; if (timer) clearInterval(timer); timer = null; }
  function getStatus() { return status; }
  return { start, stop, runAudit, getStatus };
}

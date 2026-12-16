import { checkUrl, checkRead } from '../safety.mjs';
import { readSshdConfig, checkSshHardening, readGateway } from './hardening.mjs';
import {
  snapshotWatchedFiles, findingsFromSnapshot, scoreFindings,
  auditRuntimeBehaviour, auditBruteForce, auditApplicationConnections,
} from './capabilities.mjs';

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

// Linux hands out its ephemeral ports from this range (ip_local_port_range). An app that binds one (a browser's
// WebRTC socket, a dev server) is normal, and every restart picks a new one, so they are not worth a finding:
// reporting them filled the list with "Listener on all interfaces: 51603" and pulled the score down for nothing.
const EPHEMERAL_PORT_MIN = 32768;
const EPHEMERAL_PORT_MAX = 60999;

// Desktop services that are meant to be reachable on the local link: mDNS, LLMNR and SSDP discovery. They are part
// of every desktop stack, so listing them as exposure only taught the user to ignore the page.
const BENIGN_LISTEN_PORTS = new Set([22, 80, 443, 5353, 5355, 1900]);
const BENIGN_LISTEN_RANGES = [[1714, 1764]]; // KDE Connect pairing / transfer sockets

// mDNS multicast addresses (IPv4 + IPv6 link-local)
const MDNS_MULTICAST_ADDRS = new Set(['224.0.0.251', 'ff02::fb']);

// The same listener shows up once per socket (IPv4, IPv6, two processes): count each finding once.
function dedupeById(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    if (seen.has(f.id)) return false;
    seen.add(f.id);
    return true;
  });
}

// One `ss` line without its two queue counters. Recv-Q/Send-Q change while a socket lives, so comparing raw lines
// reported the same listener as "new" on every poll (the mDNS socket of a browser, every 3 minutes).
// Also strip volatile ,fd=N from the users:(("proc",pid=123,fd=456)) part.
export function listenerKey(line) {
  const cols = String(line ?? '').trim().split(/\s+/).filter(Boolean);
  if (cols.length >= 4 && /^\d+$/.test(cols[2]) && /^\d+$/.test(cols[3])) cols.splice(2, 2);
  return cols.join(' ').replace(/,fd=\d+/g, '');
}

// A listener is "noisy" (not worth alerting) if its local port is benign (mDNS, LLMNR, SSDP, KDE Connect,
// SSH/HTTP/HTTPS), ephemeral (32768..60999) unless it's a known suspicious outbound port, or its local
// address is an mDNS multicast address (224.0.0.251 or ff02::fb).
export function isNoisyListener(line) {
  const cols = String(line ?? '').trim().split(/\s+/).filter(Boolean);
  if (cols.length < 5) return false;
  const localAddrPort = cols[4] || '';
  // Parse local address and port (IPv4: 0.0.0.0:5353, IPv6: [::]:5353, or *:5353)
  let port = null;
  let addr = null;
  const m = localAddrPort.match(/^(?:\[?([^\]:\*]+)\]?|\*):(\d+)$/);
  if (m) {
    addr = m[1];
    port = Number(m[2]);
  } else {
    // Fallback: try to find :PORT at end
    const pm = localAddrPort.match(/:(\d+)$/);
    if (pm) port = Number(pm[1]);
  }
  if (port != null) {
    // mDNS multicast addresses are always benign
    if (addr && MDNS_MULTICAST_ADDRS.has(addr)) return true;
    // Benign well-known ports
    if (BENIGN_LISTEN_PORTS.has(port)) return true;
    // Benign ranges (KDE Connect)
    if (BENIGN_LISTEN_RANGES.some(([a, b]) => port >= a && port <= b)) return true;
    // Ephemeral ports are benign UNLESS they are suspicious outbound ports
    if (port >= EPHEMERAL_PORT_MIN && port <= EPHEMERAL_PORT_MAX) {
      if (SUSPICIOUS_OUTBOUND_PORTS.has(port)) return false;
      return true;
    }
  }
  return false;
}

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

// A slow D-Bus answer is not "no firewall": ask once more before believing it. Only a missing binary (ENOENT)
// means firewalld is not installed here.
async function firewallState(execFileImpl) {
  try {
    return await execFileImpl('firewall-cmd', ['--state']);
  } catch (e) {
    if (e?.code === 'ENOENT') throw e;
    return execFileImpl('firewall-cmd', ['--state']);
  }
}

async function checkFirewall(execFileImpl) {
  const findings = [];
  let state = { tool: 'none', active: false, zone: null, openPorts: [] };
  // Prefer firewalld on Fedora/RHEL/KDE, fall back to ufw
  try {
    const r = await firewallState(execFileImpl);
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
        // Not verified: a timeout or a refused read is not the same as a firewall that is off, so this never
        // raises an alert (the guardian filters `unverified` findings out of its new-finding diff).
        unverified: true,
        title: 'Could not read the firewall state',
        detail: 'firewall-cmd did not answer and ufw is not available',
        fix: 'Check that firewalld is running: systemctl status firewalld',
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
    {
      path: '/proc/sys/net/ipv4/conf/all/accept_source_route',
      ok: (v) => v === '0',
      id: 'net-accept-source-route',
      severity: 'medium',
      title: 'Source-routed packets accepted (routing spoof risk)',
      fix: 'sudo sysctl -w net.ipv4.conf.all.accept_source_route=0',
    },
    {
      path: '/proc/sys/net/ipv4/icmp_echo_ignore_broadcasts',
      ok: (v) => v === '1',
      id: 'net-icmp-broadcast',
      severity: 'low',
      title: 'ICMP echo to broadcast addresses answered (Smurf amplification)',
      fix: 'sudo sysctl -w net.ipv4.icmp_echo_ignore_broadcasts=1',
    },
    {
      path: '/proc/sys/net/ipv4/conf/all/log_martians',
      ok: (v) => v === '1',
      id: 'net-log-martians',
      severity: 'low',
      title: 'Impossible source addresses are not logged (spoofed packets go unseen)',
      fix: 'sudo sysctl -w net.ipv4.conf.all.log_martians=1',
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
      } else if (
        !BENIGN_LISTEN_PORTS.has(port) &&
        !BENIGN_LISTEN_RANGES.some(([a, b]) => port >= a && port <= b) &&
        !(port >= EPHEMERAL_PORT_MIN && port <= EPHEMERAL_PORT_MAX)
      ) {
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
  findings.push(...dedupeById([...pf, ...ff, ...kf, ...df.filter((f) => f.category === 'network')]));
  const { score, status } = scoreFindings(findings);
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

/** Assess the WiFi we are connected to and the air around us: open/WEP networks, deprecated WPA1, evil-twin (duplicate SSID / different BSSID) rogue access points, and suspiciously weak signal. Returns a score/status/findings like the other audits. */
export async function auditWifiSecurity({ execFileImpl } = {}) {
  const exec = execFileImpl || defaultExec();
  const findings = [];
  let wifi = { connected: null, ssid: null, bssid: null, security: null, signal: null, nearby: [], evilTwins: [] };

  // Collect visible access points (nmcli terse). Format we expect per line:
  // ACTIVE:SSID:BSSID(6 octets):SECURITY:SIGNAL  -> joined by ':'
  let lines = [];
  try {
    const r = await exec('nmcli', ['-t', '-f', 'ACTIVE,SSID,BSSID,SECURITY,SIGNAL', 'dev', 'wifi']);
    lines = String(r?.stdout || '').split('\n').filter((l) => l.trim());
  } catch {
    try {
      // Fallback: iw scan is harder to parse; accept a simpler pre-parsed form from mocks.
      const r = await exec('iw', ['dev', 'wlan0', 'scan']);
      lines = String(r?.stdout || '').split('\n').filter((l) => l.trim());
    } catch {
      lines = [];
    }
  }

  const parseNmcli = (line) => {
    const t = line.split(':');
    if (t.length < 9) return null;
    const active = t[0].trim().toLowerCase() === 'yes';
    const ssid = t[1];
    const bssid = t.slice(2, 8).join(':').toUpperCase();
    const security = (t[8] || '').trim() || 'Open';
    const signal = Number(t[9]) || null;
    return { active, ssid, bssid, security, signal };
  };

  const aps = [];
  for (const l of lines) {
    const p = parseNmcli(l);
    if (p) aps.push(p);
  }
  wifi.nearby = aps.map((a) => ({ ssid: a.ssid, bssid: a.bssid, security: a.security, signal: a.signal }));

  const connected = aps.find((a) => a.active) || (aps.length ? aps[0] : null);
  if (connected) {
    wifi.connected = true;
    wifi.ssid = connected.ssid;
    wifi.bssid = connected.bssid;
    wifi.security = connected.security;
    wifi.signal = connected.signal;

    const sec = String(connected.security || '').toUpperCase();
    if (!sec || sec === 'OPEN' || sec === '--' || sec.includes('NONE')) {
      findings.push({ id: 'wifi-open-network', category: 'wifi', severity: 'critical', title: 'Connected to an open (unencrypted) WiFi network', detail: `SSID=${connected.ssid}`, fix: 'Disconnect and connect only to WPA2/WPA3 networks' });
    } else if (sec.includes('WEP')) {
      findings.push({ id: 'wifi-wep', category: 'wifi', severity: 'critical', title: 'Connected to a WEP-encrypted WiFi network (broken crypto)', detail: `SSID=${connected.ssid}`, fix: 'Use WPA2/WPA3 only' });
    } else if (sec.includes('WPA') && !sec.includes('WPA2') && !sec.includes('WPA3')) {
      findings.push({ id: 'wifi-wpa1', category: 'wifi', severity: 'high', title: 'Connected using deprecated WPA1', detail: `SSID=${connected.ssid} security=${connected.security}`, fix: 'Reconfigure AP and client for WPA2/WPA3' });
    }
    if (typeof connected.signal === 'number' && connected.signal > 0 && connected.signal < 25) {
      findings.push({ id: 'wifi-weak-signal', category: 'wifi', severity: 'low', title: 'Very weak WiFi signal (possible jamming/deauth)', detail: `signal=${connected.signal}%`, fix: 'Move closer to AP or investigate interference' });
    }
  } else {
    wifi.connected = false;
  }

  // Evil twin / rogue AP detection: same SSID, multiple distinct BSSIDs
  const bySsid = new Map();
  for (const a of aps) {
    if (!bySsid.has(a.ssid)) bySsid.set(a.ssid, new Set());
    bySsid.get(a.ssid).add(a.bssid);
  }
  for (const [ssid, bssids] of bySsid) {
    if (bssids.size > 1) {
      wifi.evilTwins.push({ ssid, bssids: [...bssids] });
      findings.push({ id: `wifi-evil-twin-${ssid}`, category: 'wifi', severity: 'high', title: `Possible rogue/evil-twin access point for SSID "${ssid}"`, detail: `${bssids.size} distinct BSSIDs advertising the same SSID`, fix: 'Verify the legitimate BSSID and avoid auto-connecting; pin the BSSID in network settings' });
    }
  }

  // Open networks in range (temptation / downgrade)
  for (const a of aps) {
    const sec = String(a.security || '').toUpperCase();
    if ((!sec || sec === 'OPEN' || sec === '--' || sec.includes('NONE')) && !(connected && connected.bssid === a.bssid)) {
      findings.push({ id: `wifi-open-nearby-${a.bssid}`, category: 'wifi', severity: 'medium', title: `Open WiFi network in range: ${a.ssid}`, detail: `BSSID=${a.bssid}`, fix: 'Do not auto-connect to open networks' });
    }
  }

  const { score, status } = scoreFindings(findings);
  return { score, status, summary: `${findings.length} WiFi finding${findings.length === 1 ? '' : 's'} · ${aps.length} AP${aps.length === 1 ? '' : 's'} in range`, findings, wifi, checkedAt: Date.now() };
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
  const sf = await checkSensitivePaths(fs, h);
  const { findings: ff, state: firewall } = await checkFirewall(exec);
  const { findings: kf, sysctl } = await checkKernelNetworkHardening(fs);
  const { findings: mf, selinux, dns } = await checkDnsAndMac(exec, fs);
  const wifiResult = await auditWifiSecurity({ execFileImpl: exec });
  // sshd only matters while it listens; an unreadable config is not an insecure one.
  const sshConfig = await readSshdConfig({ fsImpl: fs }).catch(() => ({ values: {}, sources: {}, files: [] }));
  const shf = checkSshHardening(sshConfig.values, listeners, sshConfig.sources);
  // A changed default gateway is how a rogue access point or a wrong DHCP answer takes the network over.
  const gateway = await readGateway(exec);
  // The four extra layers (capabilities.mjs), read-only and best-effort: a failed layer never fails the audit,
  // it just contributes no findings (the honest shape is `null`, the same as an unreadable sshd config). The
  // injected exec/fs from tests are honoured, so a mocked machine stays a mocked machine.
  const fimSnapshot = await snapshotWatchedFiles({ home: h, fsImpl }).catch(() => null);
  const fimFindings = fimSnapshot ? findingsFromSnapshot(fimSnapshot) : [];
  const runtime = await auditRuntimeBehaviour({ fsImpl }).catch(() => null);
  const bruteForce = await auditBruteForce({ execFileImpl: exec }).catch(() => null);
  const appConnections = await auditApplicationConnections({ execFileImpl: exec }).catch(() => null);
  findings.push(...dedupeById([...pf, ...sf, ...ff, ...kf, ...mf, ...shf, ...wifiResult.findings, ...fimFindings, ...(runtime?.findings || []), ...(bruteForce?.findings || []), ...(appConnections?.findings || [])]));
  const { score, status } = scoreFindings(findings);
  return {
    score,
    status,
    summary: `${findings.length} findings · FW:${firewall.active ? firewall.tool : 'off'} · SELinux:${selinux} · WiFi:${wifiResult.status}`,
    findings,
    firewall,
    selinux,
    dns,
    sysctl,
    wifi: wifiResult,
    ssh: { files: sshConfig.files, values: sshConfig.values },
    gateway,
    fim: fimSnapshot ? { fileCount: fimSnapshot.files.length, watched: fimSnapshot.watched, findings: fimFindings.length } : null,
    runtime,
    bruteForce,
    appConnections,
    checkedAt: Date.now(),
    listeners,
    establishedCount: established.length,
  };
}

export function createSecurityGuardian({ onAlert = () => {}, onDefense = () => {}, activeDefense = false, pollMs = 180_000, alertCooldownMs = 300_000, execFileImpl, fsImpl, home } = {}) {
  let baseline = null;
  let timer = null;
  let running = false;
  let status = { score: 100, status: 'secure', findings: [], summary: 'Not audited yet', checkedAt: Date.now() };
  // The same alert reached the log and the panel three times in one tick when two audits ran together. Say each
  // distinct alert once per cooldown window instead.
  const recentAlerts = new Map();
  // Track seen listeners and finding IDs so each unexpected listener/state transition alerts ONCE, not forever.
  let seenListeners = new Set();
  let seenFindingIds = new Set();
  function say(alert) {
    const at = alert.checkedAt || Date.now();
    const key = `${alert.type}|${JSON.stringify(alert.detail ?? null)}`;
    const last = recentAlerts.get(key);
    if (last != null && at - last < alertCooldownMs) return;
    recentAlerts.set(key, at);
    if (recentAlerts.size > 80) {
      for (const [k, v] of recentAlerts) if (at - v >= alertCooldownMs) recentAlerts.delete(k);
    }
    onAlert(alert);
  }
  async function runAudit(override = {}) {
    const r = await auditSystemSecurity({
      execFileImpl: override.execFileImpl || execFileImpl,
      fsImpl: override.fsImpl || fsImpl,
      home: override.home || home,
    });
    if (baseline) {
      // Filter out noisy listeners (benign ports, ephemeral, mDNS multicast) before comparing
      const currentListeners = (r.listeners || []).filter((l) => !isNoisyListener(l));
      const baseListenerKeys = new Set((baseline.listeners || []).filter((l) => !isNoisyListener(l)).map(listenerKey));
      const newListenerKeys = [...new Set(currentListeners.map(listenerKey).filter((l) => !baseListenerKeys.has(l) && !seenListeners.has(l)))];
      if (newListenerKeys.length) {
        say({ type: 'new-listener', detail: newListenerKeys.slice(0, 20), checkedAt: r.checkedAt });
        // Add to seen so they don't alert again even after cooldown
        for (const l of newListenerKeys) seenListeners.add(l);
      }
      const baseFindingIds = new Set((baseline.findings || []).map((f) => f.id));
      const newFindings = r.findings.filter((f) => !baseFindingIds.has(f.id) && !f.unverified && !seenFindingIds.has(f.id));
      if (newFindings.length) {
        say({ type: 'new-finding', detail: newFindings.map((f) => f.id), checkedAt: r.checkedAt });
        for (const f of newFindings) seenFindingIds.add(f.id);
      }
      // Only a firewall the audit could read, and read as off, is news. "unknown" is a failed read, not a change.
      const firewallRead = r.firewall && r.firewall.tool && r.firewall.tool !== 'none';
      if (baseline.firewall?.active && firewallRead && r.firewall.active === false) {
        say({ type: 'firewall-disabled', detail: ['Firewall became inactive'], checkedAt: r.checkedAt });
      }
      // The router this computer talks through changed, and neither the old nor the new one is unknown.
      const oldGw = baseline.gateway?.ip, newGw = r.gateway?.ip;
      if (oldGw && newGw && oldGw !== newGw) {
        say({ type: 'gateway-changed', detail: [`${oldGw} → ${newGw}`], checkedAt: r.checkedAt });
      }
      // Active defense (opt-in): only acts on newly-appeared high/critical findings, never silently.
      if (activeDefense || override.activeDefense) {
        const critical = newFindings.filter((f) => f.severity === 'high' || f.severity === 'critical');
        if (critical.length) onDefense({ type: 'defense', findings: critical.map((f) => f.id), checkedAt: r.checkedAt });
      }
    } else {
      // Initialize seen sets from baseline (filtering noisy listeners)
      baseline = r;
      seenListeners = new Set((baseline.listeners || []).filter((l) => !isNoisyListener(l)).map(listenerKey));
      seenFindingIds = new Set((baseline.findings || []).map((f) => f.id));
    }
    // Update baseline with filtered listeners
    baseline = r;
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

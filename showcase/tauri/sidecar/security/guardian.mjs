import { checkUrl, checkRead } from '../safety.mjs';

const SECRET_PATTERNS = [
  { id: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/g },
  { id: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { id: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'openai-key', re: /sk-[A-Za-z0-9]{20,}/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
];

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
    // scheme checks
    if (/^(javascript|data|file):/i.test(u)) { safe = false; reason = 'dangerous scheme'; findings.push('dangerous-scheme'); }
    // IP literal
    if (/^https?:\/\/\d{1,3}(\.\d{1,3}){3}/i.test(u)) { safe = false; findings.push('ip-literal'); }
    // punycode
    if (/xn--/i.test(u)) { findings.push('punycode'); safe = false; }
    // @ trap
    if (/@/.test(u.split('://')[1] || '')) { findings.push('credential-trap'); safe = false; }
  } catch {}
  return { level: safe ? 'safe' : 'block', reason, findings };
}

function permsOctal(st) {
  return st && typeof st.mode === 'number' ? (st.mode & 0o777) : null;
}

async function checkSensitivePaths(fsImpl, home) {
  const findings = [];
  const targets = [
    { dir: pathJoin(home, '.ssh'), files: ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] },
    { dir: pathJoin(home, '.gg'), files: [] },
    { dir: pathJoin(home, '.gnupg'), files: [] },
    { dir: pathJoin(home, '.config', 'gh'), files: ['hosts.yml'] },
  ];
  for (const t of targets) {
    let st;
    try { st = await fsImpl.stat(t.dir); } catch { continue; }
    const mode = permsOctal(st);
    if (mode !== null && (mode & 0o077) !== 0) {
      findings.push({ id: `perm-${t.dir}`, severity: 'medium', title: `Sensitive dir world/group readable: ${t.dir}`, detail: `mode ${mode.toString(8)}`, fix: `chmod 700 ${t.dir}` });
    }
    for (const f of t.files) {
      const fp = pathJoin(t.dir, f);
      let fst;
      try { fst = await fsImpl.stat(fp); } catch { continue; }
      const fmode = permsOctal(fst);
      if (fmode !== null && (fmode & 0o077) !== 0) {
        findings.push({ id: `perm-${fp}`, severity: 'high', title: `Private key world/group readable: ${fp}`, detail: `mode ${fmode.toString(8)}`, fix: `chmod 600 ${fp}` });
      }
    }
  }
  // autostart
  const autostart = pathJoin(home, '.config', 'autostart');
  let entries = [];
  try { entries = await fsImpl.readdir(autostart); } catch { entries = []; }
  if (entries.length) {
    findings.push({ id: 'autostart', severity: 'low', title: 'Autostart entries present', detail: `${entries.length} entries`, fix: 'Review ~/.config/autostart' });
  }
  return findings;
}

function pathJoin(...parts) { return parts.join('/').replace(/\/+/g, '/'); }

async function checkFirewall(execFileImpl) {
  const findings = [];
  // try ufw
  try {
    const r = await execFileImpl('ufw', ['status']);
    const out = (r.stdout || '').toString();
    if (!/active/i.test(out)) findings.push({ id: 'firewall-inactive', severity: 'medium', title: 'UFW inactive', detail: out.slice(0, 200), fix: 'sudo ufw enable' });
  } catch {
    try {
      const r = await execFileImpl('firewall-cmd', ['--state']);
      const out = (r.stdout || '').toString();
      if (!/running/i.test(out)) findings.push({ id: 'firewall-inactive', severity: 'medium', title: 'firewalld not running', detail: out.slice(0, 200), fix: 'sudo systemctl start firewalld' });
    } catch {
      findings.push({ id: 'firewall-unknown', severity: 'low', title: 'No firewall tool found', detail: 'ufw/firewall-cmd unavailable', fix: 'Install ufw or firewalld' });
    }
  }
  return findings;
}

async function checkPorts(execFileImpl) {
  const findings = [];
  let listeners = [];
  try {
    const r = await execFileImpl('ss', ['-tuln']);
    const out = (r.stdout || '').toString();
    for (const line of out.split('\n')) {
      const m = line.match(/(?:0\.0\.0\.0|\[?::\]?|\*):(\d+)/);
      if (m && (line.includes('0.0.0.0') || line.includes('::'))) {
        // flag unexpected
        if (!/:(22|80|443)\b/.test(line)) {
          findings.push({ id: `port-${m[1]}`, severity: 'low', title: `Listener on all interfaces: ${m[1]}`, detail: line.trim(), fix: 'Bind to localhost or firewall the port' });
        }
      }
    }
    listeners = out.split('\n').filter(Boolean);
  } catch {
    findings.push({ id: 'ss-unavailable', severity: 'low', title: 'ss unavailable', detail: 'could not list ports', fix: 'install iproute2' });
  }
  return { findings, listeners };
}

export async function auditSystemSecurity({ execFileImpl, fsImpl, home } = {}) {
  const exec = execFileImpl || (async (cmd, args) => {
    const { execFile } = await import('node:child_process');
    return new Promise((res, rej) => execFile(cmd, args, { timeout: 3000 }, (e, stdout, stderr) => e ? rej(e) : res({ stdout, stderr })));
  });
  const fs = fsImpl || await import('node:fs/promises');
  const h = home || process.env.HOME;
  const findings = [];
  const { findings: pf, listeners } = await checkPorts(exec);
  findings.push(...pf);
  findings.push(...await checkSensitivePaths(fs, h));
  findings.push(...await checkFirewall(exec));
  const high = findings.filter(f => f.severity === 'high').length;
  const med = findings.filter(f => f.severity === 'medium').length;
  const score = Math.max(0, 100 - high * 20 - med * 10 - (findings.length - high - med) * 3);
  const status = score >= 80 ? 'secure' : (score >= 50 ? 'warn' : 'risk');
  return { score, status, summary: `${findings.length} findings`, findings, checkedAt: Date.now(), listeners };
}

export function createSecurityGuardian({ onAlert = () => {}, pollMs = 60000, execFileImpl, fsImpl, home } = {}) {
  let baseline = null;
  let timer = null;
  let running = false;
  let status = { score: 100, status: 'secure', findings: [], checkedAt: Date.now() };
  async function runAudit() {
    const r = await auditSystemSecurity({ execFileImpl, fsImpl, home });
    // diff
    if (baseline) {
      const basePorts = new Set(baseline.listeners || []);
      const newPorts = (r.listeners || []).filter(l => !basePorts.has(l));
      if (newPorts.length) onAlert({ type: 'new-listener', detail: newPorts, checkedAt: r.checkedAt });
      // sensitive perm changes
      const basePerms = baseline.findings.map(f => f.id);
      const newPerms = r.findings.filter(f => !basePerms.includes(f.id));
      if (newPerms.length) onAlert({ type: 'new-finding', detail: newPerms.map(f => f.id), checkedAt: r.checkedAt });
    } else {
      baseline = r;
    }
    if (!baseline || baseline === r) baseline = baseline || r;
    // ensure baseline set first
    if (!baseline) baseline = r;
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

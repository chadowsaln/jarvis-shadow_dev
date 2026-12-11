// Network/system hardening that changes nothing on its own: the sshd settings it reads, the plan it writes from an
// audit, and the verify command for each step. The person applies a step (or the panel asks for it); this module
// only reads and describes, so the same code is safe on any desktop and testable without root.

/** sshd's own rule: the FIRST value obtained wins. Fedora/KDE put `Include /etc/ssh/sshd_config.d/*.conf` at the
 *  top, so drop-ins are read before the main file. `files` is [{ name, text }] in that reading order.
 *  Returns the winning value of each setting. */
export function parseSshdConfig(files = []) {
  return parseSshdRules(files).values;
}

/** The same read, plus the file that supplied each winning value: that file is the one a fix must edit. A sed on
 *  sshd_config does nothing when a drop-in already set the value, because sshd keeps the drop-in's value. */
export function parseSshdRules(files = []) {
  const values = {};
  const sources = {};
  for (const f of files) {
    for (const line of String(f?.text ?? '').split('\n')) {
      const l = line.trim();
      if (!l || l.startsWith('#')) continue;
      const m = l.match(/^([A-Za-z]+)[\s=]+(.+)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim().toLowerCase();
      if (!(key in values)) {
        values[key] = val;
        sources[key] = f?.name ?? null;
      }
    }
  }
  return { values, sources };
}

/** Read the sshd config the way sshd does: the drop-ins (sorted) first, then the main file. Unreadable parts are
 *  left out, never treated as insecure. */
export async function readSshdConfig({ fsImpl, dir = '/etc/ssh/sshd_config.d', main = '/etc/ssh/sshd_config' } = {}) {
  const fs = fsImpl || await import('node:fs/promises');
  const files = [];
  let names = [];
  try { names = (await fs.readdir(dir)).filter((n) => n.endsWith('.conf')).sort(); } catch { names = []; }
  for (const n of names) {
    try { files.push({ name: `${dir}/${n}`, text: String(await fs.readFile(`${dir}/${n}`, 'utf8')) }); } catch { /* unreadable */ }
  }
  try { files.push({ name: main, text: String(await fs.readFile(main, 'utf8')) }); } catch { /* unreadable */ }
  const { values, sources } = parseSshdRules(files);
  return { values, sources, files: files.map((f) => f.name) };
}

// POSIX-quote a path: the file names come from the disk, and a name with a space or a quote must not change the
// command that a person is about to run.
function shq(p) {
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}

const SSHD_FIX = {
  'ssh-root-login': { option: 'PermitRootLogin', key: 'permitrootlogin', safe: 'prohibit-password' },
  'ssh-empty-passwords': { option: 'PermitEmptyPasswords', key: 'permitemptypasswords', safe: 'no' },
  'ssh-password-auth': { option: 'PasswordAuthentication', key: 'passwordauthentication', safe: 'no' },
};

/** The sshd fix for one finding, aimed at the file that actually set the value (`sources` from readSshdConfig).
 *  Without a source it falls back to the main file, which is right when no file sets the setting. */
export function sshFixCommand(findingId, sources = {}, main = '/etc/ssh/sshd_config') {
  const f = SSHD_FIX[String(findingId || '')];
  if (!f) return null;
  const file = sources?.[f.key] || main;
  return `sudo sed -i -E 's/^[[:space:]]*${f.option}[[:space:]=].*/${f.option} ${f.safe}/I' ${shq(file)}`;
}

// sshd is only exposure while it listens. A config on a machine that runs no sshd changes nothing, so it is not a
// finding (that is how the security page stayed useful instead of scolding every desktop).
// The `ss` line names the process, not the port: only a real sshd process counts.
const SSHD_PROC = /["\s(]sshd(-session|-auth)?["\s,)/]/i;
function sshListening(listeners = []) {
  return (listeners || []).some((l) => SSHD_PROC.test(String(l)));
}

/** Findings for a reachable sshd whose config allows root, empty passwords or password-only login. `sources` maps
 *  each setting to the file that set it, so the fix edits that file and not one sshd never reads. */
export function checkSshHardening(values = {}, listeners = [], sources = {}) {
  const findings = [];
  if (!sshListening(listeners)) return findings;
  const root = values.permitrootlogin;
  if (root === 'yes') {
    findings.push({
      id: 'ssh-root-login', category: 'ssh', severity: 'high',
      title: 'SSH allows logging in as root',
      detail: 'PermitRootLogin yes',
      fix: sshFixCommand('ssh-root-login', sources),
    });
  }
  if (values.permitemptypasswords === 'yes') {
    findings.push({
      id: 'ssh-empty-passwords', category: 'ssh', severity: 'critical',
      title: 'SSH allows accounts with an empty password',
      detail: 'PermitEmptyPasswords yes',
      fix: sshFixCommand('ssh-empty-passwords', sources),
    });
  }
  if (values.passwordauthentication === 'yes') {
    findings.push({
      id: 'ssh-password-auth', category: 'ssh', severity: 'medium',
      title: 'SSH accepts passwords (brute force and guessing)',
      detail: 'PasswordAuthentication yes',
      fix: sshFixCommand('ssh-password-auth', sources),
    });
  }
  return findings;
}

/** The default gateway (the router this computer sends traffic through). A changed gateway is how a rogue access
 *  point or a swapped DHCP answer takes over a network, so the guardian watches it. */
export async function readGateway(execFileImpl) {
  try {
    const r = await execFileImpl('ip', ['route', 'show', 'default']);
    const line = String(r?.stdout || '').split('\n').find((l) => /^default\b/.test(l.trim()));
    if (!line) return null;
    const via = line.match(/\bvia\s+(\S+)/);
    const dev = line.match(/\bdev\s+(\S+)/);
    if (!via) return null;
    return { ip: via[1], dev: dev ? dev[1] : null };
  } catch {
    return null;
  }
}

// How to prove a step worked. Read-only, and different for each area.
function verifyFor(finding) {
  const id = String(finding?.id || '');
  if (id.startsWith('firewall')) return 'firewall-cmd --state';
  if (id.startsWith('net-')) {
    const m = String(finding?.fix || '').match(/(net\.[\w.]+=\S+)/);
    return m ? `sysctl ${m[1].split('=')[0]}` : null;
  }
  if (id.startsWith('perm-')) {
    const path = id.slice(5);
    return `stat -c '%a %n' ${path}`;
  }
  if (id.startsWith('ssh-')) return "sudo sshd -T | grep -Ei 'permitrootlogin|passwordauthentication|permitemptypasswords'";
  if (id.startsWith('wifi-')) return 'nmcli -t -f ACTIVE,SSID,SECURITY dev wifi';
  if (id.startsWith('selinux')) return 'getenforce';
  if (id.startsWith('auth-burst')) return 'sudo firewall-cmd --list-rich-rules';
  if (id.startsWith('fim-')) return /^chmod/.test(String(finding?.fix || '')) ? `stat -c '%a %n' ${String(finding.fix).split(/\s+/).pop()}` : null;
  return null;
}

const AREAS = [
  { area: 'antibrute', match: (f) => String(f.id).startsWith('auth-burst') },
  { area: 'runtime', match: (f) => String(f.id).startsWith('runtime-') },
  { area: 'file-integrity', match: (f) => String(f.id).startsWith('fim-') },
  { area: 'application-network', match: (f) => String(f.id).startsWith('appconn-') },
  { area: 'firewall', match: (f) => String(f.id).startsWith('firewall') || String(f.category) === 'network' && /firewall/i.test(String(f.title)) },
  { area: 'kernel', match: (f) => String(f.id).startsWith('net-') },
  { area: 'ssh', match: (f) => String(f.id).startsWith('ssh') },
  { area: 'permissions', match: (f) => String(f.id).startsWith('perm-') },
  { area: 'tamper', match: (f) => String(f.id).startsWith('selinux') },
  { area: 'wifi', match: (f) => String(f.id).startsWith('wifi') },
];

/** A plan from an audit result: one step per finding, the very command that fixes it, how to prove it worked, and
 *  whether it needs root. Nothing runs here, and steps that are advice (WiFi, a router setting) carry no command. */
export function buildHardeningPlan(report = {}) {
  const findings = (report.findings || []).filter((f) => f && !f.unverified);
  const steps = [];
  const seen = new Set();
  // A fix is a command only when it starts like one. Advice ("Bind redis to 127.0.0.1", "Review ~/.config/autostart")
  // stays words: a sentence must never be pasted into a shell.
  const CMD_START = /^(sudo\s+)?(chmod|stat|systemctl|firewall-cmd|ufw|nmcli|sed|sysctl|tee|printf|sshd|setenforce|getenforce|ip|ss|cat|grep|echo|kill)\b/i;
  const add = (f, area) => {
    const command = typeof f.fix === 'string' && CMD_START.test(f.fix.trim()) ? f.fix.trim() : null;
    const key = `${f.id}|${command ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    steps.push({
      id: f.id,
      area,
      title: f.title,
      why: f.detail ?? null,
      commands: command ? [command] : [],
      advice: command ? null : (f.fix ?? null),
      verify: verifyFor(f),
      needsRoot: !!command && /^\s*sudo\b/.test(command),
    });
  };
  for (const group of AREAS) for (const f of findings) if (group.match(f)) add(f, group.area);
  for (const f of findings) if (!steps.some((s) => s.id === f.id)) add(f, 'other');

  // Kernel settings set with sysctl -w are gone after a reboot: one step keeps them.
  const kernel = steps.filter((s) => s.area === 'kernel' && s.commands.length);
  let persist = null;
  if (kernel.length) {
    const lines = kernel.map((s) => String(s.commands[0]).replace(/^\s*sudo\s+sysctl\s+-w\s+/, '')).filter((l) => l.includes('='));
    if (lines.length) {
      persist = {
        id: 'kernel-persist',
        area: 'kernel',
        title: 'Keep the kernel network settings after a reboot',
        why: `${lines.length} setting${lines.length === 1 ? '' : 's'} set now would return to the old value on restart`,
        commands: [`printf '%s\\n' ${lines.map((l) => `'${l}'`).join(' ')} | sudo tee /etc/sysctl.d/99-jarvis-hardening.conf`],
        verify: 'cat /etc/sysctl.d/99-jarvis-hardening.conf',
        needsRoot: true,
      };
    }
  }
  const ordered = [...steps.filter((s) => s.area === 'firewall'), ...(persist ? [persist] : []), ...steps];
  const unique = ordered.filter((s, i, a) => a.findIndex((x) => x.id === s.id && x.commands.join() === s.commands.join()) === i);
  return {
    steps: unique,
    rootSteps: unique.filter((s) => s.needsRoot).length,
    userSteps: unique.filter((s) => !s.needsRoot).length,
    checkedAt: report.checkedAt ?? Date.now(),
    note: 'Read-only plan: nothing was changed. Commands that need root are run by the person, never silently.',
  };
}

/** The plan as short lines for the model and the panel. */
export function planText(plan = {}) {
  const steps = plan.steps || [];
  if (!steps.length) return 'Nothing to harden: the audit found no open item.';
  const lines = [`Hardening plan (${steps.length} step${steps.length === 1 ? '' : 's'}, read-only; nothing changed yet):`];
  steps.forEach((s, i) => {
    const root = s.needsRoot ? ' (needs root)' : '';
    lines.push(`${i + 1}. [${s.area}] ${s.title}${root}`);
    for (const c of s.commands || []) lines.push(`   ${c}`);
    if (s.advice) lines.push(`   ${s.advice}`);
    if (s.verify) lines.push(`   verify: ${s.verify}`);
  });
  return lines.join('\n');
}

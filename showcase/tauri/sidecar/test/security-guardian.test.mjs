import assert from 'node:assert/strict';
import {
  auditSystemSecurity,
  auditNetworkSecurity,
  auditWifiSecurity,
  hardenLocalDataDir,
  scanTextForSecrets,
  checkUrlSafety,
  createSecurityGuardian,
} from '../security/guardian.mjs';

// hardened mock (Fedora/KDE style: firewalld running, SELinux Enforcing, kernel net hardened)
const execOk = async (cmd, args = []) => {
  if (cmd === 'ss' && args.includes('established')) {
    return { stdout: 'Netid Recv-Q Send-Q Local Address:Port Peer Address:Port\ntcp 0 0 192.168.1.5:51234 142.250.72.14:443\n' };
  }
  if (cmd === 'ss') return { stdout: 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port\ntcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\n' };
  if (cmd === 'firewall-cmd' && args.includes('--state')) return { stdout: 'running\n' };
  if (cmd === 'firewall-cmd' && args.includes('--get-default-zone')) return { stdout: 'FedoraWorkstation\n' };
  if (cmd === 'firewall-cmd' && args.includes('--list-ports')) return { stdout: '\n' };
  if (cmd === 'getenforce') return { stdout: 'Enforcing\n' };
  if (cmd === 'resolvectl') return { stdout: 'DNSOverTLS setting: opportunistic\n' };
  if (cmd === 'nmcli') return { stdout: 'yes:TestNet:AA:BB:CC:DD:EE:FF:WPA2:80\n' };
  if (cmd === 'ip' && args.includes('default')) return { stdout: 'default via 192.168.1.1 dev wlan0 proto dhcp metric 600\n' };
  throw new Error('unknown');
};
const fsMock = {
  stat: async () => ({ mode: 0o700, isDirectory: () => true, isFile: () => false }),
  readdir: async () => [],
  readFile: async (p) => {
    if (p.endsWith('tcp_syncookies')) return '1\n';
    if (p.endsWith('rp_filter')) return '1\n';
    if (p.endsWith('accept_redirects')) return '0\n';
    if (p === '/etc/resolv.conf') return 'nameserver 127.0.0.53\n';
    throw new Error('enoent');
  },
};
const r1 = await auditSystemSecurity({ execFileImpl: execOk, fsImpl: fsMock, home: '/tmp/x' });
assert.ok(r1.score >= 80, `expected >= 80, got ${r1.score}`);
assert.equal(r1.status, 'secure');
assert.equal(r1.selinux, 'enforcing');
assert.equal(r1.firewall.active, true);
assert.equal(r1.dns.stubResolver, true);
assert.equal(r1.dns.dotEnabled, true);

// network-focused audit on hardened system
const netOk = await auditNetworkSecurity({ execFileImpl: execOk, fsImpl: fsMock });
assert.equal(netOk.status, 'secure');
assert.equal(netOk.firewall.zone, 'FedoraWorkstation');

// risky mock: exposed Redis + suspicious outbound port 4444 + firewall off + SELinux disabled + weak sysctl
const execRisky = async (cmd, args = []) => {
  if (cmd === 'ss' && args.includes('established')) {
    return { stdout: 'Netid Recv-Q Send-Q Local Address:Port Peer Address:Port\ntcp 0 0 192.168.1.5:49999 45.33.32.156:4444\n' };
  }
  if (cmd === 'ss') return { stdout: 'tcp LISTEN 0 128 0.0.0.0:6379 0.0.0.0:* users:(("redis-server",pid=123,fd=6))\n' };
  if (cmd === 'firewall-cmd') throw new Error('no fw');
  if (cmd === 'ufw') throw new Error('no ufw');
  if (cmd === 'getenforce') return { stdout: 'Disabled\n' };
  throw new Error('unknown');
};
const fsRisky = {
  stat: async () => ({ mode: 0o644, isDirectory: () => true, isFile: () => true }),
  readdir: async () => ['evil.desktop'],
  readFile: async (p) => {
    if (p.endsWith('tcp_syncookies')) return '0\n';
    if (p.endsWith('rp_filter')) return '0\n';
    if (p.endsWith('accept_redirects')) return '1\n';
    throw new Error('enoent');
  },
};
const r2 = await auditSystemSecurity({ execFileImpl: execRisky, fsImpl: fsRisky, home: '/tmp/x' });
assert.ok(r2.score < 50, `expected < 50, got ${r2.score}`);
assert.equal(r2.status, 'risk');
assert.ok(r2.findings.some((f) => f.id === 'port-risky-6379'));
assert.ok(r2.findings.some((f) => f.id === 'outbound-suspicious-4444'));
assert.ok(r2.findings.some((f) => f.id === 'selinux-disabled'));
assert.ok(r2.findings.some((f) => f.id === 'net-syncookies'));

// hardenLocalDataDir tightens loose perms on ~/.gg
const chmodCalls = [];
const fsChmod = {
  stat: async (p) => ({
    mode: p.endsWith('.json') ? 0o100644 : 0o040755,
    isDirectory: () => !p.endsWith('.json') && !p.endsWith('.db'),
    isFile: () => p.endsWith('.json') || p.endsWith('.db'),
  }),
  chmod: async (p, m) => chmodCalls.push([p, m]),
};
const hr = await hardenLocalDataDir('/tmp/x', { fsImpl: fsChmod });
if (process.platform === 'win32') {
  // Unix permission bits do not exist there: the function does nothing, on purpose.
  assert.deepEqual(hr.hardened, []);
} else {
  assert.ok(hr.hardened.length >= 2);
  assert.ok(chmodCalls.some(([p, m]) => p === '/tmp/x/.gg' && m === 0o700));
  assert.ok(chmodCalls.some(([p, m]) => p === '/tmp/x/.gg/auth.json' && m === 0o600));
}

// scanTextForSecrets
const text = 'key=AKIAIOSFODNN7EXAMPLE token=ghp_' + 'a'.repeat(36) + ' url=https://x?key=SECRET';
const sf = scanTextForSecrets(text, 't');
assert.ok(sf.length >= 2);
const raw = JSON.stringify(sf);
assert.ok(!raw.includes('AKIAIOSFODNN7EXAMPLE'));
assert.ok(!raw.includes('SECRET'));

// checkUrlSafety
assert.equal(checkUrlSafety('https://example.com').level, 'safe');
assert.notEqual(checkUrlSafety('javascript:alert(1)').level, 'safe');
assert.notEqual(checkUrlSafety('http://1.2.3.4/x').level, 'safe');
assert.equal(checkUrlSafety('https://xn--pple-43d.com').level, 'block');
assert.ok(checkUrlSafety('https://xn--pple-43d.com').findings.includes('punycode'));
assert.notEqual(checkUrlSafety('https://user:pass@example.com@evil.com').level, 'safe');

// guardian baseline diff actually triggers alerts on regression
const alerts = [];
const g = createSecurityGuardian({ onAlert: (a) => alerts.push(a), execFileImpl: execOk, fsImpl: fsMock, home: '/tmp/x', pollMs: 100000 });
await g.runAudit();
assert.equal(alerts.length, 0);
await g.runAudit({ execFileImpl: execRisky, fsImpl: fsRisky });
assert.ok(alerts.some((a) => a.type === 'new-listener'));
assert.ok(alerts.some((a) => a.type === 'new-finding'));
// The risky mock cannot answer firewall-cmd at all, which reads as "unknown", not "off": no false alarm.
assert.equal(alerts.some((a) => a.type === 'firewall-disabled'), false);
g.stop();
// A busy socket is the same socket: the queue counters move, the listener does not. Raw-line comparison reported
// the browser's mDNS socket as a new listener every poll.
{
  const header = 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port\n';
  const base = header + 'tcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\nudp UNCONN 0      0      224.0.0.251:5353   0.0.0.0:*    users:(("brave",pid=9870,fd=265))\n';
  const busy = header + 'tcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\nudp UNCONN 0      3      224.0.0.251:5353   0.0.0.0:*    users:(("brave",pid=9870,fd=265))\n';
  const withSs = (out) => async (cmd, args = []) => (cmd === 'ss' ? { stdout: out } : execOk(cmd, args));
  const quiet = [];
  const g2 = createSecurityGuardian({ onAlert: (a) => quiet.push(a), execFileImpl: withSs(base), fsImpl: fsMock, home: '/tmp/x', pollMs: 100000 });
  await g2.runAudit();
  await g2.runAudit({ execFileImpl: withSs(busy) });
  assert.equal(quiet.filter((a) => a.type === 'new-listener').length, 0, 'a busy socket is not a new listener');
  g2.stop();
}

// A firewall state the audit could not read is not a disabled firewall (firewalld was running when the log said
// "Firewall became inactive"), and an ephemeral port is not a finding.
{
  const execNoFw = async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
  const fwAlerts = [];
  const g3 = createSecurityGuardian({ onAlert: (a) => fwAlerts.push(a), execFileImpl: execOk, fsImpl: fsMock, home: '/tmp/x', pollMs: 100000 });
  await g3.runAudit();
  const unreadable = await g3.runAudit({ execFileImpl: execNoFw, fsImpl: fsMock });
  assert.ok(unreadable.findings.some((f) => f.id === 'firewall-unknown'));
  assert.equal(fwAlerts.some((a) => a.type === 'firewall-disabled'), false, 'an unreadable state is not a dead firewall');
  assert.equal(fwAlerts.some((a) => a.type === 'new-finding' && a.detail.includes('firewall-unknown')), false);
  g3.stop();

  const execEphemeral = async (cmd, args = []) => {
    if (cmd === 'ss' && args.includes('established')) return { stdout: 'Netid Recv-Q Send-Q Local Address:Port Peer Address:Port\ntcp 0 0 192.168.1.5:51234 142.250.72.14:443\n' };
    if (cmd === 'ss') return { stdout: 'tcp LISTEN 0 128 0.0.0.0:51603 0.0.0.0:* users:(("brave",pid=1,fd=9))\ntcp LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*\n' };
    return execOk(cmd, args);
  };
  const eph = await auditNetworkSecurity({ execFileImpl: execEphemeral, fsImpl: fsMock });
  assert.equal(eph.findings.some((f) => f.id === 'port-51603'), false, 'an ephemeral listener is not a finding');
  assert.ok(eph.findings.some((f) => f.id === 'port-8080'), 'a fixed port stays a finding');
}

// One listener per port, not per socket (IPv4 + IPv6 + two processes), and desktop discovery / KDE Connect
// sockets are not exposure.
{
  const execDupes = async (cmd, args = []) => {
    if (cmd === 'ss' && args.includes('established')) return { stdout: 'Netid Recv-Q Send-Q Local Address:Port Peer Address:Port\n' };
    if (cmd === 'ss') {
      return { stdout: [
        'tcp LISTEN 0 4096 0.0.0.0:5355 0.0.0.0:*',
        'tcp LISTEN 0 4096 [::]:5355 [::]:*',
        'udp UNCONN 0 0 *:1716 *:* users:(("kdeconnectd",pid=1867,fd=15))',
        'tcp LISTEN 0 128 0.0.0.0:9000 0.0.0.0:*',
        'tcp LISTEN 0 128 [::]:9000 [::]:*',
      ].join('\n') };
    }
    return execOk(cmd, args);
  };
  const dup = await auditNetworkSecurity({ execFileImpl: execDupes, fsImpl: fsMock });
  assert.equal(dup.findings.filter((f) => f.id === 'port-9000').length, 1, 'one finding per port, not per socket');
  assert.equal(dup.findings.some((f) => f.id === 'port-5355' || f.id === 'port-1716'), false, 'desktop discovery and KDE Connect are not findings');
}

// auditWifiSecurity detects open networks, evil twins, WEP, WPA1 and weak signal
const execWifi = async (cmd) => ({ stdout: 'yes:HomeNet:AA:BB:CC:DD:EE:FF:WPA2:15\nno:HomeNet:11:22:33:44:55:66:Open:80\n' });
const wr = await auditWifiSecurity({ execFileImpl: execWifi });
assert.ok(wr.findings.some((f) => f.id === 'wifi-open-network' || f.id.startsWith('wifi-open-nearby-')));
assert.ok(wr.findings.some((f) => f.id.startsWith('wifi-evil-twin-')));
assert.ok(wr.findings.some((f) => f.id === 'wifi-weak-signal'));
assert.equal(typeof wr.wifi.ssid, 'string');

// ---------- new-listener noise fix (Dec 15) ----------
{
  const { isNoisyListener, listenerKey } = await import('../security/guardian.mjs');

  // Exact Dec 15 diagnostic lines that must trigger ZERO new-listener alerts
  // 1. brave mDNS 224.0.0.251:5353
  // 2. brave UDP 0.0.0.0:54599 (ephemeral)
  // 3. opencode-cli 127.0.0.1:49374 (ephemeral, localhost only)
  const header = 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port\n';
  const dec15Lines = header + [
    'udp UNCONN 0      0      224.0.0.251:5353   0.0.0.0:*    users:(("brave",pid=3888,fd=213))',
    'udp UNCONN 0      0      0.0.0.0:54599      0.0.0.0:*    users:(("brave",pid=3888,fd=281))',
    'tcp LISTEN 0      128    127.0.0.1:49374    0.0.0.0:*    users:(("opencode-cli",pid=1234,fd=5))',
  ].join('\n');

  const withSsDec15 = (out) => async (cmd, args = []) => (cmd === 'ss' ? { stdout: out } : execOk(cmd, args));

  const dec15Alerts = [];
  const gDec15 = createSecurityGuardian({ onAlert: (a) => dec15Alerts.push(a), execFileImpl: withSsDec15(dec15Lines), fsImpl: fsMock, home: '/tmp/x', pollMs: 100000 });
  await gDec15.runAudit();
  await gDec15.runAudit(); // Second poll should not alert either
  const newListenerAlerts = dec15Alerts.filter((a) => a.type === 'new-listener');
  assert.equal(newListenerAlerts.length, 0, `Dec 15 lines must trigger ZERO new-listener alerts, got: ${JSON.stringify(newListenerAlerts.map(a => a.detail))}`);
  gDec15.stop();

  // listenerKey matches across fd=281 vs fd=213 (volatile fd stripped)
  const line1 = 'udp UNCONN 0 0 0.0.0.0:54599 0.0.0.0:* users:(("brave",pid=3888,fd=281))';
  const line2 = 'udp UNCONN 0 0 0.0.0.0:54599 0.0.0.0:* users:(("brave",pid=3888,fd=213))';
  assert.equal(listenerKey(line1), listenerKey(line2), 'listenerKey must strip ,fd=N');
  // Also test that it strips Recv-Q/Send-Q
  const lineWithQueue = 'udp UNCONN 0 5 0.0.0.0:54599 0.0.0.0:* users:(("brave",pid=3888,fd=281))';
  assert.equal(listenerKey(line1), listenerKey(lineWithQueue), 'listenerKey must strip Recv-Q/Send-Q');
}

{
  // A genuine unexpected listener (0.0.0.0:4444 or 0.0.0.0:8888) alerts ONCE on poll 2
  // and does NOT repeat on polls 3/4 even after alertCooldownMs
  const header = 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port\n';
  const baselineLines = header + 'tcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\n';
  const newListenerLines = header + 'tcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\ntcp LISTEN 0 128 0.0.0.0:4444 0.0.0.0:* users:(("unknown",pid=999,fd=1))\n';

  const withSsBaseline = (out) => async (cmd, args = []) => (cmd === 'ss' ? { stdout: out } : execOk(cmd, args));
  const withSsNew = (out) => async (cmd, args = []) => (cmd === 'ss' ? { stdout: out } : execOk(cmd, args));

  const genuineAlerts = [];
  const gGenuine = createSecurityGuardian({ onAlert: (a) => genuineAlerts.push(a), execFileImpl: withSsBaseline(baselineLines), fsImpl: fsMock, home: '/tmp/x', pollMs: 100000, alertCooldownMs: 100 });
  await gGenuine.runAudit(); // Poll 1: baseline
  await gGenuine.runAudit({ execFileImpl: withSsNew(newListenerLines) }); // Poll 2: new listener appears
  await gGenuine.runAudit({ execFileImpl: withSsNew(newListenerLines) }); // Poll 3: same listener
  await gGenuine.runAudit({ execFileImpl: withSsNew(newListenerLines) }); // Poll 4: same listener

  const newListenerAlerts = genuineAlerts.filter((a) => a.type === 'new-listener');
  assert.equal(newListenerAlerts.length, 1, `genuine unexpected listener must alert ONCE, got ${newListenerAlerts.length} alerts`);
  assert.ok(newListenerAlerts[0].detail.some((d) => d.includes('4444')), 'alert detail must include the port 4444');
  gGenuine.stop();
}

// ---------- hardening: sshd, the rest of the kernel settings, the gateway, and the plan ----------
{
  const { parseSshdConfig, parseSshdRules, sshFixCommand, checkSshHardening, buildHardeningPlan, planText } = await import('../security/hardening.mjs');

  // sshd keeps the first value it obtains; comments never count.
  const values = parseSshdConfig([
    { name: 'drop.conf', text: 'PermitRootLogin no\n# PermitRootLogin yes\n' },
    { name: 'main', text: 'PermitRootLogin yes\nPasswordAuthentication yes\nPermitEmptyPasswords yes\n' },
  ]);
  assert.equal(values.permitrootlogin, 'no', 'the first value wins');
  assert.equal(values.passwordauthentication, 'yes');
  const rules = parseSshdRules([
    { name: '/etc/ssh/sshd_config.d/50-redhat.conf', text: 'PasswordAuthentication yes\n' },
    { name: '/etc/ssh/sshd_config', text: '#PermitRootLogin yes\nPasswordAuthentication no\n' },
  ]);
  assert.equal(rules.sources.passwordauthentication, '/etc/ssh/sshd_config.d/50-redhat.conf', 'the winning value names its file');
  assert.equal(rules.sources.permitrootlogin, undefined, 'a commented line sets nothing');

  // A config on a machine that runs no sshd changes nothing: not a finding.
  assert.deepEqual(checkSshHardening(values, ['tcp LISTEN 0 128 127.0.0.1:631 0.0.0.0:* users:(("cupsd",pid=9,fd=3))']), []);
  const sshFindings = checkSshHardening(
    { permitrootlogin: 'yes', permitemptypasswords: 'yes', passwordauthentication: 'yes' },
    ['tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=7,fd=3))'],
  );
  assert.ok(sshFindings.some((f) => f.id === 'ssh-root-login'), 'root login over ssh is a finding');
  assert.ok(sshFindings.some((f) => f.id === 'ssh-empty-passwords'), 'an empty ssh password is a critical finding');
  assert.equal(sshFindings.find((f) => f.id === 'ssh-empty-passwords').severity, 'critical');

  // The rest of the kernel network settings (spoofing, Smurf amplification, unseen martians).
  const execSshd = async (cmd, args = []) => {
    if (cmd === 'ss' && args.includes('established')) return { stdout: 'Netid Recv-Q Send-Q Local Address:Port Peer Address:Port\n' };
    if (cmd === 'ss') return { stdout: 'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=7,fd=3))\n' };
    if (cmd === 'ip' && args.includes('default')) return { stdout: 'default via 192.168.1.1 dev wlan0 proto dhcp metric 600\n' };
    return execOk(cmd, args);
  };
  const fsSshd = {
    ...fsMock,
    readdir: async (p) => (p === '/etc/ssh/sshd_config.d' ? ['50-redhat.conf'] : []),
    readFile: async (p) => {
      if (p === '/etc/ssh/sshd_config.d/50-redhat.conf') return 'PasswordAuthentication yes\n';
      if (p === '/etc/ssh/sshd_config') return 'PermitRootLogin yes\n';
      if (p.endsWith('accept_source_route')) return '1\n';
      if (p.endsWith('icmp_echo_ignore_broadcasts')) return '0\n';
      if (p.endsWith('log_martians')) return '0\n';
      return fsMock.readFile(p);
    },
  };
  const rSsh = await auditSystemSecurity({ execFileImpl: execSshd, fsImpl: fsSshd, home: '/tmp/x' });
  assert.ok(rSsh.findings.some((f) => f.id === 'ssh-root-login'), 'the audit reads sshd through its drop-ins');
  assert.ok(rSsh.findings.some((f) => f.id === 'ssh-password-auth'));

  // The fix edits the file that set the value. A drop-in sets PasswordAuthentication, so a sed on sshd_config
  // would change nothing; PermitRootLogin comes from the main file, so that fix stays there.
  const sshPlan = buildHardeningPlan(rSsh);
  const pwStep = sshPlan.steps.find((s) => s.id === 'ssh-password-auth');
  assert.ok(pwStep.commands[0].includes('/etc/ssh/sshd_config.d/50-redhat.conf'), `the password fix targets the drop-in, got: ${pwStep.commands[0]}`);
  assert.equal(pwStep.commands[0].split('/etc/ssh/sshd_config').length, 2, 'the main sshd_config stays out: the path appears only inside the drop-in path');
  const rootStep = sshPlan.steps.find((s) => s.id === 'ssh-root-login');
  assert.ok(rootStep.commands[0].endsWith("'/etc/ssh/sshd_config'"), `the root fix targets the main file, got: ${rootStep.commands[0]}`);
  assert.ok(rootStep.commands[0].includes('PermitRootLogin prohibit-password'), 'the root fix sets the safe value');
  assert.ok(pwStep.commands[0].includes('PasswordAuthentication no'), 'the password fix sets the safe value');
  // No source known (a value that no file sets): the main file is the right place to add it.
  assert.equal(sshFixCommand('ssh-password-auth'), "sudo sed -i -E 's/^[[:space:]]*PasswordAuthentication[[:space:]=].*/PasswordAuthentication no/I' '/etc/ssh/sshd_config'");
  // A file name is quoted: a space or a quote in the name cannot change the command.
  assert.ok(sshFixCommand('ssh-password-auth', { passwordauthentication: "/etc/ssh/sshd_config.d/50 a'b.conf" }).endsWith(`'/etc/ssh/sshd_config.d/50 a'\\''b.conf'`));
  assert.equal(sshFixCommand('firewall-inactive'), null, 'only sshd findings get an sshd fix');
  // The fix edits the live line only, so a comment above it keeps its text.
  assert.ok(!sshFixCommand('ssh-password-auth', {}).includes('#*'), 'the sed does not match comments');
  assert.ok(rSsh.findings.some((f) => f.id === 'net-accept-source-route'));
  assert.ok(rSsh.findings.some((f) => f.id === 'net-icmp-broadcast'));
  assert.ok(rSsh.findings.some((f) => f.id === 'net-log-martians'));
  assert.deepEqual(rSsh.gateway, { ip: '192.168.1.1', dev: 'wlan0' }, 'the audit knows the router it talks through');

  // The router changed: the guardian says so once (a rogue AP or a wrong DHCP answer looks like this).
  {
    const gwAlerts = [];
    const gwOther = async (cmd, args = []) => (cmd === 'ip' ? { stdout: 'default via 192.168.1.9 dev wlan0\n' } : execSshd(cmd, args));
    const g4 = createSecurityGuardian({ onAlert: (a) => gwAlerts.push(a), execFileImpl: execSshd, fsImpl: fsSshd, home: '/tmp/x', pollMs: 100000 });
    await g4.runAudit();
    assert.equal(gwAlerts.some((a) => a.type === 'gateway-changed'), false, 'the first audit sets the baseline');
    await g4.runAudit({ execFileImpl: gwOther });
    assert.ok(gwAlerts.some((a) => a.type === 'gateway-changed'), 'a new default gateway is an alert');
    g4.stop();
  }

  // The plan: firewall first, the kernel settings kept after a reboot, nothing run, root marked.
  const plan = buildHardeningPlan({
    checkedAt: 1,
    findings: [
      { id: 'firewall-inactive', category: 'network', severity: 'high', title: 'firewalld is not running', fix: 'sudo systemctl enable --now firewalld' },
      { id: 'firewall-unknown', category: 'network', unverified: true, severity: 'medium', title: 'Could not read the firewall state', fix: 'Check firewalld' },
      { id: 'port-risky-6379', category: 'network', severity: 'high', title: 'High-risk service exposed on all interfaces: 6379', fix: 'Bind redis-server to 127.0.0.1 or block via firewalld' },
      { id: 'net-syncookies', category: 'network', severity: 'medium', title: 'TCP SYN cookies disabled', fix: 'sudo sysctl -w net.ipv4.tcp_syncookies=1' },
      { id: 'net-log-martians', category: 'network', severity: 'low', title: 'Martians not logged', fix: 'sudo sysctl -w net.ipv4.conf.all.log_martians=1' },
      { id: 'perm-/tmp/x/.ssh', category: 'permissions', severity: 'medium', title: 'Sensitive dir world accessible', fix: 'chmod 700 /tmp/x/.ssh' },
      { id: 'wifi-open-network', category: 'wifi', severity: 'critical', title: 'Open WiFi', fix: 'Disconnect and connect only to WPA2/WPA3 networks' },
    ],
  });
  assert.equal(plan.steps[0].area, 'firewall', 'the firewall comes first');
  assert.equal(plan.steps.some((s) => s.id === 'firewall-unknown'), false, 'an unreadable state is not a step');
  assert.equal(plan.steps.find((s) => s.id === 'wifi-open-network').commands.length, 0, 'advice carries no command');
  assert.equal(plan.steps.find((s) => s.id === 'wifi-open-network').advice, 'Disconnect and connect only to WPA2/WPA3 networks');
  assert.ok(plan.steps.find((s) => s.id === 'perm-/tmp/x/.ssh').verify.startsWith('stat -c'), 'permissions steps say how to check');
  assert.equal(plan.steps.find((s) => s.id === 'perm-/tmp/x/.ssh').needsRoot, false, 'chmod on your own folder needs no root');
  assert.ok(plan.steps.some((s) => s.id === 'kernel-persist'), 'kernel settings are kept after a reboot');
  assert.ok(plan.steps.filter((s) => s.id === 'kernel-persist')[0].commands[0].includes('/etc/sysctl.d/99-jarvis-hardening.conf'));
  assert.ok(plan.steps.every((s) => !s.commands.some((c) => /\brm\s+-rf\b|\bmkfs\b|\bdd\b/.test(c))), 'no destructive command');
  assert.ok(plan.steps.some((s) => s.needsRoot), 'root steps are marked');
  assert.ok(plan.steps.every((s) => typeof s.title === 'string' && s.title.length > 0), 'every step says what it fixes');
  const text = planText(plan);
  assert.ok(text.includes('read-only') && text.includes('nothing changed'), 'the plan says it changes nothing');
  assert.ok(text.includes('sudo sysctl -w net.ipv4.tcp_syncookies=1'), 'each step carries its exact command');
  assert.ok(planText({ steps: [] }).includes('Nothing to harden'));
}

console.log('security-guardian tests: passed');

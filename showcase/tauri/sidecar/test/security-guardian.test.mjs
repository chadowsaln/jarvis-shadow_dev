import assert from 'node:assert/strict';
import {
  auditSystemSecurity,
  auditNetworkSecurity,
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
assert.ok(alerts.some((a) => a.type === 'firewall-disabled'));
g.stop();
console.log('security-guardian tests: passed');

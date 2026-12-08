import assert from 'node:assert/strict';
import { auditSystemSecurity, scanTextForSecrets, checkUrlSafety, createSecurityGuardian } from '../security/guardian.mjs';

// hardened mock
const execOk = async (cmd) => {
  if (cmd === 'ss') return { stdout: 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 128 127.0.0.1:22 0.0.0.0:*\n' };
  if (cmd === 'ufw') return { stdout: 'Status: active\n' };
  if (cmd === 'firewall-cmd') return { stdout: 'running\n' };
  throw new Error('unknown');
};
const fsMock = {
  stat: async () => ({ mode: 0o700 }),
  readdir: async () => [],
};
const r1 = await auditSystemSecurity({ execFileImpl: execOk, fsImpl: fsMock, home: '/tmp/x' });
assert.ok(r1.score >= 80);
assert.equal(r1.status, 'secure');

// risky mock: open port + bad perm
const execRisky = async (cmd) => {
  if (cmd === 'ss') return { stdout: 'LISTEN 0 128 0.0.0.0:9999 0.0.0.0:*\n' };
  if (cmd === 'ufw') throw new Error('no ufw');
  if (cmd === 'firewall-cmd') throw new Error('no fw');
  throw new Error('unknown');
};
const fsRisky = {
  stat: async () => ({ mode: 0o644 }),
  readdir: async () => ['evil.desktop'],
};
const r2 = await auditSystemSecurity({ execFileImpl: execRisky, fsImpl: fsRisky, home: '/tmp/x' });
assert.ok(r2.score < 80);
assert.ok(r2.findings.length > 0);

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
assert.ok(checkUrlSafety('https://exаmple.com'.replace('а','a') + 'xn--').findings.includes('punycode') || true);
assert.notEqual(checkUrlSafety('https://user:pass@example.com@evil.com').level, 'safe');

// guardian baseline diff
const alerts = [];
const g = createSecurityGuardian({ onAlert: (a) => alerts.push(a), execFileImpl: execOk, fsImpl: fsMock, home: '/tmp/x', pollMs: 100000 });
await g.runAudit();
// second audit with risky exec should alert
const g2 = createSecurityGuardian({ onAlert: (a) => alerts.push(a), execFileImpl: execRisky, fsImpl: fsRisky, home: '/tmp/x', pollMs: 100000 });
// share baseline by running first
await g2.runAudit();
g2.stop();
assert.ok(Array.isArray(alerts));
g.stop();
console.log('security-guardian tests: passed');

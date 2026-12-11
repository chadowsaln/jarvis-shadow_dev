import assert from 'node:assert/strict';
import {
  snapshotWatchedFiles, findingsFromSnapshot,
  behaviourFindings, scoreFindings,
  parseAuthFailures, bruteForceFindings, AUTH_BURST_THRESHOLD,
  parseConnections, groupConnectionsByProcess, connectionFindings,
} from '../security/capabilities.mjs';
import { buildHardeningPlan } from '../security/hardening.mjs';
import { auditSystemSecurity } from '../security/guardian.mjs';

// ---- 1. Deep file-integrity snapshot (Wazuh-style) ----

const fsSnap = {
  stat: async (p) => {
    if (p.endsWith('.ssh')) return { mode: 0o755, isDirectory: () => true, isFile: () => false, size: 0, mtimeMs: 1 };
    if (p.endsWith('/.gg')) throw new Error('no');
    return { mode: 0o644, isDirectory: () => false, isFile: () => true, size: 10, mtimeMs: 2 };
  },
  readdir: async (dir) => {
    if (dir.endsWith('.ssh')) return [
      { name: 'id_ed25519', isDirectory: () => false, isFile: () => true },
      { name: 'known_hosts', isDirectory: () => false, isFile: () => true },
    ];
    if (dir.endsWith('autostart')) return [{ name: 'app.desktop', isDirectory: () => false, isFile: () => true }];
    return [];
  },
};
const fileStats = {
  '/home/x/.ssh/id_ed25519': { mode: 0o644, size: 100, mtimeMs: 3 },       // loose key
  '/home/x/.ssh/known_hosts': { mode: 0o600, size: 50, mtimeMs: 3 },       // fine
  '/home/x/.config/autostart/app.desktop': { mode: 0o644, size: 20, mtimeMs: 3 },
};
const fsSnap2 = {
  stat: async (p) => fileStats[p] || { isDirectory: () => true, isFile: () => false, size: 0, mtimeMs: 0, mode: 0o755 },
  readdir: fsSnap.readdir,
};
const snap = await snapshotWatchedFiles({ home: '/home/x', fsImpl: fsSnap2 });
assert.ok(snap.files.length >= 3, 'snapshot lists the watched files');
const snapFindings = findingsFromSnapshot(snap);
assert.ok(snapFindings.some((f) => f.id === 'fim-loose-key-/home/x/.ssh/id_ed25519'), 'loose key file is a high finding');
assert.ok(snapFindings.some((f) => f.id.startsWith('fim-autostart-present-')), 'autostart file is listed as low');
const setid = findingsFromSnapshot({ files: [{ path: '/home/x/.local/bin/tool', size: 1, mode: '4755', mtime: 1, setuid: true, setgid: false, worldWritable: false }] });
assert.ok(setid.some((f) => f.id === 'fim-setid-/home/x/.local/bin/tool'), 'setuid binary in a user folder is flagged');

// ---- 2. Runtime behaviour rules (Falco-style, procfs) ----

const fakeProcs = [
  { pid: 100, comm: 'bash', exe: '/usr/bin/bash', ppidComm: 'plasmashell', cmdline: 'bash' },
  { pid: 101, comm: 'evil', exe: '/tmp/evil', ppidComm: 'firefox', cmdline: '/tmp/evil' },
  { pid: 102, comm: 'xmrig', exe: '/usr/bin/xmrig', ppidComm: 'init', cmdline: 'xmrig -o stratum+tcp://pool.example:3333' },
  { pid: 103, comm: 'bash', exe: '/usr/bin/bash', ppidComm: 'konsole', cmdline: 'bash' }, // normal terminal
  { pid: 104, comm: 'app', exe: '/home/x/.cache/run', ppidComm: 'init', cmdline: 'run' },
  { pid: 105, comm: 'jarvis_v2', exe: '/tmp/.mount_jarvisAb12/usr/bin/jarvis_v2', ppidComm: 'init', cmdline: 'jarvis_v2' },
];
const rt = behaviourFindings(fakeProcs);
assert.ok(rt.some((f) => f.id === 'runtime-shell-from-gui-100' && f.severity === 'high'), 'shell from the desktop is high');
assert.ok(rt.some((f) => f.id === 'runtime-exec-tmp-101'), '/tmp execution is flagged');
assert.ok(rt.some((f) => f.id === 'runtime-miner-hint-102'), 'miner hint is flagged');
assert.ok(!rt.some((f) => f.id.includes('-103')), 'a normal terminal shell is not flagged');
assert.ok(rt.some((f) => f.id === 'runtime-exec-cache-104' && f.severity === 'medium'), 'cache execution is medium');
assert.ok(!rt.some((f) => f.id.includes('-105')), 'an AppImage mount under /tmp/.mount_* is not flagged');
assert.deepEqual(scoreFindings([]), { score: 100, status: 'secure' });

// ---- 3. Brute-force counter + ban recommendation (CrowdSec-style) ----

const journalLines = [
  'Dec 11 05:56:01 host sshd[9]: Failed password for root from 203.0.113.7 port 51234 ssh2',
  'Dec 11 05:56:02 host sshd[9]: Failed password for invalid user admin from 203.0.113.7 port 51235 ssh2',
  'Dec 11 05:56:03 host sshd[9]: authentication failure from 203.0.113.7',
  'Dec 11 05:56:04 host sshd[9]: Failed password for root from 198.51.100.2 port 22 ssh2',
  'random unrelated line',
];
const parsed = parseAuthFailures(journalLines);
assert.equal(parsed.length, 4, 'four failures parsed, noise ignored');
assert.ok(parsed.every((e) => ['203.0.113.7', '198.51.100.2'].includes(e.ip)), 'source IPs extracted');

const NOW = 1_700_000_000_000;
const burstEvents = [
  ...Array.from({ length: 7 }, () => ({ ip: '203.0.113.7', ts: NOW - 1000 })),
  ...Array.from({ length: 2 }, () => ({ ip: '198.51.100.2', ts: NOW - 500 })),
  ...Array.from({ length: 9 }, () => ({ ip: '192.0.2.5', ts: NOW - 20 * 60 * 1000 })), // outside the window
];
const bursts = bruteForceFindings(burstEvents, { now: NOW });
assert.equal(bursts.length, 1, 'only the over-threshold source in the window is flagged');
assert.equal(bursts[0].id, 'auth-burst-203.0.113.7');
assert.match(bursts[0].fix, /^sudo firewall-cmd --add-rich-rule=/, 'the fix is the exact ban command');
assert.match(bursts[0].fix, /203\.0\.113\.7/, 'the ban names the source');
assert.equal(bursts[0].verify, 'sudo firewall-cmd --list-rich-rules', 'the verify command is attached');
assert.ok(bursts[0].ban && bursts[0].ban.count === 7, 'the ban record carries the count');
assert.ok(bursts[0].severity === 'high', 'a burst is high severity');
// Below threshold stays silent, and the threshold constant is sane.
assert.equal(bruteForceFindings([{ ip: '1.2.3.4', ts: NOW }], { now: NOW }).length, 0);
assert.ok(AUTH_BURST_THRESHOLD >= 4 && AUTH_BURST_THRESHOLD <= 10);

// ---- 4. Per-application connection log (OpenSnitch-style, observe only) ----

const ssOut = [
  'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
  'tcp ESTAB 0 0 192.168.1.5:51234 142.250.72.14:443 users:(("firefox",pid=2000,fd=7))',
  'tcp ESTAB 0 0 192.168.1.5:51235 142.250.72.14:443 users:(("firefox",pid=2000,fd=8))',
  'tcp ESTAB 0 0 192.168.1.5:44444 45.33.32.156:4444 users:(("weird",pid=2001,fd=3))',
  'udp UNCONN 0 0 0.0.0.0:5353 0.0.0.0:* users:(("systemd-resolve",pid=900,fd=12))',
].join('\n');
const conns = parseConnections(ssOut);
assert.equal(conns.length, 4, 'all socket lines parsed');
const groups = groupConnectionsByProcess(conns);
assert.equal(groups[0].process, 'firefox', 'grouped by process, busiest first');
assert.equal(groups[0].count, 2);
const connFindings = connectionFindings(conns.filter((c) => c.state === 'ESTAB'));
assert.ok(connFindings.some((f) => f.id.startsWith('appconn-c2-') && f.severity === 'high'), 'C2 port connection is high');
assert.ok(!connFindings.some((f) => f.title.includes('firefox')), 'normal browser traffic is quiet');

// ---- 5. Audit integration: the four layers feed findings + score ----

const execMin = async (cmd, args = []) => {
  if (cmd === 'ss' && args.includes('established')) return { stdout: 'tcp 0 0 192.168.1.5:51234 142.250.72.14:443\n' };
  if (cmd === 'ss') return { stdout: 'tcp LISTEN 0 128 127.0.0.1:22 0.0.0.0:*\n' };
  if (cmd === 'firewall-cmd' && args.includes('--state')) return { stdout: 'running\n' };
  if (cmd === 'firewall-cmd' && args.includes('--get-default-zone')) return { stdout: 'FedoraWorkstation\n' };
  if (cmd === 'firewall-cmd' && args.includes('--list-ports')) return { stdout: '' };
  if (cmd === 'getenforce') return { stdout: 'Enforcing\n' };
  throw new Error('unknown');
};
const fsMin = {
  stat: async () => ({ mode: 0o700, isDirectory: () => true, isFile: () => false, size: 0, mtimeMs: 1 }),
  readdir: async () => [],
  readFile: async (p) => {
    if (p.endsWith('tcp_syncookies') || p.endsWith('rp_filter') || p.endsWith('log_martians')) return '1\n';
    if (p.endsWith('accept_redirects') || p.endsWith('accept_source_route')) return '0\n';
    if (p === '/etc/resolv.conf') return 'nameserver 127.0.0.53\n';
    throw new Error('enoent');
  },
};
const report = await auditSystemSecurity({ execFileImpl: execMin, fsImpl: fsMin, home: '/home/x' });
assert.ok('fim' in report && 'runtime' in report && 'bruteForce' in report && 'appConnections' in report, 'the four layers are attached to the audit report');
assert.ok(Array.isArray(report.findings), 'findings stay a flat list');

// ---- 6. Hardening plan: new areas, exact commands, verify lines ----

const plan = buildHardeningPlan({
  findings: [
    { id: 'auth-burst-203.0.113.7', category: 'auth', severity: 'high', title: 'Repeated failed logins from 203.0.113.7 (7 in 10 minutes)', detail: 'source 203.0.113.7, 7 failures', fix: 'sudo firewall-cmd --add-rich-rule=\'rule family="ipv4" source address="203.0.113.7" reject\'' },
    { id: 'fim-loose-key-/home/x/.ssh/id_ed25519', category: 'file-integrity', severity: 'high', title: 'Key file readable by others', detail: 'mode 0644', fix: 'chmod 600 /home/x/.ssh/id_ed25519' },
    { id: 'runtime-exec-tmp-555', category: 'runtime', severity: 'high', title: 'Program running from /tmp', detail: 'pid 555', fix: 'Inspect the file, then close it: kill 555' },
  ],
  checkedAt: 1,
});
const areas = new Set(plan.steps.map((s) => s.area));
assert.ok(areas.has('antibrute') && areas.has('file-integrity') && areas.has('runtime'), 'plan carries the new areas');
const ban = plan.steps.find((s) => s.id === 'auth-burst-203.0.113.7');
assert.ok(ban && ban.commands.length === 1 && ban.needsRoot === true, 'the ban is a root step with its command');
assert.equal(ban.verify, 'sudo firewall-cmd --list-rich-rules', 'the ban step proves itself');
const chmod = plan.steps.find((s) => s.id.startsWith('fim-loose-key-'));
assert.ok(chmod && chmod.commands[0] === 'chmod 600 /home/x/.ssh/id_ed25519' && !chmod.needsRoot, 'the chmod step is user-level with the exact command');
assert.match(chmod.verify, /^stat -c/, 'the chmod step has a stat verify');

console.log('security-capabilities.test.mjs OK');

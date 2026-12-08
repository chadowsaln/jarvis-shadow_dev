import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createGuardianClient, readGuardian, securityPaths } from '../security/daemon-client.mjs';

// The Guardian daemon speaks over a unix socket and ships for Linux only; Windows has no such socket path.
if (process.platform === 'win32') {
  console.log('security client tests: skipped (unix sockets only)');
  process.exit(0);
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'guardian-client-'));
const socketPath = path.join(dir, 'g.sock');

// A stand-in for the daemon: one line in, one envelope out, per connection.
const server = net.createServer((socket) => {
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    const nl = buffer.indexOf('\n');
    if (nl < 0) return;
    const req = JSON.parse(buffer.slice(0, nl));
    const replay = (result) => socket.end(`${JSON.stringify({ v: 1, id: req.id, ok: true, result })}\n`);
    const fail = (code, message) => socket.end(`${JSON.stringify({ v: 1, id: req.id, ok: false, error: { code, message } })}\n`);
    switch (req.method) {
      case 'status': return replay({
        kind: 'jarvis-securityd', version: '0.1.22', state: 'live', uid: 1000, uptimeMs: 5000, rssKb: 4096,
        policy: { mode: 'observe' }, counts: { events: 3, incidents_open: 1, approvals_pending: 0, actions: 0 },
        sensors: [{ id: 'socket', label: 'Sockets', state: 'live', last_event_ts: Date.now(), dropped: 0, detail: 'ss' }],
        actions: [{ id: 'scan_file', label: 'Scan a file', confirm: false, privileged: false }],
        plannedActions: [{ id: 'block_application', why: 'needs OpenSnitch' }],
        queue: { capacity: 1024, dropped: 2 },
      });
      case 'incidents': return replay({ incidents: [{
        id: 'inc-1', rule_id: 'fim.key', title: 'Key changed', summary: '/home/u/.ssh/id_ed25519', severity: 'high',
        confidence: 90, status: 'open', correlation_key: 'fim:/x', first_ts: 1, last_ts: 2, count: 1, evidence_ids: ['evt-1'],
      }] });
      case 'approvals': return replay({ approvals: [{
        id: 'apr-1', action_id: 'scan_file', target: { kind: 'file', path: '/tmp/x' }, impact: 'Reads it.',
        created_ts: 1, expires_ts: Date.now() + 60_000, status: 'pending', reason: '', confirm_required: false,
      }] });
      case 'audit': return replay({ audit: [{ id: 'a1', ts: 2, actor: 'user', action: 'policy.set', target: '', result: 'ok', detail: '' }], actions: [] });
      case 'events': return replay({ events: [{ event_id: 'evt-1', timestamp: 3, source: 'fim', event_type: 'file.modified', severity: 'high', evidence: {} }] });
      case 'network': return replay({ snapshot: { taken_at: 4, listeners: [], connections: [], processes: 100 } });
      case 'deny': return fail('bad_request', 'approval expired');
      default: return fail('bad_request', `unknown method ${req.method}`);
    }
  });
});
await new Promise((resolve) => server.listen(socketPath, resolve));

const client = createGuardianClient({ socketPath });
const status = await client.status();
assert.equal(status.version, '0.1.22');
assert.equal(status.policy.mode, 'observe');

await assert.rejects(() => client.deny('apr-1'), (e) => e.code === 'bad_request' && /expired/.test(e.message));

const snapshot = await readGuardian(client);
assert.equal(snapshot.ok, true);
assert.equal(snapshot.status.counts.events, 3);
assert.equal(snapshot.incidents[0].rule_id, 'fim.key');
assert.equal(snapshot.approvals[0].confirm_required, false);
assert.equal(snapshot.network.processes, 100);

// The paths mirror the Rust daemon's defaults.
const withRuntime = securityPaths({ env: { XDG_RUNTIME_DIR: '/run/user/1000' }, home: '/home/u' });
assert.equal(withRuntime.socket, '/run/user/1000/ai.jarvis.v2/security/guardian.sock');
assert.equal(withRuntime.dataDir, '/home/u/.local/share/ai.jarvis.v2/security');
assert.equal(securityPaths({ env: { ROAMIES_SECURITY_SOCKET: '/tmp/s.sock' }, home: '/home/u' }).socket, '/tmp/s.sock');

// A daemon that is not there is a state, not a crash.
const missing = createGuardianClient({ socketPath: path.join(dir, 'absent.sock'), timeoutMs: 500 });
const offline = await readGuardian(missing);
assert.equal(offline.ok, false);
assert.equal(offline.code, 'offline');
assert.match(offline.message, /not running/);

// A reply that is not an envelope is refused as a protocol error.
const junkPath = path.join(dir, 'junk.sock');
const junk = net.createServer((s) => s.end('not json\n'));
await new Promise((resolve) => junk.listen(junkPath, resolve));
const junkClient = createGuardianClient({ socketPath: junkPath, timeoutMs: 1000 });
await assert.rejects(() => junkClient.status(), (e) => e.code === 'protocol');
junk.close();

// No daemon at all: readGuardian still answers with a reason.
assert.equal((await readGuardian(null)).ok, false);

server.close();
await fs.rm(dir, { recursive: true, force: true });
console.log('security-client tests: passed');

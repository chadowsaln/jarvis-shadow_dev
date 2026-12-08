// End-to-end acceptance for the Security Guardian: real daemon over its real socket, real broker, no mocks of the
// approval logic. It is opt-in (npm run test:security-e2e) because it needs the built binaries and starts processes,
// and because a few checks depend on what the machine offers (ss, journalctl, nft).
//
// The privileged half is exercised the way systemd's socket unit hands it the connection: one accepted connection,
// one broker process, the envelope on its stdin, the answer on its stdout. That is why these checks pass without
// root — a root broker refuses at the last step (`needs_privilege`) instead of silently doing nothing, and that is
// exactly the behaviour the panel relies on.
//
//   node test/security-e2e.mjs [path-to-security-daemon-binaries]
//   ROAMIES_SECURITYD_BIN=/path/to/dir node test/security-e2e.mjs

import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [
  process.argv[2],
  process.env.ROAMIES_SECURITYD_BIN,
  resolve(HERE, '../../src-tauri/security-daemon/target/debug'),
  resolve(HERE, '../../src-tauri/security-daemon/target/release'),
].filter(Boolean);
const BIN = CANDIDATES.find((dir) => existsSync(join(dir, 'jarvis-securityd')) && existsSync(join(dir, 'jarvis-sec-broker')));
if (!BIN) {
  console.error('security-e2e: build the daemon first:\n  cargo build --manifest-path src-tauri/security-daemon/Cargo.toml');
  console.error(`looked in: ${CANDIDATES.join(', ')}`);
  process.exit(1);
}

const WORK = `/tmp/jarvis-sec-e2e-${process.pid}`;
const DATA = join(WORK, 'data');
const SOCK = join(WORK, 'guardian.sock');
const BROKER_SOCK = join(WORK, 'broker.sock');
mkdirSync(DATA, { recursive: true });

let failures = 0;
const ok = (name, extra = '') => console.log(`  ok   ${name}${extra ? ` — ${extra}` : ''}`);
const bad = (name, why) => { failures += 1; console.log(`  FAIL ${name}${why ? ` — ${why}` : ''}`); };
const check = (name, cond, extra = '') => (cond ? ok(name, extra) : bad(name, extra));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = {
  ...process.env,
  ROAMIES_SECURITY_DIR: DATA,
  ROAMIES_SECURITY_SOCKET: SOCK,
  ROAMIES_SECURITY_INTERVAL_MS: '400',
  // The daemon prefers the installed root socket when it exists; point it at this run's stand-in instead.
  ROAMIES_SEC_BROKER_SOCKET: BROKER_SOCK,
};

const daemons = [];
const stopAll = () => daemons.forEach((d) => { try { d.kill('SIGTERM'); } catch { /* already gone */ } });
function startDaemon() {
  const p = spawn(join(BIN, 'jarvis-securityd'), ['run'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr.on('data', (b) => {
    const line = String(b).trim();
    if (line && !/listening on/.test(line)) console.log(`    daemon: ${line}`);
  });
  daemons.push(p);
  return p;
}

function rpc(method, params = {}, { timeout = 8000 } = {}) {
  return new Promise((done) => {
    const c = net.connect(SOCK);
    let buf = '';
    const finish = (v) => { try { c.destroy(); } catch { /* closed */ } done(v); };
    const t = setTimeout(() => finish({ ok: false, error: { code: 'timeout', message: 'no reply' } }), timeout);
    c.on('error', (e) => { clearTimeout(t); finish({ ok: false, error: { code: 'io', message: e.message } }); });
    c.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(t);
      try { finish(JSON.parse(buf.slice(0, nl))); } catch (e) { finish({ ok: false, error: { code: 'parse', message: e.message } }); }
    });
    c.on('connect', () => c.write(`${JSON.stringify({ v: 1, id: `e2e-${Math.random()}`, method, params })}\n`));
  });
}

async function waitFor(fn, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(120);
  }
  return null;
}

/** One accepted connection, one broker process — systemd's Accept=yes with StandardInput=socket. */
async function brokerStub() {
  let finish;
  const done = new Promise((r) => { finish = r; });
  try { rmSync(BROKER_SOCK, { force: true }); } catch { /* not there */ }
  // allowHalfOpen: the daemon half-closes after writing the envelope and still reads the answer, as a real accepted
  // socket does. Node's default would close the write side and lose the reply.
  const srv = net.createServer({ allowHalfOpen: true }, (conn) => {
    srv.close();
    const child = spawn(join(BIN, 'jarvis-sec-broker'), ['--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => finish({ code: null, err: `spawn: ${e.message}` }));
    conn.pipe(child.stdin);
    child.stdout.pipe(conn);
    conn.on('end', () => child.stdin.end());
    conn.on('error', () => {});
    child.stdin.on('error', () => {});
    child.on('close', (code) => finish({ code, err }));
  });
  await new Promise((res) => srv.listen(BROKER_SOCK, res));
  // Return the completion promise nested: an async function returning it directly would wait for the broker to finish
  // before the daemon is even asked to approve (and therefore deadlock).
  return { done };
}

const sampleEvent = (i, source = 'falco') => ({
  event_id: `e2e-${i}-${Math.random().toString(36).slice(2)}`,
  timestamp: Date.now(),
  source,
  event_type: 'process.exec',
  severity: 'info',
  process: { pid: 30000 + i, ppid: 1, exe: `/usr/bin/n${i}`, uid: 1000, start_time: 1, comm: `n${i}` },
  evidence: { argv: `n${i}` },
});

const clearStub = () => { try { rmSync(BROKER_SOCK, { force: true }); } catch { /* nothing to remove */ } };

console.log(`security-e2e: ${BIN}`);
const watchdog = setTimeout(() => { console.log('  FAIL watchdog: something blocked'); process.exit(2); }, 120_000);
watchdog.unref?.();

try {
  // A fresh daemon comes up, observes, and reports honestly.
  let d = startDaemon();
  let st = await waitFor(async () => {
    const r = await rpc('status');
    return r.ok && r.result?.lastScanAt && (r.result.sensors || []).length >= 8 ? r.result : null;
  });
  if (!st) throw new Error('the daemon never answered a complete status');
  check('daemon answers status over its socket', true, `v${st.version}`);
  check('the default policy is observe', st.policy?.mode === 'observe', st.policy?.mode);
  const live = (st.sensors || []).filter((s) => s.state === 'live').map((s) => s.id);
  const absent = (st.sensors || []).filter((s) => s.state === 'unavailable').map((s) => s.id);
  check('native sensors report live', ['socket', 'proc', 'fim', 'journal'].every((id) => live.includes(id)), live.join(','));
  check('external sensors are not faked', ['opensnitch', 'falco', 'wazuh', 'crowdsec'].every((id) => absent.includes(id)), absent.join(','));

  // Observe mode cannot create an approval at all.
  const target = { kind: 'connection', remote: '203.0.113.9', port: 4444 };
  let r = await rpc('request_action', { actionId: 'block_connection', target, reason: 'e2e' });
  check('observe mode refuses to create an approval', r.ok === false && r.error?.code === 'policy', r.error?.message?.slice(0, 60));

  // Active mode creates one card; approving hands it to the broker over the socket, never argv.
  r = await rpc('set_policy', { mode: 'active' });
  check('policy switches to active', r.ok && r.result?.mode === 'active');
  r = await rpc('request_action', { actionId: 'block_connection', target, reason: 'e2e run' });
  const approval = r.result?.approval;
  check('active mode creates a single-use approval', r.ok && !!approval?.id, approval?.impact?.slice(0, 60));
  check('the card is bound to its target', approval?.target?.remote === '203.0.113.9' && approval?.expires_ts > Date.now());
  check('the pending card is listed for the panel', ((await rpc('approvals')).result?.approvals || []).some((a) => a.id === approval?.id));

  const stub = await brokerStub();
  r = await rpc('approve', { id: approval.id });
  const brokerExit = await Promise.race([stub.done, sleep(10_000).then(() => ({ code: null, err: 'broker did not exit' }))]);
  check('approve goes through the broker, not a shell', r.ok && r.result?.mode === 'broker', JSON.stringify(r.error || r.result?.mode));
  check('the broker read its envelope and exited', brokerExit.code === 0, `exit ${brokerExit.code}${brokerExit.err ? ` ${brokerExit.err.trim().slice(0, 90)}` : ''}`);
  check('without root it reports needs_privilege, not a silent success', r.result?.record?.result === 'needs_privilege', r.result?.record?.result);
  check('the approval is spent', !((await rpc('approvals')).result?.approvals || []).some((a) => a.id === approval.id));
  r = await rpc('approve', { id: approval.id });
  check('a used approval cannot run twice', r.ok === false, r.error?.message?.slice(0, 60));

  // Deny ends the card without running anything.
  const file = join(DATA, 'watched.txt');
  writeFileSync(file, 'x\n');
  r = await rpc('request_action', { actionId: 'scan_file', target: { kind: 'file', path: file }, reason: 'e2e' });
  const denied = r.result?.approval;
  check('deny accepted', (await rpc('deny', { id: denied.id })).ok);
  r = await rpc('approve', { id: denied.id });
  check('a denied approval runs nothing', r.ok === false, r.error?.message?.slice(0, 60));

  // Quarantine moves the file; rollback restores the bytes.
  const secret = 'BEGIN OPENSSH PRIVATE KEY (sample)\n';
  writeFileSync(file, secret);
  r = await rpc('request_action', { actionId: 'quarantine_file', target: { kind: 'file', path: file }, reason: 'e2e' });
  r = await rpc('approve', { id: r.result?.approval?.id });
  const record = r.result?.record;
  check('quarantine executed', record?.result === 'executed', record?.detail?.slice(0, 60));
  check('the file left its path', !existsSync(file));
  r = await rpc('rollback', { recordId: record.id });
  check('rollback restored the file', r.ok && existsSync(file) && readFileSync(file, 'utf8') === secret, r.ok ? String(r.result?.detail).slice(0, 70) : r.error?.message);
  check('rollback cannot run twice', (await rpc('rollback', { recordId: record.id })).ok === false);

  // Adapter ingestion: allowlisted sources only.
  // An OpenSnitch-style connection to a C2 port: a typed event the rules know, so an incident exists even on a
  // host (or sandbox) with no listening sockets of its own.
  r = await rpc('ingest', { events: [{ ...sampleEvent(1, 'opensnitch'), event_type: 'socket.connect', severity: 'high', evidence: { peer: '203.0.113.9', port: 4444, process: 'nc' } }] });
  check('an allowlisted adapter may ingest', r.ok && r.result?.accepted === 1, JSON.stringify(r.error || r.result));
  r = await rpc('ingest', { events: [sampleEvent(2, 'not-a-sensor')] });
  check('an unknown source is refused', r.ok === false, r.error?.message);

  // A storm: 40 concurrent calls of 100 events. The queue is bounded and says how much it shed.
  await Promise.all(Array.from({ length: 40 }, (_, i) => rpc('ingest', { events: Array.from({ length: 100 }, (_, j) => sampleEvent(i * 100 + j)) })));
  await sleep(400);
  st = (await rpc('status')).result;
  check('the queue stays bounded under a storm', st?.queue?.dropped > 0, `dropped ${st?.queue?.dropped}`);
  check('the store keeps answering after the storm', st?.counts?.events > 0, `events ${st?.counts?.events}`);
  const incidents = (await rpc('incidents', { limit: 20 })).result?.incidents || [];
  check('the rules produced incidents', incidents.length > 0, `${incidents.length} incidents`);
  if (incidents[0]) {
    const detail = await rpc('incident', { id: incidents[0].id });
    check('an incident cites fetchable evidence', detail.ok && (detail.result?.evidence || []).length > 0, `${detail.result?.evidence?.length} items`);
  }

  // Restart: the proof lives in RAM, so a restart invalidates a pending card (fail closed) while the store survives.
  r = await rpc('request_action', { actionId: 'scan_file', target: { kind: 'file', path: file }, reason: 'e2e restart' });
  const pending = r.result?.approval;
  d.kill('SIGTERM');
  await waitFor(async () => !(await rpc('status', {}, { timeout: 600 })).ok, 5000);
  clearStub();
  startDaemon();
  check('the daemon restarts on the same data and socket', await waitFor(async () => (await rpc('status')).ok));
  r = await rpc('approve', { id: pending?.id });
  check('a pre-restart approval runs nothing (proof lived in RAM)', r.ok === false, r.error?.message?.slice(0, 60));
  const trail = (await rpc('audit', { limit: 50 })).result;
  check('the audit trail survived the restart', (trail?.audit || []).length > 0, `${trail?.audit?.length} entries`);
  check('the action history survived the restart', (trail?.actions || []).length >= 2, `${trail?.actions?.length} records`);

  // Bad input is refused without taking the daemon down.
  const badFrame = await new Promise((res) => {
    const c = net.connect(SOCK);
    let buf = '';
    c.on('connect', () => c.write('{"v":99,"id":"x","method":"status","params":{}}\n'));
    c.on('data', (d) => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) res(JSON.parse(buf.slice(0, nl))); });
    setTimeout(() => res(null), 2000);
  });
  check('a wrong protocol version is refused', badFrame?.ok === false, badFrame?.error?.message);
  check('the daemon is still up afterwards', (await rpc('status')).ok);
  check('an unknown method is refused', (await rpc('no_such_method')).ok === false);

  // Sensors and the network snapshot still work after all of it.
  await rpc('scan_now');
  check('a network snapshot is available', await waitFor(async () => {
    const x = await rpc('network');
    return x.ok && x.result?.snapshot ? x.result.snapshot : null;
  }));
  const health = await rpc('sensors');
  check('sensor health is still reported', health.ok && (health.result?.sensors || []).length >= 8, `${(health.result?.sensors || []).length} sensors`);

  // Stopping the daemon leaves nothing running: JARVIS keeps working, the panel shows offline.
  stopAll();
  await sleep(700);
  check('after stop the socket refuses', (await rpc('status', {}, { timeout: 700 })).ok === false);
} catch (e) {
  failures += 1;
  console.log(`  FAIL ${e.message}`);
} finally {
  stopAll();
  clearTimeout(watchdog);
  clearStub();
  try { rmSync(WORK, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(failures === 0 ? '\nsecurity-e2e: all checks passed' : `\nsecurity-e2e: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

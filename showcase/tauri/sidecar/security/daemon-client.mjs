// The sidecar's only door to the Security Guardian daemon: a 0600 Unix socket, newline-delimited JSON, protocol v1.
// No daemon is a normal state, not an error: callers get `{ ok: false, code: 'offline' }` and the panel shows the
// honest badge. Nothing here can contain anything — approvals are created and consumed by the daemon alone.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { existsSync as fsSyncExists } from 'node:fs';

export const PROTOCOL_VERSION = 1;

/** The daemon's own paths, mirrored exactly (Rust: daemon.rs `default_socket_path` / `default_data_dir`). */
export function securityPaths({ env = process.env, home = os.homedir(), checkFs = true } = {}) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  let runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir && checkFs && process.platform === 'linux' && uid > 0) {
    // When launched outside a login shell without XDG_RUNTIME_DIR exported, check standard systemd user runtime path.
    try {
      const candidate = `/run/user/${uid}`;
      if (fsSyncExists(candidate)) runtimeDir = candidate;
    } catch {}
  }
  const socket = env.ROAMIES_SECURITY_SOCKET
    || (runtimeDir
      ? path.join(runtimeDir, 'ai.jarvis.v2', 'security', 'guardian.sock')
      : `/tmp/jarvis-securityd-${uid}.sock`);
  const dataDir = env.ROAMIES_SECURITY_DIR
    || path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'ai.jarvis.v2', 'security');
  return { socket, dataDir, daemonBinary: env.ROAMIES_SECURITYD || '' };
}

/**
 * One request per connection: connect, write one line, read one line, close. Bounded frame, bounded wait, and every
 * failure is classified (`offline`, `timeout`, `protocol`) so the caller never has to parse an error string.
 */
export function createGuardianClient({ socketPath, timeoutMs = 1500, maxFrame = 512 * 1024 } = {}) {
  if (!socketPath) throw new Error('socketPath is required');
  let seq = 0;

  function request(method, params = {}) {
    const id = `sc-${++seq}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = '';
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn(value);
      };
      const socket = net.connect({ path: socketPath });
      const timer = setTimeout(() => {
        const err = new Error(`security daemon did not answer within ${timeoutMs} ms`);
        err.code = 'timeout';
        done(reject, err);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id, method, params })}\n`);
      });
      socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > maxFrame) {
          const err = new Error('security daemon reply exceeded the frame limit');
          err.code = 'protocol';
          return done(reject, err);
        }
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        let reply;
        try {
          reply = JSON.parse(buffer.slice(0, nl));
        } catch {
          const err = new Error('security daemon sent malformed JSON');
          err.code = 'protocol';
          return done(reject, err);
        }
        if (reply?.ok === true) return done(resolve, reply.result ?? null);
        const err = new Error(reply?.error?.message || 'security daemon refused the request');
        err.code = reply?.error?.code || 'refused';
        done(reject, err);
      });
      socket.on('error', (e) => {
        const err = new Error(e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
          ? 'the Security Guardian daemon is not running'
          : `security socket: ${e.message}`);
        err.code = e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'offline' : 'socket';
        done(reject, err);
      });
      socket.on('close', () => {
        if (!settled) {
          const err = new Error('security daemon closed the connection');
          err.code = 'offline';
          done(reject, err);
        }
      });
    });
  }

  return {
    socketPath,
    request,
    status: () => request('status'),
    network: () => request('network'),
    events: (limit = 50, minSeverity) => request('events', { limit, ...(minSeverity ? { minSeverity } : {}) }),
    incidents: (limit = 50, status) => request('incidents', { limit, ...(status ? { status } : {}) }),
    incident: (id) => request('incident', { id }),
    setIncidentStatus: (id, status) => request('incident_status', { id, status }),
    saveAnalysis: (incidentId, analysis) => request('save_analysis', { incidentId, analysis }),
    approvals: () => request('approvals'),
    requestAction: (actionId, target, reason = '') => request('request_action', { actionId, target, reason }),
    approve: (id) => request('approve', { id }),
    deny: (id) => request('deny', { id }),
    rollback: (recordId) => request('rollback', { recordId }),
    setPolicy: (mode) => request('set_policy', { mode }),
    audit: (limit = 50) => request('audit', { limit }),
    sensors: () => request('sensors'),
    scanNow: () => request('scan_now'),
    installService: () => request('install_service'),
    uninstallService: () => request('uninstall_service'),
  };
}

/** A snapshot for the panel: everything the Security Center shows, or the reason it cannot. */
export async function readGuardian(client, { incidentLimit = 40, auditLimit = 40, eventLimit = 60 } = {}) {
  if (!client) return { ok: false, code: 'offline', message: 'no guardian client' };
  try {
    const status = await client.status();
    const [incidents, approvals, audit, events, network] = await Promise.all([
      client.incidents(incidentLimit).catch(() => ({ incidents: [] })),
      client.approvals().catch(() => ({ approvals: [] })),
      client.audit(auditLimit).catch(() => ({ audit: [], actions: [] })),
      client.events(eventLimit).catch(() => ({ events: [] })),
      client.network().catch(() => ({ snapshot: null })),
    ]);
    return {
      ok: true,
      status,
      incidents: incidents.incidents || [],
      approvals: approvals.approvals || [],
      audit: audit.audit || [],
      actions: audit.actions || [],
      events: events.events || [],
      network: network.snapshot || null,
      readAt: Date.now(),
    };
  } catch (e) {
    return { ok: false, code: e?.code || 'error', message: String(e?.message || e) };
  }
}

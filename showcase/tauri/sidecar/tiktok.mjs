// TikTok Core Module (JARVIS V2) — pure ESM, Node 22 built-ins only.
// Spawns and manages the isolated Rust `jarvis-tiktok` helper over JSON-lines (`--serve`),
// provides OAuth 2.0 PKCE loopback orchestration, session refresh, secret scrubbing, and read/analytics helpers.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_BASE = 'jarvis-tiktok';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024;

export const TIKTOK_DEFAULT_SCOPES = [
  'user.info.basic',
  'user.info.profile',
  'user.info.stats',
  'video.list',
];

const SENSITIVE_RESPONSE_KEYS = new Set([
  'persist_refresh_token',
  'refreshToken',
  'refresh_token',
  'accessToken',
  'access_token',
  'clientSecret',
  'client_secret',
]);

// Track live helper processes so a hard sidecar exit does not orphan `jarvis-tiktok`.
const LIVE = new Set();
process.once('exit', () => {
  for (const child of LIVE) {
    try { child.kill?.(); } catch { /* already gone */ }
  }
});

let enabled = true;
let savedCreds = null;
let defaultClient = null;

function hostTriple() {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
}

function isExecutableFile(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locate the `jarvis-tiktok` helper binary from env overrides, bundle dir, cargo target, or PATH. */
export function findTikTokHelper(env = process.env) {
  const binName = process.platform === 'win32' ? `${BIN_BASE}.exe` : BIN_BASE;
  const triple = hostTriple();
  const explicit = env?.JARVIS_TIKTOK_HELPER_PATH || env?.JARVIS_TIKTOK || env?.ROAMIES_TIKTOK || null;
  if (explicit) return isExecutableFile(explicit) ? explicit : null;
  const candidates = [];
  candidates.push(path.join(path.dirname(process.execPath), binName));
  candidates.push(path.join(HERE, '..', 'src-tauri', 'binaries', `${binName}-${triple}`));
  candidates.push(path.join(HERE, '..', '..', 'src-tauri', 'binaries', `${binName}-${triple}`));
  if (process.platform === 'win32') {
    candidates.push(path.join(HERE, '..', 'src-tauri', 'binaries', `${BIN_BASE}-${triple}.exe`));
    candidates.push(path.join(HERE, '..', '..', 'src-tauri', 'binaries', `${BIN_BASE}-${triple}.exe`));
  }
  candidates.push(path.join(HERE, '..', '..', '..', 'modules', 'social', 'tiktok', 'target', 'release', binName));
  candidates.push(path.join(HERE, '..', '..', '..', '..', 'modules', 'social', 'tiktok', 'target', 'release', binName));
  candidates.push(path.join(HERE, '..', '..', '..', 'modules', 'social', 'tiktok', 'target', 'debug', binName));
  candidates.push(path.join(HERE, '..', '..', '..', '..', 'modules', 'social', 'tiktok', 'target', 'debug', binName));
  for (const dir of (env?.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, binName));
  }
  return candidates.find(isExecutableFile) || null;
}

/** Redact Bearer tokens, TikTok query/form/JSON secrets, and explicit secret strings. */
export function scrubTikTokSecrets(text, extraSecrets = []) {
  if (text == null) return '';
  let str = String(text);
  str = str.replace(/\bBearer\s+[^\s"',;\])}]+/gi, 'Bearer [redacted]');
  // Query / form key=value (includes `code=...`)
  str = str.replace(
    /((?:^|[?&,\s;'"({[])(?:access_token|refresh_token|persist_refresh_token|client_secret|client_key|sessionid|code)\s*=\s*)(?:"[^"]*"|'[^']*'|[^&\s"',;\])}]+)/gi,
    (match, prefix) => (match.slice(prefix.length).startsWith('"')
      ? `${prefix}"[redacted]"`
      : match.slice(prefix.length).startsWith("'")
        ? `${prefix}'[redacted]'`
        : `${prefix}[redacted]`),
  );
  // JSON-quoted equivalents ("access_token": "...", "code": "...", etc.)
  str = str.replace(
    /(["'](?:access_token|refresh_token|persist_refresh_token|client_secret|client_key|sessionid|code)["']\s*:\s*)(?:"[^"]*"|'[^']*'|[^,\s}\]]+)/gi,
    (match, prefix) => {
      const val = match.slice(prefix.length);
      if (val.startsWith('"')) return `${prefix}"[redacted]"`;
      if (val.startsWith("'")) return `${prefix}'[redacted]'`;
      return `${prefix}[redacted]`;
    },
  );
  if (Array.isArray(extraSecrets)) {
    const secrets = [...new Set(extraSecrets.filter((s) => typeof s === 'string' && s.length > 0))]
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
      if (str.includes(secret)) str = str.split(secret).join('[redacted]');
    }
  }
  return str;
}

/** Recursively strip sensitive token/secret keys from returned objects/arrays and scrub strings. */
export function sanitizeTikTokResponse(value, extraSecrets = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubTikTokSecrets(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeTikTokResponse(item, extraSecrets));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_RESPONSE_KEYS.has(k)) {
        out[k] = '[REDACTED]';
        continue;
      }
      out[k] = sanitizeTikTokResponse(v, extraSecrets);
    }
    return out;
  }
  return value;
}

function activeSecrets(env, extra = []) {
  const list = [...(Array.isArray(extra) ? extra : [])];
  if (savedCreds?.clientSecret) list.push(savedCreds.clientSecret);
  if (savedCreds?.refreshToken) list.push(savedCreds.refreshToken);
  if (env?.TIKTOK_CLIENT_SECRET) list.push(String(env.TIKTOK_CLIENT_SECRET).trim());
  if (env?.TIKTOK_REFRESH_TOKEN) list.push(String(env.TIKTOK_REFRESH_TOKEN).trim());
  return list;
}

function formatTikTokError(errObj, op, extraSecrets) {
  if (!errObj) return `TikTok ${op} failed`;
  if (typeof errObj === 'string') return scrubTikTokSecrets(errObj, extraSecrets);
  const kind = errObj.kind || '';
  const detail = errObj.detail;
  let msg = '';
  if (typeof errObj.message === 'string' && errObj.message) {
    msg = errObj.message;
  } else if (typeof detail === 'string' && detail) {
    msg = kind ? `${kind}: ${detail}` : detail;
  } else if (detail && typeof detail === 'object') {
    const parts = [];
    if (detail.reason) parts.push(detail.reason);
    if (detail.remediation) parts.push(detail.remediation);
    if (detail.retry_after_ms != null) parts.push(`retry after ${detail.retry_after_ms} ms`);
    if (parts.length > 0) msg = kind ? `${kind}: ${parts.join(' ')}` : parts.join(' ');
    else msg = kind ? `${kind}: ${JSON.stringify(detail)}` : JSON.stringify(detail);
  } else if (kind) {
    msg = kind;
  } else {
    msg = `TikTok ${op} failed`;
  }
  return scrubTikTokSecrets(msg, extraSecrets);
}

/** Lazy JSON-lines RPC client managing a long-lived `jarvis-tiktok --serve` child process. */
export class TikTokClient {
  constructor(opts = {}) {
    this._explicitHelper = opts.helper !== undefined ? opts.helper : null;
    this.helper = opts.helper ?? null;
    this._spawn = opts.spawnImpl ?? spawn;
    this._customSpawn = typeof opts.spawnImpl === 'function';
    this.timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.maxFrameBytes = Number.isFinite(opts.maxFrameBytes) && opts.maxFrameBytes > 0
      ? opts.maxFrameBytes
      : DEFAULT_MAX_FRAME_BYTES;
    this._env = opts.env;
    this._extraSecrets = Array.isArray(opts.extraSecrets) ? opts.extraSecrets : [];
    this._child = null;
    this._pending = new Map();
    this._nextId = 1;
    this._buffer = '';
    this._closing = false;
  }

  _secrets() {
    return activeSecrets(this._env, this._extraSecrets);
  }

  _resolveHelper() {
    if (this._explicitHelper !== null) return this._explicitHelper;
    const found = findTikTokHelper(this._env);
    if (found) return found;
    if (this._customSpawn) return BIN_BASE;
    return null;
  }

  _failAllPending(err) {
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  _ensureStarted() {
    if (this._child) return this._child;
    const helperPath = this._resolveHelper();
    if (!helperPath) {
      throw new Error('TikTok helper binary (jarvis-tiktok) not found. Build modules/social/tiktok or set JARVIS_TIKTOK.');
    }
    this.helper = helperPath;
    this._closing = false;
    this._buffer = '';

    const child = this._spawn(helperPath, ['--serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this._child = child;
    LIVE.add(child);

    const onStdout = (chunk) => {
      if (this._child !== child) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
      this._buffer += text;

      if (Buffer.byteLength(this._buffer, 'utf8') > this.maxFrameBytes) {
        this._buffer = '';
        const err = new Error(`TikTok helper frame exceeded ${this.maxFrameBytes} bytes`);
        this._failAllPending(err);
        this.close();
        return;
      }

      let at;
      while ((at = this._buffer.indexOf('\n')) >= 0) {
        const line = this._buffer.slice(0, at).trim();
        this._buffer = this._buffer.slice(at + 1);
        if (!line) continue;

        if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) {
          const err = new Error(`TikTok helper frame exceeded ${this.maxFrameBytes} bytes`);
          this._failAllPending(err);
          this.close();
          return;
        }

        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          const preview = scrubTikTokSecrets(line.slice(0, 160), this._secrets());
          this._failAllPending(new Error(`Malformed JSON from TikTok helper: ${preview}`));
          continue;
        }

        if (!reply || typeof reply !== 'object') {
          this._failAllPending(new Error('Malformed response object from TikTok helper'));
          continue;
        }

        if (reply.id != null && this._pending.has(reply.id)) {
          const entry = this._pending.get(reply.id);
          this._pending.delete(reply.id);
          clearTimeout(entry.timer);
          if (reply.ok === true) {
            const { id: _id, ok: _ok, ...rest } = reply;
            entry.resolve(rest);
          } else {
            const secrets = [...this._secrets(), ...(entry.secrets || [])];
            const err = new Error(formatTikTokError(reply.error, entry.op, secrets));
            err.kind = reply.error?.kind;
            err.error = sanitizeTikTokResponse(reply.error, secrets);
            entry.reject(err);
          }
        } else if (reply.id == null && reply.ok === false && this._pending.size === 1) {
          const [onlyId, entry] = this._pending.entries().next().value;
          this._pending.delete(onlyId);
          clearTimeout(entry.timer);
          const secrets = [...this._secrets(), ...(entry.secrets || [])];
          const err = new Error(formatTikTokError(reply.error, entry.op, secrets));
          err.kind = reply.error?.kind;
          err.error = sanitizeTikTokResponse(reply.error, secrets);
          entry.reject(err);
        }
      }
    };

    const onClose = (code, signal) => {
      LIVE.delete(child);
      if (this._child === child) {
        this._child = null;
        this._buffer = '';
      }
      if (!this._closing) {
        const why = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
        this._failAllPending(new Error(`TikTok helper exited unexpectedly (${why})`));
      }
    };

    const onError = (e) => {
      LIVE.delete(child);
      if (this._child === child) {
        this._child = null;
        this._buffer = '';
      }
      const msg = scrubTikTokSecrets(e?.message || String(e), this._secrets());
      this._failAllPending(new Error(`TikTok helper failed: ${msg}`));
    };

    child.stdout?.on?.('data', onStdout);
    child.stderr?.on?.('data', () => { /* keep pipe drained */ });
    child.on?.('close', onClose);
    child.on?.('error', onError);

    return child;
  }

  async request(op, payload = {}, { timeoutMs } = {}) {
    const child = this._ensureStarted();
    const id = this._nextId++;
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.timeoutMs;
    const reqSecrets = [];
    if (payload && typeof payload === 'object') {
      for (const key of ['client_secret', 'refresh_token', 'access_token', 'code']) {
        if (typeof payload[key] === 'string' && payload[key]) reqSecrets.push(payload[key]);
      }
    }
    const line = JSON.stringify({ id, op, ...(payload && typeof payload === 'object' ? payload : {}) });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`TikTok ${op} timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);

      this._pending.set(id, { op, resolve, reject, timer, secrets: reqSecrets });

      try {
        child.stdin.write(`${line}\n`, (writeErr) => {
          if (!writeErr || !this._pending.has(id)) return;
          this._pending.delete(id);
          clearTimeout(timer);
          const msg = scrubTikTokSecrets(writeErr.message || String(writeErr), [...this._secrets(), ...reqSecrets]);
          reject(new Error(`TikTok helper write failed: ${msg}`));
        });
      } catch (err) {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          clearTimeout(timer);
          const msg = scrubTikTokSecrets(err?.message || String(err), [...this._secrets(), ...reqSecrets]);
          reject(new Error(`TikTok helper write failed: ${msg}`));
        }
      }
    });
  }

  close() {
    const child = this._child;
    this._closing = true;
    this._child = null;
    this._buffer = '';
    this._failAllPending(new Error('TikTok helper closed'));
    if (!child) return;

    let exited = false;
    child.once?.('close', () => {
      exited = true;
      LIVE.delete(child);
    });
    try { child.stdin?.end?.(); } catch { /* already closed */ }
    const timer = setTimeout(() => {
      if (!exited) {
        try { child.kill?.(); } catch { /* already gone */ }
      }
      LIVE.delete(child);
    }, 250);
    timer.unref?.();
  }

  capabilities() {
    return this.request('capabilities');
  }

  getVideoOEmbed(url) {
    return this.request('video_oembed', { url });
  }

  authStatus() {
    return this.request('auth_status');
  }

  authBuildUrl(opts = {}) {
    return this.request('auth_build_url', opts || {});
  }

  authExchangeCode(opts = {}) {
    return this.request('auth_exchange_code', opts || {});
  }

  authRefresh(opts = {}) {
    return this.request('auth_refresh', opts || {});
  }

  authSetSession(opts = {}) {
    return this.request('auth_set_session', opts || {});
  }

  authLogout() {
    return this.request('auth_logout');
  }

  authRevoke(opts = {}) {
    return this.request('auth_revoke', opts || {});
  }

  getUserInfo() {
    return this.request('user_info');
  }

  listUserVideos({ cursor, maxCount } = {}) {
    const payload = {};
    if (cursor !== undefined && cursor !== null) payload.cursor = cursor;
    if (maxCount !== undefined && maxCount !== null) payload.max_count = maxCount;
    return this.request('video_list', payload);
  }

  queryVideos(videoIds) {
    return this.request('video_query', { video_ids: Array.isArray(videoIds) ? videoIds : [] });
  }
}

export function setTikTokEnabled(on) {
  enabled = on !== false;
}

export function tiktokClientCredentialsFromEnv(env = process.env) {
  const clientKey = typeof env?.TIKTOK_CLIENT_KEY === 'string' ? env.TIKTOK_CLIENT_KEY.trim() : '';
  const clientSecret = typeof env?.TIKTOK_CLIENT_SECRET === 'string' ? env.TIKTOK_CLIENT_SECRET.trim() : '';
  if (clientKey && clientSecret) return { clientKey, clientSecret };
  return null;
}

function envCreds(env = process.env) {
  if (!enabled) return null;
  const base = tiktokClientCredentialsFromEnv(env);
  if (!base) return null;
  const rt = typeof env?.TIKTOK_REFRESH_TOKEN === 'string' ? env.TIKTOK_REFRESH_TOKEN.trim() : '';
  const displayName = typeof env?.TIKTOK_DISPLAY_NAME === 'string' ? env.TIKTOK_DISPLAY_NAME.trim() : '';
  const openId = typeof env?.TIKTOK_OPEN_ID === 'string' ? env.TIKTOK_OPEN_ID.trim() : '';
  return {
    clientKey: base.clientKey,
    clientSecret: base.clientSecret,
    refreshToken: rt || null,
    displayName: displayName || null,
    openId: openId || null,
  };
}

export function setTikTokCredentials({ clientKey, clientSecret, refreshToken, displayName, openId } = {}) {
  const ck = typeof clientKey === 'string' ? clientKey.trim() : '';
  const cs = typeof clientSecret === 'string' ? clientSecret.trim() : '';
  const rt = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  const dn = typeof displayName === 'string' ? displayName.trim() : '';
  const oid = typeof openId === 'string' ? openId.trim() : '';
  if (!ck || !cs) throw new Error('clientKey and clientSecret are required');
  savedCreds = {
    clientKey: ck,
    clientSecret: cs,
    refreshToken: rt || null,
    displayName: dn || null,
    openId: oid || null,
  };
}

export function clearTikTokCredentials() {
  savedCreds = null;
}

export function credsOf(env = process.env) {
  if (!enabled) return null;
  if (savedCreds) return savedCreds;
  return envCreds(env);
}

export function getDefaultTikTokClient() {
  if (!defaultClient) defaultClient = new TikTokClient();
  return defaultClient;
}

export function closeDefaultTikTokClient() {
  if (defaultClient) {
    defaultClient.close();
    defaultClient = null;
  }
}

export function tiktokStatus({ helperPath, env } = {}) {
  const effectiveEnv = env ?? process.env;
  const src = savedCreds ? 'saved' : envCreds(effectiveEnv) ? 'env' : 'none';
  const creds = credsOf(effectiveEnv);
  const resolvedHelper = helperPath !== undefined ? helperPath : findTikTokHelper(effectiveEnv);
  return {
    enabled,
    configured: !!creds,
    hasClientKey: !!creds?.clientKey,
    hasRefreshToken: !!creds?.refreshToken,
    displayName: creds?.displayName || null,
    openId: creds?.openId || null,
    source: src,
    helperAvailable: Boolean(resolvedHelper),
  };
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Run TikTok OAuth 2.0 PKCE flow using a temporary loopback HTTP callback server. */
export async function startTikTokOAuthFlow({
  clientKey,
  clientSecret,
  redirectUri,
  scopes = TIKTOK_DEFAULT_SCOPES,
  openUrl,
  client,
  listenHost = '127.0.0.1',
  timeoutMs = 180_000,
} = {}) {
  const ck = typeof clientKey === 'string' ? clientKey.trim() : '';
  const cs = typeof clientSecret === 'string' ? clientSecret.trim() : '';
  if (!ck || !cs) throw new Error('clientKey and clientSecret are required');
  if (typeof openUrl !== 'function') throw new Error('openUrl function required');

  const effectiveClient = client ?? getDefaultTikTokClient();

  let listenPort = 0;
  let callbackPath = '/callback';
  let parsedRedirect = null;
  if (redirectUri) {
    parsedRedirect = new URL(redirectUri);
    const hostLower = parsedRedirect.hostname.toLowerCase();
    if (parsedRedirect.protocol !== 'http:' || (hostLower !== '127.0.0.1' && hostLower !== 'localhost' && hostLower !== '[::1]')) {
      throw new Error('Loopback OAuth server requires an http://127.0.0.1 or http://localhost redirectUri');
    }
    listenPort = parsedRedirect.port ? Number(parsedRedirect.port) : 80;
    callbackPath = parsedRedirect.pathname || '/callback';
  }

  const server = createServer();
  let timeoutId = null;

  try {
    const boundPort = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, listenHost, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : listenPort;
        resolve(port);
      });
    });

    const effectiveRedirectUri = parsedRedirect
      ? (parsedRedirect.port === '0'
        ? `${parsedRedirect.protocol}//${parsedRedirect.hostname}:${boundPort}${callbackPath}`
        : redirectUri)
      : `http://${listenHost}:${boundPort}${callbackPath}`;

    const requestedState = `st_${Date.now().toString(36)}_${Math.random().toString(16).slice(2)}`;
    const buildRes = await effectiveClient.authBuildUrl({
      client_key: ck,
      redirect_uri: effectiveRedirectUri,
      scopes,
      state: requestedState,
    });
    const authorizeUrl = buildRes?.authorize_url || buildRes?.url;
    let expectedState = buildRes?.state || requestedState;
    if (!authorizeUrl) {
      throw new Error('TikTok helper did not return authorize_url');
    }
    // If the helper returned a URL with a state param but no explicit state field, trust the URL.
    if (!buildRes?.state) {
      try {
        const u = new URL(authorizeUrl);
        const fromUrl = u.searchParams.get('state');
        if (fromUrl) expectedState = fromUrl;
      } catch { /* ignore */ }
    }

    let settled = false;
    let resolveCb;
    let rejectCb;
    const callbackPromise = new Promise((resolve, reject) => {
      resolveCb = resolve;
      rejectCb = reject;
    });
    const failCb = (err) => { if (!settled) { settled = true; rejectCb(err); } };
    const okCb = (v) => { if (!settled) { settled = true; resolveCb(v); } };

    server.on('request', (req, res) => {
      if (settled) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Authorization already completed');
        return;
      }
      const reqUrl = new URL(req.url || '/', `http://${listenHost}:${boundPort}`);
      if (reqUrl.pathname !== callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const errParam = reqUrl.searchParams.get('error');
      const errDesc = reqUrl.searchParams.get('error_description');
      const code = reqUrl.searchParams.get('code');
      const returnedState = reqUrl.searchParams.get('state');

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (errParam) {
        res.writeHead(400);
        res.end(`<h1>Authorization failed</h1><p>${escapeHtml(errParam)}${errDesc ? `: ${escapeHtml(errDesc)}` : ''}</p>`);
        failCb(new Error(scrubTikTokSecrets(
          `TikTok OAuth error: ${errParam}${errDesc ? ` (${errDesc})` : ''}`,
          [cs],
        )));
        return;
      }
      if (returnedState !== expectedState) {
        res.writeHead(400);
        res.end('<h1>Invalid OAuth state</h1>');
        failCb(new Error('Invalid TikTok OAuth state'));
        return;
      }
      if (!code) {
        res.writeHead(400);
        res.end('<h1>Missing authorization code</h1>');
        failCb(new Error('No authorization code received from TikTok'));
        return;
      }

      res.writeHead(200);
      res.end('<h1>TikTok authorization successful</h1><p>You may close this window.</p>');
      okCb({ code, state: returnedState });
    });

    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        failCb(new Error('TikTok OAuth timeout'));
        reject(new Error('TikTok OAuth timeout'));
      }, timeoutMs);
    });
    // Prevent unhandled rejection if timeout fires after callback settled.
    callbackPromise.catch(() => {});

    await openUrl(authorizeUrl);

    const { code, state } = await Promise.race([callbackPromise, timeoutPromise]);

    const exchangeRes = await effectiveClient.authExchangeCode({
      client_key: ck,
      client_secret: cs,
      code,
      redirect_uri: effectiveRedirectUri,
      state,
    });

    const status = exchangeRes?.status ?? null;
    const openId = exchangeRes?.open_id ?? exchangeRes?.openId ?? status?.open_id ?? status?.openId ?? null;

    return {
      ok: true,
      status: sanitizeTikTokResponse(status, [cs, code]),
      openId,
      refreshToken: exchangeRes?.persist_refresh_token || null,
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  }
}

export async function ensureTikTokSession(client = getDefaultTikTokClient(), { env } = {}) {
  if (!enabled) throw new Error('TikTok connector is disabled.');
  const rawStatus = await client.authStatus();
  const status = rawStatus?.status && typeof rawStatus.status === 'object' ? rawStatus.status : rawStatus;
  if (status?.authenticated && !status?.expired && !status?.revoked) {
    return status;
  }

  const creds = credsOf(env);
  if (!creds?.clientKey || !creds?.clientSecret || !creds?.refreshToken) {
    throw new Error('TikTok authentication required. Run tiktok_connect first.');
  }

  const refreshed = await client.authRefresh({
    client_key: creds.clientKey,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
  });

  if (savedCreds && refreshed?.persist_refresh_token) {
    savedCreds = {
      ...savedCreds,
      refreshToken: refreshed.persist_refresh_token,
    };
  }

  return refreshed?.status ?? refreshed;
}

export async function tiktokCapabilities({ client } = {}) {
  const c = client ?? getDefaultTikTokClient();
  const res = await c.capabilities();
  return sanitizeTikTokResponse({ ok: true, ...res }, activeSecrets());
}

export async function tiktokVideoOEmbed(url, { client } = {}) {
  const c = client ?? getDefaultTikTokClient();
  const res = await c.getVideoOEmbed(url);
  return sanitizeTikTokResponse({ ok: true, ...res }, activeSecrets());
}

export async function tiktokProfile({ client, env } = {}) {
  const c = client ?? getDefaultTikTokClient();
  await ensureTikTokSession(c, { env });
  const res = await c.getUserInfo();
  return sanitizeTikTokResponse({ ok: true, ...res }, activeSecrets(env));
}

export async function tiktokVideos({ cursor, maxCount, videoIds, client, env } = {}) {
  const c = client ?? getDefaultTikTokClient();
  await ensureTikTokSession(c, { env });
  const res = Array.isArray(videoIds) && videoIds.length > 0
    ? await c.queryVideos(videoIds)
    : await c.listUserVideos({
      cursor,
      ...(maxCount != null ? { maxCount: Math.min(20, Math.max(1, Math.trunc(Number(maxCount)))) } : {}),
    });
  return sanitizeTikTokResponse({ ok: true, ...res }, activeSecrets(env));
}

function numField(obj, ...keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

export async function tiktokAnalytics({ maxCount = 20, client, env } = {}) {
  const c = client ?? getDefaultTikTokClient();
  await ensureTikTokSession(c, { env });
  const rawMax = Number(maxCount);
  const clamped = Math.min(20, Math.max(1, Number.isFinite(rawMax) ? Math.trunc(rawMax) : 20));
  const res = await c.listUserVideos({ maxCount: clamped });
  const videos = Array.isArray(res?.videos)
    ? res.videos
    : Array.isArray(res?.items)
      ? res.items
      : Array.isArray(res?.feed?.items)
        ? res.feed.items
        : Array.isArray(res?.feed?.videos)
          ? res.feed.videos
        : Array.isArray(res?.data?.videos)
          ? res.data.videos
          : [];

  let totalViews = 0;
  let totalLikes = 0;
  let totalComments = 0;
  let totalShares = 0;

  const normalized = videos.map((v) => {
    const views = numField(v, 'view_count', 'viewCount', 'views');
    const likes = numField(v, 'like_count', 'likeCount', 'likes');
    const comments = numField(v, 'comment_count', 'commentCount', 'comments');
    const shares = numField(v, 'share_count', 'shareCount', 'shares');
    totalViews += views;
    totalLikes += likes;
    totalComments += comments;
    totalShares += shares;
    const engagementRate = views > 0 ? Number(((likes + comments + shares) / views).toFixed(6)) : 0;
    return {
      id: v?.id ?? v?.video_id ?? null,
      title: v?.title ?? v?.video_description ?? '',
      share_url: v?.share_url ?? v?.url ?? null,
      create_time: v?.create_time ?? null,
      duration: v?.duration ?? null,
      views,
      likes,
      comments,
      shares,
      engagementRate,
    };
  });

  const topVideos = [...normalized].sort((a, b) => b.views - a.views);
  const avgEngagementRate = totalViews > 0
    ? Number(((totalLikes + totalComments + totalShares) / totalViews).toFixed(6))
    : 0;

  return sanitizeTikTokResponse({
    ok: true,
    videoCount: normalized.length,
    sampleLimit: clamped,
    totalViews,
    totalLikes,
    totalComments,
    totalShares,
    avgEngagementRate,
    topVideos,
    hasMore: Boolean(res?.has_more ?? res?.hasMore),
    cursor: res?.cursor ?? null,
    note: 'Metrics cover the fetched video.list sample only, not private Creator Studio dashboard analytics (such as demographics, traffic sources, or retention curves).',
  }, activeSecrets(env));
}

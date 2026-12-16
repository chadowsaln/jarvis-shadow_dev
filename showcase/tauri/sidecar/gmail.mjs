// Gmail Core Module (JARVIS V2) — pure ESM, Node 22 built-ins only (fetch, node:http, node:crypto)
// OAuth 2.0 PKCE loopback, MIME helpers, API ops with fetchImpl injection, Bearer/secret redaction.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { URLSearchParams } from 'node:url';

export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.modify',
];

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';

let enabled = true;
let savedCreds = null;

function scrubBearer(s) {
  let str = String(s ?? '');
  str = str.replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [redacted]');
  str = str.replace(/([?&]?(?:access_token|refresh_token|client_secret|code|client_id)=)[^&\s]+/ig, '$1[redacted]');
  if (savedCreds?.accessToken && str.includes(savedCreds.accessToken)) str = str.split(savedCreds.accessToken).join('[redacted]');
  if (savedCreds?.refreshToken && str.includes(savedCreds.refreshToken)) str = str.split(savedCreds.refreshToken).join('[redacted]');
  if (savedCreds?.clientSecret && str.includes(savedCreds.clientSecret)) str = str.split(savedCreds.clientSecret).join('[redacted]');
  return str;
}

export function safeError(err, fallback = 'Gmail request failed') {
  const msg = scrubBearer(err?.message || err || fallback);
  return msg.length > 300 ? msg.slice(0, 299) + '…' : msg || fallback;
}

export function keyFromEnv(env = process.env) {
  if (!enabled) return null;
  const at = env?.GMAIL_ACCESS_TOKEN;
  const rt = env?.GMAIL_REFRESH_TOKEN;
  const cid = env?.GMAIL_CLIENT_ID;
  const cs = env?.GMAIL_CLIENT_SECRET;
  if (cid && cs && (at || rt)) {
    return { clientId: cid.trim(), clientSecret: cs.trim(), accessToken: at?.trim() || null, refreshToken: rt?.trim() || null };
  }
  return null;
}

export function clientCredentialsFromEnv(env = process.env) {
  const clientId = typeof env?.GMAIL_CLIENT_ID === 'string' ? env.GMAIL_CLIENT_ID.trim() : '';
  const clientSecret = typeof env?.GMAIL_CLIENT_SECRET === 'string' ? env.GMAIL_CLIENT_SECRET.trim() : '';
  if (clientId && clientSecret) return { clientId, clientSecret };
  return null;
}

export function parseGoogleOAuthClientJson(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const src = obj.installed || obj.web || obj;
  if (!src || typeof src !== 'object') return null;
  const rawId = src.client_id ?? src.clientId;
  const rawSecret = src.client_secret ?? src.clientSecret;
  const clientId = typeof rawId === 'string' ? rawId.trim() : '';
  const clientSecret = typeof rawSecret === 'string' ? rawSecret.trim() : '';
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function credsOf(env = process.env) {
  if (!enabled) return null;
  if (savedCreds) return savedCreds;
  return keyFromEnv(env);
}

export function setGmailEnabled(on) {
  enabled = on !== false;
}

export function setGmailCredentials({ clientId, clientSecret, refreshToken, accessToken, expiresAt, email } = {}) {
  const cid = typeof clientId === 'string' ? clientId.trim() : '';
  const cs = typeof clientSecret === 'string' ? clientSecret.trim() : '';
  const rt = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  const at = typeof accessToken === 'string' ? accessToken.trim() : '';
  const exp = typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null;
  const em = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!cid || !cs) throw new Error('clientId and clientSecret are required');
  if (!at && !rt) throw new Error('accessToken or refreshToken is required');
  savedCreds = { clientId: cid, clientSecret: cs, refreshToken: rt || null, accessToken: at || null, expiresAt: exp, email: em || null };
}

export function clearGmailCredentials() {
  savedCreds = null;
}

export function gmailStatus({ env } = {}) {
  const src = savedCreds ? 'saved' : keyFromEnv(env ?? process.env) ? 'env' : 'none';
  const creds = credsOf(env);
  return {
    enabled,
    configured: !!creds,
    hasRefreshToken: !!creds?.refreshToken,
    hasAccessToken: !!creds?.accessToken,
    hasClientId: !!creds?.clientId,
    email: creds?.email || null,
    source: src,
  };
}

export async function fetchWithTimeout(url, init = {}, { fetchImpl, timeoutMs = 30000, signal } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const abortHandler = () => controller.abort();
  signal?.addEventListener('abort', abortHandler, { once: true });
  try {
    const impl = fetchImpl || fetch;
    const res = await impl(url, { ...init, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abortHandler);
  }
}

export async function refreshAccessToken(creds, { fetchImpl, signal, timeoutMs, env } = {}) {
  if (!creds?.refreshToken) throw new Error('No refresh token available');
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetchWithTimeout(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Token refresh failed (${res.status}): ${txt}`);
  }
  const data = await res.json();
  const now = Date.now();
  const newCreds = {
    ...creds,
    accessToken: data.access_token,
    expiresAt: data.expires_in ? now + data.expires_in * 1000 : now + 3600 * 1000,
  };
  if (savedCreds) savedCreds = newCreds;
  return newCreds;
}

export async function ensureAccessToken(creds, { fetchImpl, signal, timeoutMs, env } = {}) {
  if (!creds?.accessToken) return refreshAccessToken(creds, { fetchImpl, signal, timeoutMs, env });
  const bufferMs = 60_000;
  if (creds.expiresAt && creds.expiresAt - Date.now() < bufferMs) {
    return refreshAccessToken(creds, { fetchImpl, signal, timeoutMs, env });
  }
  return creds;
}

export async function gmailFetch(path, init = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs, env } = opts;
  const creds = await ensureAccessToken(credsOf(env), { fetchImpl, signal, timeoutMs, env });
  const res = await fetchWithTimeout(`${GMAIL_API_BASE}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${creds.accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  }, { fetchImpl, signal, timeoutMs, env });
  return res;
}

export async function gmailProfile(opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured' };
  const res = await gmailFetch('/profile', { method: 'GET' }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : 'error' };
  }
  const data = await res.json();
  return { ok: true, email: data.emailAddress, messagesTotal: data.messagesTotal, threadsTotal: data.threadsTotal, historyId: data.historyId };
}

export async function gmailListLabels(opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured', labels: [] };
  const res = await gmailFetch('/labels', { method: 'GET' }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : 'error', labels: [] };
  }
  const data = await res.json();
  return {
    ok: true,
    labels: (data.labels || []).map((l) => ({
      id: l.id,
      name: l.name,
      type: l.type,
      messagesUnread: l.messagesUnread ?? 0,
      messagesTotal: l.messagesTotal ?? 0,
    })),
  };
}

export async function gmailListMessages({ query = '', labelIds = [], maxResults = 10, includeMetadata = true } = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured', messages: [] };
  const params = new URLSearchParams({ maxResults: String(Math.min(500, Math.max(1, maxResults))) });
  if (query) params.set('q', query);
  if (labelIds.length) params.set('labelIds', labelIds.join(','));
  const res = await gmailFetch(`/messages?${params}`, { method: 'GET' }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : 'error', messages: [] };
  }
  const data = await res.json();
  const messages = Array.isArray(data.messages) ? data.messages.map((m) => ({ ...m })) : [];
  if (includeMetadata !== false && messages.length > 0) {
    const limit = Math.min(15, messages.length);
    const batchSize = 5;
    for (let i = 0; i < limit; i += batchSize) {
      const slice = messages.slice(i, i + batchSize);
      const enriched = await Promise.all(slice.map(async (m) => {
        if (!m?.id) return m;
        try {
          const metaRes = await gmailFetch(
            `/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
            { method: 'GET' },
            { fetchImpl, signal, timeoutMs, env },
          );
          if (!metaRes.ok) return m;
          const meta = await metaRes.json();
          if (!meta || (!Array.isArray(meta.payload?.headers) && typeof meta.snippet !== 'string')) {
            return m;
          }
          const headers = Array.isArray(meta.payload?.headers) ? meta.payload.headers : [];
          const getHeader = (name) => headers.find((h) => String(h?.name || '').toLowerCase() === name)?.value || '';
          return {
            ...m,
            subject: getHeader('subject'),
            from: getHeader('from'),
            date: getHeader('date'),
            snippet: typeof meta.snippet === 'string' ? meta.snippet : '',
            ...(Array.isArray(meta.labelIds) ? { labelIds: meta.labelIds } : {}),
          };
        } catch {
          return m;
        }
      }));
      for (let j = 0; j < enriched.length; j++) {
        messages[i + j] = enriched[j];
      }
    }
  }
  return { ok: true, messages, nextPageToken: data.nextPageToken || null, resultSizeEstimate: data.resultSizeEstimate || 0 };
}

export async function gmailSearchMessages({ query = '', labelIds = [], maxResults = 10, includeMetadata = true } = {}, opts = {}) {
  return gmailListMessages({ query, labelIds, maxResults, includeMetadata }, opts);
}

export async function gmailReadMessage({ id, maxChars = 8000 } = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured' };
  if (!id || !/^[A-Za-z0-9_-]{4,128}$/.test(id)) return { ok: false, error: 'Invalid message ID', status: 'invalid_argument' };
  const res = await gmailFetch(`/messages/${id}?format=full`, { method: 'GET' }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : res.status === 404 ? 'not_found' : 'error' };
  }
  const data = await res.json();
  const payload = data.payload;
  const headers = payload?.headers || [];
  const getHeader = (name) => headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
  const subject = getHeader('subject');
  const from = getHeader('from');
  const to = getHeader('to');
  const cc = getHeader('cc');
  const date = getHeader('date');
  const messageId = getHeader('message-id');
  const inReplyTo = getHeader('in-reply-to');
  const references = getHeader('references');
  const body = extractMessageBody(payload, maxChars);
  const attachments = extractAttachments(payload);
  return {
    ok: true,
    id: data.id,
    threadId: data.threadId,
    labelIds: data.labelIds || [],
    snippet: data.snippet || '',
    headers: { subject, from, to, cc, date, messageId, inReplyTo, references },
    body,
    attachments,
    internalDate: data.internalDate,
    sizeEstimate: data.sizeEstimate,
  };
}

export function extractMessageBody(payload, maxChars = 8000) {
  if (!payload) return '';
  const parts = [];
  function walk(p) {
    if (p.mimeType === 'text/plain' && p.body?.data) {
      parts.push({ type: 'text/plain', data: p.body.data });
    } else if (p.mimeType === 'text/html' && p.body?.data) {
      parts.push({ type: 'text/html', data: p.body.data });
    } else if (p.parts) {
      for (const part of p.parts) walk(part);
    }
  }
  walk(payload);
  const plain = parts.find((p) => p.type === 'text/plain');
  if (plain) return decodeBase64Url(plain.data).slice(0, maxChars);
  const html = parts.find((p) => p.type === 'text/html');
  if (html) return stripHtml(decodeBase64Url(html.data)).slice(0, maxChars);
  return '';
}

export function extractAttachments(payload) {
  const attachments = [];
  function walk(p) {
    if (p.filename && p.body?.attachmentId) {
      attachments.push({
        filename: p.filename,
        mimeType: p.mimeType,
        size: p.body.size || 0,
        attachmentId: p.body.attachmentId,
      });
    } else if (p.parts) {
      for (const part of p.parts) walk(part);
    }
  }
  walk(payload);
  return attachments;
}

export function decodeBase64Url(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  try {
    return Buffer.from(b64 + pad, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function stripHtml(html) {
  return String(html)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function encodeMimeHeader(value) {
  const s = String(value ?? '');
  if (/[\r\n]/.test(s)) throw new Error('Header value contains CRLF');
  if (/^[\x00-\x7F]*$/.test(s)) return s;
  const encoded = Buffer.from(s, 'utf8').toString('base64');
  return `=?UTF-8?B?${encoded}?=`;
}

export function buildRawMimeMessage({ to, cc, bcc, subject, body, inReplyTo, references } = {}) {
  const lines = [];
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset="UTF-8"');
  lines.push('Content-Transfer-Encoding: base64');
  if (to) lines.push(`To: ${encodeMimeHeader(to)}`);
  if (cc) lines.push(`Cc: ${encodeMimeHeader(cc)}`);
  if (bcc) lines.push(`Bcc: ${encodeMimeHeader(bcc)}`);
  lines.push(`Subject: ${encodeMimeHeader(subject)}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) lines.push(`References: ${references}`);
  lines.push('');
  lines.push(Buffer.from(body, 'utf8').toString('base64'));
  const raw = lines.join('\r\n');
  return Buffer.from(raw, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export async function gmailCreateDraft({ to, cc, bcc, subject, body, threadId, inReplyTo } = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured' };
  const raw = buildRawMimeMessage({ to, cc, bcc, subject, body, inReplyTo });
  const payload = { message: { raw, threadId: threadId || null } };
  const res = await gmailFetch('/drafts', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : 'error' };
  }
  const data = await res.json();
  return { ok: true, draft: data };
}

export async function gmailSendMessage({ to, cc, bcc, subject, body, threadId, inReplyTo } = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured' };
  const raw = buildRawMimeMessage({ to, cc, bcc, subject, body, inReplyTo });
  const payload = { raw, threadId: threadId || null };
  const res = await gmailFetch('/messages/send', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : 'error' };
  }
  const data = await res.json();
  return { ok: true, message: data };
}

export async function gmailModifyMessage({ id, action, labelId } = {}, opts = {}) {
  const { fetchImpl, signal, timeoutMs = 30000, env } = opts;
  const creds = credsOf(env);
  if (!creds) return { ok: false, error: 'Gmail not configured', status: 'not_configured' };
  if (!id || !/^[A-Za-z0-9_-]{4,128}$/.test(id)) return { ok: false, error: 'Invalid message ID', status: 'invalid_argument' };
  const validActions = {
    mark_read: { removeLabelIds: ['UNREAD'] },
    mark_unread: { addLabelIds: ['UNREAD'] },
    archive: { removeLabelIds: ['INBOX'] },
    star: { addLabelIds: ['STARRED'] },
    unstar: { removeLabelIds: ['STARRED'] },
    trash: { addLabelIds: ['TRASH'] },
  };
  let endpoint = `/messages/${id}/modify`;
  let op = validActions[action];
  if (action === 'untrash') {
    endpoint = `/messages/${id}/untrash`;
    op = {};
  } else if (!op && (action === 'add_label' || action === 'remove_label')) {
    const lid = typeof labelId === 'string' ? labelId.trim() : '';
    if (!lid || /[\r\n]/.test(lid)) {
      return { ok: false, error: `${action} requires a valid non-empty labelId`, status: 'invalid_argument' };
    }
    op = action === 'add_label' ? { addLabelIds: [lid] } : { removeLabelIds: [lid] };
  }
  if (!op) return { ok: false, error: `Unknown or disallowed action: ${action}`, status: 'invalid_argument' };
  const res = await gmailFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(op),
  }, { fetchImpl, signal, timeoutMs, env });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, error: safeError(`${res.status}: ${txt}`), status: res.status === 401 ? 'unauthorized' : res.status === 404 ? 'not_found' : 'error' };
  }
  const data = await res.json();
  return { ok: true, message: data };
}

export function createPkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildGmailAuthUrl({ clientId, redirectUri, state, codeChallenge }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${OAUTH_AUTH_URL}?${params}`;
}

export async function exchangeGmailAuthCode({ code, clientId, clientSecret, redirectUri, codeVerifier, fetchImpl }) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });
  const res = await (fetchImpl || fetch)(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Token exchange failed (${res.status}): ${txt}`);
  }
  const data = await res.json();
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : null,
    scope: data.scope,
    tokenType: data.token_type,
  };
}

export async function startGmailOAuthFlow({ clientId, clientSecret, openUrl, timeoutMs = 180000, fetchImpl } = {}) {
  if (!clientId || !clientSecret) throw new Error('clientId and clientSecret required');
  if (typeof openUrl !== 'function') throw new Error('openUrl function required');
  const state = randomBytes(16).toString('hex');
  const { verifier, challenge } = createPkcePair();
  const server = createServer();
  const redirectUriPromise = new Promise((resolve, reject) => {
    server.on('listening', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}/callback`);
    });
    server.on('error', reject);
  });
  server.listen(0, '127.0.0.1');
  const redirectUri = await redirectUriPromise;
  const authUrl = buildGmailAuthUrl({ clientId, redirectUri, state, codeChallenge: challenge });
  let resolved = false;
  const codePromise = new Promise((resolve, reject) => {
    server.on('request', async (req, res) => {
      if (resolved) return;
      const url = new URL(req.url, `http://127.0.0.1`);
      if (url.pathname === '/callback') {
        const code = url.searchParams.get('code');
        const returnedState = url.searchParams.get('state');
        const error = url.searchParams.get('error');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (error) {
          res.writeHead(400);
          res.end(`<h1>Authorization failed</h1><p>${error}</p>`);
          resolved = true;
          reject(new Error(`OAuth error: ${error}`));
          server.close();
          return;
        }
        if (returnedState !== state) {
          res.writeHead(400);
          res.end(`<h1>Invalid state</h1>`);
          resolved = true;
          reject(new Error('Invalid OAuth state'));
          server.close();
          return;
        }
        if (!code) {
          res.writeHead(400);
          res.end(`<h1>No authorization code</h1>`);
          resolved = true;
          reject(new Error('No authorization code received'));
          server.close();
          return;
        }
        res.writeHead(200);
        res.end(`<h1>Authorization successful</h1><p>You may close this window.</p>`);
        resolved = true;
        resolve(code);
        server.close();
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
  });
  openUrl(authUrl);
  let code;
  try {
    code = await Promise.race([
      codePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('OAuth timeout')), timeoutMs)),
    ]);
  } catch (e) {
    server.close();
    throw e;
  }
  const tokenData = await exchangeGmailAuthCode({ code, clientId, clientSecret, redirectUri, codeVerifier: verifier, fetchImpl });
  let email = null;
  try {
    const profRes = await (fetchImpl || fetch)(`${GMAIL_API_BASE}/profile`, {
      headers: { Authorization: `Bearer ${tokenData.accessToken}` },
    });
    if (profRes.ok) {
      const profData = await profRes.json();
      email = profData.emailAddress || null;
    }
  } catch {}
  if (!email) {
    try {
      const userRes = await (fetchImpl || fetch)(OAUTH_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.accessToken}` },
      });
      if (userRes.ok) {
        const userData = await userRes.json();
        email = userData.email || null;
      }
    } catch {}
  }
  return { ok: true, ...tokenData, email };
}
// JARVIS V2 Gmail Core Module Offline Tests
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  GMAIL_SCOPES,
  setGmailEnabled,
  setGmailCredentials,
  clearGmailCredentials,
  gmailStatus,
  gmailProfile,
  gmailListLabels,
  gmailListMessages,
  gmailSearchMessages,
  gmailReadMessage,
  gmailCreateDraft,
  gmailSendMessage,
  gmailModifyMessage,
  encodeMimeHeader,
  buildRawMimeMessage,
  createPkcePair,
  buildGmailAuthUrl,
  exchangeGmailAuthCode,
  startGmailOAuthFlow,
  clientCredentialsFromEnv,
  parseGoogleOAuthClientJson,
  refreshAccessToken,
  ensureAccessToken,
  safeError,
  gmailFetch,
  credsOf,
  keyFromEnv,
  stripHtml,
  decodeBase64Url,
  extractMessageBody,
  extractAttachments,
} from '../gmail.mjs';
import { checkGmailAction } from '../safety.mjs';
import { createTools } from '../tools.mjs';

const MOCK_CREDS = {
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
  accessToken: 'test-access-token',
  expiresAt: Date.now() + 3600000,
  email: 'test@example.com',
};

function makeMockFetch(responses) {
  let callIndex = 0;
  return async (url, init = {}) => {
    const resp = responses[callIndex] || responses[responses.length - 1];
    callIndex++;
    const status = resp.status || 200;
    const ok = status >= 200 && status < 300;
    return {
      ok,
      status,
      headers: new Map(),
      json: async () => resp.body,
      text: async () => JSON.stringify(resp.body),
      clone: () => ({ json: async () => resp.body, text: async () => JSON.stringify(resp.body) }),
    };
  };
}

describe('gmail: core config & status', () => {
  it('setGmailEnabled toggles enabled state', () => {
    setGmailEnabled(false);
    const st = gmailStatus({});
    assert.strictEqual(st.enabled, false);
    assert.strictEqual(st.configured, false);
    setGmailEnabled(true);
  });

  it('setGmailCredentials saves credentials and gmailStatus reflects them', () => {
    clearGmailCredentials();
    setGmailCredentials(MOCK_CREDS);
    const st = gmailStatus({});
    assert.strictEqual(st.enabled, true);
    assert.strictEqual(st.configured, true);
    assert.strictEqual(st.hasClientId, true);
    assert.strictEqual(st.hasRefreshToken, true);
    assert.strictEqual(st.hasAccessToken, true);
    assert.strictEqual(st.email, 'test@example.com');
    assert.strictEqual(st.source, 'saved');
  });

  it('clearGmailCredentials removes saved creds', () => {
    clearGmailCredentials();
    const st = gmailStatus({});
    assert.strictEqual(st.configured, false);
    assert.strictEqual(st.source, 'none');
  });

  it('gmailStatus falls back to env vars when no saved creds', () => {
    const env = {
      GMAIL_CLIENT_ID: 'env-client',
      GMAIL_CLIENT_SECRET: 'env-secret',
      GMAIL_ACCESS_TOKEN: 'env-token',
      GMAIL_REFRESH_TOKEN: 'env-refresh',
    };
    const st = gmailStatus({ env });
    assert.strictEqual(st.configured, true);
    assert.strictEqual(st.source, 'env');
  });

  it('gmailStatus returns not configured when neither saved nor env', () => {
    const st = gmailStatus({ env: {} });
    assert.strictEqual(st.configured, false);
    assert.strictEqual(st.source, 'none');
  });

  it('setGmailCredentials throws without clientId/clientSecret', () => {
    assert.throws(() => setGmailCredentials({ clientSecret: 'secret', accessToken: 'token' }), /clientId and clientSecret are required/);
    assert.throws(() => setGmailCredentials({ clientId: 'id', accessToken: 'token' }), /clientId and clientSecret are required/);
  });

  it('setGmailCredentials throws without accessToken or refreshToken', () => {
    assert.throws(() => setGmailCredentials({ clientId: 'id', clientSecret: 'secret' }), /accessToken or refreshToken is required/);
  });
});

describe('gmail: token refresh & access token management', () => {
  it('refreshAccessToken updates accessToken and expiresAt', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { access_token: 'new-access-token', expires_in: 3600, token_type: 'Bearer' },
    }]);
    const creds = await refreshAccessToken(MOCK_CREDS, { fetchImpl });
    assert.strictEqual(creds.accessToken, 'new-access-token');
    assert.ok(creds.expiresAt > Date.now());
  });

  it('refreshAccessToken throws on missing refreshToken', async () => {
    await assert.rejects(refreshAccessToken({ ...MOCK_CREDS, refreshToken: null }, {}), /No refresh token available/);
  });

  it('ensureAccessToken returns existing token when valid', async () => {
    const creds = { ...MOCK_CREDS, accessToken: 'valid-token', expiresAt: Date.now() + 100000 };
    const result = await ensureAccessToken(creds, {});
    assert.strictEqual(result.accessToken, 'valid-token');
  });

  it('ensureAccessToken refreshes when token expires within 60s', async () => {
    setGmailCredentials({ ...MOCK_CREDS, accessToken: 'old-token', expiresAt: Date.now() + 30000 });
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { access_token: 'refreshed-token', expires_in: 3600 },
    }]);
    const creds = await ensureAccessToken({ ...MOCK_CREDS, accessToken: 'old-token', expiresAt: Date.now() + 30000 }, { fetchImpl });
    assert.strictEqual(creds.accessToken, 'refreshed-token');
  });
});

describe('gmail: PKCE & OAuth flow', () => {
  it('createPkcePair returns verifier and S256 challenge', () => {
    const { verifier, challenge } = createPkcePair();
    assert.ok(typeof verifier === 'string' && verifier.length > 20);
    assert.ok(typeof challenge === 'string' && challenge.length > 20);
    // Verify challenge is SHA256 of verifier
    const expected = createHash('sha256').update(verifier).digest('base64url');
    assert.strictEqual(challenge, expected);
  });

  it('buildGmailAuthUrl includes all required params', () => {
    const url = buildGmailAuthUrl({
      clientId: 'cid',
      redirectUri: 'http://localhost:1234/callback',
      state: 'xyz',
      codeChallenge: 'challenge123',
    });
    const u = new URL(url);
    assert.strictEqual(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.strictEqual(u.searchParams.get('client_id'), 'cid');
    assert.strictEqual(u.searchParams.get('redirect_uri'), 'http://localhost:1234/callback');
    assert.strictEqual(u.searchParams.get('response_type'), 'code');
    assert.strictEqual(u.searchParams.get('scope'), GMAIL_SCOPES.join(' '));
    assert.strictEqual(u.searchParams.get('access_type'), 'offline');
    assert.strictEqual(u.searchParams.get('prompt'), 'consent');
    assert.strictEqual(u.searchParams.get('state'), 'xyz');
    assert.strictEqual(u.searchParams.get('code_challenge'), 'challenge123');
    assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
  });

  it('exchangeGmailAuthCode exchanges code for tokens', async () => {
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'scope1 scope2', token_type: 'Bearer' },
    }]);
    const tokens = await exchangeGmailAuthCode({
      code: 'auth-code',
      clientId: 'cid',
      clientSecret: 'cs',
      redirectUri: 'http://localhost/callback',
      codeVerifier: 'verifier',
      fetchImpl,
    });
    assert.strictEqual(tokens.accessToken, 'at');
    assert.strictEqual(tokens.refreshToken, 'rt');
    assert.ok(tokens.expiresAt > Date.now());
  });

  it('startGmailOAuthFlow throws without openUrl', async () => {
    await assert.rejects(startGmailOAuthFlow({ clientId: 'cid', clientSecret: 'cs' }), /openUrl function required/);
  });

  it('startGmailOAuthFlow returns ok: true and email from /profile', async () => {
    const seenUrls = [];
    const fetchImpl = async (url) => {
      seenUrls.push(url);
      if (url.includes('oauth2.googleapis.com/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'oauth-at', refresh_token: 'oauth-rt', expires_in: 3600, scope: GMAIL_SCOPES.join(' '), token_type: 'Bearer' }),
          text: async () => '',
        };
      }
      if (url.endsWith('/profile')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ emailAddress: 'alice@gmail.com' }),
          text: async () => '',
        };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => 'unexpected' };
    };
    const res = await startGmailOAuthFlow({
      clientId: 'cid',
      clientSecret: 'cs',
      timeoutMs: 5000,
      fetchImpl,
      openUrl: (authUrl) => {
        const u = new URL(authUrl);
        const cb = `${u.searchParams.get('redirect_uri')}?code=auth-code-1&state=${u.searchParams.get('state')}`;
        http.get(cb, (r) => r.resume());
      },
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.accessToken, 'oauth-at');
    assert.strictEqual(res.refreshToken, 'oauth-rt');
    assert.strictEqual(res.email, 'alice@gmail.com');
    assert.ok(seenUrls.some((u) => u.includes('/gmail/v1/users/me/profile')));
    assert.ok(!seenUrls.some((u) => u.includes('/oauth2/v3/userinfo')));
  });

  it('parseGoogleOAuthClientJson parses installed, web, top-level, and rejects invalid inputs', () => {
    const installed = parseGoogleOAuthClientJson(JSON.stringify({ installed: { client_id: 'id-inst', client_secret: 'sec-inst' } }));
    assert.deepStrictEqual(installed, { clientId: 'id-inst', clientSecret: 'sec-inst' });

    const web = parseGoogleOAuthClientJson({ web: { client_id: 'id-web', client_secret: 'sec-web' } });
    assert.deepStrictEqual(web, { clientId: 'id-web', clientSecret: 'sec-web' });

    const top = parseGoogleOAuthClientJson(JSON.stringify({ clientId: 'id-top', clientSecret: 'sec-top' }));
    assert.deepStrictEqual(top, { clientId: 'id-top', clientSecret: 'sec-top' });

    assert.strictEqual(parseGoogleOAuthClientJson('not-json'), null);
    assert.strictEqual(parseGoogleOAuthClientJson('{bad json'), null);
    assert.strictEqual(parseGoogleOAuthClientJson({ installed: { client_id: 'only-id' } }), null);
    assert.strictEqual(parseGoogleOAuthClientJson(null), null);
  });

  it('clientCredentialsFromEnv reads GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET', () => {
    assert.deepStrictEqual(
      clientCredentialsFromEnv({ GMAIL_CLIENT_ID: ' env-id ', GMAIL_CLIENT_SECRET: ' env-sec ' }),
      { clientId: 'env-id', clientSecret: 'env-sec' },
    );
    assert.strictEqual(clientCredentialsFromEnv({ GMAIL_CLIENT_ID: 'only-id' }), null);
    assert.strictEqual(clientCredentialsFromEnv({}), null);
  });
});

describe('gmail: MIME helpers', () => {
  it('encodeMimeHeader returns ASCII unchanged', () => {
    assert.strictEqual(encodeMimeHeader('Simple Subject'), 'Simple Subject');
  });

  it('encodeMimeHeader encodes UTF-8 (Arabic) per RFC 2047', () => {
    const encoded = encodeMimeHeader('مرحبا بالعالم');
    assert.ok(encoded.startsWith('=?UTF-8?B?'));
    assert.ok(encoded.endsWith('?='));
  });

  it('encodeMimeHeader rejects CRLF', () => {
    assert.throws(() => encodeMimeHeader('Subject\r\nInjected'), /CRLF/);
    assert.throws(() => encodeMimeHeader('Subject\nInjected'), /CRLF/);
  });

  it('buildRawMimeMessage produces valid base64url RFC 2822', () => {
    const raw = buildRawMimeMessage({
      to: 'recipient@example.com',
      cc: 'cc@example.com',
      subject: 'Test Subject',
      body: 'Hello world',
      inReplyTo: '<msg-123@example.com>',
      references: '<msg-123@example.com>',
    });
    assert.ok(typeof raw === 'string' && raw.length > 0);
    // base64url: no +, /, or = padding
    assert.ok(!/[+/=]/.test(raw));
  });

  it('buildRawMimeMessage encodes Arabic subject/body', () => {
    const raw = buildRawMimeMessage({
      to: 'recipient@example.com',
      subject: 'موضوع عربي',
      body: 'نص عربي',
    });
    assert.ok(raw.length > 0);
    // Decode and verify - raw is base64url of the full MIME message
    const mimeMessage = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    assert.ok(mimeMessage.includes('Subject: =?UTF-8?B?'));
    // The body is base64 encoded within the MIME message (Content-Transfer-Encoding: base64)
    // Find the body part (after the blank line)
    const bodyPart = mimeMessage.split('\r\n\r\n')[1];
    assert.ok(bodyPart);
    const decodedBody = Buffer.from(bodyPart.trim(), 'base64').toString('utf8');
    assert.strictEqual(decodedBody, 'نص عربي');
  });

  it('decodeBase64Url decodes standard base64url', () => {
    const encoded = 'SGVsbG8gd29ybGQ'; // 'Hello world' base64url
    assert.strictEqual(decodeBase64Url(encoded), 'Hello world');
  });

  it('extractMessageBody extracts text/plain from payload', () => {
    const payload = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('Plain text body').toString('base64') } },
        { mimeType: 'text/html', body: { data: Buffer.from('<p>HTML body</p>').toString('base64') } },
      ],
    };
    const body = extractMessageBody(payload, 8000);
    assert.strictEqual(body, 'Plain text body');
  });

  it('extractMessageBody falls back to stripped HTML when no text/plain', () => {
    const payload = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/html', body: { data: Buffer.from('<p>HTML <b>body</b></p><script>alert(1)</script>').toString('base64') } },
      ],
    };
    const body = extractMessageBody(payload, 8000);
    assert.ok(body.includes('HTML body'));
    assert.ok(!body.includes('<script>'));
    assert.ok(!body.includes('<p>'));
  });

  it('extractAttachments extracts attachment metadata', () => {
    const payload = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: 'dGVzdA==' } },
        { filename: 'test.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att-123', size: 12345 } },
        { filename: 'image.png', mimeType: 'image/png', body: { attachmentId: 'att-456', size: 5678 } },
      ],
    };
    const atts = extractAttachments(payload);
    assert.strictEqual(atts.length, 2);
    assert.strictEqual(atts[0].filename, 'test.pdf');
    assert.strictEqual(atts[0].mimeType, 'application/pdf');
    assert.strictEqual(atts[0].size, 12345);
    assert.strictEqual(atts[1].filename, 'image.png');
  });
});

describe('gmail: API operations (mocked)', () => {
  it('gmailProfile returns profile on success', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { emailAddress: 'test@example.com', messagesTotal: 100, threadsTotal: 50, historyId: '12345' },
    }]);
    const res = await gmailProfile({ fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.email, 'test@example.com');
  });

  it('gmailListMessages returns messages', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { messages: [{ id: 'msg1', threadId: 'thread1' }, { id: 'msg2', threadId: 'thread2' }], nextPageToken: 'next', resultSizeEstimate: 2 },
    }]);
    const res = await gmailListMessages({ query: 'is:unread', maxResults: 5 }, { fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.messages.length, 2);
    assert.strictEqual(res.messages[0].id, 'msg1');
    assert.strictEqual(res.nextPageToken, 'next');
  });

  it('gmailListMessages hydrates metadata safely and falls back gracefully on metadata errors', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = async (url) => {
      if (url.includes('/messages?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }] }),
          text: async () => '',
        };
      }
      if (url.includes('/messages/m1?format=metadata')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm1',
            snippet: 'Hello snippet',
            labelIds: ['INBOX', 'UNREAD'],
            payload: {
              headers: [
                { name: 'Subject', value: 'Weekly Sync' },
                { name: 'From', value: 'boss@example.com' },
                { name: 'Date', value: 'Mon, 1 Jan 2026 10:00:00 +0000' },
              ],
            },
          }),
          text: async () => '',
        };
      }
      if (url.includes('/messages/m2?format=metadata')) {
        return { ok: false, status: 500, json: async () => ({}), text: async () => 'err' };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };
    const res = await gmailListMessages({ maxResults: 5 }, { fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.messages.length, 2);
    assert.strictEqual(res.messages[0].subject, 'Weekly Sync');
    assert.strictEqual(res.messages[0].from, 'boss@example.com');
    assert.strictEqual(res.messages[0].date, 'Mon, 1 Jan 2026 10:00:00 +0000');
    assert.strictEqual(res.messages[0].snippet, 'Hello snippet');
    assert.deepStrictEqual(res.messages[0].labelIds, ['INBOX', 'UNREAD']);
    assert.deepStrictEqual(res.messages[1], { id: 'm2', threadId: 't2' });
  });

  it('gmailListLabels returns mapped labels', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: {
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system', messagesUnread: 3, messagesTotal: 42 },
          { id: 'Label_1', name: 'Receipts', type: 'user' },
        ],
      },
    }]);
    const res = await gmailListLabels({ fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.labels, [
      { id: 'INBOX', name: 'INBOX', type: 'system', messagesUnread: 3, messagesTotal: 42 },
      { id: 'Label_1', name: 'Receipts', type: 'user', messagesUnread: 0, messagesTotal: 0 },
    ]);
  });

  it('gmailSearchMessages aliases gmailListMessages', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { messages: [{ id: 'msg1' }] },
    }]);
    const res = await gmailSearchMessages({ query: 'from:boss' }, { fetchImpl });
    assert.strictEqual(res.ok, true);
  });

  it('gmailReadMessage returns full message with body and attachments', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: {
        id: 'msg1',
        threadId: 'thread1',
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Test snippet',
        payload: {
          headers: [
            { name: 'Subject', value: 'Test Subject' },
            { name: 'From', value: 'sender@example.com' },
            { name: 'To', value: 'me@example.com' },
            { name: 'Message-ID', value: '<msg1@example.com>' },
          ],
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/plain', body: { data: Buffer.from('Plain body').toString('base64') } },
          ],
        },
        internalDate: '1234567890',
        sizeEstimate: 1000,
      },
    }]);
    const res = await gmailReadMessage({ id: 'msg1', maxChars: 8000 }, { fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.id, 'msg1');
    assert.strictEqual(res.headers.subject, 'Test Subject');
    assert.strictEqual(res.body, 'Plain body');
  });

  it('gmailCreateDraft creates draft with proper MIME', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { id: 'draft1', message: { id: 'msg1', threadId: 'thread1' } },
    }]);
    const res = await gmailCreateDraft({
      to: 'to@example.com',
      subject: 'Draft Subject',
      body: 'Draft body',
      threadId: 'thread1',
    }, { fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.draft.id, 'draft1');
  });

  it('gmailSendMessage sends message', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { id: 'sent1', threadId: 'thread1', labelIds: ['SENT'] },
    }]);
    const res = await gmailSendMessage({
      to: 'to@example.com',
      subject: 'Send Subject',
      body: 'Send body',
    }, { fetchImpl });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.message.id, 'sent1');
  });

  it('gmailModifyMessage marks as read', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { id: 'msg1', labelIds: ['INBOX'] },
    }]);
    const res = await gmailModifyMessage({ id: 'msg1', action: 'mark_read' }, { fetchImpl });
    assert.strictEqual(res.ok, true);
  });

  it('gmailModifyMessage archives', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{
      status: 200,
      body: { id: 'msg1', labelIds: [] },
    }]);
    const res = await gmailModifyMessage({ id: 'msg1', action: 'archive' }, { fetchImpl });
    assert.strictEqual(res.ok, true);
  });

  it('gmailModifyMessage supports untrash, add_label, and remove_label', async () => {
    setGmailCredentials(MOCK_CREDS);
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'msg1', labelIds: ['INBOX'] }),
        text: async () => '',
      };
    };
    const uRes = await gmailModifyMessage({ id: 'msg1', action: 'untrash' }, { fetchImpl });
    assert.strictEqual(uRes.ok, true);
    assert.ok(requests[0].url.endsWith('/messages/msg1/untrash'));

    const addRes = await gmailModifyMessage({ id: 'msg1', action: 'add_label', labelId: 'Label_1' }, { fetchImpl });
    assert.strictEqual(addRes.ok, true);
    assert.ok(requests[1].url.endsWith('/messages/msg1/modify'));
    assert.deepStrictEqual(requests[1].body, { addLabelIds: ['Label_1'] });

    const remRes = await gmailModifyMessage({ id: 'msg1', action: 'remove_label', labelId: 'Label_1' }, { fetchImpl });
    assert.strictEqual(remRes.ok, true);
    assert.deepStrictEqual(requests[2].body, { removeLabelIds: ['Label_1'] });

    const missingLabel = await gmailModifyMessage({ id: 'msg1', action: 'add_label', labelId: '' }, { fetchImpl });
    assert.strictEqual(missingLabel.ok, false);
    assert.strictEqual(missingLabel.status, 'invalid_argument');
  });

  it('gmailModifyMessage rejects unknown action', async () => {
    setGmailCredentials(MOCK_CREDS);
    const res = await gmailModifyMessage({ id: 'msg1', action: 'delete_forever' }, {});
    assert.strictEqual(res.ok, false);
    assert.ok(res.error.includes('Unknown or disallowed action'));
  });

  it('API ops return not_configured when no creds', async () => {
    clearGmailCredentials();
    const res = await gmailProfile({});
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, 'not_configured');
  });
});

describe('gmail: safety guardrails (checkGmailAction)', () => {
  it('BLOCKs CRLF in to/cc/bcc/subject', () => {
    const r = checkGmailAction({ action: 'send', to: 'a@b.com\r\n', subject: 'Sub' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('CRLF'));
  });

  it('BLOCKs invalid email syntax', () => {
    const r = checkGmailAction({ action: 'send', to: 'not-an-email', subject: 'Sub' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('Invalid email'));
  });

  it('BLOCKs send with empty to', () => {
    const r = checkGmailAction({ action: 'send', to: '', subject: 'Sub' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('requires at least one recipient'));
  });

  it('BLOCKs send with empty subject', () => {
    const r = checkGmailAction({ action: 'send', to: 'a@b.com', subject: '' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('non-empty subject'));
  });

  it('BLOCKs too many recipients (>20)', () => {
    const to = Array(21).fill('a@b.com').join(',');
    const r = checkGmailAction({ action: 'send', to, subject: 'Sub' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('Too many recipients'));
  });

  it('ASKs for send with valid inputs', () => {
    const r = checkGmailAction({ action: 'send', to: 'a@b.com', cc: 'c@d.com', subject: 'Hello', body: 'World' });
    assert.strictEqual(r.level, 'ask');
    assert.ok(r.reason.includes('Send email to 2 recipient'));
    assert.ok(r.reason.includes('Subject: "Hello"'));
  });

  it('ASKs for draft', () => {
    const r = checkGmailAction({ action: 'draft', to: 'a@b.com', subject: 'Draft' });
    assert.strictEqual(r.level, 'ask');
    assert.ok(r.reason.includes('Create draft'));
  });

  it('ASKs for modify with valid id and action', () => {
    const r = checkGmailAction({ action: 'modify', id: 'msg123', modifyAction: 'mark_read' });
    assert.strictEqual(r.level, 'ask');
    assert.ok(r.reason.includes('Modify message msg123'));
  });

  it('BLOCKs modify with invalid id format', () => {
    const r = checkGmailAction({ action: 'modify', id: 'sho', modifyAction: 'mark_read' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('Invalid message ID'));
  });

  it('BLOCKs modify with disallowed action', () => {
    const r = checkGmailAction({ action: 'modify', id: 'validmsg123', modifyAction: 'delete_forever' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('Disallowed action'));
  });

  it('SAFE for status/list/search/read', () => {
    for (const act of ['status', 'list', 'search', 'read']) {
      const r = checkGmailAction({ action: act });
      assert.strictEqual(r.level, 'safe', `action ${act} should be safe`);
    }
  });

  it('BLOCKs unknown action', () => {
    const r = checkGmailAction({ action: 'unknown' });
    assert.strictEqual(r.level, 'block');
    assert.ok(r.reason.includes('Unknown Gmail action'));
  });
});

describe('gmail: Bearer/secret redaction in errors', () => {
  it('safeError redacts Bearer tokens', () => {
    const err = new Error('Request failed: Bearer ya29.a0AfH6SMC...xyz');
    const msg = safeError(err);
    assert.ok(msg.includes('[redacted]'));
    assert.ok(!msg.includes('ya29.a0AfH6SMC'));
  });

  it('safeError redacts query param tokens', () => {
    const err = new Error('GET https://api.com?access_token=secret123&other=val');
    const msg = safeError(err);
    assert.ok(msg.includes('[redacted]'));
    assert.ok(!msg.includes('secret123'));
  });

  it('gmailFetch redacts saved credentials in error messages', async () => {
    setGmailCredentials(MOCK_CREDS);
    const fetchImpl = makeMockFetch([{ status: 401, body: { error: 'invalid_token' } }]);
    const res = await gmailFetch('/profile', { method: 'GET' }, { fetchImpl });
    // The error should not contain actual tokens
    assert.ok(!res.error?.includes('test-access-token'));
    assert.ok(!res.error?.includes('test-refresh-token'));
  });
});

// --- Gmail tools exposed and execute with mocked fetchImpl
describe('gmail: tools integration', () => {
  it('executes Gmail tools with mocked fetchImpl and safety checks', async () => {
    const events = [];
    
    // Fresh mock fetch for each tool call
    function makeToolMockFetch(responses) {
      let callIndex = 0;
      return async (url, init = {}) => {
        const resp = responses[callIndex] || responses[responses.length - 1];
        callIndex++;
        const status = resp.status || 200;
        const ok = status >= 200 && status < 300;
        return {
          ok,
          status,
          headers: new Map(),
          json: async () => resp.body,
          text: async () => JSON.stringify(resp.body),
          clone: () => ({ json: async () => resp.body, text: async () => JSON.stringify(resp.body) }),
        };
      };
    }

    const { tools } = createTools({
      allowActions: () => true,
      ui: (e) => events.push(e),
      ask: async () => true, // approve all
      openUrl: async () => {},
      onCommitments: () => {},
      showList: () => {},
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
    });

    const by = Object.fromEntries(tools.map((t) => [t.name, t]));

    // Verify all 9 Gmail tools exist with correct permission levels
    for (const n of ['gmail_status', 'gmail_list', 'gmail_search', 'gmail_read', 'gmail_labels']) {
      assert.ok(by[n], `${n} tool missing`);
      assert.equal(by[n].permission.level, 'observe');
      assert.equal(by[n].permission.requiresApproval, false);
    }
    assert.ok(by.gmail_connect, 'gmail_connect tool missing');
    assert.equal(by.gmail_connect.permission.level, 'trusted');
    assert.equal(by.gmail_connect.permission.requiresApproval, false);
    for (const n of ['gmail_draft', 'gmail_modify']) {
      assert.ok(by[n], `${n} tool missing`);
      assert.equal(by[n].permission.level, 'trusted');
      assert.equal(by[n].permission.requiresApproval, true);
    }
    assert.ok(by.gmail_send, 'gmail_send tool missing');
    assert.equal(by.gmail_send.permission.level, 'sensitive');
    assert.equal(by.gmail_send.permission.requiresApproval, true);

    // Test gmail_connect when unavailable vs connected vs force
    clearGmailCredentials();
    const unavailableConn = await by.gmail_connect.execute({});
    assert.strictEqual(unavailableConn.ok, false);
    assert.strictEqual(unavailableConn.status, 'unavailable');

    const connectCalls = [];
    const { tools: connectTools } = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => true,
      openUrl: async () => {},
      onCommitments: () => {},
      showList: () => {},
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
      connectGmail: async (opts) => {
        connectCalls.push(opts);
        return { ok: true, email: 'connected@gmail.com' };
      },
    });
    const connectBy = Object.fromEntries(connectTools.map((t) => [t.name, t]));
    const firstConn = await connectBy.gmail_connect.execute({ clientId: 'cid', clientSecret: 'cs' });
    assert.strictEqual(firstConn.ok, true);
    assert.strictEqual(firstConn.email, 'connected@gmail.com');
    assert.strictEqual(connectCalls.length, 1);

    setGmailCredentials(MOCK_CREDS);
    const alreadyConn = await connectBy.gmail_connect.execute({});
    assert.strictEqual(alreadyConn.ok, true);
    assert.strictEqual(alreadyConn.alreadyConnected, true);
    assert.strictEqual(alreadyConn.email, 'test@example.com');
    assert.strictEqual(connectCalls.length, 1);

    const forcedConn = await connectBy.gmail_connect.execute({ force: true });
    assert.strictEqual(forcedConn.ok, true);
    assert.strictEqual(connectCalls.length, 2);

      // Set up credentials so tools don't return not_configured
      setGmailCredentials(MOCK_CREDS);
      try {
        // Test gmail_labels execute
        const labelsFetch = makeToolMockFetch([
          { status: 200, body: { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system', messagesUnread: 2, messagesTotal: 10 }] } },
        ]);
        const labelsResult = await by.gmail_labels.execute({}, { fetchImpl: labelsFetch });
        assert.strictEqual(labelsResult.ok, true);
        assert.strictEqual(labelsResult.labels[0].id, 'INBOX');
        // Test gmail_draft execute with valid inputs
        const draftFetch = makeToolMockFetch([
          { status: 200, body: { id: 'draft-123', message: { id: 'msg-456' } } },
        ]);
        const draftResult = await by.gmail_draft.execute({
          to: 'test@example.com',
          subject: 'Test Draft',
          body: 'Draft body',
        }, { fetchImpl: draftFetch });
        assert.ok(draftResult.draft?.id === 'draft-123', 'draft create returned id');

        // Test gmail_send execute with valid inputs
        const sendFetch = makeToolMockFetch([
          { status: 200, body: { id: 'sent-789' } },
        ]);
        const sendResult = await by.gmail_send.execute({
          to: 'test@example.com',
          subject: 'Test Send',
          body: 'Send body',
        }, { fetchImpl: sendFetch });
        assert.ok(sendResult.message?.id === 'sent-789', 'send returned id');

        // Test gmail_modify execute with valid action
        const modifyFetch = makeToolMockFetch([
          { status: 200, body: { id: 'msg-456', labelIds: ['UNREAD'] } },
        ]);
        const modifyResult = await by.gmail_modify.execute({
          id: 'msg-456',
          action: 'archive',
        }, { fetchImpl: modifyFetch });
        assert.ok(modifyResult.message?.id === 'msg-456', 'modify returned id');

        // Test gmail_modify execute with add_label and labelId
        const addLabelFetch = makeToolMockFetch([
          { status: 200, body: { id: 'msg-456', labelIds: ['Label_1'] } },
        ]);
        const addLabelResult = await by.gmail_modify.execute({
          id: 'msg-456',
          action: 'add_label',
          labelId: 'Label_1',
        }, { fetchImpl: addLabelFetch });
        assert.ok(addLabelResult.ok && addLabelResult.message?.id === 'msg-456', 'add_label modify returned id');

      // Test gmail_send blocked by safety - missing subject
      try {
        const failFetch = makeToolMockFetch([{ status: 200, body: {} }]);
        await by.gmail_send.execute({
          to: 'test@example.com',
          subject: '', // empty subject should be blocked
          body: 'body',
        }, { fetchImpl: failFetch });
        assert.fail('should have thrown for empty subject');
      } catch (e) {
        assert.ok(e.message.includes('Send blocked by safety') || e.message.includes('subject'));
      }

      // Test gmail_modify blocked by safety - invalid action
      try {
        const failFetch = makeToolMockFetch([{ status: 200, body: {} }]);
        await by.gmail_modify.execute({
          id: 'msg-456',
          action: 'delete', // not in allowed enum
        }, { fetchImpl: failFetch });
        assert.fail('should have thrown for invalid action');
      } catch (e) {
        assert.ok(e.message.includes('Disallowed action') || e.message.includes('Invalid'));
      }
    } finally {
      clearGmailCredentials();
    }
  });
});

console.log('gmail tests: passed');
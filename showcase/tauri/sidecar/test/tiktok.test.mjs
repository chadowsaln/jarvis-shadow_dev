// JARVIS V2 TikTok Core Module Offline Tests
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import http from 'node:http';

import {
  TikTokClient,
  findTikTokHelper,
  sanitizeTikTokResponse,
  setTikTokEnabled,
  setTikTokCredentials,
  clearTikTokCredentials,
  tiktokStatus,
  startTikTokOAuthFlow,
  ensureTikTokSession,
  tiktokCapabilities,
  tiktokProfile,
  tiktokVideos,
  tiktokAnalytics,
  tiktokVideoOEmbed,
} from '../tiktok.mjs';
import { checkTikTokAction } from '../safety.mjs';

function makeFakeHelperScript(lines) {
  // lines: array of JS objects to emit per request, or a function body string.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tiktok-fake-'));
  const script = path.join(dir, 'jarvis-tiktok');
  const body = Array.isArray(lines)
    ? `
const readline = require('node:readline');
const responses = ${JSON.stringify(lines)};
let i = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  const r = responses[Math.min(i++, responses.length - 1)];
  const out = typeof r === 'function' ? r : r;
  const payload = { ...out, id: msg.id ?? out.id ?? null };
  process.stdout.write(JSON.stringify(payload) + '\\n');
});
`
    : lines;
  fs.writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return { dir, script };
}

function cleanupFake(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

describe('sanitizeTikTokResponse', () => {
  it('redacts sensitive keys recursively and preserves safe fields', () => {
    const out = sanitizeTikTokResponse({
      ok: true,
      persist_refresh_token: 'rft.secret',
      nested: { access_token: 'act.secret', refreshToken: 'r2', keep: 'ok' },
      arr: [{ client_secret: 'cs' }, 'hello'],
    });
    assert.equal(out.persist_refresh_token, '[REDACTED]');
    assert.equal(out.nested.access_token, '[REDACTED]');
    assert.equal(out.nested.refreshToken, '[REDACTED]');
    assert.equal(out.nested.keep, 'ok');
    assert.equal(out.arr[0].client_secret, '[REDACTED]');
    assert.equal(out.arr[1], 'hello');
  });

  it('scrubs secret-like strings and extraSecrets', () => {
    const out = sanitizeTikTokResponse({
      message: 'failed Authorization: Bearer abc123 client_secret=shhh access_token=tok1',
      other: 'has my-extra-secret here',
    }, ['my-extra-secret']);
    assert(!JSON.stringify(out).includes('abc123'));
    assert(!JSON.stringify(out).includes('shhh'));
    assert(!JSON.stringify(out).includes('tok1'));
    assert(!JSON.stringify(out).includes('my-extra-secret'));
    assert.match(out.message, /\[redacted\]/i);
  });
});

describe('TikTokClient transport', () => {
  it('sends JSON-line requests and resolves matching responses', async () => {
    const { dir, script } = makeFakeHelperScript(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'capabilities') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, capabilities: { video_oembed: { supported: true } } }) + '\\n');
  } else if (msg.op === 'video_oembed') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, video: { url: msg.url, title: 'ok' } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: { kind: 'InvalidInput', detail: 'nope' } }) + '\\n');
  }
});
`);
    const client = new TikTokClient({ helper: script, timeoutMs: 2000 });
    try {
      const caps = await client.capabilities();
      assert.equal(caps.capabilities.video_oembed.supported, true);
      const vid = await client.getVideoOEmbed('https://www.tiktok.com/@a/video/1');
      assert.equal(vid.video.title, 'ok');
    } finally {
      client.close();
      cleanupFake(dir);
    }
  });

  it('rejects on helper error responses and surfaces sanitized message', async () => {
    const { dir, script } = makeFakeHelperScript(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: { kind: 'SessionExpired', detail: 'token expired Authorization: Bearer secret99' } }) + '\\n');
});
`);
    const client = new TikTokClient({ helper: script, timeoutMs: 2000, env: {} });
    try {
      await assert.rejects(() => client.authStatus(), (err) => {
        assert.equal(err.kind, 'SessionExpired');
        assert(!String(err.message).includes('secret99'));
        assert.match(String(err.message), /SessionExpired/);
        return true;
      });
    } finally {
      client.close();
      cleanupFake(dir);
    }
  });
});

describe('TikTok status/credentials', () => {
  beforeEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });
  afterEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });

  it('reports disabled/env/saved state and never exposes secrets', () => {
    setTikTokEnabled(false);
    const disabled = tiktokStatus({ helperPath: null, env: {} });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.configured, false);

    setTikTokEnabled(true);
    const fromEnv = tiktokStatus({
      helperPath: null,
      env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rt' },
    });
    assert.equal(fromEnv.enabled, true);
    assert.equal(fromEnv.configured, true);
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.hasClientKey, true);
    assert.equal(fromEnv.hasRefreshToken, true);
    assert(!('clientSecret' in fromEnv));
    assert(!('refreshToken' in fromEnv));

    setTikTokCredentials({ clientKey: 'k2', clientSecret: 's2', refreshToken: 'r2', openId: 'ou1', displayName: 'Alice' });
    const saved = tiktokStatus({ helperPath: null, env: {} });
    assert.equal(saved.source, 'saved');
    assert.equal(saved.openId, 'ou1');
    assert.equal(saved.displayName, 'Alice');
    assert.equal(saved.configured, true);
  });
});

describe('findTikTokHelper', () => {
  it('returns explicit path when executable exists, else null for missing path', () => {
    const { dir, script } = makeFakeHelperScript([]);
    try {
      assert.equal(findTikTokHelper({ JARVIS_TIKTOK_HELPER_PATH: script }), script);
      assert.equal(findTikTokHelper({ JARVIS_TIKTOK_HELPER_PATH: path.join(dir, 'nope') }), null);
    } finally {
      cleanupFake(dir);
    }
  });
});

describe('OAuth flow (mocked helper)', () => {
  beforeEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });
  afterEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });

  it('completes loopback OAuth flow and returns sanitized result', async () => {
    const { dir, script } = makeFakeHelperScript(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'auth_build_url') {
    // Echo redirect_uri back inside authorize_url so the test can call the local callback.
    const ru = encodeURIComponent(msg.redirect_uri || '');
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, authorize_url: 'https://example.test/auth?state=' + msg.state + '&redirect_uri=' + ru, state: msg.state }) + '\\n');
  } else if (msg.op === 'auth_exchange_code') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, status: { authenticated: true, open_id: 'ou_flow' }, open_id: 'ou_flow', persist_refresh_token: 'rft.secret' }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: { kind: 'InvalidInput', detail: 'unexpected ' + msg.op } }) + '\\n');
  }
});
`);
    const client = new TikTokClient({ helper: script, timeoutMs: 5000 });
    try {
      const res = await startTikTokOAuthFlow({
        clientKey: 'ck',
        clientSecret: 'cs',
        client,
        openUrl: async (url) => {
          const u = new URL(url);
          const redirect = new URL(u.searchParams.get('redirect_uri'));
          const state = u.searchParams.get('state');
          redirect.searchParams.set('code', 'code123');
          redirect.searchParams.set('state', state);
          const r = await fetch(redirect.toString());
          await r.text();
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.openId, 'ou_flow');
      assert.equal(res.refreshToken, 'rft.secret'); // returned for caller to persist
      assert.equal(res.status.authenticated, true);
    } finally {
      client.close();
      cleanupFake(dir);
    }
  });

  it('rejects on state mismatch and missing credentials', async () => {
    await assert.rejects(() => startTikTokOAuthFlow({ clientKey: '', clientSecret: 'x', openUrl: async () => {} }), /clientKey and clientSecret/);

    const { dir, script } = makeFakeHelperScript(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'auth_build_url') {
    const state = msg.state || ('st_' + Math.random().toString(16).slice(2));
    const ru = encodeURIComponent(msg.redirect_uri || '');
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, authorize_url: 'https://example.test/auth?state=' + state + '&redirect_uri=' + ru, state }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: { kind: 'InvalidInput', detail: 'unexpected ' + msg.op } }) + '\\n');
  }
});
`);
    const client = new TikTokClient({ helper: script, timeoutMs: 2000 });
    try {
      await assert.rejects(() => startTikTokOAuthFlow({
        clientKey: 'ck',
        clientSecret: 'cs',
        client,
        timeoutMs: 1000,
        openUrl: async (url) => {
          const u = new URL(url);
          const redirect = new URL(u.searchParams.get('redirect_uri'));
          redirect.searchParams.set('code', 'c');
          redirect.searchParams.set('state', 'WRONG');
          try { const r = await fetch(redirect.toString()); await r.text(); } catch {}
        },
      }), /state mismatch|Invalid TikTok OAuth state|OAuth timeout|did not return authorize_url|TikTok OAuth error/i);
    } finally {
      client.close();
      cleanupFake(dir);
    }
  });
});

describe('ensureTikTokSession and wrappers', () => {
  beforeEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });
  afterEach(() => {
    clearTikTokCredentials();
    setTikTokEnabled(true);
  });

  it('refreshes when status not authenticated and credentials exist', async () => {
    const { dir, script } = makeFakeHelperScript(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let refreshed = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'auth_status') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, status: { authenticated: refreshed, open_id: refreshed ? 'ou1' : null } }) + '\\n');
  } else if (msg.op === 'auth_refresh') {
    refreshed = true;
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, status: { authenticated: true, open_id: 'ou1' }, persist_refresh_token: 'rft.new' }) + '\\n');
  } else if (msg.op === 'capabilities') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, capabilities: { video_oembed: { supported: true } } }) + '\\n');
  } else if (msg.op === 'user_info') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, profile: { display_name: 'Alice', open_id: 'ou1' } }) + '\\n');
  } else if (msg.op === 'video_list') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, feed: { items: [{ id: '1' }, { id: '2' }], next_cursor: null } }) + '\\n');
  } else if (msg.op === 'video_query') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, videos: [{ id: msg.video_ids[0], view_count: 9 }] }) + '\\n');
  } else if (msg.op === 'video_oembed') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, video: { url: msg.url, title: 'T' } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: false, error: { kind: 'InvalidInput', detail: 'unexpected ' + msg.op } }) + '\\n');
  }
});
`);
    const client = new TikTokClient({ helper: script, timeoutMs: 2000 });
    try {
      const status = await ensureTikTokSession(client, { env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rft.old' } });
      assert.equal(status.authenticated, true);

      const caps = await tiktokCapabilities({ client });
      assert.equal(caps.ok, true);
      assert.equal(caps.capabilities.video_oembed.supported, true);

      const prof = await tiktokProfile({ client, env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rft.old' } });
      assert.equal(prof.profile.display_name, 'Alice');

      const vids = await tiktokVideos({ client, maxCount: 10, env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rft.old' } });
      assert.equal(vids.feed.items.length, 2);

      const queried = await tiktokVideos({ client, videoIds: ['777'], env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rft.old' } });
      assert.equal(queried.videos[0].view_count, 9);

      const analytics = await tiktokAnalytics({ client, maxCount: 5, env: { TIKTOK_CLIENT_KEY: 'ck', TIKTOK_CLIENT_SECRET: 'cs', TIKTOK_REFRESH_TOKEN: 'rft.old' } });
      assert.equal(analytics.ok, true);
      assert.equal(analytics.videoCount, 2);

      const oembed = await tiktokVideoOEmbed('https://www.tiktok.com/@a/video/1', { client });
      assert.equal(oembed.video.title, 'T');
    } finally {
      client.close();
      cleanupFake(dir);
    }
  });
});

describe('safety + tiktok module shape', () => {
  it('exposes the expected client API', () => {
    const c = new TikTokClient({ helperPath: '/nope' });
    assert(c instanceof TikTokClient);
    assert.equal(typeof c.capabilities, 'function');
    assert.equal(typeof c.getVideoOEmbed, 'function');
    assert.equal(typeof c.authBuildUrl, 'function');
    c.close();
  });

  it('safety checkTikTokAction is exported and usable', () => {
    assert.equal(checkTikTokAction({ action: 'status' }).level, 'safe');
  });
});

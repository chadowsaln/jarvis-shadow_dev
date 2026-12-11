// camelRun durable agents: the Managed Agents flow (environment, agent, session, message, follow-up) and its
// failure cases, against a local stand-in for https://run.camelai.com/anthropic. Run: node test/camelrun.test.mjs
//
// No key and no network: the stand-in speaks the same routes, SSE events and beta header as camelRun, so the
// real @anthropic-ai/sdk runs its own request building, streaming and parsing here. What it cannot prove is
// that camelRun itself answers; `npm run test:services` does that once CAMELRUN_API_KEY is set.
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  CAMELRUN_BASE_URL, CAMELRUN_BETA, CAMELRUN_MODEL, camelRunClient, camelRunModel, camelRunStatus, camelRunTurn,
  messageText, readCamelRunTurn, verifyCamelRun,
} from '../camelrun.mjs';

// Two turns of a session: the follow-up must answer on its own, after the first turn's events replay.
const TURNS = [
  { user: 'hello', reply: 'ready' },
  { user: 'again please', reply: 'again' },
];

const turnEvents = (n, turn) => [
  { id: `sevt_u${n}`, type: 'user.message', content: [{ type: 'text', text: turn.user }] },
  { id: `sevt_a${n}`, type: 'agent.message', processed_at: '2026-12-11T00:00:00Z', content: [{ type: 'text', text: turn.reply }, { type: 'redacted', redacted: true }] },
  { id: `sevt_i${n}`, type: 'session.status_idle', processed_at: '2026-12-11T00:00:01Z', stop_reason: { type: 'end_turn' }, stop_details: null },
];

// A stand-in for camelRun: the same paths, beta header and SSE shape. It emits a turn's events only after
// that turn's user.message arrives, and replays earlier turns on each new stream (as camelRun's history tail can).
function fakeCamelRun() {
  const requests = [];
  let messages = 0;
  let streams = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      const json = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method === 'POST' && url.pathname === '/v1/environments') return json({ id: 'env_test', type: 'environment', name: 'JARVIS V2' });
      if (req.method === 'POST' && url.pathname === '/v1/agents') return json({ id: 'agt_test', type: 'agent', name: 'JARVIS V2', version: 1 });
      if (req.method === 'POST' && url.pathname === '/v1/sessions') {
        return json({ id: 'sesn_test', type: 'session', status: 'idle', camelrun_agent_id: 'agt_test', camelrun_agent_key: 'cma_sesn_test' });
      }
      if (req.method === 'POST' && url.pathname === '/v1/sessions/sesn_test/events') {
        messages += 1;
        return json({ ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/v1/sessions/sesn_test/events/stream') {
        streams += 1;
        const turn = streams;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.flushHeaders();
        let closed = false;
        res.on('close', () => { closed = true; });
        const tick = setInterval(() => {
          if (closed) { clearInterval(tick); return; }
          if (messages < turn) return;
          clearInterval(tick);
          for (let n = 1; n <= turn; n++) {
            for (const event of turnEvents(n, TURNS[n - 1])) res.write(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
          }
          res.end();
        }, 5);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error' } }));
    });
  });
  return {
    requests,
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => { server.closeAllConnections?.(); server.close(); },
  };
}

// An event source the caller can end (or not) at will, shaped like the SDK's Stream.
const streamOf = (events) => ({ controller: { abort() {} }, async *[Symbol.asyncIterator]() { for (const e of events) yield e; } });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ---------- configuration ----------
assert.equal(CAMELRUN_BASE_URL, 'https://run.camelai.com/anthropic');
assert.ok(!CAMELRUN_BASE_URL.includes('/v1'), 'the SDK adds /v1 itself');
assert.ok(CAMELRUN_BASE_URL.startsWith('https://'));

const savedKey = process.env.CAMELRUN_API_KEY;
delete process.env.CAMELRUN_API_KEY;
assert.equal(camelRunStatus().configured, false);
assert.throws(() => camelRunClient(), /camelrun_api_key_missing/, 'no key means no client');
process.env.CAMELRUN_API_KEY = 'cr_live_env_only_key';
const status = camelRunStatus();
assert.equal(status.configured, true);
assert.equal(status.beta, CAMELRUN_BETA);
assert.ok(!JSON.stringify(status).includes('cr_live_env_only_key'), 'the key never reaches a status');
if (savedKey === undefined) delete process.env.CAMELRUN_API_KEY; else process.env.CAMELRUN_API_KEY = savedKey;

// The model is a setting: CAMELRUN_MODEL wins, the Claude default applies otherwise.
const savedModel = process.env.CAMELRUN_MODEL;
assert.equal(camelRunModel(), CAMELRUN_MODEL);
process.env.CAMELRUN_MODEL = 'azure/gpt-6-luna';
assert.equal(camelRunModel(), 'azure/gpt-6-luna');
assert.equal(camelRunStatus().model, 'azure/gpt-6-luna');
if (savedModel === undefined) delete process.env.CAMELRUN_MODEL; else process.env.CAMELRUN_MODEL = savedModel;

assert.throws(() => camelRunClient({ apiKey: 'k', baseURL: 'https://run.camelai.com/anthropic/v1' }), /camelrun_base_url_has_v1/);

assert.equal(messageText([{ type: 'text', text: 'a' }, { type: 'redacted', redacted: true }, { type: 'text', text: 'b' }]), 'ab');
assert.equal(messageText(null), '');

// ---------- the whole flow, through the real SDK ----------
const fake = fakeCamelRun();
const baseURL = await fake.start();
try {
  const client = camelRunClient({ apiKey: 'cr_live_test_key', baseURL });
  const result = await verifyCamelRun({ client, timeoutMs: 5000, prompt: TURNS[0].user, followUp: TURNS[1].user });
  assert.equal(result.ok, true);
  assert.equal(result.environmentId, 'env_test');
  assert.equal(result.agentId, 'agt_test');
  assert.equal(result.sessionId, 'sesn_test');
  assert.equal(result.firstReply, 'ready');
  assert.equal(result.followUpReply, 'again', 'the follow-up answers on its own: the first turn\'s replayed events are ignored');

  const paths = fake.requests.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(paths.slice(0, 3), ['POST /v1/environments', 'POST /v1/agents', 'POST /v1/sessions']);
  assert.equal(paths.filter((p) => p === 'GET /v1/sessions/sesn_test/events/stream').length, 2, 'one stream per turn');
  assert.equal(paths.filter((p) => p === 'POST /v1/sessions/sesn_test/events').length, 2, 'one message per turn');
  const firstStream = paths.indexOf('GET /v1/sessions/sesn_test/events/stream');
  const firstSend = paths.indexOf('POST /v1/sessions/sesn_test/events');
  assert.ok(firstStream < firstSend, 'the stream opens before the message goes out');

  for (const r of fake.requests) {
    assert.equal(r.headers.authorization, 'Bearer cr_live_test_key', `${r.method} ${r.path} authenticates with the tenant key`);
    assert.match(String(r.headers['anthropic-beta'] ?? ''), new RegExp(CAMELRUN_BETA), `${r.method} ${r.path} sends the managed-agents beta`);
  }

  const env = JSON.parse(fake.requests[0].body);
  assert.deepEqual(env.config, { type: 'cloud' }, 'a cloud environment');
  const agent = JSON.parse(fake.requests[1].body);
  assert.equal(agent.model, CAMELRUN_MODEL);
  assert.deepEqual(agent.tools, [{ type: 'agent_toolset_20260401' }]);
  const session = JSON.parse(fake.requests[2].body);
  assert.equal(session.agent, 'agt_test');
  assert.equal(session.environment_id, 'env_test');
  const sent = fake.requests.find((r) => r.method === 'POST' && r.path === '/v1/sessions/sesn_test/events');
  const firstMessage = JSON.parse(sent.body);
  assert.deepEqual(firstMessage.events, [{ type: 'user.message', content: [{ type: 'text', text: TURNS[0].user }] }]);
} finally {
  fake.close();
}

// ---------- a turn that must fail ----------
await assert.rejects(() => readCamelRunTurn(streamOf([{ id: 'e1', type: 'session.error', error: { type: 'billing_error' } }])), /camelrun_session_error:billing_error/);
await assert.rejects(() => readCamelRunTurn(streamOf([{ id: 'i1', type: 'session.status_idle', stop_reason: { type: 'retries_exhausted' } }])), /camelrun_stop_retries_exhausted/);
await assert.rejects(() => readCamelRunTurn(streamOf([{ id: 'i1', type: 'session.status_idle', stop_reason: { type: 'end_turn' } }])), /camelrun_reply_missing/);
await assert.rejects(() => readCamelRunTurn(streamOf([{ id: 'u1', type: 'user.message', content: [] }])), /camelrun_stream_ended/);

// An agent.message of an earlier turn never answers this one.
await assert.rejects(
  () => readCamelRunTurn(streamOf([{ id: 'old', type: 'agent.message', content: [{ type: 'text', text: 'stale' }] }, { id: 'i2', type: 'session.status_idle', stop_reason: { type: 'end_turn' } }]), { seenIds: new Set(['old']) }),
  /camelrun_reply_missing/,
);

// A stream that never reaches idle stops at the timeout and closes the connection.
let aborted = false;
const hang = { controller: { abort() { aborted = true; } }, async *[Symbol.asyncIterator]() { while (!aborted) await sleep(5); } };
await assert.rejects(() => readCamelRunTurn(hang, { timeoutMs: 30 }), /camelrun_turn_timeout/);
assert.equal(aborted, true, 'the timeout aborts the stream');

// An empty message never reaches the API.
await assert.rejects(() => camelRunTurn(camelRunClient({ apiKey: 'cr_live_test_key', baseURL: 'http://127.0.0.1:1' }), 'sesn_test', '   '), /camelrun_message_empty/);

console.log('camelrun.test.mjs: OK');

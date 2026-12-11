// Durable AI agents through camelRun's Claude Managed Agents API (beta managed-agents-2026-04-01).
//
// camelRun serves the Managed Agents API at https://run.camelai.com/anthropic/v1/*, so the official
// @anthropic-ai/sdk keeps its shapes: we change only the base URL (without the /v1 the SDK adds itself)
// and the key. That gets a cloud environment, a versioned agent and a long-lived session, and the session
// keeps its history: a follow-up message goes to the same session, not to a new one.
//
// Server only: the key is a camelRun tenant key (cr_live_…), read from CAMELRUN_API_KEY and never sent to
// the UI, logged or stored here. Without it nothing is created and nothing fails at import time; the rest
// of the sidecar runs as before.
import Anthropic from '@anthropic-ai/sdk';

// The camelRun origin, without /v1: the SDK appends /v1/agents, /v1/environments and so on.
export const CAMELRUN_BASE_URL = 'https://run.camelai.com/anthropic';
export const CAMELRUN_BETA = 'managed-agents-2026-04-01';
// A Claude model from camelRun's catalog (GET /v1/models); the session passes ids through to Claude.
export const CAMELRUN_MODEL = 'claude-sonnet-5-5';
// An agent's model is fixed before its first run, so it is also a setting: CAMELRUN_MODEL names another
// catalog id (or a camelRun one, `provider/model`, such as the model a free starter credit covers).
// A turn is one user.message and the events up to session.status_idle. A run can be slow: two minutes.
export const CAMELRUN_TURN_TIMEOUT_MS = 120000;

/** The tenant key, or ''. Server-only: callers must not pass it on to the panel. */
export function camelRunKey() {
  return String(process.env.CAMELRUN_API_KEY ?? '').trim();
}

/** The model new agents use: CAMELRUN_MODEL when set, else the Claude default. */
export function camelRunModel() {
  return String(process.env.CAMELRUN_MODEL ?? '').trim() || CAMELRUN_MODEL;
}

/** What can be shown in a status line: no key, ever. */
export function camelRunStatus() {
  return {
    provider: 'camelrun',
    configured: !!camelRunKey(),
    baseURL: CAMELRUN_BASE_URL,
    beta: CAMELRUN_BETA,
    model: camelRunModel(),
  };
}

/**
 * An Anthropic SDK client pointed at camelRun.
 *
 * `baseURL` must be the camelRun origin without /v1 (the SDK adds /v1 to every route); a value that already
 * has /v1 is refused here instead of sending /v1/v1/… to camelRun.
 */
export function camelRunClient({ apiKey = camelRunKey(), baseURL = CAMELRUN_BASE_URL, timeout = 60000 } = {}) {
  if (!apiKey) throw new Error('camelrun_api_key_missing');
  const base = String(baseURL).replace(/\/+$/, '');
  if (/\/v1(\/|$)/.test(base)) throw new Error('camelrun_base_url_has_v1');
  return new Anthropic({ apiKey, baseURL: base, timeout, maxRetries: 2 });
}

/** One cloud environment, one agent and one session, in that order (a session needs both ids). */
export async function createCamelRunSession(client, { name = 'JARVIS V2', model = camelRunModel(), metadata } = {}) {
  const environment = await client.beta.environments.create({ name, config: { type: 'cloud' }, ...(metadata ? { metadata } : {}) });
  const agent = await client.beta.agents.create({ name, model, tools: [{ type: 'agent_toolset_20260401' }] });
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: environment.id });
  return { environment, agent, session };
}

/** The text of an agent.message's content blocks, skipping redacted ones. */
export function messageText(content) {
  return (content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

/**
 * Read one turn from an already opened event stream.
 *
 * The caller opens the stream before the message goes out, so no event of the turn can be missed. The turn
 * ends at `session.status_idle`; an `error` event, an idle that is not `end_turn` (refusal, budget, retries,
 * a tool waiting for input) or an idle of a turn that wrote no `agent.message` fails instead of counting as a
 * reply. `seenIds` names events already read in this session (a stream may replay the history tail), and the
 * call adds what it read, so a follow-up turn does not reuse the previous turn's events.
 */
export async function readCamelRunTurn(events, { timeoutMs = CAMELRUN_TURN_TIMEOUT_MS, seenIds = new Set() } = {}) {
  const replies = [];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    events.controller?.abort?.();
  }, timeoutMs);
  timer.unref?.();
  try {
    for await (const event of events) {
      if (!event || seenIds.has(event.id)) continue;
      if (event.id) seenIds.add(event.id);
      if (event.type === 'agent.message') { replies.push(messageText(event.content)); continue; }
      if (event.type === 'session.error') throw new Error(`camelrun_session_error:${event.error?.type ?? 'unknown'}`);
      if (event.type === 'session.status_idle') {
        const stopReason = event.stop_reason?.type ?? 'unknown';
        if (stopReason !== 'end_turn') throw new Error(`camelrun_stop_${stopReason}`);
        const reply = replies.join('\n').trim();
        if (!reply) throw new Error('camelrun_reply_missing');
        return { reply, replies, stopReason, eventId: event.id };
      }
    }
    if (timedOut) throw new Error('camelrun_turn_timeout');
    throw new Error('camelrun_stream_ended');
  } finally {
    clearTimeout(timer);
  }
}

/** Send one user.message into an existing session and wait for its reply. */
export async function camelRunTurn(client, sessionId, text, { timeoutMs = CAMELRUN_TURN_TIMEOUT_MS, seenIds = new Set() } = {}) {
  if (!String(text ?? '').trim()) throw new Error('camelrun_message_empty');
  // Open the stream first, then send, then read: an event sent between the two is buffered, never lost.
  const events = await client.beta.sessions.events.stream(sessionId);
  await client.beta.sessions.events.send(sessionId, { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] });
  return readCamelRunTurn(events, { timeoutMs, seenIds });
}

/**
 * The whole check: create the environment, agent and session, say hello, then follow up in the same session.
 * Both turns must answer with an agent.message and reach an idle `end_turn`; anything else throws.
 */
export async function verifyCamelRun({
  client = camelRunClient(), name = 'JARVIS V2 check', model = camelRunModel(),
  prompt = 'Reply with the single word: ready', followUp = 'Reply with the single word: again',
  timeoutMs = CAMELRUN_TURN_TIMEOUT_MS,
} = {}) {
  const { environment, agent, session } = await createCamelRunSession(client, { name, model });
  const seenIds = new Set();
  const first = await camelRunTurn(client, session.id, prompt, { timeoutMs, seenIds });
  const second = await camelRunTurn(client, session.id, followUp, { timeoutMs, seenIds });
  return {
    ok: true,
    environmentId: environment.id,
    agentId: agent.id,
    sessionId: session.id,
    firstReply: first.reply,
    followUpReply: second.reply,
  };
}

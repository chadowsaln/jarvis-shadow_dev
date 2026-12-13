// Context management utilities for the agent core (Batch 1, V2.5/Desired Tech #1).
// Composes with existing store helpers (fitContext, approxTokens, forProvider) without duplicating them.
//
// Two rules come from docs/desired-tech/01-context-awareness.md:
//  - the newest turns are never dropped by relevance selection (`protectRecent`), so a long conversation stays
//    coherent even when a smaller budget is requested;
//  - a fact that the rolling summary already states is not injected a second time.

import { approxTokens, fitContext, forProvider, isSummary } from '../store.mjs';

/** How many of the newest messages relevance selection always keeps. */
export const PROTECT_RECENT = 6;

export function estimateTokens(messages) {
  return approxTokens(messages || []);
}

/**
 * Budget messages to a token ceiling using existing fitContext behavior.
 * @param {Array} messages
 * @param {{ budgetTokens?: number, force?: boolean, replyReserveTokens?: number }} opts
 */
export function budgetMessages(messages, opts = {}) {
  const rawBudget = opts.budgetTokens ?? opts.budget ?? process.env.ROAMIES_CONTEXT_BUDGET ?? 24000;
  const budgetTokens = Number(rawBudget);
  const rawReserve = opts.replyReserveTokens ?? opts.replyReserve ?? 0;
  const reserve = Number(rawReserve);
  const ceiling = Math.max(500, (Number.isFinite(budgetTokens) ? budgetTokens : 24000) - (Number.isFinite(reserve) ? reserve : 0));
  return fitContext(messages || [], { budgetTokens: ceiling, force: !!opts.force });
}

const messageText = (m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''));
const normalizeText = (value) => String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const isSummaryMessage = (m) => {
  if (typeof m?.content !== 'string') return false;
  return isSummary(m) || m.content.trimStart().startsWith('[Summary of the earlier conversation');
};

/**
 * Select context relevant to a query/intent. Deterministic heuristic baseline:
 * keeps system/most recent messages and messages containing overlapping terms.
 *
 * The newest `protectRecent` messages are kept unconditionally whenever the cap has room for them; when the
 * budget is tiny, at most two slots are still left for scored history so a relevant old turn or the system
 * prompt is not pushed out. Output keeps the original order.
 */
export function selectRelevantContext(messages = [], { query = '', intent = null, maxMessages = 40, protectRecent = PROTECT_RECENT } = {}) {
  if (!Array.isArray(messages)) return [];
  const cap = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(maxMessages) || 40)));
  if (messages.length <= cap) return messages.slice();

  const terms = String(query || intent?.text || '').toLowerCase().split(/[^a-z0-9\u0600-\u06ff]+/).filter((t) => t.length > 2);
  const scored = messages.map((m, i) => {
    const lower = messageText(m).toLowerCase();
    let score = i / Math.max(1, messages.length); // recency bias
    if (m?.role === 'system') score += 5;
    if (m?.role === 'tool') score += 0.2;
    for (const t of terms) if (lower.includes(t)) score += 0.6;
    if (intent?.category === 'memory' && /remember|memory|fact|commitment/.test(lower)) score += 0.8;
    return { m, i, score };
  });

  // Newest turns first: never dropped. Keep two slots for relevance when the cap can afford it.
  let recentKeep = Math.min(Math.max(1, Math.floor(Number(protectRecent) || PROTECT_RECENT)), cap, messages.length);
  if (cap >= 3 && cap - recentKeep < 2) recentKeep = Math.max(1, cap - 2);
  const picked = new Set();
  for (let i = messages.length - recentKeep; i < messages.length; i++) picked.add(i);

  scored.sort((a, b) => b.score - a.score || b.i - a.i);
  for (const { i } of scored) {
    if (picked.size >= cap) break;
    picked.add(i);
  }
  return messages.filter((_, i) => picked.has(i));
}

/**
 * Drops facts whose text the rolling summary already states verbatim, so the model is not told the same thing
 * twice in one prompt. Facts may be strings or objects with `.text`; the original objects come back.
 */
export function deduplicateFactsAgainstSummary(facts = [], messages = []) {
  const list = Array.isArray(facts) ? facts : [];
  if (!list.length) return [];
  const summaries = (Array.isArray(messages) ? messages : [])
    .filter(isSummaryMessage)
    .map((m) => normalizeText(m.content));
  if (!summaries.length) return list.slice();
  return list.filter((fact) => {
    const text = normalizeText(typeof fact === 'string' ? fact : fact?.text);
    if (!text) return true;
    return !summaries.some((summary) => summary.includes(text));
  });
}

const TIMED_OUT = Symbol('memory-context-timeout');

/**
 * Wraps a `memorySearch` (the FTS5 one in memory.mjs) so a prompt build can ask for relevant memories under a
 * hard time budget: past `budgetMs` the memory lookup is abandoned and the turn goes on without it.
 */
export function createMemoryContextAdapter({ memorySearch, budgetMs = 50 } = {}) {
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : 50;
  return {
    budgetMs: budget,
    /** @returns {Promise<{ memories: Array, elapsedMs: number, timedOut: boolean, budgetMs: number }>} */
    async retrieve(query, { category = null, limit = 8, maxStaleMs = null, now } = {}) {
      const text = String(query ?? '').trim();
      if (typeof memorySearch !== 'function' || !text) return { memories: [], elapsedMs: 0, timedOut: false, budgetMs: budget };
      const started = globalThis.performance?.now?.() ?? Date.now();
      const elapsed = () => Math.round((globalThis.performance?.now?.() ?? Date.now()) - started);
      let timer = null;
      // No unref: the budget must still fire when nothing else is pending, or the turn would hang.
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), budget);
      });
      let result;
      try {
        result = await Promise.race([
          Promise.resolve().then(() => memorySearch({ query: text, category, limit, maxStaleMs, ...(now ? { now } : {}) })),
          timeout,
        ]);
      } catch {
        result = [];
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (result === TIMED_OUT) return { memories: [], elapsedMs: elapsed(), timedOut: true, budgetMs: budget };
      return { memories: Array.isArray(result) ? result : [], elapsedMs: elapsed(), timedOut: false, budgetMs: budget };
    },
  };
}

/** Provider-safe history conversion (delegates to store.forProvider). */
export function adaptHistoryForProvider(messages, from, to) {
  return forProvider(messages || [], from, to);
}

/** Compose selection + budgeting for a single context preparation step. */
export function prepareContext(messages, { query = '', intent = null, budgetTokens, replyReserveTokens, maxMessages = 40, force = false, protectRecent = PROTECT_RECENT } = {}) {
  const selected = selectRelevantContext(messages, { query, intent, maxMessages, protectRecent });
  const fitted = budgetMessages(selected, { budgetTokens, replyReserveTokens, force });
  return {
    messages: fitted,
    stats: {
      inputMessages: Array.isArray(messages) ? messages.length : 0,
      selectedMessages: selected.length,
      outputMessages: Array.isArray(fitted) ? fitted.length : 0,
      estimatedTokens: estimateTokens(fitted),
    },
  };
}

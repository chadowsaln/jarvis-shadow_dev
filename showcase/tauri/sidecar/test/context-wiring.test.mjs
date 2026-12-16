// Context awareness wiring (Desired Tech #1): relevance selection before the budget, newest turns protected, and
// a fact already stated in the folded summary never injected twice. Also checks sidekick.mjs is really wired.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-context-wiring-'));
process.env.ROAMIES_DATA_DIR = tmpBase;

const { selectRelevantContext, deduplicateFactsAgainstSummary } = await import('../agentcore/context.mjs');
const store = await import('../store.mjs');
const { fitContext } = store;

try {
  // ---- 200+ messages: the newest six turns and relevant older turns survive, old filler does not ----
  const messages = [];
  for (let i = 0; i < 220; i++) {
    const role = i % 2 ? 'assistant' : 'user';
    const content = i === 30
      ? 'Reminder: the Zurich relocation plan needs a moving company and a timeline.'
      : `Filler turn ${i} about routine work and unrelated topics.`;
    messages.push({ role, content });
  }
  const selected = selectRelevantContext(messages, { query: 'Zurich relocation plan', maxMessages: 60, protectRecent: 6 });
  assert.equal(selected.length, 60, 'the cap is respected');
  const at = (m) => messages.indexOf(m);
  const picked = selected.map(at);
  for (let i = messages.length - 6; i < messages.length; i++) assert.ok(picked.includes(i), `newest message ${i} is kept`);
  assert.ok(picked.includes(30), 'the relevant old turn survives');
  assert.ok(!picked.includes(100), 'an irrelevant old message is dropped');
  assert.deepEqual(picked, [...picked].sort((a, b) => a - b), 'history order is preserved');
  assert.equal(new Set(picked).size, picked.length, 'no message twice');

  // Then the token budget: it may trim the oldest, never the newest turns.
  const fitted = fitContext(selected, { budgetTokens: 800 });
  assert.ok(fitted.length < selected.length, 'a tight budget trims the front');
  for (const m of messages.slice(-6)) {
    assert.ok(fitted.some((f) => f.content === m.content || String(f.content).endsWith(m.content)), `newest "${m.content}" survives the budget`);
  }
  const longFitted = fitContext(selected, { budgetTokens: 100_000 });
  assert.equal(longFitted.length, selected.length, 'a roomy budget keeps the whole selection');
  console.log('context-wiring: relevance selection + budget on 220 messages: passed');

  // ---- A fact already in the folded summary is not injected a second time ----
  await store.clearFacts();
  const inSummary = await store.addFact('Ken edits videos in Final Cut Pro');
  const other = await store.addFact('Ken lives in Berlin');
  const third = await store.addFact('Ken runs a homelab on Debian');

  const summaryText = `${store.SUMMARY_HEAD}\nKen edits videos in Final Cut Pro and travels often for work.`;
  const summaryMessages = [{ role: 'user', content: summaryText }];

  assert.equal(store.pickFacts('', 40).length, 3, 'without a summary every fact is offered');
  const pickedFacts = store.pickFacts('', 40, { summaryText });
  assert.deepEqual(pickedFacts.map((f) => f.id).sort(), [other.id, third.id].sort(), 'the summarised fact is left out');
  assert.ok(!pickedFacts.some((f) => f.id === inSummary.id));

  const deduped = deduplicateFactsAgainstSummary([inSummary, other], summaryMessages);
  assert.deepEqual(deduped.map((f) => f.id), [other.id], 'the helper agrees with pickFacts');
  assert.deepEqual(deduplicateFactsAgainstSummary([inSummary, other], [{ role: 'user', content: 'nothing folded' }]).length, 2);
  assert.deepEqual(deduplicateFactsAgainstSummary([], summaryMessages), []);
  console.log('context-wiring: facts vs folded summary are never duplicated: passed');

  // ---- sidekick.mjs wires it in: import, selection before fitContext, logged stats, summary-aware facts ----
  const side = await fsp.readFile(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /import \{[^}]*deduplicateFactsAgainstSummary[^}]*selectRelevantContext[^}]*\} from '\.\/agentcore\/context\.mjs'/, 'context helpers are imported');
  assert.match(side, /const selected = selectContextMessages\(msgs\);/, 'selection runs before the budget');
  assert.match(side, /fitContext\(selected, \{ budgetTokens: requestBudget\(\), force: o\?\.force \}\)/, 'the budget is applied to the selection');
  assert.match(side, /selectRelevantContext\(head, \{ query: latestRequestText\(msgs\), maxMessages, protectRecent \}\)/, 'the query is the newest user text, 60 messages, newest 6 protected');
  assert.match(side, /const head = msgs\.slice\(0, request \+ 1\), tail = msgs\.slice\(request \+ 1\);/, "this turn's tool rounds are kept whole");
  assert.match(side, /return \[\.\.\.head\.filter\(\(_, i\) => picked\.has\(i\)\), \.\.\.tail\]/, 'history selection plus the current turn');
  assert.match(side, /logLine\('context_select', \{ before: msgs\.length, after: selected\.length, fitted: fitted\.length \}\)/, 'pruning is logged');
  assert.match(side, /pickFacts\(context, 40, \{ summaryText \}\)/, 'live-state facts know the summary');
  assert.match(side, /deduplicateFactsAgainstSummary\(chosen, summaryMessages\)/, 'and are filtered against it');
  assert.match(side, /const summaryMessages = msgs\s*\.filter\(\(m\) => typeof m\?\.content === 'string' && m\.content\.includes\(SUMMARY_HEAD\)\)/, 'summary messages are found by their marker');
  assert.match(side, /\.map\(\(m\) => \(isSummary\(m\) \? m : \{ \.\.\.m, content: m\.content\.slice/, 'a trimmed summary keeps its marker for the filter');
  console.log('context-wiring: sidekick.mjs wiring: passed');

  console.log('context-wiring tests: all passed');
} finally {
  await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

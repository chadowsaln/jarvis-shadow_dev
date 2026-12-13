// Wave 2C — Proactive Self-Learning (Desired Tech Plan #4, Steps 2, 4, 5).
// Tests: approval-gated preferences, suggestion feedback/backoff, and detectPatterns threshold.
// Run: node test/proactive-learning.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProactiveScheduler,
  ProactiveAgent,
} from '../proactive/index.mjs';
import { EpisodicMemory } from '../memory/episodic.mjs';
import { SemanticMemory } from '../memory/semantic.mjs';

const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-proactive-learning-'));

try {
  const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic') });
  const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic') });
  const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive'), persist: false });
  await episodic.initialize();
  await semantic.initialize();
  await scheduler.initialize();

  const agent = new ProactiveAgent({
    episodic,
    semantic,
    scheduler,
    enabled: true,
    suggestionThreshold: 0.7,
    quietHours: { enabled: false },
  });
  await agent.initialize();

  // ------------------------------------------------------------
  // Feature 1: Approval-gated preferences
  // ------------------------------------------------------------
  {
    // Propose a normal preference: starts as 'pending', NOT active.
    const proposed = agent.proposePreference({
      id: 'pref_morning_brief',
      key: 'morning_briefing',
      value: true,
      reason: 'User likes a morning summary',
      source: 'observation',
    });
    assert.equal(proposed.ok, true);
    assert.equal(proposed.preference.status, 'pending');
    assert.equal(proposed.preference.key, 'morning_briefing');
    assert.equal(proposed.preference.value, true);

    // Pending must not appear in active preferences.
    assert.deepEqual(agent.getActivePreferences(), []);
    const pending = agent.listPendingPreferences();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, 'pref_morning_brief');
    assert.equal(pending[0].status, 'pending');

    // Approve: moves to active, pending empties.
    const approved = agent.approvePreference('pref_morning_brief');
    assert.equal(approved.ok, true);
    assert.equal(approved.preference.status, 'approved');
    assert.deepEqual(agent.getActivePreferences(), [approved.preference]);
    assert.deepEqual(agent.listPendingPreferences(), []);

    // Reject another preference.
    const rejected = agent.proposePreference({
      key: 'dark_mode',
      value: true,
    });
    assert.equal(rejected.ok, true);
    assert.equal(rejected.preference.status, 'pending');
    const rej = agent.rejectPreference(rejected.preference.id);
    assert.equal(rej.ok, true);
    assert.equal(rej.preference.status, 'rejected');
    assert.deepEqual(agent.getActivePreferences().length, 1); // only morning_briefing
    assert.deepEqual(agent.listPendingPreferences().length, 0);

    // Approve/reject unknown id returns not-found.
    assert.equal(agent.approvePreference('does_not_exist').ok, false);
    assert.equal(agent.rejectPreference('does_not_exist').ok, false);
    assert.equal(agent.approvePreference('does_not_exist').error, 'Preference not found');

    // Missing key throws.
    assert.throws(() => agent.proposePreference({ value: 'x' }), /preference key is required/);

    // Secret-like values are rejected outright and never stored.
    const secretCases = [
      { key: 'openai_api_key', value: 'sk-1234567890abcdefghijklmnop' },
      { key: 'google_key', value: 'AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      { key: 'github_token', value: 'ghp_oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      { key: 'db_password', value: 'hunter2' },
      { key: 'token', value: 'abcd1234' },
    ];
    for (const c of secretCases) {
      const r = agent.proposePreference(c);
      assert.equal(r.ok, false, `should reject ${c.key}`);
      assert.match(r.error, /secret-like|password|api_key|token/i);
    }
    // A secret-like attempt must not appear anywhere (pending or active).
    assert.deepEqual(agent.listPendingPreferences().length, 0);
    assert.deepEqual(agent.getActivePreferences().length, 1);

    // Non-secret preferences with 'password' substring in value but benign key are allowed
    // (only secret-like keys OR secret value prefixes are rejected).
    const benign = agent.proposePreference({ key: 'favorite_website', value: 'https://example.com' });
    assert.equal(benign.ok, true);
    assert.equal(benign.preference.status, 'pending');

    console.log('approval-gated preferences: passed');
  }

  // ------------------------------------------------------------
  // Feature 2: Suggestion feedback tracking + backoff threshold
  // ------------------------------------------------------------
  {
    const s = new ProactiveScheduler({ persist: false });

    // No feedback yet: no backoff, effectiveThreshold = base.
    let stats = s.getFeedbackStats();
    assert.equal(stats.total, 0);
    assert.equal(stats.accepted, 0);
    assert.equal(stats.rejected, 0);
    assert.equal(stats.acceptanceRate, 0);
    assert.equal(stats.backoffActive, false);
    assert.equal(stats.effectiveThreshold, 0.7);

    // Record mixed feedback below the backoff trigger threshold (total < 4).
    s.recordSuggestionFeedback('s1', true);
    s.recordSuggestionFeedback('s2', false);
    s.recordSuggestionFeedback('s3', true);
    stats = s.getFeedbackStats();
    assert.equal(stats.total, 3);
    assert.equal(stats.accepted, 2);
    assert.equal(stats.rejected, 1);
    assert.equal(stats.acceptanceRate, 2 / 3);
    assert.equal(stats.backoffActive, false);

    // Record enough rejections to cross total >= 4 with acceptanceRate < 0.35 -> backoff active.
    s.recordSuggestionFeedback('s4', false);
    s.recordSuggestionFeedback('s5', false);
    stats = s.getFeedbackStats();
    assert.equal(stats.total, 5);
    assert.equal(stats.accepted, 2);
    assert.equal(stats.rejected, 3);
    assert.equal(stats.acceptanceRate, 0.4); // 2/5 = 0.4, NOT < 0.35 -> no backoff yet
    assert.equal(stats.backoffActive, false);

    // Push acceptance rate under 0.35 with total >= 4.
    s.recordSuggestionFeedback('s6', false);
    stats = s.getFeedbackStats();
    assert.equal(stats.total, 6);
    assert.equal(stats.accepted, 2);
    assert.equal(stats.rejected, 4);
    assert.ok(stats.acceptanceRate < 0.35, `acceptanceRate ${stats.acceptanceRate} should be < 0.35`);
    assert.equal(stats.backoffActive, true);
    assert.ok(stats.effectiveThreshold > 0.7, 'effective threshold should be raised during backoff');
    assert.ok(stats.effectiveThreshold <= 0.95, 'effective threshold capped at 0.95');

    // Same on the agent (shares the backoff semantics).
    const a2 = new ProactiveAgent({ episodic, semantic, scheduler, enabled: true, suggestionThreshold: 0.6, quietHours: { enabled: false } });
    await a2.initialize();
    for (let i = 0; i < 4; i++) {
      a2.recordSuggestionFeedback(`fb_${i}`, false);
    }
    const aStats = a2.getFeedbackStats();
    assert.equal(aStats.total, 4);
    assert.equal(aStats.accepted, 0);
    assert.equal(aStats.acceptanceRate, 0);
    assert.equal(aStats.backoffActive, true);
    assert.ok(aStats.effectiveThreshold > 0.6, 'agent backoff should raise threshold above base 0.6');
    assert.equal(typeof a2.getEffectiveThreshold(), 'number');

    console.log('suggestion feedback + backoff: passed');
  }

  // ------------------------------------------------------------
  // Feature 3: detectPatterns threshold >= 3 => suggest_skill with requiresApproval: true
  // ------------------------------------------------------------
  {
    const toolSequence = ['exa_search', 'write_file'];
    // Record the same recurring sequence 4 times (>= 3).
    for (let i = 0; i < 4; i++) {
      await agent.recordToolUsage('exa_search', { query: 'rust async' }, true, { toolSequence });
      await agent.recordToolUsage('write_file', { path: '~/notes.md' }, true, { toolSequence });
    }

    const analysis = await agent.analyzeContext({ ignoreQuietHours: true, minConfidence: 0 });
    const workflow = analysis.suggestions.find((sugg) => sugg.action === 'suggest_skill');
    assert.ok(workflow, 'expect a suggest_skill workflow suggestion for >= 3 repeats');
    assert.equal(workflow.requiresApproval, true, 'workflow suggestion must require approval (never auto-save)');
    assert.ok(workflow.metadata.tools.includes('exa_search'));
    assert.ok(workflow.metadata.count >= 3);

    // A below-threshold sequence (2 repeats) must NOT produce a suggestion.
    const episodic2 = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic2') });
    await episodic2.initialize();
    const agent2 = new ProactiveAgent({ episodic: episodic2, semantic, scheduler, enabled: true, quietHours: { enabled: false } });
    await agent2.initialize();
    for (let i = 0; i < 2; i++) {
      await agent2.recordToolUsage('other_tool', {}, true, { toolSequence: ['a', 'b'] });
    }
    const analysis2 = await agent2.analyzeContext({ ignoreQuietHours: true, minConfidence: 0 });
    assert.equal(analysis2.suggestions.find((sugg) => sugg.action === 'suggest_skill'), undefined, '2 repeats must not suggest a skill');

    agent.stop();
    agent2.stop();

    console.log('detectPatterns threshold >= 3 with requiresApproval: passed');
  }

  console.log('proactive-learning tests: all passed');
} finally {
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

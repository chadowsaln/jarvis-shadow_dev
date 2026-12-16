// Proactive Agent Tests (V2.6): Covers daily consolidation, quiet hours, rate limits/backoff, clean shutdown.
// Run: node test/proactive.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProactiveScheduler,
  ProactiveAgent,
  isProactiveEnabled,
} from '../proactive/index.mjs';
import { EpisodicMemory } from '../memory/episodic.mjs';
import { SemanticMemory } from '../memory/semantic.mjs';
import { getMemoryConsolidator } from '../memory/consolidation.mjs';

const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-proactive-test-'));

try {
  // -----------------------------------------------------------------------
  // Test 1: isProactiveEnabled flag parsing
  // -----------------------------------------------------------------------
  {
    assert.equal(isProactiveEnabled({}), false);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: '1' }), true);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: 'true' }), true);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: 'yes' }), true);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: 'on' }), true);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: '0' }), false);
    assert.equal(isProactiveEnabled({ JARVIS_PROACTIVE: 'false' }), false);
    assert.equal(isProactiveEnabled({ ROAMIES_PROACTIVE: '1' }), true);
    console.log('isProactiveEnabled flag parsing: passed');
  }

  // -----------------------------------------------------------------------
  // Test 2: ProactiveAgent registers daily consolidation task on initialize
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic1') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic1') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive1'), persist: false });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
    });
    await agent.initialize();

    // Check that consolidation task was registered
    const task = scheduler.getTask('daily_memory_consolidation');
    assert.ok(task, 'Daily consolidation task should be registered');
    assert.equal(task.schedule, '@daily');
    assert.equal(task.name, 'Daily Memory Consolidation');
    assert.ok(typeof task.action === 'function', 'Task action should be a function');

    // Running the task should work (may process 0 episodes if none)
    const runResult = await scheduler.runTaskNow('daily_memory_consolidation');
    assert.equal(runResult.ok, true);
    assert.ok(runResult.result !== undefined);

    agent.stop();
    scheduler.clearAll();
    console.log('Daily consolidation task registration: passed');
  }

  // -----------------------------------------------------------------------
  // Test 3: onNotify callback receives consolidation and suggestion events
  // -----------------------------------------------------------------------
  {
    const notifyEvents = [];
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic2') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic2') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive2'), persist: false });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
      onNotify: (event) => notifyEvents.push(event),
    });
    await agent.initialize();

    // Run consolidation task to trigger notification
    await scheduler.runTaskNow('daily_memory_consolidation');

    // Wait a bit for async notification
    await new Promise((r) => setTimeout(r, 50));

    // Check consolidation notification was sent
    const consolidationNotify = notifyEvents.find(e => e.type === 'consolidation');
    assert.ok(consolidationNotify, 'Should receive consolidation notification');
    assert.equal(consolidationNotify.success, true);
    assert.ok(consolidationNotify.message.includes('Memory consolidation'));

    // Trigger suggestions by recording tool usage pattern
    const toolSequence = ['exa_search', 'write_file'];
    for (let i = 0; i < 4; i++) {
      await agent.recordToolUsage('exa_search', { query: 'test' }, true, { toolSequence });
      await agent.recordToolUsage('write_file', { path: '~/notes.md' }, true, { toolSequence });
    }

    const analysis = await agent.analyzeContext({ ignoreQuietHours: true, minConfidence: 0 });
    assert.ok(analysis.suggestions.length > 0);

    // Wait for suggestion notification
    await new Promise((r) => setTimeout(r, 50));

    const suggestionNotify = notifyEvents.find(e => e.type === 'suggestions');
    assert.ok(suggestionNotify, 'Should receive suggestions notification');
    assert.ok(suggestionNotify.suggestions.length > 0);

    agent.stop();
    scheduler.clearAll();
    console.log('onNotify callback: passed');
  }

  // -----------------------------------------------------------------------
  // Test 4: Quiet hours respected
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic3') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic3') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive3'), persist: false });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    // Quiet hours: 23:00-07:00
    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { start: 23, end: 7 },
    });
    await agent.initialize();

    // Test at 02:00 (quiet hour)
    const quietDate = new Date();
    quietDate.setHours(2, 0, 0, 0);
    const quietResult = await agent.analyzeContext({ now: quietDate, ignoreQuietHours: false });
    assert.equal(quietResult.quiet, true);
    assert.equal(quietResult.suggestions.length, 0);

    // Test at 14:00 (active hour)
    const activeDate = new Date();
    activeDate.setHours(14, 0, 0, 0);
    const activeResult = await agent.analyzeContext({ now: activeDate, ignoreQuietHours: false });
    assert.equal(activeResult.quiet, false);
    // May have suggestions or not, but not quiet

    // Test with ignoreQuietHours: true
    const forcedResult = await agent.analyzeContext({ now: quietDate, ignoreQuietHours: true });
    assert.equal(forcedResult.quiet, false);

    // Test quiet hours disabled
    const agentNoQuiet = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
    });
    await agentNoQuiet.initialize();
    const noQuietResult = await agentNoQuiet.analyzeContext({ now: quietDate, ignoreQuietHours: false });
    assert.equal(noQuietResult.quiet, false);

    agent.stop();
    agentNoQuiet.stop();
    scheduler.clearAll();
    console.log('Quiet hours: passed');
  }

  // -----------------------------------------------------------------------
  // Test 5: Rate limits / backoff based on suggestion feedback
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic4') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic4') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive4'), persist: false });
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

    // No feedback yet: no backoff
    let stats = agent.getFeedbackStats();
    assert.equal(stats.backoffActive, false);
    assert.equal(stats.effectiveThreshold, 0.7);

    // Record mixed feedback below backoff threshold (total < 4)
    agent.recordSuggestionFeedback('s1', true);
    agent.recordSuggestionFeedback('s2', false);
    agent.recordSuggestionFeedback('s3', true);
    stats = agent.getFeedbackStats();
    assert.equal(stats.total, 3);
    assert.equal(stats.backoffActive, false);

    // Record enough rejections to trigger backoff (total >= 4, acceptanceRate < 0.35)
    agent.recordSuggestionFeedback('s4', false);
    agent.recordSuggestionFeedback('s5', false);
    agent.recordSuggestionFeedback('s6', false);
    stats = agent.getFeedbackStats();
    assert.equal(stats.total, 6);
    assert.ok(stats.acceptanceRate < 0.35);
    assert.equal(stats.backoffActive, true);
    assert.ok(stats.effectiveThreshold > 0.7);
    assert.ok(stats.effectiveThreshold <= 0.95);

    // Backoff should affect analyzeContext threshold
    // The effectiveThreshold is used as a floor in analyzeContext
    const effectiveThreshold = agent.getEffectiveThreshold();
    assert.equal(effectiveThreshold, stats.effectiveThreshold);

    agent.stop();
    scheduler.clearAll();
    console.log('Rate limits / backoff: passed');
  }

  // -----------------------------------------------------------------------
  // Test 6: Clean shutdown clears timers
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic5') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic5') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive5'), persist: false, checkInterval: 100 });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
    });
    await agent.initialize();

    // Register a recurring task
    scheduler.scheduleTask({
      id: 'recurring_test',
      description: 'Recurring test task',
      intervalSeconds: 1,
      action: async () => {},
    });

    // Verify timers are running
    assert.ok(scheduler.timer !== null, 'Main check interval timer should be running');
    assert.ok(scheduler.activityTimer !== null, 'Activity timer should be running');

    // Stop agent (which stops scheduler)
    agent.stop();

    // Verify timers are cleared
    assert.equal(scheduler.timer, null, 'Main check interval timer should be cleared');
    assert.equal(scheduler.activityTimer, null, 'Activity timer should be cleared');
    assert.equal(scheduler.timers.size, 0, 'Exact timers should be cleared');

    // clearAll should also work
    scheduler.clearAll();
    assert.equal(scheduler.tasks.size, 0, 'All tasks should be cleared');

    console.log('Clean shutdown: passed');
  }

  // -----------------------------------------------------------------------
  // Test 7: Consolidation task runs and records results
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic6') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic6') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive6'), persist: false });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    // Add some episodes to consolidate
    await episodic.store({ type: 'tool_usage', content: 'Used web_search for rust async', tags: ['tool_usage', 'web_search'] });
    await episodic.store({ type: 'tool_usage', content: 'Used web_search for rust async', tags: ['tool_usage', 'web_search'] });
    await episodic.store({ type: 'tool_usage', content: 'Used write_file to save notes', tags: ['tool_usage', 'write_file'] });

    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
    });
    await agent.initialize();

    // Run consolidation
    const runResult = await scheduler.runTaskNow('daily_memory_consolidation');
    assert.equal(runResult.ok, true);
    assert.ok(runResult.result.processed >= 0);
    assert.ok(runResult.result.episodesScanned >= 0);

    // Run again - should process 0 (already consolidated)
    const runResult2 = await scheduler.runTaskNow('daily_memory_consolidation');
    assert.equal(runResult2.ok, true);

    agent.stop();
    scheduler.clearAll();
    console.log('Consolidation task execution: passed');
  }

  // -----------------------------------------------------------------------
  // Test 8: Consolidation task respects conditions (memory_available)
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic7') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic7') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive7'), persist: false });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    const agent = new ProactiveAgent({
      episodic,
      semantic,
      scheduler,
      enabled: true,
      quietHours: { enabled: false },
    });
    await agent.initialize();

    // Get the consolidation task
    const task = scheduler.getTask('daily_memory_consolidation');
    assert.ok(task);

    // The task has memory_available condition with maxEntries: 50000
    // This should pass since we have few entries
    const result = await scheduler.runTaskNow('daily_memory_consolidation');
    assert.equal(result.ok, true);

    agent.stop();
    scheduler.clearAll();
    console.log('Consolidation task conditions: passed');
  }

  // -----------------------------------------------------------------------
  // Test 9: Scheduler stop() clears all timers and tasks
  // -----------------------------------------------------------------------
  {
    const episodic = new EpisodicMemory({ memoryDir: path.join(tmpBase, 'episodic8') });
    const semantic = new SemanticMemory({ memoryDir: path.join(tmpBase, 'semantic8') });
    const scheduler = new ProactiveScheduler({ taskDir: path.join(tmpBase, 'proactive8'), persist: false, checkInterval: 50 });
    await episodic.initialize();
    await semantic.initialize();
    await scheduler.initialize();

    scheduler.scheduleTask({
      id: 'task1',
      description: 'Task 1',
      intervalSeconds: 1,
      action: async () => {},
    });
    scheduler.scheduleTask({
      id: 'task2',
      description: 'Task 2',
      runOnceAt: Date.now() + 5000,
      action: async () => {},
    });

    assert.equal(scheduler.tasks.size, 2);
    assert.ok(scheduler.timer !== null);

    scheduler.stop();

    assert.equal(scheduler.timer, null);
    assert.equal(scheduler.activityTimer, null);
    assert.equal(scheduler.timers.size, 0);

    // Tasks remain but are not running
    assert.equal(scheduler.tasks.size, 2);

    console.log('Scheduler stop clears timers: passed');
  }

  console.log('All proactive tests passed!');
} catch (err) {
  console.error('Test failed:', err);
  process.exit(1);
} finally {
  await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}
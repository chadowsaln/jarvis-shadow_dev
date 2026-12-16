// Proactive Agent (V2.6): Analyzes context and suggests/performs proactive actions.
import crypto from 'node:crypto';
import { getEpisodicMemory } from '../memory/episodic.mjs';
import { getSemanticMemory } from '../memory/semantic.mjs';
import { getProactiveScheduler } from './scheduler.mjs';
import { getMemoryConsolidator } from '../memory/consolidation.mjs';
import { redactArgs, redactLiveEvent } from '../safety.mjs';

const SECRET_KEY_RE = /(password|api_?key|token|secret|credential)/i;
const SECRET_VALUE_RE = /^(sk-|AIza|ghp_)/;

function isSecretLike(key, value) {
  const k = String(key || '').toLowerCase();
  const v = String(value || '');
  return SECRET_KEY_RE.test(k) || SECRET_VALUE_RE.test(v);
}

export function isProactiveEnabled(env = process.env) {
  const flag = String(env?.JARVIS_PROACTIVE ?? env?.ROAMIES_PROACTIVE ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on';
}

export class ProactiveAgent {
  constructor(opts = {}) {
    this.episodic = getEpisodicMemory(opts.episodic);
    this.semantic = getSemanticMemory(opts.semantic);
    this.scheduler = getProactiveScheduler(opts.scheduler);
    this.enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : true;
    this.suggestionThreshold = opts.suggestionThreshold || 0.7;
    this.maxSuggestions = opts.maxSuggestions || 3;
    this.quietHours = opts.quietHours || { start: 23, end: 7 }; // 23:00–07:00 quiet by default
    this.onSuggestion = typeof opts.onSuggestion === 'function' ? opts.onSuggestion : null;
    this.onNotify = typeof opts.onNotify === 'function' ? opts.onNotify : null;
    this.recentTools = [];
    this.initialized = false;
    // Approval-gated learned preferences: proposed preferences start as 'pending' and never
    // alter behavior until explicitly approved. Secret-like values are rejected outright.
    this.preferences = new Map(); // id -> { id, key, value, reason, source, status, createdAt, updatedAt }
    // Suggestion acceptance/rejection tracking for backoff-based urgency.
    this.suggestionFeedback = new Map(); // suggestionId -> { accepted: boolean, at: number }
  }

  async initialize() {
    if (this.initialized) return this;
    await this.episodic.initialize();
    await this.semantic.initialize();
    await this.scheduler.initialize();

    // Register daily memory consolidation task when proactive is enabled
    if (this.enabled) {
      this.registerConsolidationTask().catch((err) => {
        console.error('[proactive] Failed to register consolidation task:', err?.message || err);
      });
    }

    this.initialized = true;
    return this;
  }

  async registerConsolidationTask() {
    const consolidator = getMemoryConsolidator();
    const taskId = 'daily_memory_consolidation';

    // Check if task already exists
    const existing = this.scheduler.getTask(taskId);
    if (existing) return existing;

    const taskDef = {
      id: taskId,
      name: 'Daily Memory Consolidation',
      description: 'Consolidate episodic memories into semantic knowledge daily',
      schedule: '@daily',
      action: async () => {
        try {
          const result = await consolidator.consolidate();
          const summary = `Memory consolidation: processed ${result.processed} episodes, created ${result.factsCreated} facts, merged ${result.factsMerged} facts`;
          this.notify({ type: 'consolidation', success: true, message: summary, result });
          return result;
        } catch (error) {
          const message = `Memory consolidation failed: ${error?.message || error}`;
          this.notify({ type: 'consolidation', success: false, message, error: error?.message || String(error) });
          throw error;
        }
      },
      conditions: [
        { type: 'memory_available', maxEntries: 50000 },
      ],
      retryPolicy: { maxRetries: 2, backoffMs: 300000 }, // 5 min backoff
      timeout: 600000, // 10 minutes
    };

    return this.scheduler.createTask(taskDef);
  }

  notify(event) {
    if (this.onNotify) {
      try {
        this.onNotify(event);
      } catch (err) {
        console.error('[proactive] notify callback error:', err?.message || err);
      }
    }
  }

  isQuietHour(date = new Date()) {
    if (!this.quietHours || this.quietHours.enabled === false) return false;
    const hour = date.getHours();
    const { start, end } = this.quietHours;
    if (start === end) return false;
    return start > end ? (hour >= start || hour < end) : (hour >= start && hour < end);
  }

  // Analyze current context and generate proactive suggestions
  async analyzeContext(context = {}) {
    if (!this.enabled) return { suggestions: [], quiet: false };
    if (!context.ignoreQuietHours && this.isQuietHour(context.now ? new Date(context.now) : new Date())) {
      return { suggestions: [], quiet: true };
    }

    await this.initialize();
    const suggestions = [];

    // 1. Check for recurring patterns in episodic memory
    const patternSuggestions = await this.detectPatterns(context);
    suggestions.push(...patternSuggestions);

    // 2. Check for time-based suggestions
    const timeSuggestions = this.generateTimeBasedSuggestions(context);
    suggestions.push(...timeSuggestions);

    // 3. Check for memory-based suggestions
    const memorySuggestions = await this.generateMemorySuggestions(context);
    suggestions.push(...memorySuggestions);

    // 4. Check for semantic knowledge suggestions
    const knowledgeSuggestions = await this.generateKnowledgeSuggestions(context);
    suggestions.push(...knowledgeSuggestions);

    // Sort by confidence and limit
    suggestions.sort((a, b) => b.confidence - a.confidence);
    const stats = this.getFeedbackStats();
    // When backoff is active (enough rejections), the raised effective threshold dominates so
    // proactive urgency drops cleanly. Otherwise the caller-supplied minConfidence governs.
    const floor = stats.backoffActive ? Math.max(context.minConfidence ?? 0, stats.effectiveThreshold) : (context.minConfidence ?? 0);
    const top = suggestions.filter((s) => s.confidence >= floor).slice(0, this.maxSuggestions);

    // Notify about suggestions if any
    if (top.length > 0) {
      this.notify({ type: 'suggestions', suggestions: top, count: top.length });
    }

    return { suggestions: top, quiet: false };
  }

  async detectPatterns(context) {
    const suggestions = [];
    const recent = await this.episodic.retrieve('', {
      limit: 100,
      since: Date.now() - 7 * 86400000, // Last week
    });

    // Group by time of day
    const byHour = {};
    for (const episode of recent) {
      const hour = new Date(episode.timestamp).getHours();
      byHour[hour] = (byHour[hour] || 0) + 1;
    }

    // Find most active hours
    const currentHour = new Date().getHours();
    if (byHour[currentHour] && byHour[currentHour] > 5) {
      suggestions.push({
        type: 'pattern',
        title: 'Recurring activity detected',
        description: `You often work around this time (${byHour[currentHour]} sessions this week)`,
        action: 'continue_work',
        confidence: Math.min(0.9, byHour[currentHour] / 20),
        metadata: { hour: currentHour, count: byHour[currentHour] },
      });
    }

    // Find recurring tool sequences
    const sequences = this.findToolSequences(recent);
    for (const seq of sequences) {
      if (seq.count >= 3) {
        suggestions.push({
          type: 'workflow',
          title: 'Recurring workflow detected',
          description: `You often run: ${seq.tools.join(' → ')}`,
          action: 'suggest_skill',
          requiresApproval: true,
          confidence: Math.min(0.8, seq.count / 10),
          metadata: { tools: seq.tools, count: seq.count },
        });
      }
    }

    return suggestions;
  }

  findToolSequences(episodes) {
    const sequences = new Map();
    for (const episode of episodes) {
      if (episode.metadata?.toolSequence) {
        const key = episode.metadata.toolSequence.join('|');
        const existing = sequences.get(key) || { tools: episode.metadata.toolSequence, count: 0 };
        existing.count++;
        sequences.set(key, existing);
      }
    }
    return Array.from(sequences.values()).sort((a, b) => b.count - a.count).slice(0, 5);
  }

  generateTimeBasedSuggestions(context) {
    const suggestions = [];
    const now = new Date();
    const hour = now.getHours();
    const day = now.getDay(); // 0 = Sunday

    // Morning routine
    if (hour >= 8 && hour <= 10) {
      suggestions.push({
        type: 'routine',
        title: 'Morning planning',
        description: 'Would you like to review your schedule and priorities for today?',
        action: 'show_schedule',
        confidence: 0.6,
        metadata: { time: 'morning' },
      });
    }

    // End of day
    if (hour >= 17 && hour <= 19) {
      suggestions.push({
        type: 'routine',
        title: 'End of day wrap-up',
        description: 'Summarize today\'s progress and plan tomorrow?',
        action: 'daily_summary',
        confidence: 0.7,
        metadata: { time: 'evening' },
      });
    }

    // Weekend planning
    if (day === 0 || day === 6) {
      suggestions.push({
        type: 'routine',
        title: 'Weekly review',
        description: 'Review this week\'s accomplishments and plan next week?',
        action: 'weekly_review',
        confidence: 0.5,
        metadata: { time: 'weekend' },
      });
    }

    return suggestions;
  }

  async generateMemorySuggestions(context) {
    const suggestions = [];
    const stats = await this.episodic.stats();

    // Memory cleanup suggestion
    if (stats.total > 5000) {
      suggestions.push({
        type: 'maintenance',
        title: 'Memory cleanup recommended',
        description: `You have ${stats.total} memories. Consider archiving old entries.`,
        action: 'compress_memory',
        confidence: 0.6,
        metadata: { totalMemories: stats.total },
      });
    }

    // Unconsolidated memories
    if (stats.total - stats.compressed > 100) {
      suggestions.push({
        type: 'maintenance',
        title: 'Knowledge consolidation available',
        description: 'New memories can be consolidated into searchable knowledge.',
        action: 'consolidate_memory',
        confidence: 0.5,
        metadata: { unconsolidated: stats.total - stats.compressed },
      });
    }

    return suggestions;
  }

  async generateKnowledgeSuggestions(context) {
    const suggestions = [];
    const stats = await this.semantic.stats();

    if (stats.entities > 0 && stats.entities < 10) {
      suggestions.push({
        type: 'knowledge',
        title: 'Build your knowledge base',
        description: 'Add more entities and relationships to improve proactive suggestions.',
        action: 'add_knowledge',
        confidence: 0.4,
        metadata: { entityCount: stats.entities },
      });
    }

    return suggestions;
  }

  // Create a proactive task from a suggestion
  async createProactiveTask(suggestion) {
    const taskDef = {
      name: `proactive_${suggestion.type}_${Date.now()}`,
      description: suggestion.description,
      schedule: this.suggestionToSchedule(suggestion),
      action: { tool: suggestion.action, args: suggestion.metadata || {} },
      conditions: this.suggestionToConditions(suggestion),
    };
    return this.scheduler.createTask(taskDef);
  }

  suggestionToSchedule(suggestion) {
    switch (suggestion.type) {
      case 'routine':
        return '@daily';
      case 'maintenance':
        return '@every 1h';
      case 'pattern':
        return '@every 30m';
      default:
        return '@every 1h';
    }
  }

  suggestionToConditions(suggestion) {
    const conditions = [];
    if (suggestion.metadata?.time === 'morning') {
      conditions.push({ type: 'time_range', start: 8, end: 10 });
    }
    if (suggestion.metadata?.time === 'evening') {
      conditions.push({ type: 'time_range', start: 17, end: 19 });
    }
    return conditions;
  }

  // Record tool usage for pattern detection (strictly redacts arguments before persisting)
  async recordToolUsage(toolName, args, result, context = {}) {
    if (!this.enabled) return;
    await this.initialize();
    this.scheduler.recordActivity();
    if (toolName) {
      this.recentTools.push(toolName);
      if (this.recentTools.length > 5) this.recentTools.shift();
    }
    const sequence = context.toolSequence || (this.recentTools.length >= 2 ? [...this.recentTools] : undefined);
    const safeArgs = redactLiveEvent(redactArgs(toolName || '', args || {}));
    await this.episodic.store({
      type: 'tool_usage',
      content: `Used ${toolName}`,
      metadata: {
        tool: toolName,
        args: safeArgs,
        result: result ? 'success' : 'failure',
        ...(sequence ? { toolSequence: sequence } : {}),
      },
      tags: ['tool_usage', toolName],
    });
  }

  // --- Approval-gated learned preferences ---

  proposePreference({ id, key, value, reason, source } = {}) {
    if (!key) throw new Error('preference key is required');
    if (isSecretLike(key, value)) {
      return { ok: false, error: 'Refusing to store a secret-like preference (password/api_key/token).' };
    }
    const preferenceId = id || crypto.randomUUID();
    const now = Date.now();
    const preference = {
      id: preferenceId,
      key,
      value,
      reason: reason || '',
      source: source || 'proactive_agent',
      status: 'pending', // proposed; never active until explicitly approved
      createdAt: now,
      updatedAt: now,
    };
    this.preferences.set(preferenceId, preference);
    return { ok: true, preference };
  }

  approvePreference(id) {
    const preference = this.preferences.get(id);
    if (!preference) return { ok: false, error: 'Preference not found' };
    preference.status = 'approved';
    preference.updatedAt = Date.now();
    return { ok: true, preference };
  }

  rejectPreference(id) {
    const preference = this.preferences.get(id);
    if (!preference) return { ok: false, error: 'Preference not found' };
    preference.status = 'rejected';
    preference.updatedAt = Date.now();
    return { ok: true, preference };
  }

  listPendingPreferences() {
    return Array.from(this.preferences.values()).filter((p) => p.status === 'pending');
  }

  getActivePreferences() {
    return Array.from(this.preferences.values()).filter((p) => p.status === 'approved');
  }

  getAllPreferences() {
    return Array.from(this.preferences.values());
  }

  // --- Suggestion acceptance/rejection tracking (backoff) ---

  recordSuggestionFeedback(suggestionId, accepted) {
    if (!suggestionId) throw new Error('suggestionId is required');
    this.suggestionFeedback.set(String(suggestionId), { accepted: !!accepted, at: Date.now() });
    return { ok: true };
  }

  getFeedbackStats() {
    const entries = Array.from(this.suggestionFeedback.values());
    const accepted = entries.filter((e) => e.accepted).length;
    const rejected = entries.filter((e) => !e.accepted).length;
    const total = entries.length;
    const acceptanceRate = total ? accepted / total : 0;
    const backoffActive = total >= 4 && acceptanceRate < 0.35;
    // Raise the effective suggestion threshold when backoff is active so urgency drops cleanly.
    const effectiveThreshold = backoffActive
      ? Math.min(0.95, Number(this.suggestionThreshold || 0.7) + 0.1)
      : Number(this.suggestionThreshold || 0.7);
    return { accepted, rejected, total, acceptanceRate, backoffActive, effectiveThreshold };
  }

  getEffectiveThreshold() {
    return this.getFeedbackStats().effectiveThreshold;
  }

  stop() {
    this.scheduler.stop();
  }

  // Get agent status
  getStatus() {
    return {
      enabled: this.enabled,
      initialized: this.initialized,
      quiet: this.isQuietHour(),
      scheduler: this.scheduler.getStats(),
    };
  }
}

let defaultAgent = null;
export function getProactiveAgent(opts) {
  if (opts instanceof ProactiveAgent) return opts;
  if (!defaultAgent) defaultAgent = new ProactiveAgent(opts || {});
  return defaultAgent;
}

export async function initializeProactiveAgent(opts = {}) {
  const agent = getProactiveAgent(opts);
  await agent.initialize();
  return agent;
}
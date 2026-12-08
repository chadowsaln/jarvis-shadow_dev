// Recovery Engine (V2.3): Recovery strategies for failed tool executions.
import { getVerificationService, boundedRetries, backoffDelay } from './verification-service.mjs';

const MAX_BACKOFF_MS = 30_000;

// Same fail-closed rule as the verification service: no injected runner means no execution.
async function runInjected(engine, auditEntry, toolName, args, context) {
  if (typeof engine.runTool === 'function') return engine.runTool(toolName, args, context);
  return engine.verification.executeTool(toolName, args, context);
}

export class RecoveryEngine {
  constructor(opts = {}) {
    this.runTool = typeof opts.runTool === 'function' ? opts.runTool
      : (typeof opts.executor === 'function' ? opts.executor : null);
    this.verification = opts.verification || getVerificationService(opts);
    this.sleep = typeof opts.sleep === 'function' ? opts.sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onEscalate = typeof opts.onEscalate === 'function' ? opts.onEscalate : null;
    this.onAbort = typeof opts.onAbort === 'function' ? opts.onAbort : null;
    this.strategies = new Map();
    this.registerDefaultStrategies();
  }

  registerDefaultStrategies() {
    // Retry the same tool with exponential backoff, bounded in both count and delay.
    this.strategies.set('retry', {
      name: 'retry',
      description: 'Retry the same tool with bounded exponential backoff',
      execute: async (auditEntry, strategy = {}, context = {}) => {
        const maxRetries = boundedRetries(strategy.maxRetries, 3);
        const backoffMs = strategy.backoffMs ?? 1000;
        const maxBackoffMs = strategy.maxBackoffMs ?? MAX_BACKOFF_MS;
        let lastError = auditEntry?.error || null;

        for (let i = 1; i <= maxRetries; i++) {
          if (context?.signal?.aborted) return { status: 'aborted', error: 'cancelled during recovery', attempt: i - 1 };
          await this.sleep(backoffDelay(backoffMs, i, maxBackoffMs));
          try {
            const result = await runInjected(this, auditEntry, auditEntry.toolName, auditEntry.args, context);
            return { status: 'recovered', recovered: true, attempt: i, result };
          } catch (error) {
            lastError = String(error?.message || error);
          }
        }
        return { status: 'failed', error: lastError || `Tool failed after ${maxRetries} retries`, attempts: maxRetries };
      },
    });

    // Alternate tool: a different tool to achieve the same goal.
    this.strategies.set('alternate_tool', {
      name: 'alternate_tool',
      description: 'Try a different tool to achieve the same goal',
      execute: async (auditEntry, strategy = {}, context = {}) => {
        if (typeof strategy.alternateTool !== 'string' || !strategy.alternateTool) {
          throw new Error('alternateTool required');
        }
        if (context?.signal?.aborted) return { status: 'aborted', error: 'cancelled during recovery' };
        const args = strategy.alternateArgs && typeof strategy.alternateArgs === 'object' ? strategy.alternateArgs : auditEntry.args;
        const result = await runInjected(this, auditEntry, strategy.alternateTool, args, context);
        return { status: 'recovered', recovered: true, tool: strategy.alternateTool, result };
      },
    });

    // Alternate approach: a different plan/approach, supplied by the caller (planner or function).
    this.strategies.set('alternate_approach', {
      name: 'alternate_approach',
      description: 'Try a different approach (a supplied function or { tool, args })',
      execute: async (auditEntry, strategy = {}, context = {}) => {
        const approach = strategy.alternateApproach;
        if (!approach) throw new Error('alternateApproach required');
        if (context?.signal?.aborted) return { status: 'aborted', error: 'cancelled during recovery' };
        if (typeof approach === 'function') {
          const result = await approach(auditEntry, context);
          return { status: 'recovered', recovered: true, approach: 'function', result };
        }
        if (typeof approach === 'object' && typeof approach.tool === 'string') {
          const result = await runInjected(this, auditEntry, approach.tool, approach.args ?? auditEntry.args, context);
          return { status: 'recovered', recovered: true, approach: approach.tool, result };
        }
        throw new Error('alternateApproach must be a function or { tool, args }');
      },
    });

    // Escalate: hand the failure to the user (through the injected notifier, if any).
    this.strategies.set('escalate', {
      name: 'escalate',
      description: 'Ask user for manual intervention',
      execute: async (auditEntry, strategy = {}, context = {}) => {
        const message = strategy.escalationMessage || 'Manual intervention needed';
        const notify = typeof strategy.onEscalate === 'function' ? strategy.onEscalate : this.onEscalate;
        if (notify) await notify({ auditEntry, message, context });
        return { status: 'escalated', message };
      },
    });

    // Abort: stop and report the failure, notifying the caller if it asked to be told.
    this.strategies.set('abort', {
      name: 'abort',
      description: 'Stop execution and mark as failed',
      execute: async (auditEntry, strategy = {}, context = {}) => {
        const notify = typeof strategy.onAbort === 'function' ? strategy.onAbort : this.onAbort;
        try { if (notify) await notify({ auditEntry, reason: strategy.reason ?? null, context }); } catch { /* abort still aborts */ }
        return { status: 'aborted', error: strategy.reason || 'Execution aborted' };
      },
    });
  }

  registerStrategy(name, strategy) {
    this.strategies.set(name, strategy);
  }

  getStrategy(name) {
    return this.strategies.get(name);
  }

  async executeRecovery(auditEntry, strategyName, context = {}, config = null) {
    const strategy = this.strategies.get(strategyName);
    if (!strategy) throw new Error(`Unknown recovery strategy: ${strategyName}`);
    // The registered entry holds the implementation; the caller's policy holds the settings.
    const settings = { ...strategy, ...(context?.recovery && typeof context.recovery === 'object' ? context.recovery : {}), ...(config || {}) };
    return strategy.execute(auditEntry, settings, context);
  }

  async autoRecover(auditEntry, context = {}) {
    // Try strategies in order of preference. A caller may override the order (and per-strategy
    // settings) through context.recovery / context.recoveryOrder.
    const order = Array.isArray(context.recoveryOrder) && context.recoveryOrder.length
      ? context.recoveryOrder
      : ['retry', 'alternate_tool', 'escalate', 'abort'];

    for (const strategyName of order) {
      const strategy = this.strategies.get(strategyName);
      if (!strategy) continue;
      try {
        const settings = { ...strategy, ...(context?.recovery && typeof context.recovery === 'object' ? context.recovery : {}) };
        const result = await strategy.execute(auditEntry, settings, context);
        // A strategy that reached a terminal state (recovered, or escalated/aborted for the user) ends the loop.
        if (result && ['recovered', 'completed', 'escalated', 'aborted'].includes(result.status)) return result;
      } catch (error) {
        // This strategy did not apply; try the next one.
      }
    }

    return { status: 'failed', error: 'All recovery strategies exhausted' };
  }
}

let defaultEngine = null;
export function getRecoveryEngine(opts = {}) {
  if (!defaultEngine) defaultEngine = new RecoveryEngine(opts);
  return defaultEngine;
}

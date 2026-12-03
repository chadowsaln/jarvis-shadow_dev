// Recovery Engine (V2.3): Recovery strategies for failed tool executions.
import { getVerificationService } from './verification-service.mjs';

export class RecoveryEngine {
  constructor(opts = {}) {
    this.verification = getVerificationService(opts);
    this.strategies = new Map();
    this.registerDefaultStrategies();
  }

  registerDefaultStrategies() {
    // Default retry strategy
    this.strategies.set('retry', {
      name: 'retry',
      description: 'Retry the same tool with exponential backoff',
      execute: async (auditEntry, strategy, context) => {
        const maxRetries = strategy.maxRetries || 3;
        const backoffMs = strategy.backoffMs || 1000;

        for (let i = 1; i <= maxRetries; i++) {
          await new Promise(r => setTimeout(r, backoffMs * i));
          try {
            // This would call the actual tool executor
            // For now, return a placeholder
            return { status: 'retry_pending', attempt: i };
          } catch (error) {
            if (i === maxRetries) throw error;
          }
        }
        throw new Error('Max retries exceeded');
      },
    });

    // Alternate tool strategy
    this.strategies.set('alternate_tool', {
      name: 'alternate_tool',
      description: 'Try a different tool to achieve the same goal',
      execute: async (auditEntry, strategy, context) => {
        if (!strategy.alternateTool) throw new Error('alternateTool required');
        // Execute alternate tool
        return { status: 'alternate_tool_pending', tool: strategy.alternateTool };
      },
    });

    // Alternate approach strategy
    this.strategies.set('alternate_approach', {
      name: 'alternate_approach',
      description: 'Try a completely different approach (requires planner)',
      execute: async (auditEntry, strategy, context) => {
        if (!strategy.alternateApproach) throw new Error('alternateApproach required');
        return { status: 'alternate_approach_pending', approach: strategy.alternateApproach };
      },
    });

    // Escalate strategy
    this.strategies.set('escalate', {
      name: 'escalate',
      description: 'Ask user for manual intervention',
      execute: async (auditEntry, strategy, context) => {
        return { status: 'escalated', message: strategy.escalationMessage || 'Manual intervention needed' };
      },
    });

    // Abort strategy
    this.strategies.set('abort', {
      name: 'abort',
      description: 'Stop execution and mark as failed',
      execute: async (auditEntry, strategy, context) => {
        return { status: 'aborted', error: 'Execution aborted' };
      },
    });
  }

  registerStrategy(name, strategy) {
    this.strategies.set(name, strategy);
  }

  getStrategy(name) {
    return this.strategies.get(name);
  }

  async executeRecovery(auditEntry, strategyName, context = {}) {
    const strategy = this.strategies.get(strategyName);
    if (!strategy) throw new Error(`Unknown recovery strategy: ${strategyName}`);
    return strategy.execute(auditEntry, strategy, context);
  }

  async autoRecover(auditEntry, context = {}) {
    // Try strategies in order of preference
    const strategyOrder = ['retry', 'alternate_tool', 'escalate', 'abort'];

    for (const strategyName of strategyOrder) {
      const strategy = this.strategies.get(strategyName);
      if (!strategy) continue;

      try {
        const result = await strategy.execute(auditEntry, strategy, context);
        if (result.status === 'recovered' || result.status === 'completed') {
          return result;
        }
      } catch (error) {
        // Continue to next strategy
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
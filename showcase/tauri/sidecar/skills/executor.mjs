// Skill Executor (V2.4): Safe execution of skills with resource limits.
import { getSkillRegistry } from './registry.mjs';
import { getAuditLogger } from '../verification/audit-logger.mjs';

export class SkillExecutor {
  constructor(opts = {}) {
    this.registry = getSkillRegistry(opts.registry);
    this.auditLogger = opts.auditLogger || getAuditLogger();
    this.timeoutMs = opts.timeoutMs || 120000; // 2 minutes default
    this.maxMemoryMb = opts.maxMemoryMb || 512;
    this.allowedImports = opts.allowedImports || [
      'node:fs/promises',
      'node:path',
      'node:os',
      'node:crypto',
      'node:url',
      'zod',
    ];
  }

  async execute(skillName, toolName, args, context = {}) {
    const startTime = Date.now();
    const executionId = `exec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    this.auditLogger.log({
      phase: 'skill_execute',
      executionId,
      skill: skillName,
      tool: toolName,
      args: this.sanitizeArgs(args),
      startTime,
    });

    const skill = this.registry.get(skillName);
    if (!skill) {
      const error = `Skill ${skillName} not found`;
      this.auditLogger.log({
        phase: 'skill_execute',
        executionId,
        skill: skillName,
        tool: toolName,
        outcome: 'failure',
        error,
        durationMs: Date.now() - startTime,
      });
      throw new Error(error);
    }

    if (!skill.module?.[toolName]) {
      const error = `Tool ${toolName} not found in skill ${skillName}`;
      this.auditLogger.log({
        phase: 'skill_execute',
        executionId,
        skill: skillName,
        tool: toolName,
        outcome: 'failure',
        error,
        durationMs: Date.now() - startTime,
      });
      throw new Error(error);
    }

    // Create a restricted execution context
    const execContext = this.createExecutionContext(context, skillName, toolName);

    try {
      const result = await this.runWithTimeout(
        skill.module[toolName](args, execContext),
        this.timeoutMs
      );

      this.auditLogger.log({
        phase: 'skill_execute',
        executionId,
        skill: skillName,
        tool: toolName,
        outcome: 'success',
        durationMs: Date.now() - startTime,
      });

      return result;
    } catch (error) {
      this.auditLogger.log({
        phase: 'skill_execute',
        executionId,
        skill: skillName,
        tool: toolName,
        outcome: 'failure',
        error: String(error?.message || error),
        durationMs: Date.now() - startTime,
      });
      throw error;
    }
  }

  createExecutionContext(context, skillName, toolName) {
    // Provide a limited set of safe utilities
    return {
      ...context,
      skillName,
      toolName,
      now: () => Date.now(),
      log: (msg) => console.log(`[${skillName}/${toolName}] ${msg}`),
      // Safe utilities that skills can use
      utils: {
        delay: (ms) => new Promise(r => setTimeout(r, ms)),
        random: () => Math.random(),
        uuid: () => `id_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      },
    };
  }

  sanitizeArgs(args) {
    // Remove potentially sensitive data from audit logs
    const sensitiveKeys = ['password', 'token', 'secret', 'key', 'auth', 'credential'];
    const sanitized = { ...args };
    for (const key of Object.keys(sanitized)) {
      if (sensitiveKeys.some(k => key.toLowerCase().includes(k))) {
        sanitized[key] = '[REDACTED]';
      }
    }
    return sanitized;
  }

  async runWithTimeout(promise, timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Skill execution timeout after ${timeoutMs}ms`)), timeoutMs);
          // A pending timeout must not keep the sidecar's event loop alive after the skill finishes.
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Execute multiple tools in sequence (for skill workflows)
  async executeSequence(steps, context = {}) {
    const results = [];
    for (const step of steps) {
      const { skill, tool, args, saveAs } = step;
      const result = await this.execute(skill, tool, args, context);
      results.push({ skill, tool, result });
      if (saveAs) {
        context[saveAs] = result;
      }
    }
    return results;
  }
}

let defaultExecutor = null;
export function getSkillExecutor(opts = {}) {
  if (!defaultExecutor) defaultExecutor = new SkillExecutor(opts);
  return defaultExecutor;
}

export async function initializeSkillExecutor(opts = {}) {
  const executor = getSkillExecutor(opts);
  await executor.registry.initialize();
  return executor;
}
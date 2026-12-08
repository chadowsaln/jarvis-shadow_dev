// Skill Executor (V2.4): Safe execution of declarative step skills with timeouts, redaction, and audit logging.
// Arbitrary in-process JS module execution is disabled by default per P0 security policy.
import { getSkillRegistry } from './registry.mjs';
import { getAuditLogger } from '../verification/audit-logger.mjs';
import { redactArgs, redactLiveEvent } from '../safety.mjs';

export class SkillExecutor {
  constructor(opts = {}) {
    this.registry = getSkillRegistry(opts.registry);
    this.auditLogger = opts.auditLogger === false ? null : (opts.auditLogger || getAuditLogger());
    this.timeoutMs = opts.timeoutMs || 120_000; // 2 minutes default per step
    this.maxSteps = opts.maxSteps || 50;
    this.allowModuleExecution = Boolean(opts.allowModuleExecution);
  }

  logAudit(entry) {
    try {
      const safe = redactLiveEvent(entry || {});
      this.auditLogger?.log(safe);
    } catch {
      // Audit logging never breaks execution
    }
  }

  /**
   * Execute a declarative step-based skill by ID through the caller's authorized `runTool` pipeline.
   */
  async executeDeclarative(skillId, params = {}, { runTool, verifyCondition, signal } = {}) {
    const startTime = Date.now();
    const executionId = `exec_${startTime}_${Math.random().toString(36).slice(2, 8)}`;

    const skill = this.registry.get(skillId);
    if (!skill) {
      const error = `Skill "${skillId}" is not registered.`;
      this.logAudit({
        phase: 'skill_execute',
        executionId,
        skill: skillId,
        outcome: 'failure',
        error,
        durationMs: Date.now() - startTime,
      });
      throw new Error(error);
    }

    if (typeof runTool !== 'function') {
      throw new Error('runTool executor function is required to execute a skill.');
    }

    const steps = Array.isArray(skill.steps) ? skill.steps : [];
    if (steps.length > this.maxSteps) {
      throw new Error(`Skill "${skillId}" exceeds maximum step limit (${steps.length} > ${this.maxSteps}).`);
    }

    this.logAudit({
      phase: 'skill_execute',
      executionId,
      skill: skillId,
      args: redactArgs('skill_run', params || {}),
      totalSteps: steps.length,
      startTime,
    });

    const stepResults = [];
    const stepContext = {};

    for (let i = 0; i < steps.length; i++) {
      if (signal?.aborted) {
        stepResults.push({
          step: i + 1,
          id: steps[i].id || `step-${i + 1}`,
          tool: steps[i].tool,
          status: 'aborted',
          error: 'Aborted by signal',
          durationMs: 0,
        });
        break;
      }

      const step = steps[i];
      const actualArgs = this.registry.substituteArgs(step.args || {}, params || {}, stepContext);
      const t0 = Date.now();

      try {
        const result = await this.runWithTimeout(
          Promise.resolve(runTool({ tool: step.tool, args: actualArgs, step, stepIndex: i, signal })),
          this.timeoutMs
        );

        let verified = true;
        let verifyError = null;
        if (step.verify && typeof verifyCondition === 'function') {
          const v = await this.runWithTimeout(
            Promise.resolve(verifyCondition(step.verify, { step, args: actualArgs, result })),
            this.timeoutMs
          );
          verified = Boolean(v?.ok ?? v?.success ?? v === true);
          if (!verified) verifyError = v?.error || 'Step verification condition failed';
        }

        if (verified && step.saveAs) {
          stepContext[step.saveAs] = result;
        }

        const status = verified ? 'completed' : 'verification_failed';
        stepResults.push({
          step: i + 1,
          id: step.id || `step-${i + 1}`,
          tool: step.tool,
          status,
          result,
          error: verifyError,
          durationMs: Date.now() - t0,
        });

        this.logAudit({
          phase: 'skill_step',
          executionId,
          skill: skillId,
          stepId: step.id || `step-${i + 1}`,
          tool: step.tool,
          args: redactArgs(step.tool, actualArgs),
          outcome: status,
          ...(verifyError ? { error: verifyError } : {}),
          durationMs: Date.now() - t0,
        });

        if (!verified) break;
      } catch (e) {
        const errText = String(e?.message || e);
        stepResults.push({
          step: i + 1,
          id: step.id || `step-${i + 1}`,
          tool: step.tool,
          status: 'failed',
          error: errText,
          durationMs: Date.now() - t0,
        });

        this.logAudit({
          phase: 'skill_step',
          executionId,
          skill: skillId,
          stepId: step.id || `step-${i + 1}`,
          tool: step.tool,
          args: redactArgs(step.tool, actualArgs),
          outcome: 'failure',
          error: errText,
          durationMs: Date.now() - t0,
        });
        break;
      }
    }

    const allCompleted = stepResults.length === steps.length && stepResults.every((s) => s.status === 'completed');

    this.logAudit({
      phase: 'skill_execute',
      executionId,
      skill: skillId,
      outcome: allCompleted ? 'success' : 'failure',
      completedSteps: stepResults.filter((s) => s.status === 'completed').length,
      totalSteps: steps.length,
      durationMs: Date.now() - startTime,
    });

    return {
      executionId,
      skillId,
      success: allCompleted,
      steps: stepResults,
      outputs: stepContext,
    };
  }

  /**
   * Legacy module-tool entrypoint: blocked by default unless `allowModuleExecution: true` is explicitly configured,
   * or redirects to `executeDeclarative` when `options.runTool` is supplied.
   */
  async execute(skillName, toolNameOrParams, args, context = {}) {
    if (typeof toolNameOrParams === 'object' && toolNameOrParams !== null && typeof args?.runTool === 'function') {
      return this.executeDeclarative(skillName, toolNameOrParams, args);
    }
    if (!this.allowModuleExecution) {
      const error = 'Arbitrary JS skill module execution is disabled by security policy; use declarative step skills via executeDeclarative().';
      this.logAudit({
        phase: 'skill_execute',
        skill: skillName,
        tool: typeof toolNameOrParams === 'string' ? toolNameOrParams : undefined,
        outcome: 'blocked',
        error,
      });
      throw new Error(error);
    }

    const skill = this.registry.get(skillName);
    if (!skill) throw new Error(`Skill ${skillName} not found`);
    if (!skill.module?.[toolNameOrParams]) throw new Error(`Tool ${toolNameOrParams} not found in skill ${skillName}`);

    return this.runWithTimeout(
      Promise.resolve(skill.module[toolNameOrParams](args, context)),
      this.timeoutMs
    );
  }

  async runWithTimeout(promise, timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Skill execution timeout after ${timeoutMs}ms`)), timeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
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

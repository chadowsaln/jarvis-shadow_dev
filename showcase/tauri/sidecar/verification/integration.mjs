// Verification Integration (V2.3): RunTool wrapper with Execute→Observe→Verify→Recover loop.
import { VerificationService, VERIFICATION_CONDITIONS, RECOVERY_STRATEGIES } from '../verification/index.mjs';
import { getAuditLogger } from '../verification/audit-logger.mjs';

/** Turn a step/tool `verify` value into a condition list. Accepts a condition, an array, or { conditions }. */
function toConditionList(value) {
  if (!value) return null;
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value === 'object') {
    if (Array.isArray(value.conditions)) return value.conditions.filter(Boolean);
    if (typeof value.type === 'string') return [value];
  }
  return null;
}

/**
 * Build the runner the verification service calls to actually execute a tool. It replays the
 * original executor call (step/plan/tool/signal/intent/route/approvalRequest and any extra
 * fields the caller supplied, such as idempotency keys), swapping in each attempt's args.
 */
function createRunner(baseRunTool) {
  return async function verificationRunner(toolName, toolArgs, context = {}) {
    const execution = context.execution && typeof context.execution === 'object' ? context.execution : {};
    const tool = context.tool && (!toolName || context.tool.name === toolName) ? context.tool : execution.tool;
    const call = {
      ...execution,
      ...(context.step ? { step: context.step } : {}),
      ...(context.plan ? { plan: context.plan } : {}),
      ...(tool ? { tool } : {}),
      ...(context.route ? { route: context.route } : {}),
      ...(context.approvalRequest ? { approvalRequest: context.approvalRequest } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
      args: toolArgs ?? context.args ?? execution.args,
    };
    // An alternate tool has no resolved object here; name it so the base runner can resolve it.
    if (typeof toolName === 'string' && toolName) call.toolName = toolName;
    return baseRunTool(call);
  };
}

export function createVerifiedRunTool(baseRunTool, options = {}) {
  if (typeof baseRunTool !== 'function') throw new Error('createVerifiedRunTool requires a runTool function');
  const enabled = options.enabled ?? true;
  const auditLogger = options.auditLogger === false
    ? null
    : (options.auditLogger || getAuditLogger());
  const verification = options.verification?.service
    || new VerificationService({
      ...(options.verification || {}),
      runTool: createRunner(baseRunTool),
    });

  if (enabled && auditLogger && typeof auditLogger.initialize === 'function') {
    auditLogger.initialize().catch(() => {});
  }

  const log = (entry) => {
    try { auditLogger?.log(entry); } catch { /* logging never breaks the action */ }
  };

  return async function verifiedRunTool(call = {}) {
    if (!enabled) return baseRunTool(call);

    const { step, plan, tool, args, signal, intent, route, approvalRequest } = call;
    const toolName = tool?.name || step?.tool;
    const conditions = getVerificationConditions(toolName, step, options, tool);
    const recovery = getRecoveryStrategy(toolName, step, options, tool);

    if (conditions.length === 0 && !step?.verify && !tool?.verify) {
      // Nothing to verify: keep the executor's exact behaviour and return shape.
      return baseRunTool(call);
    }

    const startTime = Date.now();

    // Phase 1: Execute
    log({
      phase: 'execute',
      planId: plan?.id,
      stepId: step?.id,
      action: toolName,
      args,
      startTime,
    });

    let executionResult;
    let executionError;

    try {
      executionResult = await baseRunTool(call);
    } catch (error) {
      executionError = error;
    }

    const durationMs = Date.now() - startTime;

    // Phase 2: Verify (if conditions are defined for this tool/step)
    let verificationResults = [];
    const executionContext = {
      toolName,
      args,
      result: executionResult,
      step,
      plan,
      tool,
      route,
      signal,
      intent,
      approvalRequest,
      execution: call,
    };

    if (conditions.length > 0 && !executionError) {
      verificationResults = await verification.verify(conditions, executionContext);

      log({
        phase: 'verify',
        planId: plan?.id,
        stepId: step?.id,
        action: toolName,
        outcome: verificationResults.every(v => v.success) ? 'success' : 'failure',
        verifications: verificationResults,
        durationMs,
      });

      if (verificationResults.every(v => v.success)) {
        return executionResult;
      }
    }

    // Phase 3: Recover (if verification failed or execution errored)
    if (executionError || verificationResults.some(v => !v.success)) {
      const auditEntry = {
        toolName,
        args,
        conditions,
        recovery,
        startTime,
        attempts: 1,
        result: executionResult,
        error: executionError?.message,
        verifications: verificationResults,
        status: executionError ? 'error' : 'verification_failed',
      };

      const recoveryResult = await verification.recover(auditEntry, recovery, executionContext);

      log({
        phase: 'recover',
        planId: plan?.id,
        stepId: step?.id,
        action: toolName,
        strategy: recovery.type,
        outcome: recoveryResult.status,
        recoveryAttempts: recoveryResult.recoveryAttempts,
        durationMs: Date.now() - startTime,
      });

      if (recoveryResult.status === 'recovered' || recoveryResult.status === 'completed') {
        return recoveryResult.result;
      }

      if (recoveryResult.status === 'escalated') {
        throw new Error(recoveryResult.error || 'Verification failed, escalated to user');
      }

      if (recoveryResult.status === 'aborted') {
        throw new Error(recoveryResult.error || 'Execution aborted per recovery strategy');
      }

      // If recovery failed and we have an execution error, throw it
      if (executionError) throw executionError;

      // Otherwise throw verification failure
      const failedVerifications = verificationResults.filter(v => !v.success);
      throw new Error(`Verification failed: ${failedVerifications.map(v => v.error || v.condition?.type).join(', ')}`);
    }

    return executionResult;
  };
}

function getVerificationConditions(toolName, step, options, tool) {
  // Explicit tool-specific conditions win.
  const toolConditions = toConditionList(options.verificationConditions?.[toolName]);
  if (toolConditions) return expandConditions(toolConditions, step, toolName);

  // Step-opt-in: `verify` (the executor's flag) or the older `verification`.
  const stepConditions = toConditionList(step?.verify) || toConditionList(step?.verification);
  if (stepConditions) return expandConditions(stepConditions, step, toolName);

  // Tool-opt-in: a tool may declare its own post-condition.
  const declared = toConditionList(tool?.verify) || toConditionList(tool?.verification);
  if (declared) return expandConditions(declared, step, toolName);

  // Default conditions based on tool type
  const defaultConditions = options.defaultConditions || {
    'write_file': [VERIFICATION_CONDITIONS.file_exists('{{args.path}}')],
    'create_directory': [VERIFICATION_CONDITIONS.file_exists('{{args.path}}')],
    'browser_interact': [
      VERIFICATION_CONDITIONS.element_visible('{{args.selector || "body"}}'),
    ],
    'act_in_app': [
      VERIFICATION_CONDITIONS.desktop_element_visible({}),
    ],
    'run_command': [
      VERIFICATION_CONDITIONS.command_succeeds('{{args.command}}', '{{args.args || []}}'),
    ],
  };

  const conditions = toConditionList(defaultConditions[toolName]) || [];
  return expandConditions(conditions, step, toolName);
}

function expandConditions(conditions, step, toolName) {
  // Simple template expansion for condition parameters
  return conditions.map(c => {
    const expanded = { ...c };
    for (const key of Object.keys(expanded)) {
      if (typeof expanded[key] === 'string' && expanded[key].includes('{{')) {
        expanded[key] = expanded[key]
          .replace(/\{\{args\.(\w+)\}\}/g, (_, k) => step?.args?.[k] || '')
          .replace(/\{\{toolName\}\}/g, toolName);
      }
    }
    return expanded;
  });
}

function getRecoveryStrategy(toolName, step, options, tool) {
  const toolRecovery = options.recoveryStrategies?.[toolName];
  if (toolRecovery) return toolRecovery;

  if (step?.recovery) return step.recovery;
  if (tool?.recovery) return tool.recovery;

  // Default recovery strategies
  const defaults = options.defaultRecovery || {
    'write_file': RECOVERY_STRATEGIES.retry(2, 500),
    'create_directory': RECOVERY_STRATEGIES.retry(2, 500),
    'browser_interact': RECOVERY_STRATEGIES.retry(3, 1000),
    'act_in_app': RECOVERY_STRATEGIES.retry(2, 1000),
    'run_command': RECOVERY_STRATEGIES.retry(1, 2000),
  };

  return defaults[toolName] || RECOVERY_STRATEGIES.retry(3, 1000);
}

// Helper to create common verification conditions
export const createConditions = {
  fileCreated: (pathTemplate) => VERIFICATION_CONDITIONS.file_exists(pathTemplate),
  fileContains: (pathTemplate, expected) => VERIFICATION_CONDITIONS.file_contains(pathTemplate, expected),
  elementVisible: (selector) => VERIFICATION_CONDITIONS.element_visible(selector),
  textPresent: (expected, selector) => VERIFICATION_CONDITIONS.text_present(expected, selector),
  urlMatches: (url) => VERIFICATION_CONDITIONS.url_matches(url),
  commandSucceeds: (command, args, timeoutMs) => VERIFICATION_CONDITIONS.command_succeeds(command, args, timeoutMs),
  desktopElementVisible: (criteria) => VERIFICATION_CONDITIONS.desktop_element_visible(criteria),
  custom: (fn, args) => VERIFICATION_CONDITIONS.custom(fn, args),
};

// Helper to create common recovery strategies
export const createRecovery = {
  retry: (maxRetries, backoffMs) => RECOVERY_STRATEGIES.retry(maxRetries, backoffMs),
  alternateTool: (toolName) => RECOVERY_STRATEGIES.alternate_tool(toolName),
  alternateApproach: (approach) => RECOVERY_STRATEGIES.alternate_approach(approach),
  escalate: (message) => RECOVERY_STRATEGIES.escalate(message),
  abort: () => RECOVERY_STRATEGIES.abort(),
};

export function enableVerificationForTool(toolName, conditions, recovery, options = {}) {
  if (!options.verificationConditions) options.verificationConditions = {};
  if (!options.recoveryStrategies) options.recoveryStrategies = {};
  options.verificationConditions[toolName] = conditions;
  options.recoveryStrategies[toolName] = recovery;
  return options;
}

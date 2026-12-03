// Verification Integration (V2.3): RunTool wrapper with Execute→Observe→Verify→Recover loop.
import { getVerificationService, VERIFICATION_CONDITIONS, RECOVERY_STRATEGIES } from '../verification/index.mjs';
import { getAuditLogger } from '../verification/audit-logger.mjs';

export function createVerifiedRunTool(baseRunTool, options = {}) {
  const verification = getVerificationService(options.verification);
  const auditLogger = options.auditLogger || getAuditLogger();
  const enabled = options.enabled ?? true;

  if (enabled && auditLogger && typeof auditLogger.initialize === 'function') {
    auditLogger.initialize().catch(() => {});
  }

  return async function verifiedRunTool({ step, plan, tool, args, signal, intent, route, approvalRequest }) {
    if (!enabled) {
      return baseRunTool({ step, plan, tool, args, signal, intent, route, approvalRequest });
    }

    const toolName = tool?.name || step?.tool;
    const startTime = Date.now();

    // Phase 1: Execute
    auditLogger.log({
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
      executionResult = await baseRunTool({ step, plan, tool, args, signal, intent, route, approvalRequest });
    } catch (error) {
      executionError = error;
    }

    const durationMs = Date.now() - startTime;

    // Phase 2: Verify (if conditions are defined for this tool)
    const conditions = getVerificationConditions(toolName, step, options);
    let verificationResults = [];

    if (conditions.length > 0 && !executionError) {
      const context = { toolName, args, result: executionResult, step, plan, route };
      verificationResults = await verification.verify(conditions, context);

      auditLogger.log({
        phase: 'verify',
        planId: plan?.id,
        stepId: step?.id,
        action: toolName,
        outcome: verificationResults.every(v => v.success) ? 'success' : 'failure',
        verifications: verificationResults,
        durationMs,
      });

      const allPassed = verificationResults.every(v => v.success);
      if (allPassed) {
        return executionResult;
      }
    }

    // Phase 3: Recover (if verification failed or execution errored)
    const recovery = getRecoveryStrategy(toolName, step, options);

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

      const recoveryResult = await verification.recover(auditEntry, recovery);

      auditLogger.log({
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
        throw new Error('Execution aborted per recovery strategy');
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

function getVerificationConditions(toolName, step, options) {
  // Check for tool-specific verification conditions
  const toolConditions = options.verificationConditions?.[toolName];
  if (toolConditions) return toolConditions;

  // Check for step-specific verification conditions
  if (step?.verification) return step.verification;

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

  const conditions = defaultConditions[toolName] || [];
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

function getRecoveryStrategy(toolName, step, options) {
  const toolRecovery = options.recoveryStrategies?.[toolName];
  if (toolRecovery) return toolRecovery;

  if (step?.recovery) return step.recovery;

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
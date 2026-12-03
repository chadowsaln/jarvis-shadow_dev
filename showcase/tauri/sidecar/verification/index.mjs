// Verification & Recovery Loop (V2.3) - Main entry point.
export { VerificationService, getVerificationService, DEFAULT_RETRY_POLICY, ALTERNATE_TOOL_POLICY, ESCALATION_POLICY } from './verification-service.mjs';
export { RecoveryEngine, getRecoveryEngine } from './recovery-engine.mjs';
export { AuditLogger, getAuditLogger, initializeAuditLogger } from './audit-logger.mjs';
export { createVerifiedRunTool, createConditions, createRecovery, enableVerificationForTool } from './integration.mjs';

export const VERIFICATION_CONDITIONS = {
  file_exists: (target) => ({ type: 'file_exists', target }),
  file_contains: (target, expected) => ({ type: 'file_contains', target, expected }),
  element_visible: (selector) => ({ type: 'element_visible', target: selector }),
  text_present: (expected, selector = 'body') => ({ type: 'text_present', expected, target: selector }),
  url_matches: (url) => ({ type: 'url_matches', target: url }),
  command_succeeds: (command, args = [], timeoutMs = 30000) => ({ type: 'command_succeeds', target: command, args, timeoutMs }),
  desktop_element_visible: (criteria) => ({ type: 'desktop_element_visible', target: criteria }),
  custom: (customFn, args = {}) => ({ type: 'custom', customFn, args }),
};

export const RECOVERY_STRATEGIES = {
  retry: (maxRetries = 3, backoffMs = 1000) => ({ type: 'retry', maxRetries, backoffMs }),
  alternate_tool: (alternateTool) => ({ type: 'alternate_tool', alternateTool }),
  alternate_approach: (alternateApproach) => ({ type: 'alternate_approach', alternateApproach }),
  escalate: (message) => ({ type: 'escalate', escalationMessage: message }),
  abort: () => ({ type: 'abort' }),
};
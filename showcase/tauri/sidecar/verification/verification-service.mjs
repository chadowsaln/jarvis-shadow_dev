// Verification Service (V2.3): Execute→Observe→Verify→Recover loop.
// General verification conditions and recovery strategies.
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getPlaywrightAdapter } from '../browser-intelligence/playwright-adapter.mjs';
import { getComputerControl } from '../computer-control/index.mjs';
import { checkDiagnosticCommand } from '../safety.mjs';

const exec = promisify(execFile);

// A recovery strategy must never run forever (or sleep forever) just because a caller passed a huge number.
const MAX_RETRIES_CAP = 10;
const MAX_BACKOFF_MS = 30_000;
const MIN_BACKOFF_MS = 0;

export function boundedRetries(value, fallback = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_RETRIES_CAP, Math.trunc(n)));
}

/** Exponential backoff with a hard cap, so a retry policy stays bounded in time as well as in count. */
export function backoffDelay(backoffMs, attempt, maxBackoffMs = MAX_BACKOFF_MS) {
  const base = Number.isFinite(Number(backoffMs)) ? Math.max(MIN_BACKOFF_MS, Number(backoffMs)) : 1000;
  const cap = Number.isFinite(Number(maxBackoffMs)) ? Math.max(0, Number(maxBackoffMs)) : MAX_BACKOFF_MS;
  const exp = Math.min(cap, base * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.max(0, exp);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class VerificationService {
  constructor(opts = {}) {
    this.playwright = opts.playwright || getPlaywrightAdapter();
    // getComputerControl() is async (it connects AT-SPI and D-Bus). Await it on first use rather
    // than storing the pending Promise, which made every desktop condition fail on `cc.findElement`.
    this.computerControl = opts.computerControl || null;
    this.auditLog = [];
    // Real execution is injected by the caller (the agent executor in integration.mjs, or a test).
    // There is no implicit "run anything" fallback: without a runner an execution step fails closed.
    this.runTool = typeof opts.runTool === 'function' ? opts.runTool
      : (typeof opts.executor === 'function' ? opts.executor : null);
    this.onEscalate = typeof opts.onEscalate === 'function' ? opts.onEscalate : null;
    this.onAbort = typeof opts.onAbort === 'function' ? opts.onAbort : null;
    this.sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
    this.maxRetriesCap = Number.isFinite(Number(opts.maxRetriesCap)) ? boundedRetries(opts.maxRetriesCap) : MAX_RETRIES_CAP;
  }

  async getComputerControlService() {
    if (!this.computerControl) this.computerControl = await getComputerControl();
    return this.computerControl;
  }

  async executeWithVerification(toolName, args, conditions = [], recovery = {}, context = {}) {
    const startTime = Date.now();
    const auditEntry = {
      toolName,
      args,
      conditions,
      recovery,
      startTime,
      attempts: 0,
      verifications: [],
      status: 'pending',
    };
    this.auditLog.push(auditEntry);

    try {
      if (context?.signal?.aborted) {
        auditEntry.status = 'aborted';
        auditEntry.error = 'cancelled before execution';
        return { status: 'aborted', toolName, args, error: auditEntry.error, auditLog: [auditEntry] };
      }

      // Execute the tool through the injected runner.
      auditEntry.attempts++;
      const result = await this.executeTool(toolName, args, context);
      auditEntry.result = result;
      auditEntry.status = 'executed';

      // Verify conditions
      const verificationResults = await this.verify(conditions, { ...context, toolName, args, result });
      auditEntry.verifications = verificationResults;

      const allPassed = verificationResults.every(v => v.success);
      if (allPassed) {
        auditEntry.status = 'completed';
        return { status: 'completed', toolName, args, result, verifications: verificationResults, auditLog: [auditEntry] };
      }

      // Verification failed - attempt recovery
      auditEntry.status = 'verification_failed';
      return await this.recover(auditEntry, recovery, context);
    } catch (error) {
      auditEntry.status = 'error';
      auditEntry.error = String(error?.message || error);
      return await this.recover(auditEntry, recovery, context);
    }
  }

  async executeTool(toolName, args, context = {}) {
    if (typeof this.runTool !== 'function') {
      throw new Error('VerificationService has no runner: inject runTool (or executor) to execute tools');
    }
    return await this.runTool(toolName, args, context);
  }

  async verify(conditions, context = {}) {
    const list = Array.isArray(conditions) ? conditions : [];
    const results = [];
    for (const condition of list) {
      try {
        const result = await this.checkCondition(condition, context);
        results.push({ condition, ...result, timestamp: Date.now() });
      } catch (error) {
        // Fail closed: an error while checking is a failed check, never a pass.
        results.push({ condition, success: false, error: String(error?.message || error), timestamp: Date.now() });
      }
    }
    return results;
  }

  async checkCondition(condition, context) {
    const cond = condition && typeof condition === 'object' ? condition : {};
    switch (cond.type) {
      case 'file_exists': {
        if (typeof cond.target !== 'string' || !cond.target) {
          return { success: false, error: 'file_exists requires a target path' };
        }
        const exists = await fs.stat(cond.target).then(() => true).catch(() => false);
        return { success: exists, actualValue: exists, error: exists ? null : `File not found: ${cond.target}` };
      }
      case 'file_contains': {
        if (typeof cond.target !== 'string' || !cond.target) {
          return { success: false, error: 'file_contains requires a target path' };
        }
        try {
          const content = await fs.readFile(cond.target, 'utf8');
          const expected = cond.expected;
          const match = expected instanceof RegExp ? expected.test(content) : (typeof expected === 'string' && content.includes(expected));
          return { success: match, actualValue: content.slice(0, 500), error: match ? null : `Expected content not found in ${cond.target}` };
        } catch (error) {
          return { success: false, error: `Could not read file: ${error.message}` };
        }
      }
      case 'element_visible': {
        if (!this.playwright?.isRunning?.()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const visible = await page.isVisible(cond.target).catch(() => false);
        return { success: visible, actualValue: visible, error: visible ? null : `Element not visible: ${cond.target}` };
      }
      case 'text_present': {
        if (!this.playwright?.isRunning?.()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const text = await page.textContent(cond.target || 'body').catch(() => '');
        const expected = cond.expected;
        const match = expected instanceof RegExp ? expected.test(text || '') : (typeof expected === 'string' && (text || '').includes(expected));
        return { success: match, actualValue: text?.slice(0, 500), error: match ? null : `Text not found: ${expected}` };
      }
      case 'url_matches': {
        if (!this.playwright?.isRunning?.()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const currentUrl = page.url();
        const expected = cond.target;
        const match = expected instanceof RegExp ? expected.test(currentUrl) : currentUrl === expected;
        return { success: match, actualValue: currentUrl, error: match ? null : `URL mismatch: ${currentUrl} vs ${expected}` };
      }
      case 'command_succeeds': {
        // Verification never bypasses safety.mjs. Only a diagnostic command that safety.mjs calls
        // "safe" may run; a shell command, an unlisted flag or a path is refused before exec.
        const command = cond.target;
        const args = cond.args ?? [];
        const verdict = checkDiagnosticCommand(command, args);
        if (!verdict || verdict.level !== 'safe') {
          return { success: false, error: `command_succeeds refused by safety: ${verdict?.reason || 'not a safe diagnostic command'}` };
        }
        const timeoutMs = Number.isFinite(Number(cond.timeoutMs)) && Number(cond.timeoutMs) > 0
          ? Math.min(Number(cond.timeoutMs), 30_000)
          : 30_000;
        try {
          const { stdout } = await exec(verdict.command, verdict.argv, { timeout: timeoutMs });
          return { success: true, actualValue: stdout, error: null };
        } catch (error) {
          return { success: false, actualValue: error.stdout || error.stderr, error: `Command failed: ${error.message}` };
        }
      }
      case 'desktop_element_visible': {
        try {
          const cc = await this.getComputerControlService();
          const element = await cc.findElement(cond.target);
          if (!element) return { success: false, error: `Element not found: ${JSON.stringify(cond.target)}` };
          const visible = element.states?.includes('STATE_VISIBLE') || element.states?.includes('visible');
          return { success: visible, actualValue: element, error: visible ? null : `Element not visible: ${JSON.stringify(cond.target)}` };
        } catch (error) {
          return { success: false, error: String(error?.message || error) };
        }
      }
      case 'custom': {
        if (typeof cond.customFn !== 'function') {
          return { success: false, error: 'custom condition requires a customFn function' };
        }
        const result = await cond.customFn(context, cond.args);
        // A custom function that returns nothing is a failed check, not a pass.
        if (result && typeof result === 'object' && typeof result.success === 'boolean') return result;
        return { success: result === true, actualValue: result, error: result === true ? null : 'custom condition did not pass' };
      }
      default:
        return { success: false, error: `Unknown condition type: ${cond.type}` };
    }
  }

  getCurrentPage() {
    const pages = this.playwright?.listPages?.() || [];
    if (pages.length === 0) return null;
    return this.playwright.getPage(pages[pages.length - 1]);
  }

  async recover(auditEntry, recovery = {}, context = {}) {
    const policy = recovery && typeof recovery === 'object' ? recovery : {};
    const strategy = policy.type || 'retry';

    switch (strategy) {
      case 'retry': {
        const maxRetries = Math.min(boundedRetries(policy.maxRetries, 3), this.maxRetriesCap);
        const backoffMs = policy.backoffMs ?? 1000;
        const maxBackoffMs = policy.maxBackoffMs ?? MAX_BACKOFF_MS;
        for (let i = 1; i <= maxRetries; i++) {
          if (context?.signal?.aborted) {
            auditEntry.status = 'aborted';
            return { status: 'aborted', toolName: auditEntry.toolName, args: auditEntry.args, error: 'cancelled during recovery', recoveryAttempts: i - 1, auditLog: [auditEntry] };
          }
          await this.sleep(backoffDelay(backoffMs, i, maxBackoffMs));
          try {
            const result = await this.executeTool(auditEntry.toolName, auditEntry.args, context);
            auditEntry.attempts++;
            auditEntry.result = result;
            const verificationResults = await this.verify(auditEntry.conditions, { ...context, toolName: auditEntry.toolName, args: auditEntry.args, result });
            auditEntry.verifications = verificationResults;
            if (verificationResults.every(v => v.success)) {
              auditEntry.status = 'recovered';
              return { status: 'recovered', toolName: auditEntry.toolName, args: auditEntry.args, result, verifications: verificationResults, recoveryAttempts: i, auditLog: [auditEntry] };
            }
          } catch (error) {
            auditEntry.attempts++;
            auditEntry.error = String(error?.message || error);
          }
        }
        auditEntry.status = 'failed';
        return { status: 'failed', toolName: auditEntry.toolName, args: auditEntry.args, error: auditEntry.error, verifications: auditEntry.verifications, recoveryAttempts: maxRetries, auditLog: [auditEntry] };
      }

      case 'alternate_tool': {
        if (typeof policy.alternateTool !== 'string' || !policy.alternateTool) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: 'alternate_tool strategy requires alternateTool', auditLog: [auditEntry] };
        }
        try {
          const args = policy.alternateArgs && typeof policy.alternateArgs === 'object' ? policy.alternateArgs : auditEntry.args;
          if (context?.signal?.aborted) {
            auditEntry.status = 'aborted';
            return { status: 'aborted', error: 'cancelled during recovery', auditLog: [auditEntry] };
          }
          const result = await this.executeTool(policy.alternateTool, args, context);
          auditEntry.attempts++;
          auditEntry.result = result;
          auditEntry.recoveryTool = policy.alternateTool;
          const verificationResults = await this.verify(auditEntry.conditions, { ...context, toolName: policy.alternateTool, args, result });
          auditEntry.verifications = verificationResults;
          if (!verificationResults.every(v => v.success)) {
            auditEntry.status = 'failed';
            return { status: 'failed', toolName: policy.alternateTool, args, result, verifications: verificationResults, recoveryAttempts: 1, auditLog: [auditEntry] };
          }
          auditEntry.status = 'recovered';
          return { status: 'recovered', toolName: policy.alternateTool, args, result, verifications: verificationResults, recoveryAttempts: 1, auditLog: [auditEntry] };
        } catch (error) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: `Alternate tool failed: ${String(error?.message || error)}`, auditLog: [auditEntry] };
        }
      }

      case 'alternate_approach': {
        const approach = policy.alternateApproach;
        if (!approach) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: 'alternate_approach requires alternateApproach (a function or { tool, args })', auditLog: [auditEntry] };
        }
        try {
          if (context?.signal?.aborted) {
            auditEntry.status = 'aborted';
            return { status: 'aborted', error: 'cancelled during recovery', auditLog: [auditEntry] };
          }
          let result;
          if (typeof approach === 'function') {
            result = await approach(auditEntry, context);
          } else if (typeof approach === 'object' && typeof approach.tool === 'string') {
            result = await this.executeTool(approach.tool, approach.args ?? auditEntry.args, context);
          } else {
            auditEntry.status = 'failed';
            return { status: 'failed', error: 'alternate_approach is not runnable (give a function or { tool, args })', auditLog: [auditEntry] };
          }
          auditEntry.attempts++;
          auditEntry.result = result;
          auditEntry.recoveryApproach = typeof approach === 'string' ? approach : (approach.approach || approach.tool || 'function');
          // An approach that was handed no conditions is done; otherwise it must actually verify.
          const verificationResults = await this.verify(auditEntry.conditions, { ...context, toolName: auditEntry.toolName, args: auditEntry.args, result });
          auditEntry.verifications = verificationResults;
          if (!verificationResults.every(v => v.success)) {
            auditEntry.status = 'failed';
            return { status: 'failed', result, verifications: verificationResults, recoveryAttempts: 1, auditLog: [auditEntry] };
          }
          auditEntry.status = 'recovered';
          return { status: 'recovered', toolName: auditEntry.toolName, args: auditEntry.args, result, verifications: verificationResults, recoveryAttempts: 1, auditLog: [auditEntry] };
        } catch (error) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: `Alternate approach failed: ${String(error?.message || error)}`, auditLog: [auditEntry] };
        }
      }

      case 'escalate': {
        const message = policy.escalationMessage || 'Verification failed, manual intervention needed';
        auditEntry.status = 'escalated';
        try {
          const notify = typeof policy.onEscalate === 'function' ? policy.onEscalate : this.onEscalate;
          if (notify) await notify({ auditEntry, message, context, reason: policy.reason ?? null });
        } catch (error) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: `Escalation handler failed: ${String(error?.message || error)}`, auditLog: [auditEntry] };
        }
        return { status: 'escalated', toolName: auditEntry.toolName, args: auditEntry.args, error: message, auditLog: [auditEntry] };
      }

      case 'abort': {
        auditEntry.status = 'aborted';
        try {
          const notify = typeof policy.onAbort === 'function' ? policy.onAbort : this.onAbort;
          if (notify) await notify({ auditEntry, reason: policy.reason ?? null, context });
        } catch (error) {
          return { status: 'aborted', toolName: auditEntry.toolName, args: auditEntry.args, error: `Execution aborted per recovery strategy (abort handler error: ${String(error?.message || error)})`, auditLog: [auditEntry] };
        }
        return { status: 'aborted', toolName: auditEntry.toolName, args: auditEntry.args, error: policy.reason || 'Execution aborted per recovery strategy', auditLog: [auditEntry] };
      }

      default: {
        auditEntry.status = 'failed';
        return { status: 'failed', error: `Unknown recovery strategy: ${strategy}`, auditLog: [auditEntry] };
      }
    }
  }

  getAuditLog() {
    return this.auditLog;
  }

  clearAuditLog() {
    this.auditLog = [];
  }
}

export const DEFAULT_RETRY_POLICY = {
  type: 'retry',
  maxRetries: 3,
  backoffMs: 1000,
};

export const ALTERNATE_TOOL_POLICY = {
  type: 'alternate_tool',
  maxRetries: 1,
  alternateTool: null, // Set per tool
};

export const ESCALATION_POLICY = {
  type: 'escalate',
  escalationMessage: 'Automated verification failed. Manual intervention needed.',
};

let defaultService = null;
export function getVerificationService(opts = {}) {
  if (!defaultService) defaultService = new VerificationService(opts);
  return defaultService;
}

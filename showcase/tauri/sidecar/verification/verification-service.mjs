// Verification Service (V2.3): Execute→Observe→Verify→Recover loop.
// General verification conditions and recovery strategies.
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getPlaywrightAdapter } from '../browser-intelligence/playwright-adapter.mjs';
import { getComputerControl } from '../computer-control/index.mjs';

const exec = promisify(execFile);

export class VerificationService {
  constructor(opts = {}) {
    this.playwright = getPlaywrightAdapter();
    // getComputerControl() is async (it connects AT-SPI and D-Bus). Await it on first use rather
    // than storing the pending Promise, which made every desktop condition fail on `cc.findElement`.
    this.computerControl = null;
    this.auditLog = [];
  }

  async getComputerControlService() {
    if (!this.computerControl) this.computerControl = await getComputerControl();
    return this.computerControl;
  }

  async executeWithVerification(toolName, args, conditions = [], recovery = {}) {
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
      // Execute the tool
      auditEntry.attempts++;
      const result = await this.executeTool(toolName, args);
      auditEntry.result = result;
      auditEntry.status = 'executed';

      // Verify conditions
      const verificationResults = await this.verify(conditions, { toolName, args, result });
      auditEntry.verifications = verificationResults;

      const allPassed = verificationResults.every(v => v.success);
      if (allPassed) {
        auditEntry.status = 'completed';
        return { status: 'completed', toolName, args, result, verifications: verificationResults, auditLog: [auditEntry] };
      }

      // Verification failed - attempt recovery
      auditEntry.status = 'verification_failed';
      return await this.recover(auditEntry, recovery);
    } catch (error) {
      auditEntry.status = 'error';
      auditEntry.error = String(error?.message || error);
      return await this.recover(auditEntry, recovery);
    }
  }

  async executeTool(toolName, args) {
    // This would integrate with the Agent Core's tool executor
    // For now, return a placeholder - actual integration happens in executor.mjs
    throw new Error(`Tool execution not directly implemented - use Agent Core executor`);
  }

  async verify(conditions, context = {}) {
    const results = [];
    for (const condition of conditions) {
      try {
        const result = await this.checkCondition(condition, context);
        results.push({ condition, ...result, timestamp: Date.now() });
      } catch (error) {
        results.push({ condition, success: false, error: String(error?.message || error), timestamp: Date.now() });
      }
    }
    return results;
  }

  async checkCondition(condition, context) {
    switch (condition.type) {
      case 'file_exists': {
        const exists = await fs.stat(condition.target).then(() => true).catch(() => false);
        return { success: exists, actualValue: exists, error: exists ? null : `File not found: ${condition.target}` };
      }
      case 'file_contains': {
        try {
          const content = await fs.readFile(condition.target, 'utf8');
          const expected = condition.expected;
          const match = expected instanceof RegExp ? expected.test(content) : content.includes(expected);
          return { success: match, actualValue: content.slice(0, 500), error: match ? null : `Expected content not found in ${condition.target}` };
        } catch (error) {
          return { success: false, error: `Could not read file: ${error.message}` };
        }
      }
      case 'element_visible': {
        if (!this.playwright.isRunning()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const visible = await page.isVisible(condition.target).catch(() => false);
        return { success: visible, actualValue: visible, error: visible ? null : `Element not visible: ${condition.target}` };
      }
      case 'text_present': {
        if (!this.playwright.isRunning()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const text = await page.textContent(condition.target || 'body').catch(() => '');
        const expected = condition.expected;
        const match = expected instanceof RegExp ? expected.test(text || '') : (text || '').includes(expected);
        return { success: match, actualValue: text?.slice(0, 500), error: match ? null : `Text not found: ${expected}` };
      }
      case 'url_matches': {
        if (!this.playwright.isRunning()) {
          return { success: false, error: 'Playwright browser not connected' };
        }
        const { page } = this.getCurrentPage() || {};
        if (!page) return { success: false, error: 'No active page' };
        const currentUrl = page.url();
        const expected = condition.target;
        const match = expected instanceof RegExp ? expected.test(currentUrl) : currentUrl === expected;
        return { success: match, actualValue: currentUrl, error: match ? null : `URL mismatch: ${currentUrl} vs ${expected}` };
      }
      case 'command_succeeds': {
        try {
          const { stdout, stderr } = await exec(condition.target, condition.args || [], { timeout: condition.timeoutMs || 30000 });
          return { success: true, actualValue: stdout, error: null };
        } catch (error) {
          return { success: false, actualValue: error.stdout || error.stderr, error: `Command failed: ${error.message}` };
        }
      }
      case 'desktop_element_visible': {
        try {
          const cc = await this.getComputerControlService();
          const element = await cc.findElement(condition.target);
          if (!element) return { success: false, error: `Element not found: ${JSON.stringify(condition.target)}` };
          const visible = element.states?.includes('STATE_VISIBLE') || element.states?.includes('visible');
          return { success: visible, actualValue: element, error: visible ? null : `Element not visible: ${JSON.stringify(condition.target)}` };
        } catch (error) {
          return { success: false, error: String(error?.message || error) };
        }
      }
      case 'custom': {
        if (typeof condition.customFn !== 'function') {
          return { success: false, error: 'custom condition requires a customFn function' };
        }
        return await condition.customFn(context, condition.args);
      }
      default:
        return { success: false, error: `Unknown condition type: ${condition.type}` };
    }
  }

  getCurrentPage() {
    const pages = this.playwright.listPages();
    if (pages.length === 0) return null;
    return this.playwright.getPage(pages[pages.length - 1]);
  }

  async recover(auditEntry, recovery) {
    const strategy = recovery.type || 'retry';
    const maxRetries = recovery.maxRetries || 3;
    const backoffMs = recovery.backoffMs || 1000;

    switch (strategy) {
      case 'retry':
        for (let i = 1; i <= maxRetries; i++) {
          await new Promise(r => setTimeout(r, backoffMs * i));
          try {
            const result = await this.executeTool(auditEntry.toolName, auditEntry.args);
            auditEntry.attempts++;
            auditEntry.result = result;
            const verificationResults = await this.verify(auditEntry.conditions, { toolName: auditEntry.toolName, args: auditEntry.args, result });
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

      case 'alternate_tool':
        if (!recovery.alternateTool) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: 'alternate_tool strategy requires alternateTool', auditLog: [auditEntry] };
        }
        try {
          const result = await this.executeTool(recovery.alternateTool, auditEntry.args);
          auditEntry.status = 'recovered';
          auditEntry.recoveryTool = recovery.alternateTool;
          return { status: 'recovered', toolName: recovery.alternateTool, args: auditEntry.args, result, recoveryAttempts: 1, auditLog: [auditEntry] };
        } catch (error) {
          auditEntry.status = 'failed';
          return { status: 'failed', error: `Alternate tool failed: ${error.message}`, auditLog: [auditEntry] };
        }

      case 'alternate_approach':
        // This would require planner integration
        auditEntry.status = 'failed';
        return { status: 'failed', error: 'alternate_approach requires planner integration', auditLog: [auditEntry] };

      case 'escalate':
        auditEntry.status = 'escalated';
        return { status: 'escalated', toolName: auditEntry.toolName, args: auditEntry.args, error: recovery.escalationMessage || 'Verification failed, manual intervention needed', auditLog: [auditEntry] };

      case 'abort':
        auditEntry.status = 'aborted';
        return { status: 'aborted', toolName: auditEntry.toolName, args: auditEntry.args, error: 'Execution aborted per recovery strategy', auditLog: [auditEntry] };

      default:
        auditEntry.status = 'failed';
        return { status: 'failed', error: `Unknown recovery strategy: ${strategy}`, auditLog: [auditEntry] };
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
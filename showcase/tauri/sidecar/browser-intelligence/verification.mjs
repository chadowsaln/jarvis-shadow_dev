// Browser Verification (V2.2): Verification conditions for browser actions.
import { getPlaywrightAdapter } from './playwright-adapter.mjs';

export class BrowserVerification {
  constructor(opts = {}) {
    this.adapter = getPlaywrightAdapter(opts);
  }

  async verify(pageId, conditions) {
    const results = [];
    for (const condition of conditions) {
      try {
        const result = await this.checkCondition(pageId, condition);
        results.push({ condition, ...result });
      } catch (e) {
        results.push({ condition, ok: false, error: String(e?.message || e) });
      }
    }
    return results;
  }

  async checkCondition(pageId, condition) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    switch (condition.type) {
      case 'url_matches': {
        const currentUrl = page.url();
        const expected = condition.target;
        const match = expected instanceof RegExp ? expected.test(currentUrl) : currentUrl.includes(expected);
        return { ok: match, actualValue: currentUrl, error: match ? null : `URL "${currentUrl}" does not match "${expected}"` };
      }
      case 'element_visible': {
        const visible = await page.isVisible(condition.target).catch(() => false);
        return { ok: visible, actualValue: visible, error: visible ? null : `Element "${condition.target}" is not visible` };
      }
      case 'text_present': {
        const text = await page.textContent(condition.target).catch(() => '');
        const expected = condition.expected;
        const match = expected instanceof RegExp ? expected.test(text || '') : (text || '').includes(expected);
        return { ok: match, actualValue: text, error: match ? null : `Text "${expected}" not found in "${text?.slice(0, 200)}"` };
      }
      case 'element_exists': {
        const handle = await page.$(condition.target).catch(() => null);
        const exists = !!handle;
        return { ok: exists, actualValue: exists, error: exists ? null : `Element "${condition.target}" does not exist` };
      }
      case 'element_count': {
        const handles = await page.$$(condition.target).catch(() => []);
        const count = handles.length;
        const expected = condition.expected || { min: 1 };
        const match = (!expected.min || count >= expected.min) && (!expected.max || count <= expected.max);
        return { ok: match, actualValue: count, error: match ? null : `Element count ${count} not in range [${expected.min || 0}, ${expected.max || '∞'}]` };
      }
      case 'page_load_state': {
        const state = await page.evaluate(() => document.readyState);
        const expected = condition.target || 'complete';
        const match = state === expected;
        return { ok: match, actualValue: state, error: match ? null : `Page load state is "${state}", expected "${expected}"` };
      }
      case 'navigation': {
        const currentUrl = page.url();
        const expected = condition.target;
        const match = expected instanceof RegExp ? expected.test(currentUrl) : currentUrl === expected;
        return { ok: match, actualValue: currentUrl, error: match ? null : `Navigation to "${expected}" failed, current: "${currentUrl}"` };
      }
      case 'custom': {
        if (typeof condition.customFn !== 'function') {
          return { ok: false, error: 'custom condition requires a customFn function' };
        }
        return condition.customFn(page, condition.args);
      }
      default:
        return { ok: false, error: `Unknown condition type: ${condition.type}` };
    }
  }

  async waitForCondition(pageId, condition, opts = {}) {
    const timeout = opts.timeout || 10000;
    const interval = opts.interval || 500;
    const start = Date.now();

    while (Date.now() - start < timeout) {
      const result = await this.checkCondition(pageId, condition);
      if (result.ok) return result;
      await new Promise(r => setTimeout(r, interval));
    }

    return { ok: false, error: `Condition not met within ${timeout}ms`, timeout: true };
  }
}

let defaultVerification = null;
export function getBrowserVerification(opts = {}) {
  if (!defaultVerification) defaultVerification = new BrowserVerification(opts);
  return defaultVerification;
}
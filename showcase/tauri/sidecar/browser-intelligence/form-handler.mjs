// Form Handler (V2.2): Form filling, submission, validation.
import { getPlaywrightAdapter } from './playwright-adapter.mjs';

export class FormHandler {
  constructor(opts = {}) {
    this.adapter = getPlaywrightAdapter(opts);
  }

  async fill(pageId, formSelector, data, opts = {}) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    const results = [];
    for (const [field, value] of Object.entries(data)) {
      try {
        // Try multiple selector strategies
        const strategies = [
          `${formSelector} [name="${field}"]`,
          `${formSelector} #${field}`,
          `${formSelector} input[name="${field}"]`,
          `${formSelector} textarea[name="${field}"]`,
          `${formSelector} select[name="${field}"]`,
          `[data-testid="${field}"]`,
          `[aria-label="${field}"]`,
        ];

        let filled = false;
        for (const selector of strategies) {
          try {
            await page.fill(selector, value, { delay: opts.delayMs || 10, force: true });
            filled = true;
            break;
          } catch {}
        }

        if (!filled) {
          results.push({ field, ok: false, error: 'Field not found' });
        } else {
          results.push({ field, ok: true });
        }
      } catch (e) {
        results.push({ field, ok: false, error: String(e?.message || e) });
      }
    }

    return { ok: true, results };
  }

  async submit(pageId, formSelector, opts = {}) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    try {
      // Try to find and click submit button
      const submitSelectors = [
        `${formSelector} [type="submit"]`,
        `${formSelector} button[type="submit"]`,
        `${formSelector} input[type="submit"]`,
        `${formSelector} button:has-text("Submit")`,
        `${formSelector} button:has-text("Send")`,
        `${formSelector} button:has-text("Save")`,
        `${formSelector} button:has-text("Login")`,
        `${formSelector} button:has-text("Sign in")`,
      ];

      for (const selector of submitSelectors) {
        try {
          await page.click(selector, { force: true, timeout: 5000 });
          return { ok: true, submitted: true };
        } catch {}
      }

      // Fallback: submit via form element
      await page.evaluate((sel) => {
        const form = document.querySelector(sel);
        if (form) form.submit();
      }, formSelector);

      return { ok: true, submitted: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  async validate(pageId, formSelector, rules = {}) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    const errors = [];
    for (const [field, rule] of Object.entries(rules)) {
      try {
        const value = await page.evaluate((sel, f) => {
          const el = document.querySelector(`${sel} [name="${f}"]`) || document.querySelector(`${sel} #${f}`);
          return el?.value ?? '';
        }, formSelector, field);

        if (rule.required && !value) {
          errors.push({ field, error: 'Required field is empty' });
        }
        if (rule.pattern && !new RegExp(rule.pattern).test(value)) {
          errors.push({ field, error: `Value does not match pattern: ${rule.pattern}` });
        }
        if (rule.minLength && value.length < rule.minLength) {
          errors.push({ field, error: `Minimum length is ${rule.minLength}` });
        }
        if (rule.maxLength && value.length > rule.maxLength) {
          errors.push({ field, error: `Maximum length is ${rule.maxLength}` });
        }
        if (rule.custom && typeof rule.custom === 'function') {
          const result = await rule.custom(value, page);
          if (!result) errors.push({ field, error: rule.message || 'Custom validation failed' });
        }
      } catch (e) {
        errors.push({ field, error: String(e?.message || e) });
      }
    }

    return { ok: errors.length === 0, errors };
  }

  async getValues(pageId, formSelector) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    const data = await page.evaluate((sel) => {
      const form = document.querySelector(sel);
      if (!form) return {};
      const fd = new FormData(form);
      const obj = {};
      for (const [k, v] of fd.entries()) obj[k] = v;
      return obj;
    }, formSelector);

    return { ok: true, data };
  }

  async clear(pageId, formSelector) {
    const { page } = this.adapter.getPage(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);

    await page.evaluate((sel) => {
      const form = document.querySelector(sel);
      if (form) form.reset();
    }, formSelector);

    return { ok: true };
  }
}

let defaultHandler = null;
export function getFormHandler(opts = {}) {
  if (!defaultHandler) defaultHandler = new FormHandler(opts);
  return defaultHandler;
}
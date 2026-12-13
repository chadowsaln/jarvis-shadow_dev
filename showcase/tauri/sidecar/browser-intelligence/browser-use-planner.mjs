// Browser Use Planner (V2.2): Structured DOM/AX locator & step planner for web tasks.
// plan() turns a natural-language task into ordered steps, each carrying a DOM/AX locator.
// executePlan() runs every step through an injected runTool callback, with stopOnError support.
import { getPlaywrightAdapter } from './playwright-adapter.mjs';

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class BrowserUsePlanner {
  constructor(opts = {}) {
    this.adapter = opts.adapter || getPlaywrightAdapter(opts);
  }

  /** Build ranked DOM/AX locator candidates for a human-readable target description. */
  buildLocators(target, opts = {}) {
    const t = String(target || '').trim();
    if (!t) return [];
    const role = String(opts.role || '').toLowerCase();
    const locators = [];

    const push = (kind, selector, extra, score) => {
      locators.push({ kind, selector, score, target: t, ...extra });
    };

    // Role + exact text (strongest accessibility-tree signal)
    if (role) {
      push('role-text', `[role="${role}"]:text("${escapeRegex(t)}")`, { role }, 1.0);
      push('role-text-contains', `[role="${role}"]:text-matches("${escapeRegex(t)}")`, { role }, 0.85);
    }
    // Text matches (links, buttons, headings)
    push('text', `:text("${escapeRegex(t)}")`, null, 0.9);
    push('text-contains', `:text-matches("${escapeRegex(t)}")`, null, 0.75);
    // Form-field hints
    push('label', `[aria-label="${escapeRegex(t)}"]`, null, 0.65);
    push('placeholder', `[placeholder="${escapeRegex(t)}"]`, null, 0.6);
    push('name', `[name="${escapeRegex(t)}"]`, null, 0.6);
    // Fallback: any element containing the text
    push('any', `*:text-matches("${escapeRegex(t)}")`, null, 0.4);

    return locators;
  }

  /** Turn a task into an ordered plan of steps, each with a DOM/AX locator. */
  plan(task, opts = {}) {
    const t = String(task || '').trim();
    const lower = t.toLowerCase();
    const steps = [];
    let nextId = 1;

    const urlMatch = t.match(/https?:\/\/[^\s]+/);
    const searchUrl = 'https://www.google.com/search?q=' + encodeURIComponent(t);

    const add = (tool, target, locator, args, description) => {
      steps.push({
        id: `step_${nextId++}`,
        tool,
        target: target || '',
        locator: locator || null,
        args: args || {},
        description: description || '',
      });
    };

    if (lower.startsWith('go to') || lower.startsWith('open') || lower.startsWith('navigate')) {
      const rest = lower.replace(/^(go to|open|navigate)\s+/i, '').trim();
      const url = urlMatch ? urlMatch[0] : (/^https?:\/\//.test(rest) ? rest : searchUrl);
      add('navigate', url, null, { url }, `Open ${url}`);
    }

    if (lower.includes('search') || lower.includes('look up') || lower.includes('find')) {
      if (!steps.some((s) => s.tool === 'navigate')) add('navigate', 'Search results', null, { url: searchUrl }, 'Search the web');
      add('read', 'Results', null, { selector: 'body' }, 'Read the results page');
    }

    const clickTarget = (lower.match(/click\s+(?:the\s+)?(.+)/) || [])[1];
    if (clickTarget) {
      const locators = this.buildLocators(clickTarget, { role: 'button' });
      add('click', clickTarget, locators[0] || null, { selector: locators[0]?.selector || clickTarget }, `Click ${clickTarget}`);
    }

    const typeMatch = lower.match(/(?:type|enter)\s+(?:the\s+)?(?:text\s+)?"?([^"]*?)"?\s+(?:into|in)\s+(.+)/) || lower.match(/(?:type|enter)\s+"?([^"]*?)"?/);
    if (typeMatch && typeMatch[1]) {
      const text = typeMatch[1];
      const target = typeMatch[2] || 'the active field';
      const locators = this.buildLocators(target, { role: 'textbox' });
      add('type', target, locators[0] || null, { selector: locators[0]?.selector || target, text }, `Type "${text}" into ${target}`);
    }

    if (lower.includes('screenshot')) add('screenshot', 'page', null, {}, 'Take a screenshot');
    if (lower.includes('verify') || lower.includes('assert') || lower.includes('check')) {
      add('assert', t, null, { expected: t }, `Verify "${t}" is present`);
    }

    if (!steps.length) add('navigate', 'Search results', null, { url: searchUrl }, `Search the web for: ${t}`);

    return { ok: true, task, steps, count: steps.length };
  }

  /** Execute a plan by running every step through the injected runTool callback. */
  async executePlan(plan, opts = {}) {
    const { runTool, stopOnError = false, onStep } = opts;
    if (typeof runTool !== 'function') throw new Error('runTool callback is required to execute a plan');
    const steps = Array.isArray(plan) ? plan : (plan && Array.isArray(plan.steps) ? plan.steps : []);
    const results = [];
    for (const step of steps) {
      const started = Date.now();
      let status = 'ok';
      let result;
      let error;
      try {
        result = await runTool(step);
      } catch (e) {
        status = 'failed';
        error = String(e?.message || e);
      }
      const entry = { ...step, status, result, error, elapsed: Date.now() - started };
      results.push(entry);
      onStep?.(entry);
      if (status === 'failed' && stopOnError) break;
    }
    return {
      ok: results.every((r) => r.status === 'ok'),
      results,
      failed: results.filter((r) => r.status === 'failed').length,
      elapsed: results.reduce((a, b) => a + b.elapsed, 0),
    };
  }

  /** Convenience: plan a task and execute it in one call. */
  async planAndExecute(task, opts = {}) {
    const planned = this.plan(task, opts);
    return this.executePlan(planned.steps, opts);
  }
}

let defaultPlanner = null;
export function getBrowserUsePlanner(opts = {}) {
  if (!defaultPlanner) defaultPlanner = new BrowserUsePlanner(opts);
  return defaultPlanner;
}

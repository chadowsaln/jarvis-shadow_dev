// Browser Use Planner (V2.2): Optional planning layer for complex multi-step web research.
import { getPlaywrightAdapter } from './playwright-adapter.mjs';

export class BrowserUsePlanner {
  constructor(opts = {}) {
    this.adapter = getPlaywrightAdapter(opts);
  }

  async plan(task, opts = {}) {
    // This is a placeholder for Browser Use integration.
    // In a full implementation, this would use an LLM to plan the steps.
    // For now, return a basic plan structure.
    const steps = this.generateBasicPlan(task);
    return { ok: true, plan: steps };
  }

  generateBasicPlan(task) {
    const lowerTask = task.toLowerCase();
    const steps = [];

    if (lowerTask.includes('search') || lowerTask.includes('find') || lowerTask.includes('look up')) {
      steps.push({
        tool: 'browser_open',
        args: { url: 'https://www.google.com/search?q=' + encodeURIComponent(task) },
        description: 'Search for the query',
      });
      steps.push({
        tool: 'browser_read_page',
        args: { selector: 'body' },
        description: 'Read search results',
      });
    }

    if (lowerTask.includes('compare') || lowerTask.includes('evaluate')) {
      steps.push({
        tool: 'browser_open',
        args: { url: 'https://www.google.com/search?q=' + encodeURIComponent(task + ' comparison') },
        description: 'Search for comparison',
      });
    }

    if (lowerTask.includes('save') || lowerTask.includes('write') || lowerTask.includes('create')) {
      steps.push({
        tool: 'write_file',
        args: { path: '~/Documents/research-result.md', content: 'Research results here' },
        description: 'Save results to file',
      });
    }

    if (!steps.length) {
      steps.push({
        tool: 'browser_open',
        args: { url: 'https://www.google.com/search?q=' + encodeURIComponent(task) },
        description: 'Search the web',
      });
    }

    return steps;
  }

  async executePlan(plan, opts = {}) {
    const results = [];
    for (const step of plan) {
      try {
        // This would execute the step using the appropriate tool
        // For now, just return the plan as a result
        results.push({ step, status: 'planned' });
      } catch (e) {
        results.push({ step, status: 'failed', error: String(e?.message || e) });
        if (opts.stopOnError) break;
      }
    }
    return { ok: true, results };
  }
}

let defaultPlanner = null;
export function getBrowserUsePlanner(opts = {}) {
  if (!defaultPlanner) defaultPlanner = new BrowserUsePlanner(opts);
  return defaultPlanner;
}
// Playwright Adapter (V2.2): Browser lifecycle, DOM/accessibility inspection,
// session preservation, and structured web page reading.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function findSystemChromium() {
  const candidates = [
    process.env.JARVIS_CHROMIUM,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/brave-browser',
    '/usr/bin/brave-browser-stable',
    '/usr/bin/brave-browser-beta',
    '/usr/bin/brave-browser-nightly',
    '/usr/bin/microsoft-edge',
    '/usr/bin/vivaldi',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { await fs.access(candidate); return candidate; } catch { /* try the next one */ }
  }
  return null;
}

export class PlaywrightAdapter {
  constructor(opts = {}) {
    // Playwright's launchPersistentContext() returns a BrowserContext, not a Browser. Keeping the
    // context here (and aliasing it as `browser` for older callers) is what makes the whole
    // browser path usable: the context owns the pages, the persistent profile and the CDP session.
    this.context = null;
    this.browser = null;
    this.closed = false;
    this.contexts = new Map();
    this.pages = new Map();
    this.userDataDir = opts.userDataDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'browser-profiles', 'default');
    this.headless = opts.headless !== false;
    this.launchOptions = opts.launchOptions || {};
  }

  /** True while the persistent context is open. Never call `browser.isConnected()` on a context. */
  isRunning() {
    return !!(this.context && !this.closed);
  }

  async ensureRunning(opts = {}) {
    if (!this.isRunning()) await this.launch(opts);
    return this.context;
  }

  launchOptionsFor(opts = {}) {
    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-translate',
      '--disable-gpu',
      '--no-sandbox',
      ...(this.launchOptions.args || []),
    ];
    return {
      ...this.launchOptions,
      headless: opts.headless !== false,
      args,
      viewport: opts.viewport || { width: 1280, height: 720 },
    };
  }

  /** Launch a persistent context into `dir` and register it under `contextId`. */
  async launchPersistentInto(contextId, dir, opts = {}) {
    await fs.mkdir(dir, { recursive: true });
    this.closed = false;
    let launchOpts = this.launchOptionsFor(opts);
    try {
      this.context = await chromium.launchPersistentContext(dir, launchOpts);
    } catch (error) {
      // Playwright does not ship its browser with the npm package. When Chromium was never
      // downloaded, use a browser already installed on the machine; if that fails too, say
      // exactly what to run instead of the raw spawn error.
      if (!/Executable doesn't exist|is not found/i.test(String(error?.message))) throw error;
      const system = await findSystemChromium();
      const retry = system ? { ...launchOpts, executablePath: system } : { ...launchOpts, channel: launchOpts.channel || 'chrome' };
      try {
        this.context = await chromium.launchPersistentContext(dir, retry);
      } catch (fallbackError) {
        throw new Error(`Playwright's Chromium is not installed and no system Chromium could start. Run \`npx playwright install chromium\` in ${process.cwd()} or install Chromium/Google Chrome. (${fallbackError.message})`);
      }
    }
    // Compatibility alias: the context is addressable as `browser` by older callers.
    this.browser = this.context;
    this.contexts.set(contextId, this.context);
    return this.context;
  }

  async launch(opts = {}) {
    if (this.isRunning()) {
      return { ok: true, alreadyRunning: true, context: this.context };
    }
    await this.launchPersistentInto('persistent', this.userDataDir, opts);
    return { ok: true, context: this.context };
  }

  async newContext(opts = {}) {
    // Ephemeral: an isolated context with its own throwaway profile directory; nothing is shared
    // with the persistent profile and closing it drops the profile (no orphan data or processes).
    if (opts.ephemeral) {
      const dir = opts.userDataDir || await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-browser-ephemeral-'));
      const contextId = `ephemeral_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await this.launchPersistentInto(contextId, dir, opts);
      return { contextId, context: this.context, ephemeral: true, userDataDir: dir };
    }
    // Persistent: one profile, many pages. The first caller's profile wins.
    if (!this.isRunning() && opts.userDataDir) this.userDataDir = opts.userDataDir;
    if (!this.isRunning()) await this.launch({ headless: opts.headless });
    this.contexts.set('persistent', this.context);
    return { contextId: 'persistent', context: this.context };
  }

  async newPage(contextId, opts = {}) {
    const context = this.contexts.get(contextId) || (this.isRunning() ? this.context : null);
    if (!context) throw new Error(`Context ${contextId} not found`);
    const page = await context.newPage();
    const pageId = `page_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.pages.set(pageId, { page, contextId });
    return { pageId, page };
  }

  async navigateWithPageId(pageId, url, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const cleanUrl = url.startsWith('http://') || url.startsWith('https://') || url.startsWith('about:') || url.startsWith('data:')
      ? url : `https://${url}`;
    const response = await page.goto(cleanUrl, {
      waitUntil: opts.waitUntil || 'domcontentloaded',
      timeout: opts.timeout || 30000,
    });
    return { ok: true, url: cleanUrl, status: response?.status() };
  }

  async getDOMSnapshotWithPageId(pageId, selector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const handle = selector ? await page.$(selector) : page;
    if (!handle) return { ok: false, error: 'Element not found' };
    const html = await handle.evaluate(el => el.outerHTML);
    return { ok: true, html };
  }

  async getAccessibilityTreeWithPageId(pageId, rootSelector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const snapshot = await page.accessibility.snapshot({ root: rootSelector ? await page.$(rootSelector) : undefined });
    return { ok: true, tree: snapshot };
  }

  async findElementsWithPageId(pageId, criteria) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const elements = [];
    if (criteria.selector) {
      const handles = await page.$$(criteria.selector);
      for (const handle of handles) {
        const box = await handle.boundingBox();
        const text = await handle.evaluate(el => el.textContent?.trim() || '');
        const tag = await handle.evaluate(el => el.tagName.toLowerCase());
        const role = await handle.getAttribute('role');
        elements.push({ selector: criteria.selector, tag, text, role, box });
      }
    }
    if (criteria.text) {
      const handles = await page.$$(`:text-matches("${criteria.text.replace(/"/g, '\\"')}")`);
      for (const handle of handles) {
        const box = await handle.boundingBox();
        const text = await handle.evaluate(el => el.textContent?.trim() || '');
        const tag = await handle.evaluate(el => el.tagName.toLowerCase());
        elements.push({ text, tag, box });
      }
    }
    if (criteria.role) {
      const handles = await page.$$(`[role="${criteria.role}"]`);
      for (const handle of handles) {
        const box = await handle.boundingBox();
        const text = await handle.evaluate(el => el.textContent?.trim() || '');
        const tag = await handle.evaluate(el => el.tagName.toLowerCase());
        elements.push({ role: criteria.role, tag, text, box });
      }
    }
    return { ok: true, elements: elements.slice(0, criteria.limit || 50) };
  }

  async getElementBoundsWithPageId(pageId, selector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const handle = await page.$(selector);
    if (!handle) return { ok: false, error: 'Element not found' };
    const box = await handle.boundingBox();
    return { ok: true, bounds: box };
  }

  async clickWithPageId(pageId, selector, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.click(selector, {
      button: opts.button || 'left',
      clickCount: opts.double ? 2 : 1,
      delay: opts.delay,
      force: opts.force,
      noWaitAfter: opts.noWaitAfter,
      position: opts.position,
      modifiers: opts.modifiers,
      trial: opts.trial,
    });
    return { ok: true };
  }

  async typeWithPageId(pageId, selector, text, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.fill(selector, text, {
      delay: opts.delayMs || 10,
      force: opts.force,
      noWaitAfter: opts.noWaitAfter,
    });
    return { ok: true };
  }

  async selectOptionWithPageId(pageId, selector, values) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.selectOption(selector, values);
    return { ok: true };
  }

  async hoverWithPageId(pageId, selector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.hover(selector);
    return { ok: true };
  }

  async scrollWithPageId(pageId, selector, deltaX = 0, deltaY = 0) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.mouse.wheel(deltaX, deltaY);
    return { ok: true };
  }

  async fillFormWithPageId(pageId, formSelector, data) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    for (const [name, value] of Object.entries(data)) {
      await page.fill(`${formSelector} [name="${name}"]`, value).catch(async () => {
        await page.fill(`${formSelector} #${name}`, value).catch(async () => {
          await page.fill(`${formSelector} input[name="${name}"]`, value);
        });
      });
    }
    return { ok: true };
  }

  async submitFormWithPageId(pageId, formSelector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.click(`${formSelector} [type="submit"], ${formSelector} button[type="submit"]`);
    return { ok: true };
  }

  async getFormDataWithPageId(pageId, formSelector) {
    const { page } = this.pages.get(pageId) || {};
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

  async screenshotWithPageId(pageId, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const buffer = await page.screenshot({
      type: opts.format || 'png',
      fullPage: opts.fullPage || false,
      clip: opts.clip,
      omitBackground: opts.omitBackground,
    });
    return { ok: true, buffer, base64: buffer.toString('base64') };
  }

  async screenshotElementWithPageId(pageId, selector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const handle = await page.$(selector);
    if (!handle) return { ok: false, error: 'Element not found' };
    const buffer = await handle.screenshot();
    return { ok: true, buffer, base64: buffer.toString('base64') };
  }

  async waitForSelectorWithPageId(pageId, selector, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.waitForSelector(selector, {
      state: opts.state || 'visible',
      timeout: opts.timeout || 30000,
    });
    return { ok: true };
  }

  async waitForNavigationWithPageId(pageId, opts = {}) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    await page.waitForLoadState(opts.waitUntil || 'domcontentloaded', { timeout: opts.timeout || 30000 });
    return { ok: true };
  }

  async assertTextWithPageId(pageId, selector, expected) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const text = await page.textContent(selector);
    if (text?.includes(expected)) return { ok: true };
    return { ok: false, error: `Expected text "${expected}" not found in "${text}"` };
  }

  async assertVisibleWithPageId(pageId, selector) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const visible = await page.isVisible(selector);
    if (visible) return { ok: true };
    return { ok: false, error: `Element ${selector} is not visible` };
  }

  async closePage(pageId) {
    const entry = this.pages.get(pageId);
    if (!entry) return { ok: false, error: 'Page not found' };
    await entry.page.close();
    this.pages.delete(pageId);
    return { ok: true };
  }

  async closeContext(contextId) {
    const context = this.contexts.get(contextId);
    if (!context) return { ok: false, error: 'Context not found' };
    await context.close();
    this.contexts.delete(contextId);
    for (const [pid, entry] of [...this.pages]) {
      if (entry.contextId === contextId) this.pages.delete(pid);
    }
    if (this.context === context) {
      this.context = null;
      this.browser = null;
      this.closed = true;
    }
    return { ok: true };
  }

  async evaluateWithPageId(pageId, expression) {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const result = await page.evaluate(expression);
    return { ok: true, result };
  }

  async getTextWithPageId(pageId, selector = 'body') {
    const { page } = this.pages.get(pageId) || {};
    if (!page) throw new Error(`Page ${pageId} not found`);
    const text = await page.textContent(selector);
    return { ok: true, text: text || '' };
  }

  // Convenience methods that auto-use the latest page
  getCurrentPageId() {
    const pageIds = this.listPages();
    return pageIds[pageIds.length - 1] || null;
  }

  async navigate(url, opts = {}) {
    await this.ensureRunning();
    const pageId = this.getCurrentPageId() || (await this.newPage('persistent')).pageId;
    return this.navigateWithPageId(pageId, url, opts);
  }

  async click(selector, opts = {}) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.clickWithPageId(pageId, selector, opts);
  }

  async type(selector, text, opts = {}) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.typeWithPageId(pageId, selector, text, opts);
  }

  async fill(selector, text, opts = {}) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.typeWithPageId(pageId, selector, text, opts);
  }

  async getText(selector = 'body') {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.getTextWithPageId(pageId, selector);
  }

  async screenshot(opts = {}) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.screenshotWithPageId(pageId, opts);
  }

  async evaluate(expression) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.evaluateWithPageId(pageId, expression);
  }

  async waitForSelector(selector, opts = {}) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.waitForSelectorWithPageId(pageId, selector, opts);
  }

  async hover(selector) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.hoverWithPageId(pageId, selector);
  }

  async scroll(selector, deltaX, deltaY) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.scrollWithPageId(pageId, selector, deltaX, deltaY);
  }

  async selectOption(selector, value) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.selectOptionWithPageId(pageId, selector, value);
  }

  async getAccessibilityTree(rootSelector) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.getAccessibilityTreeWithPageId(pageId, rootSelector);
  }

  async findElements(criteria) {
    const pageId = this.getCurrentPageId();
    if (!pageId) throw new Error('No active page');
    return this.findElementsWithPageId(pageId, criteria);
  }

  async closeAll() {
    for (const [id] of [...this.pages]) await this.closePage(id).catch(() => {});
    // Close every tracked context (persistent + ephemeral) so no browser process is orphaned.
    for (const [cid] of [...this.contexts]) await this.closeContext(cid);
    this.context = null;
    this.browser = null;
    this.closed = true;
    return { ok: true };
  }

  async close() {
    return this.closeAll();
  }

  getContext(contextId) {
    return this.contexts.get(contextId) || null;
  }

  getPage(pageId) {
    return this.pages.get(pageId) || null;
  }

  listContexts() {
    return Array.from(this.contexts.keys());
  }

  listPages() {
    return Array.from(this.pages.keys());
  }
}

let defaultAdapter = null;
export function getPlaywrightAdapter(opts = {}) {
  if (!defaultAdapter) defaultAdapter = new PlaywrightAdapter(opts);
  return defaultAdapter;
}
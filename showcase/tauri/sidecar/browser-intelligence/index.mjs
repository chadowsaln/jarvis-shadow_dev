// Browser Intelligence (V2.2): Unified browser lifecycle, DOM/accessibility inspection,
// session preservation, and structured web page reading.
// Playwright is opt-in via JARVIS_BROWSER_PLAYWRIGHT=1; '0' or unset falls back cleanly to
// the non-Playwright browser.mjs path (fetchReadablePage + DOM extraction).
import {
  BROWSER_ACTIONS,
  browserDiscover,
  browserOpenUrl,
  detectAuthOrCaptchaWall,
  detectPageLang,
  fetchReadablePage,
  isLikelyBrowserApp,
} from '../browser.mjs';

import { getPlaywrightAdapter, PlaywrightAdapter } from './playwright-adapter.mjs';
import { getBrowserSessionManager, BrowserSessionManager } from './browser-session.mjs';
import { getFormHandler, FormHandler } from './form-handler.mjs';
import { getBrowserVerification, BrowserVerification } from './verification.mjs';
import { getBrowserUsePlanner, BrowserUsePlanner } from './browser-use-planner.mjs';

export class BrowserIntelligenceService {
  constructor({ platform = process.platform, execFile = null, playwright = null, usePlaywright } = {}) {
    this.platform = platform;
    this.execFile = execFile;
    this.activeSessions = new Map();

    // JARVIS_BROWSER_PLAYWRIGHT: '1' prefers Playwright when available; '0' or unset falls back
    // cleanly to browser.mjs. An explicitly injected adapter wins (used by tests).
    const env = process.env.JARVIS_BROWSER_PLAYWRIGHT;
    const wantPlaywright = usePlaywright !== undefined ? usePlaywright : env === '1';
    this.playwright = null;
    this.playwrightAvailable = false;
    if (playwright) {
      this.playwright = playwright;
      this.playwrightAvailable = true;
    } else if (wantPlaywright) {
      try {
        this.playwright = getPlaywrightAdapter();
        this.playwrightAvailable = true;
      } catch {
        // Playwright unavailable: fall back to browser.mjs without throwing.
        this.playwrightAvailable = false;
      }
    }

    this.sessions = getBrowserSessionManager({ adapter: this.playwright || undefined });
    this.forms = getFormHandler();
    this.verification = getBrowserVerification();
    this.planner = getBrowserUsePlanner();
  }

  isPlaywrightAvailable() {
    return this.playwrightAvailable;
  }

  async ensurePlaywright(opts = {}) {
    if (!this.playwright) {
      try {
        this.playwright = getPlaywrightAdapter(opts);
        this.playwrightAvailable = true;
      } catch (error) {
        throw new Error(`Playwright is not available (set JARVIS_BROWSER_PLAYWRIGHT=1 and install Chromium): ${String(error?.message || error)}`);
      }
    }
    return this.playwright;
  }

  async getInventory({ desktopApps, runningApps } = {}) {
    return browserDiscover({
      platform: this.platform,
      desktopApps,
      runningApps,
    });
  }

  async open(url, opts = {}) {
    return browserOpenUrl(url, { platform: this.platform, execFile: this.execFile, ...opts });
  }

  async read(url, { maxLength = 25000, parseDom = true } = {}) {
    const page = await fetchReadablePage(url, { maxLength });
    const wall = detectAuthOrCaptchaWall(page.html || page.text || '');
    const lang = detectPageLang(page.text || '');

    let elements = [];
    if (parseDom && page.html) {
      elements = this.extractElementsFromHtml(page.html);
    }

    return {
      ok: true,
      url: page.url || url,
      title: page.title || '',
      text: page.text || '',
      truncated: !!page.truncated,
      lang,
      authWall: wall ? wall.kind : null,
      elements: elements.slice(0, 100),
    };
  }

  extractElementsFromHtml(html) {
    const elements = [];
    const aRe = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gis;
    let m;
    while ((m = aRe.exec(html)) !== null && elements.length < 50) {
      const text = m[2].replace(/<[^>]+>/g, '').trim();
      if (text) elements.push({ tag: 'a', role: 'link', text, href: m[1] });
    }

    const btnRe = /<button\s*[^>]*>(.*?)<\/button>/gis;
    while ((m = btnRe.exec(html)) !== null && elements.length < 80) {
      const text = m[1].replace(/<[^>]+>/g, '').trim();
      if (text) elements.push({ tag: 'button', role: 'button', text });
    }

    const inputRe = /<input\s+([^>]*?)>/gis;
    while ((m = inputRe.exec(html)) !== null && elements.length < 100) {
      const attrs = m[1];
      const type = /type=["']([^"']+)["']/i.exec(attrs)?.[1] || 'text';
      const name = /name=["']([^"']+)["']/i.exec(attrs)?.[1] || '';
      const placeholder = /placeholder=["']([^"']+)["']/i.exec(attrs)?.[1] || '';
      elements.push({ tag: 'input', role: 'textbox', type, name, placeholder });
    }

    return elements;
  }

  // Playwright-based methods (require JARVIS_BROWSER_PLAYWRIGHT=1)
  async playwrightLaunch(opts = {}) {
    const pw = await this.ensurePlaywright(opts);
    return pw.launch(opts);
  }

  async playwrightNewContext(opts = {}) {
    const pw = await this.ensurePlaywright(opts);
    return pw.newContext(opts);
  }

  async playwrightNewPage(contextId, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.newPage(contextId, opts);
  }

  async playwrightNavigate(pageId, url, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.navigateWithPageId(pageId, url, opts);
  }

  async playwrightClick(pageId, selector, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.clickWithPageId(pageId, selector, opts);
  }

  async playwrightType(pageId, selector, text, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.typeWithPageId(pageId, selector, text, opts);
  }

  async playwrightScreenshot(pageId, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.screenshotWithPageId(pageId, opts);
  }

  async playwrightWaitForSelector(pageId, selector, opts = {}) {
    const pw = await this.ensurePlaywright();
    return pw.waitForSelectorWithPageId(pageId, selector, opts);
  }

  async playwrightGetAccessibilityTree(pageId, rootSelector) {
    const pw = await this.ensurePlaywright();
    return pw.getAccessibilityTreeWithPageId(pageId, rootSelector);
  }

  async playwrightFindElements(pageId, criteria) {
    const pw = await this.ensurePlaywright();
    return pw.findElementsWithPageId(pageId, criteria);
  }

  async playwrightGetElementBounds(pageId, selector) {
    const pw = await this.ensurePlaywright();
    return pw.getElementBoundsWithPageId(pageId, selector);
  }

  async playwrightFillForm(pageId, formSelector, data) {
    const pw = await this.ensurePlaywright();
    return this.forms.fill(pageId, formSelector, data);
  }

  async playwrightSubmitForm(pageId, formSelector) {
    const pw = await this.ensurePlaywright();
    return this.forms.submit(pageId, formSelector);
  }

  async playwrightVerify(pageId, conditions) {
    const pw = await this.ensurePlaywright();
    return this.verification.verify(pageId, conditions);
  }

  async playwrightClosePage(pageId) {
    const pw = await this.ensurePlaywright();
    return pw.closePage(pageId);
  }

  async playwrightCloseContext(contextId) {
    const pw = await this.ensurePlaywright();
    return pw.closeContext(contextId);
  }

  async playwrightClose() {
    const pw = await this.ensurePlaywright();
    return pw.close();
  }

  // Session management (persistent profile by default; ephemeral: true for isolated contexts)
  async createSession(opts = {}) {
    const result = await this.sessions.createSession(opts);
    if (result.ok) {
      const session = await this.sessions.getSession(result.sessionId);
      if (session) this.activeSessions.set(result.sessionId, session);
    }
    return result;
  }

  async getSession(sessionId) {
    return this.sessions.getSession(sessionId);
  }

  async listSessions() {
    return this.sessions.listSessions();
  }

  async closeSession(sessionId) {
    this.activeSessions.delete(sessionId);
    return this.sessions.closeSession(sessionId);
  }

  async sessionNavigate(sessionId, url, opts = {}) {
    return this.sessions.navigate(sessionId, url, opts);
  }

  async sessionRead(sessionId, opts = {}) {
    return this.sessions.read(sessionId, opts);
  }

  async sessionExecute(sessionId, action, ...args) {
    return this.sessions.execute(sessionId, action, ...args);
  }

  async sessionScreenshot(sessionId, opts = {}) {
    return this.sessions.screenshot(sessionId, opts);
  }

  // Clean teardown: close every session (pages + contexts) and the Playwright adapter so
  // zero browser processes are left orphaned.
  async shutdown() {
    for (const id of [...this.activeSessions.keys()]) {
      await this.closeSession(id).catch(() => {});
    }
    for (const s of await this.sessions.listSessions()) {
      await this.closeSession(s.id).catch(() => {});
    }
    if (this.playwright) {
      await this.playwright.close().catch(() => {});
      this.playwright = null;
      this.playwrightAvailable = false;
    }
    this.activeSessions.clear();
    return { ok: true };
  }
}

let defaultService = null;
export function getBrowserIntelligence(opts = {}) {
  if (!defaultService) defaultService = new BrowserIntelligenceService(opts);
  return defaultService;
}

// Re-export modules
export {
  getPlaywrightAdapter,
  PlaywrightAdapter,
  getBrowserSessionManager,
  BrowserSessionManager,
  getFormHandler,
  FormHandler,
  getBrowserVerification,
  BrowserVerification,
  getBrowserUsePlanner,
  BrowserUsePlanner,
};

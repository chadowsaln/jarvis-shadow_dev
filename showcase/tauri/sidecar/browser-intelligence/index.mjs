// Browser Intelligence (V2.2): Unified browser lifecycle, DOM/accessibility inspection,
// session preservation, and structured web page reading.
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
  constructor({ platform = process.platform, execFile = null } = {}) {
    this.platform = platform;
    this.execFile = execFile;
    this.activeSessions = new Map();
    this.playwright = getPlaywrightAdapter();
    this.sessions = getBrowserSessionManager();
    this.forms = getFormHandler();
    this.verification = getBrowserVerification();
    this.planner = getBrowserUsePlanner();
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

  // Playwright-based methods
  async playwrightLaunch(opts = {}) {
    return this.playwright.launch(opts);
  }

  async playwrightNewContext(opts = {}) {
    return this.playwright.newContext(opts);
  }

  async playwrightNewPage(contextId, opts = {}) {
    return this.playwright.newPage(contextId, opts);
  }

  async playwrightNavigate(pageId, url, opts = {}) {
    return this.playwright.navigateWithPageId(pageId, url, opts);
  }

  async playwrightClick(pageId, selector, opts = {}) {
    return this.playwright.clickWithPageId(pageId, selector, opts);
  }

  async playwrightType(pageId, selector, text, opts = {}) {
    return this.playwright.typeWithPageId(pageId, selector, text, opts);
  }

  async playwrightScreenshot(pageId, opts = {}) {
    return this.playwright.screenshotWithPageId(pageId, opts);
  }

  async playwrightWaitForSelector(pageId, selector, opts = {}) {
    return this.playwright.waitForSelectorWithPageId(pageId, selector, opts);
  }

  async playwrightGetAccessibilityTree(pageId, rootSelector) {
    return this.playwright.getAccessibilityTreeWithPageId(pageId, rootSelector);
  }

  async playwrightFindElements(pageId, criteria) {
    return this.playwright.findElementsWithPageId(pageId, criteria);
  }

  async playwrightGetElementBounds(pageId, selector) {
    return this.playwright.getElementBoundsWithPageId(pageId, selector);
  }

  async playwrightFillForm(pageId, formSelector, data) {
    return this.forms.fill(pageId, formSelector, data);
  }

  async playwrightSubmitForm(pageId, formSelector) {
    return this.forms.submit(pageId, formSelector);
  }

  async playwrightVerify(pageId, conditions) {
    return this.verification.verify(pageId, conditions);
  }

  async playwrightClosePage(pageId) {
    return this.playwright.closePage(pageId);
  }

  async playwrightCloseContext(contextId) {
    return this.playwright.closeContext(contextId);
  }

  async playwrightClose() {
    return this.playwright.close();
  }

  // Session management
  async createSession(opts = {}) {
    return this.sessions.createSession(opts);
  }

  async getSession(sessionId) {
    return this.sessions.getSession(sessionId);
  }

  async listSessions() {
    return this.sessions.listSessions();
  }

  async closeSession(sessionId) {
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
}

let defaultService = null;
export function getBrowserIntelligence(opts = {}) {
  if (!defaultService) defaultService = new BrowserIntelligenceService(opts);
  return defaultService;
}

// Re-export new modules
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
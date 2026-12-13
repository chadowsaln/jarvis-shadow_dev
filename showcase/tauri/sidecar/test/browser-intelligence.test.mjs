// V2.2 Browser Intelligence tests.
// Mocked Playwright adapter: runs fast offline, no real browser, no network.
// Run: node test/browser-intelligence.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectAuthOrCaptchaWall, detectPageLang } from '../browser.mjs';
import { BrowserIntelligenceService } from '../browser-intelligence/index.mjs';
import { BrowserUsePlanner } from '../browser-intelligence/browser-use-planner.mjs';

// --- Code-review fix: isolated temp data dir so the test never touches the real user home.
// BrowserSessionManager defaults profilesDir to os.homedir(); point HOME and the JARVIS/ROAMIES
// data dirs at a throwaway temp dir and delete it on exit (sandbox-safe, zero pollution).
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-browser-test-'));
const savedEnv = {
  JARVIS_DATA_DIR: process.env.JARVIS_DATA_DIR,
  ROAMIES_DATA_DIR: process.env.ROAMIES_DATA_DIR,
  HOME: process.env.HOME,
};
process.env.JARVIS_DATA_DIR = testDataDir;
process.env.ROAMIES_DATA_DIR = testDataDir;
process.env.HOME = testDataDir;

async function main() {
  // --- Mock Playwright adapter (offline, fast; no real browser is ever launched) ---

  function makeMockAdapter() {
    const contexts = new Map();
    const pages = new Map();
    let closed = false;
    return {
      isRunning: () => !closed,
      launch: async () => ({ ok: true, alreadyRunning: false, context: {} }),
      newContext: async (opts = {}) => {
        const contextId = `ctx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        contexts.set(contextId, { id: contextId, ephemeral: !!opts.ephemeral, userDataDir: opts.userDataDir });
        return { contextId, context: contexts.get(contextId), ephemeral: !!opts.ephemeral, userDataDir: opts.userDataDir };
      },
      newPage: async (contextId) => {
        if (!contexts.get(contextId)) throw new Error('Context not found');
        const pageId = `page_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const page = {
          url: () => 'about:blank',
          title: async () => 'Mock Page',
          content: async () => '<html><body><a href="https://example.com/about">About</a><button>Sign in</button><input name="username" placeholder="Enter username"/></body></html>',
          textContent: async () => 'About Sign in',
          goto: async () => ({ status: 200 }),
          close: async () => {},
        };
        pages.set(pageId, { page, contextId });
        return { pageId, page };
      },
      navigateWithPageId: async (pageId, url) => {
        const entry = pages.get(pageId);
        if (!entry) throw new Error('Page not found');
        return { ok: true, url, status: 200 };
      },
      closePage: async (pageId) => { pages.delete(pageId); return { ok: true }; },
      closeContext: async (contextId) => { contexts.delete(contextId); return { ok: true }; },
      close: async () => { closed = true; contexts.clear(); pages.clear(); return { ok: true }; },
      listContexts: () => [...contexts.keys()],
      listPages: () => [...pages.keys()],
      getContext: (id) => contexts.get(id) || null,
      getPage: (id) => pages.get(id) ? pages.get(id).page : null,
    };
  }

  console.log('browser-intelligence tests: start');

  // --- 1. JARVIS_BROWSER_PLAYWRIGHT gating ---
  {
    const saved = process.env.JARVIS_BROWSER_PLAYWRIGHT;
    try {
      delete process.env.JARVIS_BROWSER_PLAYWRIGHT;
      const a = new BrowserIntelligenceService();
      assert.equal(a.isPlaywrightAvailable(), false, 'unset env falls back to browser.mjs');

      process.env.JARVIS_BROWSER_PLAYWRIGHT = '0';
      const b = new BrowserIntelligenceService();
      assert.equal(b.isPlaywrightAvailable(), false, '"0" falls back to browser.mjs');

      process.env.JARVIS_BROWSER_PLAYWRIGHT = '1';
      const c = new BrowserIntelligenceService();
      assert.equal(c.isPlaywrightAvailable(), true, '"1" prefers Playwright when available');
      assert.ok(c.playwright && typeof c.playwright.launch === 'function', 'Playwright adapter is present');
    } finally {
      process.env.JARVIS_BROWSER_PLAYWRIGHT = saved;
    }
    console.log('playwright env gating: passed');
  }

  // --- 2. Persistent vs ephemeral sessions ---
  {
    const adapter = makeMockAdapter();
    const svc = new BrowserIntelligenceService({ playwright: adapter });

    const persistent = await svc.createSession({ profile: 'default' });
    assert.equal(persistent.ok, true);
    assert.ok(persistent.sessionId);
    assert.ok(persistent.contextId);

    const ephemeral = await svc.createSession({ ephemeral: true, profile: 'incognito' });
    assert.equal(ephemeral.ok, true);
    assert.equal(ephemeral.ephemeral, true, 'ephemeral flag is recorded on the session');
    assert.ok(/^ephemeral_/.test(ephemeral.contextId), 'ephemeral session gets an isolated context id');
    assert.notEqual(persistent.contextId, ephemeral.contextId, 'persistent and ephemeral use different contexts');
    assert.ok(String(ephemeral.profileDir || '').includes('jarvis-browser-ephemeral'), 'ephemeral uses a throwaway profile dir');

    const sessions = await svc.listSessions();
    assert.equal(sessions.length, 2, 'both sessions are listed');

    await svc.closeSession(persistent.sessionId);
    assert.equal((await svc.listSessions()).length, 1, 'closing a session removes it');

    await svc.shutdown();
    assert.equal((await svc.listSessions()).length, 0, 'shutdown closes every session');
    assert.equal(svc.activeSessions.size, 0, 'no sessions tracked after shutdown');
    assert.equal(adapter.isRunning(), false, 'mock adapter closed: no orphan browser process');
    console.log('persistent vs ephemeral sessions: passed');
  }

  // --- 3. DOM element extraction ---
  {
    const svc = new BrowserIntelligenceService();
    const html = '<html><body><a href="https://example.com/about">About Us</a><button id="btn1">Click Me</button><input type="text" name="username" placeholder="Enter username"/></body></html>';
    const elements = svc.extractElementsFromHtml(html);
    assert.equal(elements.length, 3);
    assert.equal(elements.find((e) => e.role === 'link')?.text, 'About Us');
    assert.equal(elements.find((e) => e.role === 'link')?.href, 'https://example.com/about');
    assert.equal(elements.find((e) => e.role === 'button')?.text, 'Click Me');
    assert.equal(elements.find((e) => e.role === 'textbox')?.name, 'username');
    assert.equal(elements.find((e) => e.role === 'textbox')?.placeholder, 'Enter username');
    console.log('DOM element extraction: passed');
  }

  // --- 4. auth / CAPTCHA wall detection ---
  {
    const login = detectAuthOrCaptchaWall('Please sign in to continue to your account.', 'Sign in');
    assert.equal(login.kind, 'login');
    assert.ok(login.reason);

    const captcha = detectAuthOrCaptchaWall('Verify you are human by solving this CAPTCHA.', 'Just a moment');
    assert.equal(captcha.kind, 'captcha');

    const clean = detectAuthOrCaptchaWall('Welcome to the public documentation page.', 'Docs');
    assert.equal(clean, null);
    console.log('auth/CAPTCHA wall detection: passed');
  }

  // --- 5. Planner execution via injected runTool with stopOnError ---
  {
    const planner = new BrowserUsePlanner({ adapter: makeMockAdapter() });

    const planned = planner.plan('click the Sign in button and search for JARVIS docs');
    assert.equal(planned.ok, true);
    assert.ok(planned.steps.length >= 1);
    assert.ok(planned.steps.some((s) => s.tool === 'click'), 'plan includes a click step');
    const click = planned.steps.find((s) => s.tool === 'click');
    assert.ok(click.locator, 'click step carries a structured DOM/AX locator');
    assert.ok(click.locator.selector || click.locator.kind, 'locator has selector or kind');

    const calls = [];
    const ok = await planner.executePlan(planned.steps, {
      runTool: async (step) => { calls.push(step); return { ok: true, step: step.id }; },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.failed, 0);
    assert.equal(calls.length, planned.steps.length, 'runTool ran once per step');

    // stopOnError: a failing runTool stops the plan at the first failure
    let callCount = 0;
    const stopped = await planner.executePlan(planned.steps, {
      runTool: async (step) => { callCount++; if (callCount === 2) throw new Error('boom'); return { ok: true }; },
      stopOnError: true,
    });
    assert.equal(stopped.ok, false);
    assert.equal(callCount, 2, 'execution stopped after the first failed step');

    // without stopOnError every step is attempted
    const all = await planner.executePlan(planned.steps, {
      runTool: async () => { throw new Error('always fails'); },
    });
    assert.equal(all.ok, false);
    assert.equal(all.failed, planned.steps.length, 'every step failed');
    console.log('planner execution: passed');
  }

  // --- 6. Teardown (zero orphan browser processes) ---
  {
    const adapter = makeMockAdapter();
    const svc = new BrowserIntelligenceService({ playwright: adapter });
    await svc.createSession({ profile: 'p1' });
    await svc.createSession({ ephemeral: true });
    assert.equal(svc.activeSessions.size, 2);

    const result = await svc.shutdown();
    assert.equal(result.ok, true);
    assert.equal(svc.activeSessions.size, 0, 'all sessions torn down');
    assert.equal((await svc.listSessions()).length, 0, 'session manager empty after shutdown');
    assert.equal(adapter.isRunning(), false, 'adapter closed: no orphan browser process');
    console.log('teardown: passed');
  }

  console.log('browser-intelligence tests: passed');
}

await main().finally(() => {
  // Restore env and delete the isolated temp dir (best effort, never throw on cleanup).
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fsPromises.rm(testDataDir, { recursive: true, force: true }).catch(() => {});
});

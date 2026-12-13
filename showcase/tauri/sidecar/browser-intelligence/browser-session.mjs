// Browser Session Management (V2.2): Persistent profiles, authenticated sessions.
import { getPlaywrightAdapter } from './playwright-adapter.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class BrowserSessionManager {
  constructor(opts = {}) {
    this.adapter = opts.adapter || getPlaywrightAdapter(opts);
    this.sessions = new Map();
    this.profilesDir = opts.profilesDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'browser-profiles');
  }

  async createSession(opts = {}) {
    const profileName = opts.profile || 'default';
    let profileDir;
    if (opts.ephemeral) {
      // Isolated throwaway profile: nothing persists after the session is closed.
      profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-browser-ephemeral-'));
    } else {
      profileDir = path.join(this.profilesDir, profileName);
      await fs.mkdir(profileDir, { recursive: true });
    }

    const { contextId, context } = await this.adapter.newContext({
      ephemeral: opts.ephemeral,
      userDataDir: profileDir,
      headless: opts.headless !== false,
      viewport: opts.viewport,
    });

    const { pageId, page } = await this.adapter.newPage(contextId);

    const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const session = {
      id: sessionId,
      profileName,
      profileDir,
      contextId,
      pageId,
      context,
      page,
      ephemeral: !!opts.ephemeral,
      authenticatedOrigins: new Set(),
      createdAt: Date.now(),
      lastUsed: Date.now(),
    };

    this.sessions.set(sessionId, session);
    return { ok: true, sessionId, ...session };
  }

  async getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async listSessions() {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      profileName: s.profileName,
      pageId: s.pageId,
      authenticatedOrigins: Array.from(s.authenticatedOrigins),
      createdAt: s.createdAt,
      lastUsed: s.lastUsed,
    }));
  }

  async closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false, error: 'Session not found' };
    await this.adapter.closePage(session.pageId).catch(() => {});
    await this.adapter.closeContext(session.contextId).catch(() => {});
    if (session.ephemeral && session.profileDir) {
      await fs.rm(session.profileDir, { recursive: true, force: true }).catch(() => {});
    }
    this.sessions.delete(sessionId);
    return { ok: true };
  }

  async navigate(sessionId, url, opts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    session.lastUsed = Date.now();
    const result = await this.adapter.navigateWithPageId(session.pageId, url, opts);
    // Track authenticated origins
    try {
      const u = new URL(url);
      if (result.ok && result.status && result.status < 400) {
        session.authenticatedOrigins.add(u.origin);
      }
    } catch {}
    return result;
  }

  async read(sessionId, opts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    session.lastUsed = Date.now();
    const { page } = session;
    const html = await page.content();
    const text = await page.textContent('body') || '';
    const title = await page.title();
    return { ok: true, url: page.url(), title, text, html, truncated: html.length > 50000 };
  }

  async execute(sessionId, action, ...args) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    session.lastUsed = Date.now();
    // Page-scoped actions take the page id first; the plain convenience methods do not.
    const method = this.adapter[`${action}WithPageId`] || this.adapter[action];
    if (typeof method !== 'function') throw new Error(`Unknown browser action: ${action}`);
    return method.call(this.adapter, session.pageId, ...args);
  }

  async screenshot(sessionId, opts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    return this.adapter.screenshotWithPageId(session.pageId, opts);
  }
}

let defaultManager = null;
export function getBrowserSessionManager(opts = {}) {
  if (!defaultManager) defaultManager = new BrowserSessionManager(opts);
  return defaultManager;
}
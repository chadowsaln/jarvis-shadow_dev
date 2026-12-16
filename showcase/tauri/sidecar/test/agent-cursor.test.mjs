// Agent cursor overlay (agent-cursor.js) tests: takeover heuristics, message handling, and DOM behavior.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadAgentCursor({ now = 1000 } = {}) {
  let currentNow = now;
  const listeners = new Map();
  const makeEl = (tag = 'div') => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      offsetWidth: 0,
      style: {},
      children: [],
      classList: {
        _set: new Set(),
        add(...names) { names.forEach((n) => this._set.add(n)); },
        remove(...names) { names.forEach((n) => this._set.delete(n)); },
        contains(n) { return this._set.has(n); },
      },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      remove() { this.removed = true; },
    };
    return el;
  };

  const styleElHolder = { el: null };
  const document = {
    head: makeEl('head'),
    body: makeEl('body'),
    documentElement: makeEl('html'),
    getElementById(id) {
      if (id === 'jarvis-agent-cursor-style') return styleElHolder.el;
      return null;
    },
    createElement(tag) {
      const el = makeEl(tag);
      if (String(tag).toLowerCase() === 'style') styleElHolder.el = el;
      return el;
    },
    addEventListener() {},
  };

  const window = {
    Roamie: {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  const timers = new Set();
  const context = {
    window,
    document,
    Math,
    Date: { now: () => currentNow },
    setTimeout(fn) { const id = { fn, cleared: false }; timers.add(id); return id; },
    clearTimeout(id) { if (id) { id.cleared = true; timers.delete(id); } },
  };
  context.globalThis = context;

  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/agent-cursor.js', import.meta.url), 'utf8'), context, {
    filename: 'agent-cursor.js',
  });

  const fire = (type, event) => {
    for (const fn of listeners.get(type) || []) fn(event);
  };

  const wrap = document.body.children.find((el) => el.className === 'jac-wrap');
  const toast = document.body.children.find((el) => el.className === 'jac-toast');
  const label = wrap?.children.find((el) => el.className === 'jac-label');
  const ripple = wrap?.children.find((el) => el.className === 'jac-ripple');

  return {
    window,
    document,
    styleText: styleElHolder.el?.textContent || '',
    wrap,
    toast,
    label,
    ripple,
    fire,
    setNow(v) { currentNow = v; },
    getNow() { return currentNow; },
  };
}

{
  const { window } = loadAgentCursor();
  const meta = window.Roamie.agentCursorMeta;
  assert.ok(meta, 'agentCursorMeta exported');
  assert.equal(meta.MOVE_THRESHOLD_PX, 24);
  assert.equal(meta.IGNORE_MS, 120);
  assert.equal(meta.IDLE_HIDE_MS, 2000);
  assert.equal(typeof meta.shouldTriggerTakeover, 'function');

  const base = { active: true, lastCommandAt: 1000, now: 1200, lastX: 100, lastY: 100, clientX: 100, clientY: 100 };

  // Jitter <= 24px after 120ms should NOT trigger.
  assert.equal(meta.shouldTriggerTakeover({ ...base, clientX: 124, clientY: 100 }), false);
  assert.equal(meta.shouldTriggerTakeover({ ...base, clientX: 100, clientY: 124 }), false);
  assert.equal(meta.shouldTriggerTakeover({ ...base, clientX: 116, clientY: 116 }), false); // ~22.63

  // Within 120ms should NOT trigger even with large movement.
  assert.equal(meta.shouldTriggerTakeover({ ...base, now: 1119, clientX: 400, clientY: 400 }), false);
  assert.equal(meta.shouldTriggerTakeover({ ...base, now: 1120, clientX: 400, clientY: 400 }), false);

  // > 24px after 120ms should trigger.
  assert.equal(meta.shouldTriggerTakeover({ ...base, now: 1121, clientX: 125, clientY: 100 }), true);
  assert.equal(meta.shouldTriggerTakeover({ ...base, now: 2000, clientX: 100, clientY: 140 }), true);

  // Inactive never triggers.
  assert.equal(meta.shouldTriggerTakeover({ ...base, active: false, now: 2000, clientX: 500, clientY: 500 }), false);
}

{
  const { window, styleText, wrap, label, ripple } = loadAgentCursor({ now: 5000 });
  const api = window.Roamie.agentCursor;
  assert.ok(api, 'agentCursor API exported');
  assert.equal(api.isActive, false);

  // CSS must keep pointer-events none.
  assert.match(styleText, /\.jac-wrap[\s\S]*pointer-events:\s*none\s*!important/);
  assert.match(styleText, /\.jac-reticle[\s\S]*pointer-events:\s*none\s*!important/);
  assert.match(styleText, /\.jac-label[\s\S]*pointer-events:\s*none\s*!important/);
  assert.match(styleText, /\.jac-ripple[\s\S]*pointer-events:\s*none\s*!important/);
  assert.match(styleText, /\.jac-toast[\s\S]*pointer-events:\s*none\s*!important/);

  // move
  api.onMessage({ kind: 'agent_cursor', action: 'move', x: 120.4, y: 340.6, label: 'Clicking' });
  assert.equal(api.isActive, true);
  assert.equal(wrap.style.transform, 'translate3d(120px, 341px, 0)');
  assert.equal(wrap.classList.contains('on'), true);
  assert.equal(label.textContent, 'Clicking');

  // click triggers ripple restart
  ripple.classList.add('go');
  api.onMessage({ kind: 'agent_cursor', action: 'click', x: 200, y: 220, label: 'JARVIS' });
  assert.equal(api.isActive, true);
  assert.equal(wrap.style.transform, 'translate3d(200px, 220px, 0)');
  assert.equal(label.textContent, 'JARVIS');
  assert.equal(ripple.classList.contains('go'), true);

  // drag
  api.onMessage({ kind: 'agent_cursor', action: 'drag', x: 33, y: 44, label: 'Dragging' });
  assert.equal(api.isActive, true);
  assert.equal(wrap.style.transform, 'translate3d(33px, 44px, 0)');
  assert.equal(label.textContent, 'Dragging');

  // hide
  api.onMessage({ kind: 'agent_cursor', action: 'hide' });
  assert.equal(api.isActive, false);
  assert.equal(wrap.classList.contains('on'), false);
}

{
  // Escape while active emits takeover and deactivates.
  const { window, fire, setNow, wrap, toast } = loadAgentCursor({ now: 1000 });
  const api = window.Roamie.agentCursor;
  const sent = [];
  api.send = (m) => sent.push(m);

  api.onMessage({ kind: 'agent_cursor', action: 'move', x: 50, y: 60, label: 'JARVIS' });
  assert.equal(api.isActive, true);
  setNow(1500);

  fire('keydown', { key: 'Escape' });

  assert.equal(api.isActive, false);
  assert.equal(wrap.classList.contains('on'), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'agent_takeover');
  assert.equal(sent[0].reason, 'escape');
  assert.equal(toast.classList.contains('on'), true);
  assert.match(toast.textContent, /Paused/);
}

{
  // Human pointermove > 24px after 120ms while active emits takeover and deactivates.
  const { window, fire, setNow, wrap } = loadAgentCursor({ now: 1000 });
  const api = window.Roamie.agentCursor;
  const sent = [];
  api.send = (m) => sent.push(m);

  api.onMessage({ kind: 'agent_cursor', action: 'move', x: 100, y: 100, label: 'JARVIS' });
  assert.equal(api.isActive, true);

  // Too soon / jittery: no takeover.
  setNow(1100);
  fire('pointermove', { clientX: 140, clientY: 140 });
  assert.equal(api.isActive, true);
  assert.equal(sent.length, 0);

  setNow(1300);
  fire('pointermove', { clientX: 110, clientY: 110 });
  assert.equal(api.isActive, true);
  assert.equal(sent.length, 0);

  // Real move after threshold.
  setNow(1301);
  fire('pointermove', { clientX: 140, clientY: 100 });
  assert.equal(api.isActive, false);
  assert.equal(wrap.classList.contains('on'), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'agent_takeover');
  assert.equal(sent[0].reason, 'pointermove');
}

{
  // When inactive, pointermove emits nothing.
  const { window, fire, setNow } = loadAgentCursor({ now: 1000 });
  const api = window.Roamie.agentCursor;
  const sent = [];
  api.send = (m) => sent.push(m);

  assert.equal(api.isActive, false);
  setNow(5000);
  fire('pointermove', { clientX: 999, clientY: 999 });
  fire('keydown', { key: 'Escape' });
  assert.equal(sent.length, 0);
}

console.log('agent-cursor tests passed');

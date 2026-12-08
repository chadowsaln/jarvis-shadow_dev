// Unit tests for Live Screen Call Privacy Guard (Phase 4).
import assert from 'node:assert/strict';
import { createPrivacyGuard } from '../live/privacy-guard.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Auto-pause on Bitwarden, debounced resume + forceFrame on return to VS Code
{
  let active = { app: 'code', title: 'main.rs - VS Code' };
  let pausedCalls = 0;
  let resumedCalls = 0;
  let forceFrameCalls = 0;
  const sessionStates = [];
  const changes = [];

  const guard = createPrivacyGuard({
    getActiveWindow: async () => active,
    screenStream: {
      pause: () => pausedCalls++,
      resume: () => resumedCalls++,
      forceFrame: () => forceFrameCalls++,
    },
    liveSession: {
      setPrivacyPaused: (p, r) => sessionStates.push({ p, r }),
    },
    pollMs: 25,
    resumeDebounceMs: 80,
    onPrivacyChange: (c) => changes.push(c),
  });

  guard.start();
  await sleep(40);
  assert.equal(guard.privacyPaused, false);
  assert.equal(pausedCalls, 0);

  // Switch to Bitwarden -> immediate pause
  active = { app: 'bitwarden', title: 'Bitwarden Vault' };
  await sleep(45);
  assert.equal(guard.privacyPaused, true);
  assert.ok(pausedCalls >= 1);
  assert.equal(sessionStates.at(-1).p, true);
  assert.ok(sessionStates.at(-1).r.includes('bitwarden'));

  // Switch back to VS Code -> must wait resumeDebounceMs before resuming
  active = { app: 'code', title: 'main.rs - VS Code' };
  await sleep(35);
  assert.equal(resumedCalls, 0, 'must not resume before debounce completes');

  await sleep(80);
  assert.equal(guard.privacyPaused, false);
  assert.ok(resumedCalls >= 1);
  assert.equal(forceFrameCalls, 1, 'forceFrame called on privacy resume');
  assert.equal(sessionStates.at(-1).p, false);

  guard.stop();
}

// 2. Manual pause precedence: leaving Bitwarden while userPaused === true must NOT resume screenStream
{
  let active = { app: 'code', title: 'index.mjs' };
  let pausedCalls = 0;
  let resumedCalls = 0;
  let forceFrameCalls = 0;

  const guard = createPrivacyGuard({
    getActiveWindow: async () => active,
    screenStream: {
      pause: () => pausedCalls++,
      resume: () => resumedCalls++,
      forceFrame: () => forceFrameCalls++,
    },
    liveSession: { setPrivacyPaused: () => {} },
    pollMs: 20,
    resumeDebounceMs: 50,
  });

  guard.start();
  guard.setUserPaused(true);
  assert.equal(pausedCalls, 1);

  active = { app: 'bitwarden', title: 'Bitwarden' };
  await sleep(40);
  assert.equal(guard.privacyPaused, true);

  active = { app: 'code', title: 'index.mjs' };
  await sleep(100);
  assert.equal(guard.privacyPaused, false);
  assert.equal(resumedCalls, 0, 'leaving private app must never unpause a manual user pause');
  assert.equal(forceFrameCalls, 0);

  guard.stop();
}

// 3. Rapid toggle code -> bitwarden -> code -> bitwarden within resumeDebounceMs never resumes prematurely
{
  let active = { app: 'bitwarden', title: 'Bitwarden' };
  let resumedCalls = 0;

  const guard = createPrivacyGuard({
    getActiveWindow: async () => active,
    screenStream: { pause: () => {}, resume: () => resumedCalls++, forceFrame: () => {} },
    liveSession: { setPrivacyPaused: () => {} },
    pollMs: 20,
    resumeDebounceMs: 120,
  });

  guard.start();
  await sleep(35);
  assert.equal(guard.privacyPaused, true);

  active = { app: 'code', title: 'main.rs' };
  await sleep(40);
  // Flip back to private window before 120ms debounce elapses
  active = { app: 'firefox', title: 'Secret - Private Browsing' };
  await sleep(130);
  assert.equal(resumedCalls, 0, 'rapid toggle back to private window cancels pending resume');
  assert.equal(guard.privacyPaused, true);

  guard.stop();
}

// 4. Error in getActiveWindow fails open without crashing when strictPrivacyMode is false
{
  const logs = [];
  const guard = createPrivacyGuard({
    getActiveWindow: async () => { throw new Error('atspi unavailable'); },
    screenStream: { pause: () => {}, resume: () => {}, forceFrame: () => {} },
    liveSession: { setPrivacyPaused: () => {} },
    pollMs: 25,
    log: (...a) => logs.push(a),
  });

  guard.start();
  await sleep(40);
  assert.equal(guard.privacyPaused, false);
  assert.ok(logs.length >= 1);
  guard.stop();
}

console.log('live-privacy-guard tests: all passed');

// 5. Strict mode fails closed on getActiveWindow error
{
  const logs = [];
  let pausedCalls = 0;
  const sessionStates = [];
  const changes = [];
  const guard = createPrivacyGuard({
    getActiveWindow: async () => { throw new Error('atspi unavailable'); },
    screenStream: { pause: () => pausedCalls++, resume: () => {}, forceFrame: () => {} },
    liveSession: { setPrivacyPaused: (p, r) => sessionStates.push({ p, r }) },
    pollMs: 25,
    strictPrivacyMode: true,
    log: (...a) => logs.push(a),
    onPrivacyChange: (c) => changes.push(c),
  });
  guard.start();
  await sleep(50);
  assert.equal(guard.privacyPaused, true);
  assert.ok(pausedCalls >= 1);
  assert.equal(sessionStates.at(-1).p, true);
  assert.equal(sessionStates.at(-1).r, 'active_window_error');
  assert.ok(changes.at(-1).reason === 'active_window_error');
  guard.stop();
}
console.log('strict privacy tests: passed');

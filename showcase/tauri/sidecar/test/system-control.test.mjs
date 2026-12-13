// System Control / Post-Action Verification (Desired Tech Plan #2).
// Pure, offline tests: stub drivers so nothing touches the screen, the portal, or a real app.
// Run: node test/system-control.test.mjs
import assert from 'node:assert/strict';
import {
  verifyElementAction,
  verifyFocusBeforeSetText,
} from '../computer-control/verification.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A driver exposing findElement(query) -> the element, whose state never changes (unresponsive dummy).
function dummyDriver(el) {
  return {
    async findElement() { return el; },
  };
}

// An element whose states/value flip to the expected ones on the action.
// `unchangedCalls` = how many leading findElement calls return the unchanged element,
// so the first (unchangedCalls - 1) actions appear to do nothing and a retry is needed.
function changingElement({ afterStates, afterValue, unchangedCalls = 1 } = {}) {
  let calls = 0;
  return {
    async findElement() {
      calls++;
      if (calls <= unchangedCalls) {
        return { name: 'Submit', role: 'ROLE_PUSH_BUTTON', states: ['STATE_ENABLED'], value: 'Submit' };
      }
      return { name: 'Submit', role: 'ROLE_PUSH_BUTTON', states: afterStates || ['STATE_ENABLED', 'STATE_ACTIVE'], value: afterValue ?? 'Submitted' };
    },
  };
}

console.log('system-control tests: start');

// ----------------------------------------------------------------
// 1. Unresponsive dummy element fails after 1 retry: { ok: false, verified: false, retried: true }
// ----------------------------------------------------------------
{
  let actionRuns = 0;
  const el = { name: 'Submit', role: 'ROLE_PUSH_BUTTON', states: ['STATE_ENABLED'], value: 'Submit' };
  const res = await verifyElementAction({
    driver: dummyDriver(el),
    query: { name: 'Submit' },
    actionFn: async () => { actionRuns++; }, // does nothing; element never changes
    expectState: 'STATE_ACTIVE',
    maxRetries: 1,
  });
  assert.equal(res.ok, false, 'unresponsive element must not report success');
  assert.equal(res.verified, false, 'verified must be false');
  assert.equal(res.retried, true, 'must have retried once');
  assert.equal(res.error, 'post_action_verification_failed');
  assert.equal(actionRuns, 2, 'action ran once, then retried once');
  assert.ok(res.before && res.after, 'before and after snapshots are present');
  console.log('unresponsive dummy fails after retry: passed');
}

// ----------------------------------------------------------------
// 2. Responsive element passes on first try: { ok: true, verified: true, retried: false }
// ----------------------------------------------------------------
{
  let actionRuns = 0;
  const res = await verifyElementAction({
    driver: changingElement({ afterStates: ['STATE_ENABLED', 'STATE_ACTIVE'] }),
    query: { name: 'Submit' },
    actionFn: async () => { actionRuns++; },
    expectState: 'STATE_ACTIVE',
    maxRetries: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.retried, false, 'no retry needed when it changes on the first try');
  assert.equal(actionRuns, 1, 'action ran exactly once');
  console.log('responsive element passes on first try: passed');
}

// ----------------------------------------------------------------
// 3. Element succeeding on retry: { ok: true, verified: true, retried: true }
// ----------------------------------------------------------------
{
  let actionRuns = 0;
  const res = await verifyElementAction({
    driver: changingElement({ unchangedCalls: 2, afterStates: ['STATE_ACTIVE'] }),
    query: { name: 'Submit' },
    actionFn: async () => { actionRuns++; },
    expectState: 'STATE_ACTIVE',
    maxRetries: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.retried, true, 'succeeded on the retry');
  assert.equal(actionRuns, 2, 'first attempt did not change, second did');
  console.log('element succeeding on retry: passed');
}

// ----------------------------------------------------------------
// 4. verifyFocusBeforeSetText: focusable field, text sticks -> ok; honest failure otherwise
// ----------------------------------------------------------------
{
  // Focusable field, text sticks.
  const goodEl = { name: 'Username', role: 'ROLE_ENTRY', states: ['STATE_VISIBLE', 'STATE_EDITABLE', 'STATE_FOCUSED'], value: '' };
  const goodDriver = {
    async findElement() { return goodEl; },
    async setFocus() { return true; },
    async setText(target, text) { target.value = text; return { how: 'accessibility' }; },
  };
  const good = await verifyFocusBeforeSetText({
    driver: goodDriver,
    query: { name: 'Username' },
    text: 'alice',
    setTextFn: async (target) => { await goodDriver.setText(target, 'alice'); },
  });
  assert.equal(good.ok, true);
  assert.equal(good.verified, true);
  assert.equal(goodEl.value, 'alice');

  // Element not found -> honest failure, no write attempted.
  const missingDriver = { async findElement() { return null; } };
  let wrote = false;
  const missing = await verifyFocusBeforeSetText({
    driver: missingDriver,
    query: { name: 'Ghost' },
    text: 'x',
    setTextFn: async () => { wrote = true; },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.verified, false);
  assert.equal(wrote, false, 'setTextFn never ran because the field was not found');
  assert.ok(missing.error);

  // Not focusable (reports states but no focus and won't take it) -> honest failure.
  const deadEl = { name: 'Dead', role: 'ROLE_ENTRY', states: ['STATE_VISIBLE', 'STATE_EDITABLE'], value: '' };
  const deadDriver = {
    async findElement() { return deadEl; },
    async setFocus() { return false; },
  };
  const dead = await verifyFocusBeforeSetText({
    driver: deadDriver,
    query: { name: 'Dead' },
    text: 'x',
    setTextFn: async () => {},
  });
  assert.equal(dead.ok, false);
  assert.equal(dead.verified, false);
  assert.ok(dead.error);

  // Text does not stick -> honest failure.
  const nonStickEl = { name: 'Field', role: 'ROLE_ENTRY', states: ['STATE_VISIBLE', 'STATE_EDITABLE', 'STATE_FOCUSED'], value: 'old' };
  const nonStickDriver = {
    async findElement() { return nonStickEl; },
    async setFocus() { return true; },
    async setText() { /* deliberately does not change the value */ },
  };
  const nonStick = await verifyFocusBeforeSetText({
    driver: nonStickDriver,
    query: { name: 'Field' },
    text: 'newvalue',
    setTextFn: async (target) => { await nonStickDriver.setText(target); },
  });
  assert.equal(nonStick.ok, false);
  assert.equal(nonStick.verified, false);
  assert.equal(nonStick.error, 'text_not_applied');
  assert.ok(nonStick.reason.includes('did not stick'));
  console.log('verifyFocusBeforeSetText honest: passed');
}

// ----------------------------------------------------------------
// 5. Portal permission denial: a clear error, no blind retry
// ----------------------------------------------------------------
{
  // actionFn throws (simulating a denied portal permission). verifyElementAction must not
  // swallow or blindly retry it; it returns a clear failure with the reason and runs once.
  let actionRuns = 0;
  const res = await verifyElementAction({
    driver: dummyDriver({ name: 'Submit', states: ['STATE_ENABLED'] }),
    query: { name: 'Submit' },
    actionFn: async () => { actionRuns++; throw new Error('Portal permission denied: no consent for this app.'); },
    expectState: 'STATE_ACTIVE',
    maxRetries: 3,
  });
  assert.equal(res.ok, false, 'permission denial is not reported as success');
  assert.equal(res.verified, false);
  assert.equal(res.error, 'action_failed');
  assert.ok(res.reason.includes('Portal permission denied'), 'the denial reason is surfaced: ' + res.reason);
  assert.equal(res.retried, false, 'no blind retry after a refused portal prompt');
  assert.equal(actionRuns, 1, 'ran once and did not retry blindly');
  console.log('portal permission denial: passed');
}

console.log('system-control tests: passed');

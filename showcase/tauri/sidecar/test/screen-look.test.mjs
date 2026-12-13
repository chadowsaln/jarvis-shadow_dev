// Screen Perception (Tech Plan #6) tests for computer-control/screen-look.mjs.
// Pure functions: fast and offline, no screen capture required.
// Run: node test/screen-look.test.mjs
import assert from 'node:assert/strict';
import {
  computeRegionDiff,
  screenDiff,
  findElementHierarchy,
  ocrWordCenter,
  waitForStability,
  maskSensitiveText,
} from '../computer-control/screen-look.mjs';

console.log('screen-look tests: start');

// --- 1. computeRegionDiff (4x4 grid region diff) ---
{
  const same = Buffer.from('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'hex');
  const diff = computeRegionDiff(same, same, 4);
  assert.equal(diff.changed, false, 'identical buffers: nothing changed');
  assert.deepEqual(diff.changedCells, [], 'identical buffers: no changed cells');
  assert.equal(diff.similarity, 1, 'identical buffers: similarity 1');
  assert.equal(diff.grid, 4, 'default grid is 4');

  const other = Buffer.from('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 'hex');
  const changed = computeRegionDiff(same, other, 4);
  assert.equal(changed.changed, true, 'different buffers: changed');
  assert.ok(changed.changedCells.length > 0, 'different buffers: lists changed cells');
  assert.ok(changed.changedCells.every((c) => c.length === 2), 'changed cells are [row, col] pairs');
  assert.ok(changed.similarity < 1, 'different buffers: similarity below 1');
  assert.equal(changed.grid, 4);

  const coarse = computeRegionDiff(same, other, 2);
  assert.equal(coarse.grid, 2, 'custom grid respected');
  assert.ok(coarse.changedCells.length > 0);

  // Buffers of different lengths count as changed
  const short = Buffer.from('AAAA', 'hex');
  const lenDiff = computeRegionDiff(same, short, 4);
  assert.equal(lenDiff.changed, true, 'different lengths: changed');
  console.log('computeRegionDiff: passed');
}

// --- 2. findElementHierarchy: OCR word boxes -> real center ---
{
  // Regression: AT-SPI path unchanged (real center from bounds)
  const atspi = {
    async findElements({ name }) {
      if (name === 'Submit') {
        return [{ name: 'Submit', role: 'ROLE_PUSH_BUTTON', coordinates: { x: 100, y: 200, width: 80, height: 30 } }];
      }
      return [];
    },
  };
  const atspiRes = await findElementHierarchy('Submit', { atspiDriver: atspi });
  assert.equal(atspiRes.found, true);
  assert.equal(atspiRes.source, 'atspi');
  assert.deepEqual(atspiRes.center, [140, 215]);

  // OCR with word boxes: real [cx, cy] instead of null
  const ocrFn = async () => ({
    ok: true,
    text: 'Sign in to continue',
    words: [
      { text: 'Sign', x: 10, y: 20, width: 40, height: 18 },
      { text: 'in', x: 55, y: 20, width: 15, height: 18 },
      { text: 'to', x: 75, y: 20, width: 20, height: 18 },
      { text: 'continue', x: 100, y: 20, width: 60, height: 18 },
    ],
  });
  const ocrRes = await findElementHierarchy('Sign', { screenshotFile: '/tmp/fake.png', ocrFn });
  assert.equal(ocrRes.found, true);
  assert.equal(ocrRes.source, 'ocr');
  assert.deepEqual(ocrRes.center, [30, 29], 'center of the matching word box (10+40/2, 20+18/2)');

  // OCR text match without word boxes keeps center null
  const noBoxes = await findElementHierarchy('Sign', {
    screenshotFile: '/tmp/fake.png',
    ocrFn: async () => ({ ok: true, text: 'Sign in', words: [] }),
  });
  assert.equal(noBoxes.center, null, 'no word boxes: center stays null');

  // ocrWordCenter directly: multi-word query matches all boxes containing any token
  const center = ocrWordCenter(
    [
      { text: 'OpenAI', x: 0, y: 0, width: 40, height: 10 },
      { text: 'key', x: 45, y: 0, width: 20, height: 10 },
    ],
    'OpenAI key',
  );
  assert.deepEqual(center, [33, 5], 'bounding-box center of matched words');
  assert.equal(ocrWordCenter([], 'anything'), null, 'empty words: null');
  assert.equal(ocrWordCenter([{ text: 'hello', x: 1, y: 2, width: 3, height: 4 }], 'nope'), null, 'unmatched query: null');
  console.log('findElementHierarchy OCR center: passed');
}

// --- 3. waitForStability ---
{
  // Stabilizes after repeated identical captures
  let shots = 0;
  const stable = await waitForStability({
    captureFn: async () => { shots++; return Buffer.from('identical-frame'); },
    timeoutMs: 5000,
    pollMs: 20,
  });
  assert.equal(stable.stable, true, 'identical frames are stable');
  assert.ok(shots >= 2, 'captureFn polled more than once');
  assert.ok(stable.diff && stable.diff.similarity === 1, 'final diff shows full similarity');
  assert.ok(stable.elapsed < 5000, 'resolved well before timeout');

  // Never stabilizes: reports honestly after timeout
  let ticks = 0;
  const unstable = await waitForStability({
    captureFn: async () => Buffer.from(`frame-${ticks++}`),
    timeoutMs: 250,
    pollMs: 30,
  });
  assert.equal(unstable.stable, false, 'always-changing frames are not stable');
  assert.ok(unstable.elapsed >= 250, 'ran for the full timeout');
  console.log('waitForStability: passed');
}

// --- 4. maskSensitiveText ---
{
  const cases = [
    ['sk-1234567890abcdef1234567890abcdef', '***REDACTED***'],
    ['key: sk-proj-AAAAAAAAAAAAAAAAAAAA', 'key: ***REDACTED***'],
    ['AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '***REDACTED***'],
    ['ghp_oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '***REDACTED***'],
    ['https://example.com/login?password=hunter2', 'https://example.com/login?password=***REDACTED***'],
    ['ordinary text with no secrets', 'ordinary text with no secrets'],
    ['mix: sk-abcdefghijklmnop and password=s3cr3t!', 'mix: ***REDACTED*** and password=***REDACTED***'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(maskSensitiveText(input), expected, `masks: ${input}`);
  }
  assert.equal(maskSensitiveText(null), null, 'null passes through');
  assert.equal(maskSensitiveText(42), 42, 'non-string passes through');
  console.log('maskSensitiveText: passed');
}

console.log('screen-look tests: passed');

// UI Polish: zero pixel-art / stepped-pixel / checkerboard / retro-8bit CSS across the DOM HUD overlays,
// Settings Panel, and Onboarding. Run: node test/ui-polish.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROAMIES = '../../../roamies';
const PANEL = '../../../panel/panel.css';
const ONBOARD = '../../../onboarding/onboarding.css';

function read(rel) {
  return fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
}

const jsFiles = {
  'ask-bar.js': read(`${ROAMIES}/ask-bar.js`),
  'agent-panel.js': read(`${ROAMIES}/agent-panel.js`),
  'live-call.js': read(`${ROAMIES}/live-call.js`),
  'agent-home.js': read(`${ROAMIES}/agent-home.js`),
};
const cssFiles = {
  'panel.css': read(PANEL),
  'onboarding.css': read(ONBOARD),
};

const allFiles = { ...jsFiles, ...cssFiles };

console.log('ui-polish tests: start');

// ----------------------------------------------------------------
// 1. ZERO --notch: polygon( stair-stepped borders
// ----------------------------------------------------------------
{
  for (const [name, src] of Object.entries(allFiles)) {
    assert.ok(!src.includes('--notch: polygon('), `${name}: must not contain --notch: polygon( stair-stepped border`);
  }
  console.log('no --notch polygon borders: passed');
}

// ----------------------------------------------------------------
// 2. ZERO crispEdges pixelated SVGs
// ----------------------------------------------------------------
{
  for (const [name, src] of Object.entries(allFiles)) {
    assert.ok(!src.includes('shape-rendering=\'crispEdges\''), `${name}: must not contain crispEdges pixelated SVG`);
    assert.ok(!src.includes('shape-rendering="crispEdges"'), `${name}: must not contain crispEdges pixelated SVG (double quotes)`);
  }
  console.log('no crispEdges pixelated SVGs: passed');
}

// ----------------------------------------------------------------
// 3. ZERO 2px 2px checkerboard dissolve masks (conic-gradient / mask 2px 2px)
// ----------------------------------------------------------------
{
  for (const [name, src] of Object.entries(allFiles)) {
    assert.ok(!/conic-gradient/.test(src), `${name}: must not contain conic-gradient checkerboard masks`);
    assert.ok(!/mask:\s*var\(--d\d\)\s*0\s*0\s*\/\s*2px\s*2px/.test(src), `${name}: must not contain 2px 2px dissolve mask`);
    assert.ok(!/-webkit-mask:\s*var\(--d\d\)\s*0\s*0\s*\/\s*2px\s*2px/.test(src), `${name}: must not contain 2px 2px webkit-dissolve mask`);
  }
  console.log('no 2px 2px checkerboard dissolve masks: passed');
}

// ----------------------------------------------------------------
// 4. ZERO jerky steps( animations
// ----------------------------------------------------------------
{
  const stepsRe = /steps\s*\(/;
  for (const [name, src] of Object.entries(allFiles)) {
    assert.ok(!stepsRe.test(src), `${name}: must not contain steps( jerky animation`);
  }
  console.log('no steps( jerky animations: passed');
}

// ----------------------------------------------------------------
// 5. Forced-colors invariants preserved
// ----------------------------------------------------------------
{
  // Every file that defines custom painting should still have a forced-colors block.
  for (const [name, src] of Object.entries(jsFiles)) {
    assert.ok(/forced-colors:\s*active/.test(src), `${name}: must retain @media (forced-colors: active)`);
  }
  for (const [name, src] of Object.entries(cssFiles)) {
    assert.ok(/forced-colors:\s*active/.test(src), `${name}: must retain @media (forced-colors: active)`);
  }
  console.log('forced-colors invariants: passed');
}

// ----------------------------------------------------------------
// 6. Reduced-motion invariants preserved
// ----------------------------------------------------------------
{
  for (const [name, src] of Object.entries(jsFiles)) {
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(src), `${name}: must retain @media (prefers-reduced-motion: reduce)`);
  }
  for (const [name, src] of Object.entries(cssFiles)) {
    assert.ok(/prefers-reduced-motion:\s*reduce/.test(src), `${name}: must retain @media (prefers-reduced-motion: reduce)`);
  }
  console.log('reduced-motion invariants: passed');
}

// ----------------------------------------------------------------
// 7. Hit-rect invariants preserved (Roamie.*Hit / Rect functions still present)
// ----------------------------------------------------------------
{
  assert.ok(jsFiles['ask-bar.js'].includes('R.askBarHit'), 'ask-bar: askBarHit retained');
  assert.ok(jsFiles['ask-bar.js'].includes('R.askBarRect'), 'ask-bar: askBarRect retained');
  assert.ok(jsFiles['agent-panel.js'].includes('R.panelHit'), 'agent-panel: panelHit retained');
  assert.ok(jsFiles['agent-panel.js'].includes('R.panelRect'), 'agent-panel: panelRect retained');
  assert.ok(jsFiles['live-call.js'].includes('R.liveCallHit'), 'live-call: liveCallHit retained');
  assert.ok(jsFiles['live-call.js'].includes('R.liveCallRect'), 'live-call: liveCallRect retained');
  assert.ok(jsFiles['agent-home.js'].includes('R.homeHit'), 'agent-home: homeHit retained');
  assert.ok(jsFiles['agent-home.js'].includes('R.homeRects'), 'agent-home: homeRects retained');
  console.log('hit-rect invariants: passed');
}

// ----------------------------------------------------------------
// 8. Status indicators are smooth circular glowing LEDs (border-radius: 50%)
// ----------------------------------------------------------------
{
  assert.ok(/\.ab-mark\s*\{\s*[^}]*border-radius:\s*50%/.test(jsFiles['ask-bar.js']), 'ask-bar: .ab-mark circular LED');
  assert.ok(/\.rp-dot\s*\{\s*[^}]*border-radius:\s*50%/.test(jsFiles['agent-panel.js']), 'agent-panel: .rp-dot circular LED');
  assert.ok(/\.lc-dot\s*\{\s*[^}]*border-radius:\s*50%/.test(jsFiles['live-call.js']), 'live-call: .lc-dot circular LED');
  assert.ok(/\.ah-dot\s*\{\s*[^}]*border-radius:\s*50%/.test(jsFiles['agent-home.js']), 'agent-home: .ah-dot circular LED');
  console.log('circular glowing LEDs: passed');
}

// ----------------------------------------------------------------
// 9. Pills / buttons use smooth rounded borders (border-radius: 8px or 999px)
// ----------------------------------------------------------------
{
  assert.ok(/border-radius:\s*12px/.test(jsFiles['ask-bar.js']), 'ask-bar: glass border-radius 12px+');
  assert.ok(/border-radius:\s*12px/.test(jsFiles['agent-panel.js']), 'agent-panel: glass border-radius 12px+');
  assert.ok(/border-radius:\s*12px/.test(jsFiles['live-call.js']), 'live-call: glass border-radius 12px+');
  assert.ok(/border-radius:\s*12px/.test(jsFiles['agent-home.js']), 'agent-home: glass border-radius 12px+');
  console.log('rounded glass frames: passed');
}

// ----------------------------------------------------------------
// 10. Tajawal/system-ui for prose, Martian Mono for timers/code/badges
// ----------------------------------------------------------------
{
  // ask-bar prose font: Tajawal/system-ui (not Martian Mono for the frame text)
  assert.ok(/"Tajawal", system-ui/.test(jsFiles['ask-bar.js']), 'ask-bar: Tajawal/system-ui prose font');
  assert.ok(/"Martian Mono"/.test(jsFiles['ask-bar.js']), 'ask-bar: Martian Mono retained for timers/code');
  assert.ok(/"Tajawal", system-ui/.test(jsFiles['agent-panel.js']), 'agent-panel: Tajawal/system-ui prose font');
  assert.ok(/"Tajawal", system-ui/.test(jsFiles['live-call.js']), 'live-call: Tajawal/system-ui prose font');
  assert.ok(/"Tajawal", system-ui/.test(jsFiles['agent-home.js']), 'agent-home: Tajawal/system-ui prose font');
  console.log('font stack: passed');
}

// ----------------------------------------------------------------
// 11. panel.css: smooth cubic-bezier transitions, no steps, rounded scrollbars
// ----------------------------------------------------------------
{
  const panel = cssFiles['panel.css'];
  assert.ok(/cubic-bezier\(0\.2,\s*0\.8,\s*0\.2,\s*1\)/.test(panel), 'panel.css: cubic-bezier glass transitions');
  assert.ok(!/steps\s*\(/.test(panel), 'panel.css: no steps( animations');
  assert.ok(/border-radius:\s*999px/.test(panel), 'panel.css: rounded scrollbar thumb');
  assert.ok(/--open:\s*240ms/.test(panel), 'panel.css: --open 240ms preserved');
  assert.ok(/--shut:\s*150ms/.test(panel), 'panel.css: --shut 150ms preserved');
  console.log('panel.css glass transitions: passed');
}

// ----------------------------------------------------------------
// 12. onboarding.css: pill toggle, smooth triangle tail, rounded scrollbars, Tajawal headings
// ----------------------------------------------------------------
{
  const onb = cssFiles['onboarding.css'];
  assert.ok(/border-radius:\s*999px/.test(onb), 'onboarding.css: rounded scrollbar thumb');
  assert.ok(/border-radius:\s*999px/.test(onb) && /switch.*border-radius:\s*999px/s.test(onb), 'onboarding.css: pill toggle track');
  assert.ok(/border-radius:\s*50%/.test(onb) && /switch::after/.test(onb), 'onboarding.css: circular glowing thumb');
  assert.ok(/border-top:\s*6px solid var\(--accent\)/.test(onb), 'onboarding.css: smooth triangle tail pointer');
  assert.ok(!/clip-path: polygon/.test(onb), 'onboarding.css: no stepped polygon speech bubble tail');
  assert.ok(/"Tajawal", system-ui/.test(onb), 'onboarding.css: Tajawal/system-ui headings');
  console.log('onboarding.css glass polish: passed');
}

console.log('ui-polish tests: all passed');

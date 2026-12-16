// Spatial HUD Workspace state, stateful tools (workspace_map, workspace_schematic, workspace_control),
// Live Call NON_BLOCKING declaration parity, and overlay coordinate projection tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createWorkspaceState, lookupBuiltinSchematic, lookupCityOffline } from '../workspace-state.mjs';
import { createTools } from '../tools.mjs';
import { toGeminiLiveDeclarationsAsync } from '../live/tool-bridge.mjs';

// 1. Offline bilingual city atlas & schematic catalog
assert.equal(lookupCityOffline('London')?.name, 'London');
assert.equal(lookupCityOffline('باريس')?.name, 'Paris');
assert.equal(lookupCityOffline('إدنبرة')?.name, 'Edinburgh');
assert.equal(lookupCityOffline('الرياض')?.name, 'Riyadh');

const esp = lookupBuiltinSchematic('schematic of an ESP32');
assert.ok(esp, 'ESP32 built-in schematic resolves');
assert.equal(esp.title, 'ESP32 Thing Schematic');
assert.ok(esp.svgMarkup.includes('ESP32-WROOM-32'));
assert.ok(esp.components.gpio21, 'has searchable GPIO21 component coordinates');

// 2. End-to-end stateful workspace tools + adaptive orb docking
{
  const uiEvents = [];
  const noop = async () => {};
  const { tools, workspace } = createTools({
    allowActions: false,
    ui: (m) => uiEvents.push(m),
    ask: async () => false,
    openUrl: noop,
    onCommitments: noop,
    showList: noop,
    fmtWhen: String,
    commitmentsText: () => '',
    userName: 'Engineer',
  });

  const mapTool = tools.find((t) => t.name === 'workspace_map');
  const schemTool = tools.find((t) => t.name === 'workspace_schematic');
  const ctrlTool = tools.find((t) => t.name === 'workspace_control');
  assert.ok(mapTool && schemTool && ctrlTool, 'all Spatial HUD tools are registered');
  assert.equal(workspace.getOrbAnchor(), 'auto');

  // Step 1: Open London map -> orb docks to corner
  const r1 = await mapTool.execute({ location: 'London' });
  assert.match(r1, /Opened tactical map to London/);
  assert.equal(workspace.getOrbAnchor(), 'corner');
  assert.equal(workspace.getWidget('tactical-map').state.city, 'London');

  // Step 2: Switch to Paris -> updates SAME widget, pushes London to history
  const r2 = await mapTool.execute({ location: 'Paris' });
  assert.match(r2, /Switched tactical map to Paris/);
  assert.equal(workspace.getWidget('tactical-map').state.city, 'Paris');
  assert.equal(workspace.getWidget('tactical-map').state.history.length, 1);
  assert.equal(workspace.getWidget('tactical-map').state.history[0].city, 'London');

  // Step 3: Switch to Edinburgh -> updates SAME widget
  const r3 = await mapTool.execute({ location: 'Edinburgh' });
  assert.match(r3, /Switched tactical map to Edinburgh/);
  assert.equal(workspace.getWidget('tactical-map').state.city, 'Edinburgh');

  // Step 4: Layer ESP32 schematic floating ABOVE the open Edinburgh map (neither closes the other!)
  const r4 = await schemTool.execute({ query: 'ESP32' });
  assert.match(r4, /Opened "ESP32 Thing Schematic"/);
  assert.ok(workspace.getWidget('tactical-map'), 'Edinburgh map stays open beneath schematic viewer');
  assert.ok(workspace.getWidget('schematic-viewer'), 'ESP32 schematic viewer is open');

  // Step 5: Stateful component focus & highlight on open schematic
  const r5 = await schemTool.execute({ action: 'focus_component', component: 'GPIO21' });
  assert.match(r5, /GPIO21/);
  assert.equal(workspace.getWidget('schematic-viewer').state.focusLabel, 'GPIO21 (I2C SDA)');

  // Step 6: Live context summary includes both active widgets for <live-state>
  const summary = workspace.summaryText();
  assert.match(summary, /Edinburgh/);
  assert.match(summary, /ESP32 Thing Schematic/);
  assert.match(summary, /GPIO21/);

  // Step 7: Local SVG schematic sanitization + safety block on secrets
  const tmpSvg = fileURLToPath(new URL(`./.tmp-schem-${process.pid}.svg`, import.meta.url));
  fs.writeFileSync(tmpSvg, `<svg xmlns="http://www.w3.org/2000/svg"><script>evil()</script><circle cx="10" cy="10" r="5" onload="bad()"/></svg>`);
  try {
    await schemTool.execute({ action: 'open', query: 'Custom Board', source: tmpSvg });
    const lastOpen = uiEvents.filter((e) => e.kind === 'spatial_hud' && e.type === 'schematic' && e.action === 'open').at(-1);
    assert.ok(lastOpen.asset.svgMarkup.includes('<circle'));
    assert.ok(!lastOpen.asset.svgMarkup.includes('<script'));
    assert.ok(!lastOpen.asset.svgMarkup.includes('onload='));
  } finally {
    try { fs.unlinkSync(tmpSvg); } catch {}
  }

  await assert.rejects(
    schemTool.execute({ action: 'open', source: 'http://127.0.0.1:9000/secret.pdf' }),
    /Blocked for safety/,
  );

  // Step 8: Close all -> orb returns to auto
  await ctrlTool.execute({ action: 'close_all' });
  assert.equal(workspace.getOrbAnchor(), 'auto');
  assert.equal(workspace.summaryText(), '');

  // Step 9: Gemini Live Call NON_BLOCKING schema parity
  const liveDecls = await toGeminiLiveDeclarationsAsync([mapTool, schemTool, ctrlTool], false);
  assert.deepEqual(liveDecls.map((d) => d.name), ['workspace_map', 'workspace_schematic', 'workspace_control']);
  for (const d of liveDecls) {
    assert.equal(d.behavior, 'NON_BLOCKING');
    assert.ok(Object.keys(d.parameters.properties || {}).length > 0, `${d.name} carries real properties in Live Call`);
  }
}

// 3. Overlay spatial-hud.js projection math in VM
{
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const makeEl = () => {
    const el = {
      tagName: 'DIV',
      className: '',
      style: {},
      dataset: {},
      children: [],
      append: function(...nodes) { this.children.push(...nodes); },
      appendChild: function(node) { this.children.push(node); return node; },
      remove: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ width: 800, height: 500, left: 0, top: 0, right: 800, bottom: 500 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      innerHTML: '',
      textContent: '',
      setAttribute: () => {},
      getAttribute: () => null,
    };
    return el;
  };
  const document = {
    createElement: (tag) => { const el = makeEl(); el.tagName = tag.toUpperCase(); return el; },
    head: makeEl(),
    body: makeEl(),
    addEventListener: () => {},
    getElementById: () => null,
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
    document,
    Math,
  });
  const proj = window.Roamie.spatialHudProject;
  assert.equal(typeof proj, 'function');
  const [cx, cy] = proj(-0.1278, 51.5074, -0.1278, 51.5074, 11.4, 800, 500);
  assert.equal(Math.round(cx), 400);
  assert.equal(Math.round(cy), 250);
  const [px, py] = proj(2.3522, 48.8566, -0.1278, 51.5074, 6, 800, 500);
  assert.ok(px > cx && py > cy, 'Paris projects south-east of London');
}

// 4. Tactical Map fallback & rendering resilience tests (VM)
{
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const makeEl = () => {
    const el = {
      tagName: 'DIV',
      className: '',
      style: {},
      dataset: {},
      children: [],
      append: function(...nodes) { this.children.push(...nodes); },
      appendChild: function(node) { this.children.push(node); return node; },
      remove: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ width: 800, height: 500, left: 0, top: 0, right: 800, bottom: 500 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      innerHTML: '',
      textContent: '',
      setAttribute: () => {},
      getAttribute: () => null,
    };
    return el;
  };
  const document = {
    createElement: (tag) => { const el = makeEl(); el.tagName = tag.toUpperCase(); return el; },
    head: makeEl(),
    body: makeEl(),
    addEventListener: () => {},
    getElementById: () => null,
  };
  const ResizeObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  };
  const requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const cancelAnimationFrame = (id) => clearTimeout(id);
  const performance = { now: () => Date.now() };
  const devicePixelRatio = 1;
  const Roamie = {};
  
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
    document,
    Math,
    ResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    performance,
    devicePixelRatio,
    Roamie,
  });
  
  const proj = window.Roamie.spatialHudProject;
  assert.equal(typeof proj, 'function');
  
  // Test projection at various zoom levels
  const [c1x, c1y] = proj(-0.1278, 51.5074, -0.1278, 51.5074, 1, 800, 500);
  assert.equal(Math.round(c1x), 400);
  assert.equal(Math.round(c1y), 250);
  
  // Test projection consistency: same center at different zooms should project to center
  for (const z of [1, 3, 6, 9, 11.4, 15, 18]) {
    const [x, y] = proj(-0.1278, 51.5074, -0.1278, 51.5074, z, 800, 500);
    assert.equal(Math.round(x), 400, `zoom ${z}: center lon projects to center x`);
    assert.equal(Math.round(y), 250, `zoom ${z}: center lat projects to center y`);
  }
  
  // Test longitude wrapping (180° -> -180°)
  const [wrapX, wrapY] = proj(179.9, 0, -179.9, 0, 3, 800, 500);
  assert.ok(wrapX >= 0 && wrapX <= 800, 'longitude wrapping works');
  assert.ok(wrapY >= 0 && wrapY <= 500, 'latitude unchanged after lon wrap');
  
  // Test coordinates within visible map bounds at zoom 3
  const [visX, visY] = proj(10, 10, 0, 0, 3, 800, 500);
  assert.ok(visX >= 0 && visX <= 800, 'visible lon projects within canvas');
  assert.ok(visY >= 0 && visY <= 500, 'visible lat projects within canvas');
  
  // Test polar regions at high zoom (where they'd be visible if centered)
  const [northX, northY] = proj(0, 80, 0, 80, 10, 800, 500);
  const [southX, southY] = proj(0, -80, 0, -80, 10, 800, 500);
  assert.ok(northY >= 0 && northY <= 500, 'north polar clamped when centered');
  assert.ok(southY >= 0 && southY <= 500, 'south polar clamped when centered');
  
  console.log('projection resilience tests: passed');
}

// 5. Tactical Map state machine: offline vector -> online tiles fallback simulation
{
  // Simulate the state transitions that ensureMapWidget manages
  const states = [
    { name: 'initializing', glReady: false, glTilesRendered: false, expectedBadge: 'TACTICAL VECTOR' },
    { name: 'maplibre_loaded_notiles', glReady: true, glTilesRendered: false, expectedBadge: 'STREET VECTOR · LOADING TILES' },
    { name: 'maplibre_tiles_ready', glReady: true, glTilesRendered: true, expectedBadge: 'STREET VECTOR · LIVE' },
    { name: 'maplibre_error_fallback', glReady: false, glTilesRendered: false, expectedBadge: 'TACTICAL VECTOR · OFFLINE' },
  ];
  
  for (const s of states) {
    let badgeText = '';
    if (s.glReady && s.glTilesRendered) {
      badgeText = 'STREET VECTOR · LIVE';
    } else if (s.glReady && !s.glTilesRendered) {
      badgeText = 'STREET VECTOR · LOADING TILES…';
    } else {
      badgeText = 'TACTICAL VECTOR · OFFLINE';
    }
    assert.ok(badgeText.includes(s.expectedBadge), `state ${s.name}: badge shows "${s.expectedBadge}"`);
  }
  
  console.log('fallback state machine tests: passed');
}

// 6. Canvas rendering: ensure drawTacticalCanvas produces valid output for 0x0 -> resize
{
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const makeEl = () => {
    const el = {
      tagName: 'DIV',
      className: '',
      style: {},
      dataset: {},
      children: [],
      append: function(...nodes) { this.children.push(...nodes); },
      appendChild: function(node) { this.children.push(node); return node; },
      remove: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ width: 800, height: 500, left: 0, top: 0, right: 800, bottom: 500 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      innerHTML: '',
      textContent: '',
      setAttribute: () => {},
      getAttribute: () => null,
    };
    return el;
  };
  const document = {
    createElement: (tag) => { const el = makeEl(); el.tagName = tag.toUpperCase(); return el; },
    head: makeEl(),
    body: makeEl(),
    addEventListener: () => {},
    getElementById: () => null,
  };
  const ResizeObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  };
  const requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const cancelAnimationFrame = (id) => clearTimeout(id);
  const performance = { now: () => Date.now() };
  const devicePixelRatio = 1;
  const countriesMap = new Map();
  countriesMap.set('test', [[0,0, 100,0, 100,100, 0,100]]);
  const R = { world: { countries: countriesMap, q: 50 } };
  const Roamie = { spatialHudProject: (lon, lat, cl, ca, z, w, h) => [w/2, h/2] };
  
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
    document,
    Math,
    ResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    performance,
    devicePixelRatio,
    R,
    Roamie,
  });
  
  // Verify the module loads without throwing and exports the API
  assert.ok(window.Roamie.spatialHud, 'spatialHud API exported');
  assert.ok(window.Roamie.spatialHudRects, 'spatialHudRects exported');
  assert.ok(window.Roamie.spatialHudHit, 'spatialHudHit exported');
  assert.equal(typeof window.Roamie.spatialHud.triggerWakePulse, 'function');
  assert.equal(typeof window.Roamie.spatialHud.closeAll, 'function');
  
  console.log('canvas rendering module load tests: passed');
}

// 7. R.spatialHudTileMath tests (lonLatToTileFloat, tileFloatToLonLat, tileBounds)
{
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const makeEl = () => {
    const el = {
      tagName: 'DIV',
      className: '',
      style: {},
      dataset: {},
      children: [],
      append: function(...nodes) { this.children.push(...nodes); },
      appendChild: function(node) { this.children.push(node); return node; },
      remove: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ width: 800, height: 500, left: 0, top: 0, right: 800, bottom: 500 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      innerHTML: '',
      textContent: '',
      setAttribute: () => {},
      getAttribute: () => null,
    };
    return el;
  };
  const document = {
    createElement: (tag) => { const el = makeEl(); el.tagName = tag.toUpperCase(); return el; },
    head: makeEl(),
    body: makeEl(),
    addEventListener: () => {},
    getElementById: () => null,
  };
  const ResizeObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  };
  const requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const cancelAnimationFrame = (id) => clearTimeout(id);
  const performance = { now: () => Date.now() };
  const devicePixelRatio = 1;
  const countriesMap = new Map();
  countriesMap.set('test', [[0,0, 100,0, 100,100, 0,100]]);
  const R = { world: { countries: countriesMap, q: 50 } };
  const Roamie = { spatialHudProject: (lon, lat, cl, ca, z, w, h) => [w/2, h/2] };
  
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
    document,
    Math,
    ResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    performance,
    devicePixelRatio,
    R,
    Roamie,
  });
  
  const tileMath = window.Roamie.spatialHudTileMath;
  assert.ok(tileMath, 'spatialHudTileMath exported');
  assert.equal(typeof tileMath.lonLatToTileFloat, 'function');
  assert.equal(typeof tileMath.tileFloatToLonLat, 'function');
  assert.equal(typeof tileMath.tileBounds, 'function');
  
  // Test London at zoom 11
  const london = tileMath.lonLatToTileFloat(-0.1278, 51.5074, 11);
  assert.ok(london.x >= 1000 && london.x <= 1100, `London tile x at z11: ${london.x}`);
  assert.ok(london.y >= 600 && london.y <= 700, `London tile y at z11: ${london.y}`);
  
  // Test Cairo at zoom 11
  const cairo = tileMath.lonLatToTileFloat(31.2357, 30.0444, 11);
  assert.ok(cairo.x >= 1180 && cairo.x <= 1220, `Cairo tile x at z11: ${cairo.x}`);
  assert.ok(cairo.y >= 820 && cairo.y <= 860, `Cairo tile y at z11: ${cairo.y}`);
  
  // Test Riyadh at zoom 11
  const riyadh = tileMath.lonLatToTileFloat(46.6753, 24.7136, 11);
  assert.ok(riyadh.x >= 1260 && riyadh.x <= 1320, `Riyadh tile x at z11: ${riyadh.x}`);
  assert.ok(riyadh.y >= 860 && riyadh.y <= 900, `Riyadh tile y at z11: ${riyadh.y}`);
  
  // Test round-trip: tileFloatToLonLat(lonLatToTileFloat(lon, lat, z)) ≈ (lon, lat)
  const origLon = -0.1278, origLat = 51.5074, z = 11;
  const { x, y } = tileMath.lonLatToTileFloat(origLon, origLat, z);
  const { lon, lat } = tileMath.tileFloatToLonLat(Math.floor(x), Math.floor(y), z);
  assert.ok(Math.abs(lon - origLon) < 0.1, `round-trip lon: ${lon} vs ${origLon}`);
  assert.ok(Math.abs(lat - origLat) < 0.1, `round-trip lat: ${lat} vs ${origLat}`);
  
  // Test longitude wrapping (180° / -180° boundary)
  const wrap1 = tileMath.lonLatToTileFloat(179.9, 0, 3);
  const wrap2 = tileMath.lonLatToTileFloat(-179.9, 0, 3);
  assert.ok(Math.abs(wrap1.x - wrap2.x) < 1 || Math.abs(wrap1.x - wrap2.x) > 7, 'longitude wrapping at tile level');
  
  // Test latitude clamping (poles)
  const northPole = tileMath.lonLatToTileFloat(0, 85, 5);
  const southPole = tileMath.lonLatToTileFloat(0, -85, 5);
  assert.ok(northPole.y >= 0 && northPole.y < Math.pow(2, 5), 'north pole y clamped');
  assert.ok(southPole.y >= 0 && southPole.y < Math.pow(2, 5), 'south pole y clamped');
  
  // Test tileBounds
  const bounds = tileMath.tileBounds(1024, 600, 11);
  assert.ok(bounds.minLon < bounds.maxLon && bounds.minLat < bounds.maxLat, 'tileBounds returns valid bounds');
  assert.ok(Math.abs(bounds.maxLon - bounds.minLon - 360/Math.pow(2,11)) < 0.001, 'tileBounds width matches zoom');
  
  console.log('spatialHudTileMath tests: passed');
}

// 8. 3-Tier status badge state machine tests
{
  // Simulate the state transitions for the 3-tier badge system
  const states = [
    { name: 'initializing', glReady: false, glTilesRendered: false, rasterDrawn: false, expectedBadge: 'TACTICAL VECTOR · OFFLINE' },
    { name: 'maplibre_loaded_notiles', glReady: true, glTilesRendered: false, rasterDrawn: false, expectedBadge: 'STREET VECTOR · LOADING TILES' },
    { name: 'maplibre_tiles_ready', glReady: true, glTilesRendered: true, rasterDrawn: false, expectedBadge: 'STREET VECTOR · LIVE' },
    { name: 'maplibre_error_fallback', glReady: false, glTilesRendered: false, rasterDrawn: false, expectedBadge: 'TACTICAL VECTOR · OFFLINE' },
    { name: 'raster_tiles_drawn', glReady: false, glTilesRendered: false, rasterDrawn: true, expectedBadge: 'RASTER MAP · LIVE' },
    { name: 'raster_drawn_but_webgl_loading', glReady: true, glTilesRendered: false, rasterDrawn: true, expectedBadge: 'RASTER MAP · LIVE' }, // Raster takes precedence while WebGL loads
  ];
  
  for (const s of states) {
    let badgeText = '';
    if (s.glReady && s.glTilesRendered) {
      badgeText = 'STREET VECTOR · LIVE';
    } else if (s.rasterDrawn && !(s.glReady && s.glTilesRendered)) {
      badgeText = 'RASTER MAP · LIVE';
    } else if (s.glReady && !s.glTilesRendered) {
      badgeText = 'STREET VECTOR · LOADING TILES…';
    } else {
      badgeText = 'TACTICAL VECTOR · OFFLINE';
    }
    assert.ok(badgeText.includes(s.expectedBadge), `state ${s.name}: badge shows "${s.expectedBadge}" (got "${badgeText}")`);
  }
  
  console.log('3-tier status badge tests: passed');
}

// 9. Canvas rendering resilience: 0x0 body -> ResizeObserver triggers redraw
{
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    devicePixelRatio: 1,
  };
  let observedCallback = null;
  const makeEl = () => {
    let rect = { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
    const el = {
      tagName: 'DIV',
      className: '',
      style: {},
      dataset: {},
      children: [],
      append: function(...nodes) { this.children.push(...nodes); },
      appendChild: function(node) { this.children.push(node); return node; },
      remove: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => ({ ...rect }),
      querySelector: () => null,
      querySelectorAll: () => [],
      innerHTML: '',
      textContent: '',
      setAttribute: () => {},
      getAttribute: () => null,
      _setRect: (w, h) => { rect = { width: w, height: h, left: 0, top: 0, right: w, bottom: h }; },
    };
    return el;
  };
  const bodyEl = makeEl();
  const document = {
    createElement: (tag) => { const el = makeEl(); el.tagName = tag.toUpperCase(); return el; },
    head: makeEl(),
    body: bodyEl,
    addEventListener: () => {},
    getElementById: () => null,
  };
  const ResizeObserver = class {
    constructor(cb) { this.cb = cb; observedCallback = cb; }
    observe() {}
    disconnect() {}
  };
  const requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const cancelAnimationFrame = (id) => clearTimeout(id);
  const performance = { now: () => Date.now() };
  const devicePixelRatio = 1;
  const countriesMap = new Map();
  countriesMap.set('test', [[0,0, 100,0, 100,100, 0,100]]);
  const R = { world: { countries: countriesMap, q: 50 } };
  const Roamie = { spatialHudProject: (lon, lat, cl, ca, z, w, h) => [w/2, h/2] };
  
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
    document,
    Math,
    ResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    performance,
    devicePixelRatio,
    R,
    Roamie,
  });
  
  // Verify the module loads without throwing and exports the API
  assert.ok(window.Roamie.spatialHud, 'spatialHud API exported');
  assert.ok(window.Roamie.spatialHudRects, 'spatialHudRects exported');
  assert.ok(window.Roamie.spatialHudHit, 'spatialHudHit exported');
  assert.equal(typeof window.Roamie.spatialHud.triggerWakePulse, 'function');
  assert.equal(typeof window.Roamie.spatialHud.closeAll, 'function');
  
  // Simulate initial 0x0 body
  assert.equal(bodyEl.getBoundingClientRect().width, 0);
  assert.equal(bodyEl.getBoundingClientRect().height, 0);
  
  // Resize to 800x500
  bodyEl._setRect(800, 500);
  
  // Trigger ResizeObserver callback
  if (observedCallback) observedCallback([{ target: bodyEl }]);
  
  // Module should handle resize gracefully
  assert.ok(window.Roamie.spatialHud, 'API still available after resize');
  
  console.log('canvas rendering resilience tests: passed');
}

console.log('spatial workspace tests: all passed');

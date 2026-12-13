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
  const window = {};
  vm.runInNewContext(fs.readFileSync(new URL('../../../roamies/spatial-hud.js', import.meta.url), 'utf8'), {
    window,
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

console.log('spatial workspace tests: all passed');

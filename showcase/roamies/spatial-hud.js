// Spatial HUD Workspace for JARVIS V2 (Unconstrained Desktop Overlay):
// - Floating & Backdrop Tactical Map Widget: MapLibre GL + OpenFreeMap dark street-level vector tiles online,
//   backed by a 3-tier renderer so it NEVER opens blank on Linux WebKitGTK or offline:
//   Tier 1: MapLibre GL WebGL ("STREET VECTOR · LIVE") when st.glReady && st.glTilesRendered
//   Tier 2: Zero-WebGL Canvas XYZ Raster Tile Layer ("RASTER MAP · LIVE") using Image() + bounded tile cache (max 96)
//   Tier 3: High-Contrast Offline Tactical Vector ("TACTICAL VECTOR · OFFLINE") with graticule, R.world coastlines, city rings, compass/scalebar, pins
// - Floating Schematic & Engineering Document Viewer Widget: interactive pan/zoom SVG schematics with glowing component/pin
//   target rings, sandboxed PDF/image/netlist viewing, pinout quick-jump chips, and 1-click native OS viewer handoff.
// - Wake Pulse HUD Ring: pointer-events:none center summon pulse ("JARVIS · ONLINE") with zero click-blocking.
// - Linux/Wayland XWayland invariant: ONLY visible interactive HUD windows (when not in pass-through lock) report
//   bounding rectangles via Roamie.spatialHudRects() for host.js -> set_hit_rects. Everything else is click-through.
(() => {
  const R = (window.Roamie = window.Roamie || {});

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeInOutCubic = (u) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2);

  /** Equirectangular / Web-Mercator hybrid tactical projection for instant canvas rendering & tests. */
  function projectLonLat(lon, lat, centerLon, centerLat, zoom, width, height) {
    const scale = 256 * Math.pow(2, clamp(zoom, 1, 19)) / 360;
    const cosLat = Math.cos((clamp(centerLat, -82, 82) * Math.PI) / 180) || 0.0001;
    let dLon = lon - centerLon;
    if (dLon > 180) dLon -= 360;
    if (dLon < -180) dLon += 360;
    const x = width / 2 + dLon * scale * cosLat * 1.35;
    const y = height / 2 - (lat - centerLat) * scale * 1.35;
    return [x, y];
  }

  // ---- 3-Tier Tile Math & 3D Projection Math (exported for unit testing) ----
  function lonLatToTileFloat(lon, lat, z) {
    const n = Math.pow(2, z);
    const x = (lon + 180) / 360 * n;
    const latRad = lat * Math.PI / 180;
    const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
    return { x, y };
  }
  function tileFloatToLonLat(tx, ty, z) {
    const n = Math.pow(2, z);
    const lon = tx / n * 360 - 180;
    const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n)));
    const lat = latRad * 180 / Math.PI;
    return { lon, lat };
  }
  function tileBounds(tx, ty, z) {
    const { lon: minLon, lat: maxLat } = tileFloatToLonLat(tx, ty, z);
    const { lon: maxLon, lat: minLat } = tileFloatToLonLat(tx + 1, ty + 1, z);
    return { minLon, minLat, maxLon, maxLat };
  }

  function lonLatToWorldPx(lon, lat, zoom) {
    const z = clamp(zoom, 1, 19);
    const worldSize = 256 * Math.pow(2, z);
    const clampedLat = clamp(lat, -85.05112878, 85.05112878);
    const sinLat = Math.sin((clampedLat * Math.PI) / 180);
    const wx = ((lon + 180) / 360) * worldSize;
    const wy = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * worldSize;
    return [wx, wy];
  }

  function worldPxToLonLat(wx, wy, zoom) {
    const z = clamp(zoom, 1, 19);
    const worldSize = 256 * Math.pow(2, z);
    let lon = (wx / worldSize) * 360 - 180;
    while (lon > 180) lon -= 360;
    while (lon < -180) lon += 360;
    const n = Math.PI - (2 * Math.PI * wy) / worldSize;
    const lat = clamp((180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))), -85.05112878, 85.05112878);
    return [lon, lat];
  }

  function projectGlobeUnit(lon, lat, centerLon, centerLat) {
    const deg2rad = Math.PI / 180;
    const phi = lat * deg2rad;
    const lam = lon * deg2rad;
    const phi0 = clamp(centerLat, -85, 85) * deg2rad;
    const lam0 = centerLon * deg2rad;
    const dLam = lam - lam0;

    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    const cosPhi0 = Math.cos(phi0);
    const sinPhi0 = Math.sin(phi0);
    const cosDLam = Math.cos(dLam);
    const sinDLam = Math.sin(dLam);

    const nx = cosPhi * sinDLam;
    const ny = cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDLam;
    const nz = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDLam;
    return { nx, ny, nz };
  }

  function projectGlobe3D(lon, lat, centerLon, centerLat, radius, cx, cy) {
    const { nx, ny, nz } = projectGlobeUnit(lon, lat, centerLon, centerLat);
    return {
      x: cx + radius * nx,
      y: cy - radius * ny,
      z: nz,
      visible: nz >= 0,
    };
  }

  function computeScaleMeters(lat, zoom, barPx = 60) {
    const clampedLat = clamp(lat, -85, 85);
    const z = clamp(zoom, 1, 19);
    return ((156543.03392 * Math.cos((clampedLat * Math.PI) / 180)) / Math.pow(2, z)) * barPx;
  }

  R.spatialHudTileMath = { lonLatToTileFloat, tileFloatToLonLat, tileBounds };
  R.spatialHudProject = projectLonLat;
  R.spatialHud3D = { projectGlobe3D, lonLatToWorldPx, worldPxToLonLat, computeScaleMeters };
  if (typeof document === 'undefined') return;

  const STYLE_ID = 'jarvis-spatial-hud-style';
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
      .jsh-root {
        position: fixed; inset: 0; z-index: 9100; pointer-events: none;
        font: 500 12px/1.35 "Martian Mono", ui-monospace, Menlo, monospace;
        color: var(--ink, #e6fffa);
        --jsh-acc: var(--accent, #78ffe2);
        --jsh-acc-rgb: var(--accent-rgb, 120, 255, 226);
        --jsh-bg: rgba(5, 16, 20, 0.92);
        --jsh-border: rgba(var(--jsh-acc-rgb), 0.42);
      }
      .jsh-wake {
        position: fixed; left: 50%; top: 46%; transform: translate(-50%, -50%) scale(0.86);
        width: 210px; height: 210px; border-radius: 50%; pointer-events: none;
        opacity: 0; transition: opacity 0.26s ease, transform 0.36s cubic-bezier(.2, .85, .25, 1);
        display: flex; flex-direction: column; align-items: center; justify-content: center;
        background: radial-gradient(circle, rgba(var(--jsh-acc-rgb), 0.16) 0%, rgba(5, 16, 20, 0.72) 62%, transparent 74%);
      }
      .jsh-wake.on { opacity: 1; transform: translate(-50%, -50%) scale(1); }
      .jsh-wake-ring {
        position: absolute; inset: 10px; border-radius: 50%;
        border: 2px solid rgba(var(--jsh-acc-rgb), 0.75);
        box-shadow: 0 0 28px rgba(var(--jsh-acc-rgb), 0.42), inset 0 0 22px rgba(var(--jsh-acc-rgb), 0.25);
        animation: jshSpin 6s linear infinite;
      }
      .jsh-wake-ring::before {
        content: ""; position: absolute; inset: 10px; border-radius: 50%;
        border: 1.5px dashed rgba(56, 189, 248, 0.65);
        animation: jshSpin 3.8s linear infinite reverse;
      }
      .jsh-wake-title {
        font-weight: 800; font-size: 16px; letter-spacing: 0.22em; color: #e6fffa;
        text-shadow: 0 0 12px rgba(var(--jsh-acc-rgb), 0.75);
      }
      .jsh-wake-sub {
        margin-top: 5px; font-size: 9.5px; letter-spacing: 0.12em; color: var(--jsh-acc);
        text-transform: uppercase;
      }
      @keyframes jshSpin { to { transform: rotate(360deg); } }

      .jsh-win {
        position: fixed; pointer-events: auto;
        display: flex; flex-direction: column;
        background: var(--jsh-bg);
        border: 1px solid var(--jsh-border);
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(var(--jsh-acc-rgb), 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.08);
        backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
        border-radius: 8px; overflow: hidden;
        transition: box-shadow 0.18s ease, opacity 0.2s ease;
        user-select: none; -webkit-user-select: none;
      }
      .jsh-win.backdrop {
        left: 14px !important; top: 14px !important;
        width: calc(100vw - 28px) !important; height: calc(100vh - 28px) !important;
        background: rgba(4, 13, 17, 0.84);
        border-color: rgba(var(--jsh-acc-rgb), 0.55);
      }
      .jsh-win.passthrough {
        pointer-events: none !important;
        opacity: 0.76;
      }
      .jsh-win.passthrough .jsh-head {
        pointer-events: auto !important;
      }
      .jsh-win.minimized {
        height: 36px !important; width: 280px !important;
      }
      .jsh-win.minimized .jsh-body, .jsh-win.minimized .jsh-foot, .jsh-win.minimized .jsh-resize {
        display: none !important;
      }
      .jsh-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        height: 34px; padding: 0 10px;
        background: linear-gradient(90deg, rgba(var(--jsh-acc-rgb), 0.16), rgba(12, 30, 36, 0.92));
        border-bottom: 1px solid rgba(var(--jsh-acc-rgb), 0.28);
        cursor: grab; flex-shrink: 0;
      }
      .jsh-head:active { cursor: grabbing; }
      .jsh-title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .jsh-led {
        width: 7px; height: 7px; border-radius: 50%; background: var(--jsh-acc);
        box-shadow: 0 0 8px var(--jsh-acc); flex-shrink: 0;
      }
      .jsh-title {
        font-size: 11px; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase;
        color: #e6fffa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .jsh-ctrls { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
      .jsh-btn {
        height: 22px; min-width: 24px; padding: 0 7px;
        border: 1px solid rgba(var(--jsh-acc-rgb), 0.3);
        background: rgba(8, 24, 30, 0.85); color: #d8fff6;
        border-radius: 4px; font: 600 10.5px/1 "Martian Mono", monospace;
        cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
      }
      .jsh-btn:hover { border-color: var(--jsh-acc); background: rgba(var(--jsh-acc-rgb), 0.18); color: #fff; }
      .jsh-btn.active { border-color: var(--jsh-acc); color: var(--jsh-acc); background: rgba(var(--jsh-acc-rgb), 0.22); }
      .jsh-btn.close:hover { border-color: #ff5c6c; background: rgba(190, 28, 44, 0.85); color: #fff; }

      .jsh-body { position: relative; flex: 1; min-height: 0; overflow: hidden; background: #040e12; }
      .jsh-foot {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        height: 28px; padding: 0 10px;
        background: rgba(5, 15, 19, 0.95);
        border-top: 1px solid rgba(var(--jsh-acc-rgb), 0.22);
        font-size: 10px; color: #8ab8b0; flex-shrink: 0;
      }
      .jsh-chips { display: flex; align-items: center; gap: 5px; overflow-x: auto; scrollbar-width: none; }
      .jsh-chip {
        padding: 2px 7px; border-radius: 999px;
        border: 1px solid rgba(var(--jsh-acc-rgb), 0.28);
        background: rgba(var(--jsh-acc-rgb), 0.08);
        color: #c6fff2; font: 600 9.8px/1.2 "Martian Mono", monospace;
        cursor: pointer; white-space: nowrap;
      }
      .jsh-chip:hover { border-color: var(--jsh-acc); background: rgba(var(--jsh-acc-rgb), 0.2); }
      .jsh-resize {
        position: absolute; right: 0; bottom: 0; width: 14px; height: 14px;
        cursor: nwse-resize; z-index: 20;
        background: linear-gradient(135deg, transparent 50%, rgba(var(--jsh-acc-rgb), 0.55) 50%);
      }

      /* Map specific & CSS canvas override (neutralize global desktop.html canvas { position: fixed }) */
      .jsh-root canvas {
        position: absolute !important; left: 0 !important; top: 0 !important;
        width: 100% !important; height: 100% !important;
        transform-origin: center center !important;
      }
      .jsh-map-gl {
        position: absolute; inset: 0; overflow: hidden; z-index: 1;
      }
      .jsh-map-gl .maplibregl-canvas-container, .jsh-map-gl .maplibregl-canvas {
        position: absolute !important; left: 0 !important; top: 0 !important;
        width: 100% !important; height: 100% !important; cursor: grab;
      }
      .jsh-map-gl .maplibregl-ctrl-attrib { display: none !important; }
      .jsh-map-canvas { position: absolute !important; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
      .jsh-map-hud {
        position: absolute; inset: 8px; pointer-events: none; z-index: 3;
        border: 1px solid rgba(var(--jsh-acc-rgb), 0.18);
      }
      .jsh-map-badge {
        position: absolute; left: 14px; top: 12px; pointer-events: none; z-index: 4;
        padding: 5px 10px; border-radius: 4px;
        background: rgba(4, 14, 18, 0.84); border: 1px solid rgba(var(--jsh-acc-rgb), 0.38);
        color: #e6fffa; font-size: 11px; font-weight: 700; letter-spacing: 0.06em;
      }
      .jsh-map-sub { display: block; font-size: 9.5px; font-weight: 500; color: var(--jsh-acc); margin-top: 2px; }

      /* Schematic viewer specific */
      .jsh-schem-stage {
        position: absolute; inset: 0; overflow: hidden; cursor: grab;
        display: flex; align-items: center; justify-content: center;
      }
      .jsh-schem-stage:active { cursor: grabbing; }
      .jsh-schem-inner {
        position: relative; transform-origin: center center; will-change: transform;
      }
      .jsh-schem-inner svg { display: block; max-width: none; height: auto; }
      .jsh-schem-inner img { display: block; max-width: 100%; max-height: 100%; object-fit: contain; }
      .jsh-schem-ring {
        position: absolute; width: 76px; height: 76px; border-radius: 50%;
        border: 2px solid #ffcf5c;
        box-shadow: 0 0 18px rgba(255, 207, 92, 0.75), inset 0 0 12px rgba(255, 207, 92, 0.35);
        transform: translate(-50%, -50%); pointer-events: none;
        animation: jshPulse 1.3s ease-in-out infinite;
      }
      .jsh-schem-ring-label {
        position: absolute; left: 50%; bottom: calc(100% + 6px); transform: translateX(-50%);
        padding: 2px 8px; border-radius: 4px; background: rgba(20, 14, 4, 0.92);
        border: 1px solid #ffcf5c; color: #ffe59e; font-size: 10px; font-weight: 700; white-space: nowrap;
      }
      .jsh-schem-embed { width: 100%; height: 100%; border: none; background: #071318; }
      .jsh-schem-pre {
        margin: 0; padding: 14px; width: 100%; height: 100%; overflow: auto;
        box-sizing: border-box; color: #d8fff6; font: 400 11.5px/1.45 "Martian Mono", monospace;
        user-select: text; -webkit-user-select: text;
      }
      @keyframes jshPulse {
        0%, 100% { transform: translate(-50%, -50%) scale(1); opacity: 1; }
        50% { transform: translate(-50%, -50%) scale(1.14); opacity: 0.72; }
      }
    `;
    document.head.appendChild(st);
  }

  const root = document.createElement('div');
  root.className = 'jsh-root';

  const wakeEl = document.createElement('div');
  wakeEl.className = 'jsh-wake';
  wakeEl.innerHTML = `<div class="jsh-wake-ring"></div><div class="jsh-wake-title">JARVIS</div><div class="jsh-wake-sub">ONLINE · READY</div>`;
  root.appendChild(wakeEl);

  if (document.body) document.body.appendChild(root);
  else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(root));

  R.theme?.on?.((pal) => {
    if (pal) R.theme?.applyToRoot?.(root, pal);
  });

  const windows = new Map(); // id -> WindowEntry
  let wakeTimer = null;
  let zTop = 9150;
  let mapLibrePromise = null;

  const notifyLayout = () => {
    try { api.onLayoutChange?.(); } catch {}
    requestAnimationFrame(() => { try { api.onLayoutChange?.(); } catch {}; });
  };

  const playSfx = (name) => {
    try { window.Roamie?.sfx?.play?.(name); } catch {}
  };

  function triggerWakePulse(subtitle = 'ONLINE · READY FOR ORDERS') {
    const sub = wakeEl.querySelector('.jsh-wake-sub');
    if (sub) sub.textContent = subtitle;
    wakeEl.classList.add('on');
    playSfx('wake_jarvis');
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => wakeEl.classList.remove('on'), 2300);
  }

  const MAPLIBRE_SOURCES = [
    {
      css: 'https://unpkg.com/maplibre-gl@5.1.0/dist/maplibre-gl.css',
      js: 'https://unpkg.com/maplibre-gl@5.1.0/dist/maplibre-gl.js',
    },
    {
      css: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.1.0/dist/maplibre-gl.css',
      js: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.1.0/dist/maplibre-gl.js',
    },
  ];

  const INLINE_CARTO_STYLE = {
    version: 8,
    sources: {
      carto: {
        type: 'raster',
        tiles: [
          'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
          'https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
          'https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
        ],
        tileSize: 256,
      },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#041015' } },
      { id: 'carto-raster', type: 'raster', source: 'carto', paint: { 'raster-brightness-max': 0.92, 'raster-contrast': 0.15 } },
    ],
  };

  const MAPLIBRE_STYLE_CHAIN = [
    'https://tiles.openfreemap.org/styles/dark',
    'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
    INLINE_CARTO_STYLE,
  ];

  function loadMapLibre() {
    if (window.maplibregl) return Promise.resolve(window.maplibregl);
    if (mapLibrePromise) return mapLibrePromise;
    mapLibrePromise = new Promise((resolve) => {
      const trySource = (idx) => {
        if (window.maplibregl) { resolve(window.maplibregl); return; }
        if (idx >= MAPLIBRE_SOURCES.length) {
          mapLibrePromise = null;
          resolve(null);
          return;
        }
        const src = MAPLIBRE_SOURCES[idx];
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = src.css;
        document.head.appendChild(link);

        const script = document.createElement('script');
        script.src = src.js;
        script.async = true;
        script.onload = () => {
          if (window.maplibregl) resolve(window.maplibregl);
          else trySource(idx + 1);
        };
        script.onerror = () => trySource(idx + 1);
        document.head.appendChild(script);
      };
      trySource(0);
    });
    return mapLibrePromise;
  }

  function makeDraggableAndResizable(entry, defaultRect) {
    const { el, head, resizeHandle } = entry;
    let rect = { ...defaultRect };
    entry.getRect = () => rect;
    const applyRect = () => {
      if (entry.layout === 'backdrop') {
        el.style.left = '';
        el.style.top = '';
        el.style.width = '';
        el.style.height = '';
      } else {
        const maxW = Math.max(320, window.innerWidth - 24);
        const maxH = Math.max(220, window.innerHeight - 24);
        rect.w = clamp(rect.w, 320, maxW);
        rect.h = clamp(rect.h, 220, maxH);
        rect.x = clamp(rect.x, 8, Math.max(8, window.innerWidth - rect.w - 8));
        rect.y = clamp(rect.y, 8, Math.max(8, window.innerHeight - rect.h - 8));
        el.style.left = `${Math.round(rect.x)}px`;
        el.style.top = `${Math.round(rect.y)}px`;
        el.style.width = `${Math.round(rect.w)}px`;
        el.style.height = `${Math.round(rect.h)}px`;
      }
      entry.onResize?.();
      notifyLayout();
    };
    entry.applyRect = applyRect;

    el.addEventListener('pointerdown', () => {
      el.style.zIndex = String(++zTop);
    });

    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button') || entry.layout === 'backdrop') return;
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const origX = rect.x, origY = rect.y;
      const onMove = (ev) => {
        rect.x = origX + (ev.clientX - startX);
        rect.y = origY + (ev.clientY - startY);
        applyRect();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        notifyLayout();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    resizeHandle.addEventListener('pointerdown', (e) => {
      if (entry.layout !== 'floating') return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX, startY = e.clientY;
      const origW = rect.w, origH = rect.h;
      const onMove = (ev) => {
        rect.w = origW + (ev.clientX - startX);
        rect.h = origH + (ev.clientY - startY);
        applyRect();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        notifyLayout();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    applyRect();
  }

  function createWindowShell({ id, title, defaultRect, layout = 'floating', extraButtons = [] }) {
    const el = document.createElement('div');
    el.className = 'jsh-win';
    el.dataset.widgetId = id;
    el.style.zIndex = String(++zTop);

    const head = document.createElement('div');
    head.className = 'jsh-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'jsh-title-wrap';
    const led = document.createElement('span');
    led.className = 'jsh-led';
    const titleEl = document.createElement('span');
    titleEl.className = 'jsh-title';
    titleEl.textContent = title;
    titleWrap.append(led, titleEl);

    const ctrls = document.createElement('div');
    ctrls.className = 'jsh-ctrls';

    const passBtn = document.createElement('button');
    passBtn.className = 'jsh-btn';
    passBtn.type = 'button';
    passBtn.title = 'Toggle Click-Through Lock (pass clicks to desktop apps beneath)';
    passBtn.textContent = 'Ghost';

    const maxBtn = document.createElement('button');
    maxBtn.className = 'jsh-btn';
    maxBtn.type = 'button';
    maxBtn.title = 'Toggle Full-Screen Tactical Backdrop / Floating Window';
    maxBtn.textContent = 'Full';

    const minBtn = document.createElement('button');
    minBtn.className = 'jsh-btn';
    minBtn.type = 'button';
    minBtn.title = 'Minimize / Restore';
    minBtn.textContent = '–';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'jsh-btn close';
    closeBtn.type = 'button';
    closeBtn.title = 'Close HUD Window';
    closeBtn.textContent = '✕';

    for (const b of extraButtons) ctrls.appendChild(b);
    ctrls.append(passBtn, maxBtn, minBtn, closeBtn);
    head.append(titleWrap, ctrls);

    const body = document.createElement('div');
    body.className = 'jsh-body';

    const foot = document.createElement('div');
    foot.className = 'jsh-foot';

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'jsh-resize';

    el.append(head, body, foot, resizeHandle);
    root.appendChild(el);

    const entry = {
      id,
      el,
      head,
      titleEl,
      body,
      foot,
      resizeHandle,
      layout,
      passthrough: false,
      onResize: null,
      destroy: () => {
        entry.cleanup?.();
        el.remove();
        windows.delete(id);
        playSfx('hud_close');
        syncOrbDock();
        notifyLayout();
      },
      setLayout(nextLayout) {
        entry.layout = nextLayout || 'floating';
        el.classList.toggle('backdrop', entry.layout === 'backdrop');
        el.classList.toggle('minimized', entry.layout === 'minimized');
        maxBtn.classList.toggle('active', entry.layout === 'backdrop');
        maxBtn.textContent = entry.layout === 'backdrop' ? 'Float' : 'Full';
        entry.applyRect?.();
        syncOrbDock();
        notifyLayout();
      },
    };

    passBtn.addEventListener('click', () => {
      entry.passthrough = !entry.passthrough;
      el.classList.toggle('passthrough', entry.passthrough);
      passBtn.classList.toggle('active', entry.passthrough);
      notifyLayout();
    });
    maxBtn.addEventListener('click', () => {
      const next = entry.layout === 'backdrop' ? 'floating' : 'backdrop';
      entry.setLayout(next);
      api.send?.({ type: 'workspace_action', action: 'set_layout', widgetId: id, layout: next });
    });
    minBtn.addEventListener('click', () => {
      const next = entry.layout === 'minimized' ? 'floating' : 'minimized';
      entry.setLayout(next);
      api.send?.({ type: 'workspace_action', action: 'set_layout', widgetId: id, layout: next });
    });
    closeBtn.addEventListener('click', () => {
      entry.destroy();
      api.send?.({ type: 'workspace_action', action: 'close', widgetId: id });
    });

    makeDraggableAndResizable(entry, defaultRect);
    entry.setLayout(layout);
    windows.set(id, entry);
    playSfx('hud_open');
    syncOrbDock();
    return entry;
  }

  // ---------- Tactical Map Widget ----------

  function ensureMapWidget(layout = 'floating', initialTarget = null) {
    const ID = 'tactical-map';
    if (windows.has(ID)) return windows.get(ID);

    const initCity = initialTarget?.city || initialTarget?.name || 'London';
    const initCountry = initialTarget?.country !== undefined
      ? initialTarget.country
      : ((initialTarget?.city || initialTarget?.name) ? '' : 'United Kingdom');
    const initLat = typeof initialTarget?.lat === 'number' ? initialTarget.lat : 51.5074;
    const initLon = typeof initialTarget?.lon === 'number' ? initialTarget.lon : -0.1278;
    const initZoom = typeof initialTarget?.zoom === 'number' ? initialTarget.zoom : 11.4;
    const initMode = (initialTarget?.mode === '2d' || initialTarget?.mode === 'globe' || initialTarget?.mode === '3d')
      ? initialTarget.mode
      : '3d';
    const initPitch = typeof initialTarget?.pitch === 'number'
      ? clamp(initialTarget.pitch, 0, 75)
      : (initMode === '2d' ? 0 : (initMode === 'globe' ? 0 : 54));
    const initBearing = typeof initialTarget?.bearing === 'number'
      ? initialTarget.bearing
      : (initMode === '2d' ? 0 : (initMode === 'globe' ? 0 : -16));
    const initPins = Array.isArray(initialTarget?.pins) ? initialTarget.pins : [];

    const mode3dBtn = document.createElement('button');
    mode3dBtn.className = 'jsh-btn';
    mode3dBtn.type = 'button';
    mode3dBtn.title = 'Toggle 3D Perspective / 2D Flat Map';
    mode3dBtn.textContent = '3D';

    const globeBtn = document.createElement('button');
    globeBtn.className = 'jsh-btn';
    globeBtn.type = 'button';
    globeBtn.title = 'Toggle 3D Holographic Globe / Street View';
    globeBtn.textContent = 'Globe';

    const northBtn = document.createElement('button');
    northBtn.className = 'jsh-btn';
    northBtn.type = 'button';
    northBtn.title = 'Reset Bearing North Up';
    northBtn.textContent = 'N';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.className = 'jsh-btn';
    zoomInBtn.type = 'button';
    zoomInBtn.textContent = '+';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.className = 'jsh-btn';
    zoomOutBtn.type = 'button';
    zoomOutBtn.textContent = '−';

    const w = Math.round(clamp(window.innerWidth * 0.56, 520, 920));
    const h = Math.round(clamp(window.innerHeight * 0.60, 380, 660));
    const entry = createWindowShell({
      id: ID,
      title: `TACTICAL MAP · ${String(initCity).toUpperCase()}`,
      defaultRect: { x: 36, y: 58, w, h },
      layout,
      extraButtons: [mode3dBtn, globeBtn, northBtn, zoomOutBtn, zoomInBtn],
    });

    const glHost = document.createElement('div');
    glHost.className = 'jsh-map-gl';

    const canvas = document.createElement('canvas');
    canvas.className = 'jsh-map-canvas';

    const hudBox = document.createElement('div');
    hudBox.className = 'jsh-map-hud';

    const badge = document.createElement('div');
    badge.className = 'jsh-map-badge';
    const badgeCity = document.createElement('span');
    badgeCity.textContent = String(initCity).toUpperCase();
    const badgeSub = document.createElement('span');
    badgeSub.className = 'jsh-map-sub';
    badgeSub.textContent = '';
    badge.append(badgeCity, badgeSub);

    // Online/Offline status badge (always visible, top-right)
    const statusBadge = document.createElement('div');
    statusBadge.className = 'jsh-map-badge';
    statusBadge.style.left = 'auto';
    statusBadge.style.right = '14px';
    statusBadge.style.top = '12px';
    statusBadge.textContent = '3D VECTOR · INITIALIZING';
    entry.body.append(glHost, canvas, hudBox, badge, statusBadge);

    const quickCities = [
      ['London', 51.5074, -0.1278, 11.4],
      ['Paris', 48.8566, 2.3522, 11.8],
      ['Edinburgh', 55.9533, -3.1883, 12.0],
      ['Riyadh', 24.7136, 46.6753, 11.2],
      ['Cairo', 30.0444, 31.2357, 11.4],
      ['Dubai', 25.2048, 55.2708, 11.4],
    ];
    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'jsh-chips';
    for (const [name] of quickCities) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'jsh-chip';
      chip.textContent = name;
      chip.addEventListener('click', () => {
        api.send?.({ type: 'workspace_action', action: 'map_fly_to', location: name });
      });
      chipsWrap.appendChild(chip);
    }
    const telemetryEl = document.createElement('span');
    telemetryEl.textContent = '3D VECTOR · OFFLINE';
    entry.foot.append(chipsWrap, telemetryEl);

    const st = {
      city: initCity,
      country: initCountry,
      lat: initLat,
      lon: initLon,
      zoom: initZoom,
      mode: initMode,
      pitch: initPitch,
      bearing: initBearing,
      fromLat: initLat,
      fromLon: initLon,
      fromZoom: initZoom,
      targetLat: initLat,
      targetLon: initLon,
      targetZoom: initZoom,
      animStart: 0,
      animDur: 1100,
      pins: initPins,
      glMap: null,
      glReady: false,
      glTilesRendered: false,
      glLoadTimer: null,
      styleIndex: 0,
      lastGlProjection: null,
      glErrorCount: 0,
      // Tier 2: Canvas Raster Tile Layer state
      rasterCache: new Map(), // key: 'z/x/y' -> { img, loaded, failed, isFallback, timestamp }
      rasterLoading: new Set(),
      rasterDrawn: false,
      rasterSubdomains: ['a', 'b', 'c', 'd'],
      tileBufferCanvas: null,
      // Interaction state for canvas pan/zoom/tilt
      isDragging: false,
      dragStartLon: 0,
      dragStartLat: 0,
      dragStartX: 0,
      dragStartY: 0,
      raf: 0,
      resizeObserver: null,
    };
    entry.mapState = st;

    function formatCoords(lat, lon, zoom) {
      const ns = lat >= 0 ? 'N' : 'S';
      const ew = lon >= 0 ? 'E' : 'W';
      return `${Math.abs(lat).toFixed(4)}° ${ns}, ${Math.abs(lon).toFixed(4)}° ${ew} · Z ${zoom.toFixed(1)}`;
    }

    function updateModeButtons() {
      mode3dBtn.classList?.toggle('active', st.mode === '3d');
      globeBtn.classList?.toggle('active', st.mode === 'globe');
    }

    function updateLabels() {
      const cityName = String(st.city || 'World');
      const label = st.country ? `${cityName.toUpperCase()} · ${String(st.country).toUpperCase()}` : cityName.toUpperCase();
      entry.titleEl.textContent = `TACTICAL MAP · ${cityName.toUpperCase()}`;
      badgeCity.textContent = label;
      badgeSub.textContent = formatCoords(st.lat, st.lon, st.zoom);
    }

    function updateStatusBadge() {
      const isOnlineReady = st.glReady && st.glTilesRendered;
      const isRasterReady = st.rasterDrawn && !isOnlineReady;
      const isGlobeGl = st.mode === 'globe' || (st.mode === '3d' && st.zoom < 4.2);
      const isGlobeCanvas = st.mode === 'globe' || (st.mode === '3d' && st.zoom < 4.0);
      let label = '';
      if (isOnlineReady) {
        if (isGlobeGl) label = '3D GLOBE · LIVE';
        else if (st.mode === '3d') label = '3D STREET · LIVE';
        else label = '2D STREET · LIVE';
        statusBadge.style.borderColor = 'rgba(var(--jsh-acc-rgb), 0.6)';
        statusBadge.style.background = 'rgba(4, 14, 18, 0.9)';
      } else if (isGlobeCanvas) {
        label = '3D GLOBE · CANVAS';
        statusBadge.style.borderColor = 'rgba(var(--jsh-acc-rgb), 0.52)';
        statusBadge.style.background = 'rgba(4, 16, 22, 0.9)';
      } else if (isRasterReady) {
        label = st.mode === '3d' ? '3D RASTER · LIVE' : '2D RASTER · LIVE';
        statusBadge.style.borderColor = 'rgba(56, 189, 248, 0.6)';
        statusBadge.style.background = 'rgba(4, 18, 24, 0.9)';
      } else if (st.glReady && !st.glTilesRendered) {
        label = st.mode === '3d' ? '3D VECTOR · LOADING TILES…' : '2D VECTOR · LOADING TILES…';
        statusBadge.style.borderColor = 'rgba(255, 207, 92, 0.6)';
        statusBadge.style.background = 'rgba(20, 14, 4, 0.9)';
      } else {
        label = st.mode === '3d' ? '3D VECTOR · OFFLINE' : '2D VECTOR · OFFLINE';
        statusBadge.style.borderColor = 'rgba(var(--jsh-acc-rgb), 0.38)';
        statusBadge.style.background = 'rgba(4, 14, 18, 0.84)';
      }
      statusBadge.textContent = label;
      telemetryEl.textContent = label;
    }

    // ---- Tier 2: Canvas Raster Tile Layer ----
    function buildRasterUrls(z, x, y) {
      const urls = st.rasterSubdomains.map(
        (subdomain) => `https://${subdomain}.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}.png`,
      );
      urls.push(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`);
      return urls;
    }

    function loadRasterTile(z, x, y) {
      const key = `${z}/${x}/${y}`;
      if (st.rasterCache.has(key) || st.rasterLoading.has(key)) return;
      const urls = buildRasterUrls(z, x, y);
      const cacheEntry = { loaded: false, failed: false, img: null, isFallback: false, timestamp: Date.now() };
      st.rasterCache.set(key, cacheEntry);
      st.rasterLoading.add(key);

      const tryNext = (attempt) => {
        if (!st.rasterLoading.has(key)) return;
        if (attempt >= urls.length) {
          cacheEntry.failed = true;
          st.rasterLoading.delete(key);
          kickCanvas();
          return;
        }
        const url = urls[attempt];
        const isFallback = attempt >= st.rasterSubdomains.length;
        const img = new Image();
        img.onload = () => {
          cacheEntry.img = img;
          cacheEntry.loaded = true;
          cacheEntry.failed = false;
          cacheEntry.isFallback = isFallback;
          st.rasterLoading.delete(key);
          st.rasterDrawn = true;
          updateStatusBadge();
          kickCanvas();
        };
        img.onerror = () => {
          tryNext(attempt + 1);
        };
        img.src = url;
      };

      tryNext(0);
    }

    function pruneRasterCache(maxTiles = 96) {
      if (st.rasterCache.size <= maxTiles) return;
      const entries = [...st.rasterCache.entries()].filter(([k]) => !st.rasterLoading.has(k));
      entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
      const toRemove = entries.slice(0, st.rasterCache.size - maxTiles);
      for (const [key] of toRemove) st.rasterCache.delete(key);
    }

    function isCanvasGlobeMode() {
      return st.mode === 'globe' || (st.mode === '3d' && st.zoom < 4.0);
    }

    function isCanvasStreet3D() {
      return st.mode === '3d' && st.zoom >= 4.0;
    }

    function getGlobeRadius(cw, ch, zoom) {
      const baseR = Math.min(cw, ch) * 0.36;
      return clamp(baseR * Math.pow(1.28, clamp(zoom, 1, 5) - 2.3), 70, Math.min(cw, ch) * 0.46);
    }

    function getStreet3DMetrics(ch) {
      const pitchRad = (clamp(st.pitch, 0, 75) * Math.PI) / 180;
      const bearingRad = (st.bearing * Math.PI) / 180;
      const cosP = Math.cos(pitchRad);
      const sinP = Math.sin(pitchRad);
      const focal = Math.max(420, ch * 1.25);
      const horizonY = sinP > 0.001 ? ch / 2 - focal * (cosP / sinP) : -1000;
      return { pitchRad, bearingRad, cosP, sinP, focal, horizonY };
    }

    function projectStreetPoint(lon, lat, cw, ch) {
      const z = clamp(st.zoom, 1, 19);
      const worldSize = 256 * Math.pow(2, z);
      const [cxW, cyW] = lonLatToWorldPx(st.lon, st.lat, z);
      const [pxW, pyW] = lonLatToWorldPx(lon, lat, z);
      let dx = pxW - cxW;
      if (dx > worldSize / 2) dx -= worldSize;
      if (dx < -worldSize / 2) dx += worldSize;
      const dy = pyW - cyW;

      if (!isCanvasStreet3D()) {
        return { x: cw / 2 + dx, y: ch / 2 + dy, persp: 1, behind: false };
      }
      const { bearingRad, cosP, sinP, focal } = getStreet3DMetrics(ch);
      const cosB = Math.cos(-bearingRad);
      const sinB = Math.sin(-bearingRad);
      const rx = dx * cosB - dy * sinB;
      const ry = dx * sinB + dy * cosB;
      const denom = 1 - (ry * sinP) / focal;
      if (denom <= 0.12) {
        return { x: cw / 2 + rx * 8, y: ch * 2, persp: 8, behind: true };
      }
      const persp = 1 / denom;
      return {
        x: cw / 2 + rx * persp,
        y: ch / 2 + ry * cosP * persp,
        persp,
        behind: false,
      };
    }

    function drawTileSetFlat(targetCtx, targetW, targetH) {
      const tz = Math.max(1, Math.min(18, Math.floor(st.zoom)));
      const centerTile = lonLatToTileFloat(st.lon, st.lat, tz);
      const tileSize = 256;
      const scale = Math.pow(2, st.zoom - tz);
      const effTilePx = Math.max(16, tileSize * scale);
      const tilesX = Math.ceil(targetW / effTilePx) + 2;
      const tilesY = Math.ceil(targetH / effTilePx) + 2;
      const centerTx = Math.floor(centerTile.x);
      const centerTy = Math.floor(centerTile.y);
      const startTx = centerTx - Math.floor(tilesX / 2);
      const startTy = centerTy - Math.floor(tilesY / 2);
      const n = Math.pow(2, tz);

      let anyDrawn = false;
      for (let ty = startTy; ty < startTy + tilesY; ty++) {
        if (ty < 0 || ty >= n) continue;
        for (let tx = startTx; tx < startTx + tilesX; tx++) {
          const wrappedTx = ((tx % n) + n) % n;
          const key = `${tz}/${wrappedTx}/${ty}`;
          const tileEntry = st.rasterCache.get(key);
          if (tileEntry?.loaded && tileEntry.img) {
            const screenX = (tx - centerTile.x) * tileSize * scale + targetW / 2;
            const screenY = (ty - centerTile.y) * tileSize * scale + targetH / 2;
            const drawW = tileSize * scale;
            const drawH = tileSize * scale;
            const isFallback = tileEntry.isFallback === true;
            if (isFallback && 'filter' in targetCtx) {
              targetCtx.save();
              targetCtx.filter = 'invert(0.92) hue-rotate(165deg) brightness(0.85) contrast(1.15)';
              targetCtx.drawImage(tileEntry.img, screenX, screenY, drawW, drawH);
              targetCtx.restore();
            } else {
              targetCtx.drawImage(tileEntry.img, screenX, screenY, drawW, drawH);
            }
            anyDrawn = true;
          } else if (!tileEntry?.failed) {
            loadRasterTile(tz, wrappedTx, ty);
          }
        }
      }
      pruneRasterCache();
      return anyDrawn;
    }

    function drawRasterTiles(ctx, cw, ch) {
      if (!isCanvasStreet3D() || (st.pitch <= 0.5 && Math.abs(st.bearing) <= 0.5)) {
        return drawTileSetFlat(ctx, cw, ch);
      }
      const bufSize = Math.ceil(Math.max(cw, ch) * 2.0);
      if (!st.tileBufferCanvas) {
        st.tileBufferCanvas = document.createElement('canvas');
      }
      const buf = st.tileBufferCanvas;
      const bCtx = buf.getContext?.('2d');
      if (!bCtx) {
        return drawTileSetFlat(ctx, cw, ch);
      }
      if (buf.width !== bufSize || buf.height !== bufSize) {
        buf.width = bufSize;
        buf.height = bufSize;
      }
      const { bearingRad, cosP, sinP, focal, horizonY } = getStreet3DMetrics(ch);
      bCtx.save();
      bCtx.clearRect(0, 0, bufSize, bufSize);
      bCtx.translate(bufSize / 2, bufSize / 2);
      bCtx.rotate(-bearingRad);
      bCtx.translate(-bufSize / 2, -bufSize / 2);
      const anyDrawn = drawTileSetFlat(bCtx, bufSize, bufSize);
      bCtx.restore();

      if (!anyDrawn) return false;
      const startY = Math.max(0, Math.ceil(horizonY + 2));
      const stripH = 6;
      for (let sy = startY; sy < ch; sy += stripH) {
        const d0 = sy - ch / 2;
        const d1 = Math.min(ch, sy + stripH) - ch / 2;
        const denom0 = cosP + (d0 * sinP) / focal;
        const denom1 = cosP + (d1 * sinP) / focal;
        if (denom0 <= 0.04 || denom1 <= 0.04) continue;
        const ry0 = d0 / denom0;
        const ry1 = d1 / denom1;
        const srcY0 = bufSize / 2 + ry0;
        const srcY1 = bufSize / 2 + ry1;
        if (srcY1 <= 0 || srcY0 >= bufSize || srcY1 <= srcY0) continue;
        const clampedY0 = Math.max(0, srcY0);
        const clampedY1 = Math.min(bufSize, srcY1);
        const ryMid = (ry0 + ry1) * 0.5;
        const persp = 1 / Math.max(0.12, 1 - (ryMid * sinP) / focal);
        const dstW = bufSize * persp;
        const dstX = cw / 2 - dstW / 2;
        ctx.drawImage(buf, 0, clampedY0, bufSize, Math.max(0.5, clampedY1 - clampedY0), dstX, sy, dstW, stripH + 0.6);
      }
      return true;
    }

    function strokeGlobePolyline(ctx, pts, cx, cy, radius, closed = false) {
      if (pts.length < 2) return;
      let drawing = false;
      const total = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < total; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const aVis = a.nz >= 0;
        const bVis = b.nz >= 0;
        if (aVis && bVis) {
          if (!drawing) {
            ctx.beginPath();
            ctx.moveTo(cx + radius * a.nx, cy - radius * a.ny);
            drawing = true;
          }
          ctx.lineTo(cx + radius * b.nx, cy - radius * b.ny);
        } else if (aVis && !bVis) {
          const t = a.nz / (a.nz - b.nz || 1e-9);
          const lx = a.nx + (b.nx - a.nx) * t;
          const ly = a.ny + (b.ny - a.ny) * t;
          const len = Math.hypot(lx, ly) || 1;
          if (!drawing) {
            ctx.beginPath();
            ctx.moveTo(cx + radius * a.nx, cy - radius * a.ny);
          }
          ctx.lineTo(cx + radius * (lx / len), cy - radius * (ly / len));
          ctx.stroke();
          drawing = false;
        } else if (!aVis && bVis) {
          const t = a.nz / (a.nz - b.nz || 1e-9);
          const lx = a.nx + (b.nx - a.nx) * t;
          const ly = a.ny + (b.ny - a.ny) * t;
          const len = Math.hypot(lx, ly) || 1;
          ctx.beginPath();
          ctx.moveTo(cx + radius * (lx / len), cy - radius * (ly / len));
          ctx.lineTo(cx + radius * b.nx, cy - radius * b.ny);
          drawing = true;
        } else if (drawing) {
          ctx.stroke();
          drawing = false;
        }
      }
      if (drawing) ctx.stroke();
    }

    function drawGlobeCanvas(ctx, cw, ch) {
      const cx = cw / 2;
      const cy = ch / 2;
      const globeR = getGlobeRadius(cw, ch, st.zoom);

      ctx.fillStyle = '#030b0f';
      ctx.fillRect(0, 0, cw, ch);

      // Atmospheric cyan halo around sphere
      const halo = ctx.createRadialGradient(cx, cy, globeR * 0.88, cx, cy, globeR * 1.24);
      halo.addColorStop(0, 'rgba(120, 255, 226, 0.22)');
      halo.addColorStop(0.55, 'rgba(56, 189, 248, 0.10)');
      halo.addColorStop(1, 'rgba(3, 11, 15, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, globeR * 1.24, 0, Math.PI * 2);
      ctx.fill();

      // 3D radial sphere body shading
      const sphereGrad = ctx.createRadialGradient(
        cx - globeR * 0.28, cy - globeR * 0.28, globeR * 0.08,
        cx, cy, globeR,
      );
      sphereGrad.addColorStop(0, '#0d313d');
      sphereGrad.addColorStop(0.58, '#061a23');
      sphereGrad.addColorStop(1, '#020b10');
      ctx.fillStyle = sphereGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, globeR, 0, Math.PI * 2);
      ctx.fill();

      // Clip interior features to sphere disk
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, globeR, 0, Math.PI * 2);
      ctx.clip();

      // 3D wireframe lat/lon graticule (horizon-clipped)
      ctx.lineWidth = 1;
      for (let lat = -60; lat <= 60; lat += 30) {
        const pts = [];
        for (let lon = -180; lon <= 180; lon += 6) {
          pts.push(projectGlobeUnit(lon, lat, st.lon, st.lat));
        }
        ctx.strokeStyle = lat === 0 ? 'rgba(120, 255, 226, 0.28)' : 'rgba(120, 255, 226, 0.14)';
        strokeGlobePolyline(ctx, pts, cx, cy, globeR, false);
      }
      for (let lon = -180; lon < 180; lon += 30) {
        const pts = [];
        for (let lat = -84; lat <= 84; lat += 6) {
          pts.push(projectGlobeUnit(lon, lat, st.lon, st.lat));
        }
        ctx.strokeStyle = lon === 0 ? 'rgba(120, 255, 226, 0.28)' : 'rgba(120, 255, 226, 0.14)';
        strokeGlobePolyline(ctx, pts, cx, cy, globeR, false);
      }

      // Country vector outlines clipped cleanly at visible hemisphere limb
      if (R.world?.countries) {
        const q = R.world.q || 50;
        ctx.fillStyle = 'rgba(16, 68, 76, 0.48)';
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.62)';
        ctx.lineWidth = 1.15;
        for (const [, rings] of R.world.countries) {
          for (const ring of rings) {
            if (!ring || ring.length < 4) continue;
            let rx = ring[0], ry = ring[1];
            const pts = [projectGlobeUnit(rx / q, ry / q, st.lon, st.lat)];
            let anyVisible = pts[0].nz >= 0;
            for (let i = 2; i < ring.length; i += 2) {
              rx += ring[i];
              ry += ring[i + 1];
              const pt = projectGlobeUnit(rx / q, ry / q, st.lon, st.lat);
              if (pt.nz >= 0) anyVisible = true;
              pts.push(pt);
            }
            if (!anyVisible) continue;

            // Fill with hidden vertices clamped to the sphere limb
            ctx.beginPath();
            for (let i = 0; i < pts.length; i++) {
              const p = pts[i];
              let fx, fy;
              if (p.nz >= 0) {
                fx = cx + globeR * p.nx;
                fy = cy - globeR * p.ny;
              } else {
                const len = Math.hypot(p.nx, p.ny) || 1;
                fx = cx + globeR * (p.nx / len);
                fy = cy - globeR * (p.ny / len);
              }
              if (i === 0) ctx.moveTo(fx, fy);
              else ctx.lineTo(fx, fy);
            }
            ctx.closePath();
            ctx.fill();

            // Stroke strictly visible hemisphere coastlines with limb splitting
            strokeGlobePolyline(ctx, pts, cx, cy, globeR, true);
          }
        }
      }
      ctx.restore();

      // Sphere outer limb rim highlight
      ctx.strokeStyle = 'rgba(120, 255, 226, 0.58)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, globeR, 0, Math.PI * 2);
      ctx.stroke();

      // Elevated great-circle arc during flyTo animation
      if (st.animStart > 0 && (Math.abs(st.targetLat - st.fromLat) > 0.5 || Math.abs(st.targetLon - st.fromLon) > 0.5)) {
        const toVec = (lon, lat) => {
          const la = (lat * Math.PI) / 180;
          const lo = (lon * Math.PI) / 180;
          return [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
        };
        const a = toVec(st.fromLon, st.fromLat);
        const b = toVec(st.targetLon, st.targetLat);
        const dot = clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1);
        const omega = Math.acos(dot);
        const sinO = Math.sin(omega);
        const arcPts = [];
        for (let i = 0; i <= 28; i++) {
          const t = i / 28;
          let vx, vy, vz;
          if (sinO < 1e-4) {
            vx = lerp(a[0], b[0], t); vy = lerp(a[1], b[1], t); vz = lerp(a[2], b[2], t);
          } else {
            const w0 = Math.sin((1 - t) * omega) / sinO;
            const w1 = Math.sin(t * omega) / sinO;
            vx = a[0] * w0 + b[0] * w1; vy = a[1] * w0 + b[1] * w1; vz = a[2] * w0 + b[2] * w1;
          }
          const len = Math.hypot(vx, vy, vz) || 1;
          const latDeg = (Math.asin(clamp(vz / len, -1, 1)) * 180) / Math.PI;
          const lonDeg = (Math.atan2(vy / len, vx / len) * 180) / Math.PI;
          const elev = 1 + 0.14 * Math.sin(t * Math.PI);
          const u = projectGlobeUnit(lonDeg, latDeg, st.lon, st.lat);
          arcPts.push({ nx: u.nx * elev, ny: u.ny * elev, nz: u.nz });
        }
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 207, 92, 0.86)';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        strokeGlobePolyline(ctx, arcPts, cx, cy, globeR, false);
        ctx.restore();
      }

      // 3D pin beacons on globe surface
      if (Array.isArray(st.pins)) {
        for (const p of st.pins) {
          const proj = projectGlobe3D(p.lon, p.lat, st.lon, st.lat, globeR, cx, cy);
          if (!proj.visible) continue;
          const color = p.color || '#78ffe2';
          const nx = (proj.x - cx) / globeR;
          const ny = (proj.y - cy) / globeR;
          const headX = proj.x + nx * 16;
          const headY = proj.y + ny * 16 - 14;

          ctx.strokeStyle = color;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.ellipse(proj.x, proj.y, 5.5, Math.max(2, 5.5 * Math.max(0.3, proj.z)), 0, 0, Math.PI * 2);
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(proj.x, proj.y);
          ctx.lineTo(headX, headY);
          ctx.stroke();

          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(headX, headY, 4.5, 0, Math.PI * 2);
          ctx.fill();

          ctx.font = '600 10.5px "Martian Mono", monospace';
          ctx.fillStyle = '#e6fffa';
          ctx.fillText(String(p.label || ''), headX + 8, headY + 4);
        }
      }
    }

    function drawTacticalCanvas(ts) {
      st.raf = 0;
      const rect = entry.body.getBoundingClientRect();
      const cw = Math.max(1, Math.round(rect.width));
      const ch = Math.max(1, Math.round(rect.height));
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== cw * dpr || canvas.height !== ch * dpr) {
        canvas.width = cw * dpr;
        canvas.height = ch * dpr;
      }
      const ctx = canvas.getContext?.('2d');
      if (!ctx) return;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cw, ch);

      // Interpolate flight animation when active
      if (st.animStart > 0) {
        const u = clamp((ts - st.animStart) / st.animDur, 0, 1);
        const e = easeInOutCubic(u);
        st.lat = lerp(st.fromLat, st.targetLat, e);
        st.lon = lerp(st.fromLon, st.targetLon, e);
        const distDeg = Math.hypot(st.targetLat - st.fromLat, st.targetLon - st.fromLon);
        const dip = (st.mode !== 'globe' && distDeg > 2) ? Math.sin(u * Math.PI) * Math.min(3.4, distDeg * 0.22) : 0;
        st.zoom = Math.max(1.5, lerp(st.fromZoom, st.targetZoom, e) - dip);
        updateLabels();
        updateStatusBadge();
        if (u >= 1) st.animStart = 0;
      }

      const isOnlineReady = st.glReady && st.glTilesRendered;
      const globeMode = isCanvasGlobeMode();
      let rasterDrawnThisFrame = false;

      if (!isOnlineReady) {
        if (globeMode) {
          drawGlobeCanvas(ctx, cw, ch);
        } else {
          ctx.fillStyle = '#041015';
          ctx.fillRect(0, 0, cw, ch);

          // Atmospheric horizon glow in 3D Street Perspective mode
          if (isCanvasStreet3D()) {
            const { horizonY } = getStreet3DMetrics(ch);
            const glowTop = Math.max(0, horizonY - 24);
            const glowBot = Math.min(ch, Math.max(48, horizonY + 64));
            const hGrad = ctx.createLinearGradient(0, glowTop, 0, glowBot);
            hGrad.addColorStop(0, 'rgba(56, 189, 248, 0.18)');
            hGrad.addColorStop(1, 'rgba(4, 16, 21, 0)');
            ctx.fillStyle = hGrad;
            ctx.fillRect(0, glowTop, cw, glowBot - glowTop);
            if (horizonY > 2 && horizonY < ch * 0.6) {
              ctx.strokeStyle = 'rgba(120, 255, 226, 0.34)';
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(0, horizonY);
              ctx.lineTo(cw, horizonY);
              ctx.stroke();
            }
          }

          // Tactical graticule grid aligned with Web Mercator / 3D perspective
          ctx.strokeStyle = 'rgba(120, 255, 226, 0.16)';
          ctx.lineWidth = 1;
          const stepDeg = st.zoom > 9 ? 0.5 : st.zoom > 6 ? 2 : 10;
          const spanLon = clamp(180 / Math.pow(2, st.zoom - 2), 1.5, 90);
          const spanLat = clamp(120 / Math.pow(2, st.zoom - 2), 1.0, 60);
          const startLon = Math.floor((st.lon - spanLon) / stepDeg) * stepDeg;
          const endLon = Math.ceil((st.lon + spanLon) / stepDeg) * stepDeg;
          const startLat = Math.max(-84, Math.floor((st.lat - spanLat) / stepDeg) * stepDeg);
          const endLat = Math.min(84, Math.ceil((st.lat + spanLat) / stepDeg) * stepDeg);

          for (let gLon = startLon; gLon <= endLon; gLon += stepDeg) {
            ctx.beginPath();
            let started = false;
            const latStep = Math.max(0.2, (endLat - startLat) / 8);
            for (let gLat = startLat; gLat <= endLat + 1e-6; gLat += latStep) {
              const p = projectStreetPoint(gLon, clamp(gLat, -84, 84), cw, ch);
              if (p.behind) { started = false; continue; }
              if (!started) { ctx.moveTo(p.x, p.y); started = true; }
              else ctx.lineTo(p.x, p.y);
            }
            ctx.stroke();
          }
          for (let gLat = startLat; gLat <= endLat; gLat += stepDeg) {
            ctx.beginPath();
            let started = false;
            const lonStep = Math.max(0.2, (endLon - startLon) / 8);
            for (let gLon = startLon; gLon <= endLon + 1e-6; gLon += lonStep) {
              const p = projectStreetPoint(gLon, gLat, cw, ch);
              if (p.behind) { started = false; continue; }
              if (!started) { ctx.moveTo(p.x, p.y); started = true; }
              else ctx.lineTo(p.x, p.y);
            }
            ctx.stroke();
          }

          // Country vector outlines from R.world (Natural Earth)
          if (R.world?.countries) {
            const q = R.world.q || 50;
            ctx.fillStyle = 'rgba(16, 62, 70, 0.44)';
            ctx.strokeStyle = 'rgba(120, 255, 226, 0.52)';
            ctx.lineWidth = 1.25;
            for (const [, rings] of R.world.countries) {
              for (const ring of rings) {
                if (!ring || ring.length < 4) continue;
                let rx = ring[0], ry = ring[1];
                let prev = projectStreetPoint(rx / q, ry / q, cw, ch);
                ctx.beginPath();
                let started = !prev.behind;
                if (started) ctx.moveTo(prev.x, prev.y);
                for (let i = 2; i < ring.length; i += 2) {
                  rx += ring[i];
                  ry += ring[i + 1];
                  const cur = projectStreetPoint(rx / q, ry / q, cw, ch);
                  if (cur.behind) {
                    started = false;
                    prev = cur;
                    continue;
                  }
                  if (!started || Math.abs(cur.x - prev.x) > cw * 1.6) {
                    ctx.moveTo(cur.x, cur.y);
                    started = true;
                  } else {
                    ctx.lineTo(cur.x, cur.y);
                  }
                  prev = cur;
                }
                ctx.closePath();
                ctx.fill();
                ctx.stroke();
              }
            }
          }

          // Simulated tactical urban arterial rings when zoomed into a city
          if (st.zoom >= 8.5) {
            const centerPt = projectStreetPoint(st.targetLon, st.targetLat, cw, ch);
            if (!centerPt.behind) {
              const urbanScale = Math.pow(2, st.zoom - 10) * 42 * centerPt.persp;
              const cosP = isCanvasStreet3D() ? getStreet3DMetrics(ch).cosP : 1;
              ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
              ctx.lineWidth = 1;
              for (const rMul of [0.45, 0.9, 1.45, 2.1]) {
                ctx.beginPath();
                ctx.ellipse(centerPt.x, centerPt.y, urbanScale * rMul, urbanScale * rMul * cosP, 0, 0, Math.PI * 2);
                ctx.stroke();
              }
              for (let a = 0; a < 12; a++) {
                const ang = (a / 12) * Math.PI * 2 + 0.22;
                ctx.beginPath();
                ctx.moveTo(centerPt.x + Math.cos(ang) * 12, centerPt.y + Math.sin(ang) * 12 * cosP);
                ctx.lineTo(centerPt.x + Math.cos(ang) * urbanScale * 2.3, centerPt.y + Math.sin(ang) * urbanScale * 2.3 * cosP);
                ctx.stroke();
              }
            }
          }

          // Tier 2: Draw raster tiles over Tier 3 vector base
          rasterDrawnThisFrame = drawRasterTiles(ctx, cw, ch);

          // Render tactical pins (3D vertical stems in 3D mode, flat dots in 2D)
          if (Array.isArray(st.pins)) {
            const street3d = isCanvasStreet3D();
            const cosP = street3d ? getStreet3DMetrics(ch).cosP : 1;
            for (const p of st.pins) {
              const pt = projectStreetPoint(p.lon, p.lat, cw, ch);
              if (pt.behind || pt.x < -30 || pt.y < -30 || pt.x > cw + 30 || pt.y > ch + 40) continue;
              const color = p.color || '#78ffe2';
              if (street3d) {
                const stemH = clamp(24 * pt.persp, 16, 42);
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.4;
                ctx.beginPath();
                ctx.ellipse(pt.x, pt.y, 6, Math.max(2.2, 6 * cosP), 0, 0, Math.PI * 2);
                ctx.stroke();
                ctx.beginPath();
                ctx.moveTo(pt.x, pt.y);
                ctx.lineTo(pt.x, pt.y - stemH);
                ctx.stroke();
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(pt.x, pt.y - stemH, 4.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.font = '600 10.5px "Martian Mono", monospace';
                ctx.fillStyle = '#e6fffa';
                ctx.fillText(String(p.label || ''), pt.x + 8, pt.y - stemH + 4);
              } else {
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
                ctx.fill();
                ctx.font = '600 10.5px "Martian Mono", monospace';
                ctx.fillText(String(p.label || ''), pt.x + 9, pt.y + 4);
              }
            }
          }
        }

        // Compass indicator (top-left, below city badge)
        ctx.save();
        ctx.translate(32, 82);
        ctx.rotate(-((st.mode === '2d' ? 0 : st.bearing) * Math.PI) / 180);
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.45)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, -14);
        ctx.lineTo(0, 14);
        ctx.moveTo(-14, 0);
        ctx.lineTo(14, 0);
        ctx.stroke();
        ctx.fillStyle = 'rgba(120, 255, 226, 0.82)';
        ctx.beginPath();
        ctx.moveTo(0, -18);
        ctx.lineTo(-4, -9);
        ctx.lineTo(4, -9);
        ctx.closePath();
        ctx.fill();
        ctx.font = '500 8px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.65)';
        ctx.textAlign = 'center';
        ctx.fillText('N', 0, -21);
        ctx.restore();

        // Scale bar (bottom-left) via computeScaleMeters
        const scaleMeters = computeScaleMeters(st.lat, st.zoom, 60);
        const scaleLabel = scaleMeters >= 1000
          ? `${(scaleMeters / 1000).toFixed(scaleMeters >= 10000 ? 0 : 1)} km`
          : `${Math.max(1, Math.round(scaleMeters))} m`;
        ctx.font = '500 8px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.55)';
        ctx.textAlign = 'left';
        ctx.fillText(scaleLabel, 10, ch - 24);
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.55)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(10, ch - 18);
        ctx.lineTo(70, ch - 18);
        ctx.stroke();

        // Bottom telemetry strip
        ctx.font = '500 9px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.42)';
        ctx.textAlign = 'left';
        ctx.fillText(
          `${Math.abs(st.lat).toFixed(2)}° ${st.lat >= 0 ? 'N' : 'S'}  ${Math.abs(st.lon).toFixed(2)}° ${st.lon >= 0 ? 'E' : 'W'}`,
          10,
          ch - 7,
        );
        ctx.textAlign = 'right';
        const modeTag = globeMode ? 'GLOBE' : (st.mode === '3d' ? `3D ${Math.round(st.pitch)}°` : '2D');
        ctx.fillText(`${modeTag} · Z${st.zoom.toFixed(1)}`, cw - 10, ch - 7);
        ctx.textAlign = 'left';
      }

      if (st.rasterDrawn !== rasterDrawnThisFrame) {
        st.rasterDrawn = rasterDrawnThisFrame;
        updateStatusBadge();
      } else {
        st.rasterDrawn = rasterDrawnThisFrame;
      }

      // Always draw tactical HUD reticle cleanly on top
      const cx = cw / 2, cy = ch / 2;
      ctx.strokeStyle = 'rgba(120, 255, 226, 0.45)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, 22, 0, Math.PI * 2);
      ctx.stroke();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        ctx.beginPath();
        ctx.moveTo(cx + dx * 27, cy + dy * 27);
        ctx.lineTo(cx + dx * 38, cy + dy * 38);
        ctx.stroke();
      }

      ctx.restore();
      // Only continue rAF loop while animating or dragging (0% idle CPU)
      if (st.animStart > 0 || st.isDragging) {
        st.raf = requestAnimationFrame(drawTacticalCanvas);
      }
    }

    function kickCanvas() {
      if (!st.raf) st.raf = requestAnimationFrame(drawTacticalCanvas);
    }

    // ResizeObserver to handle deferred redraw when body starts at 0x0
    function setupResizeObserver() {
      if (typeof ResizeObserver !== 'function') return;
      if (st.resizeObserver) st.resizeObserver.disconnect();
      st.resizeObserver = new ResizeObserver(() => {
        const rect = entry.body.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          kickCanvas();
        }
      });
      st.resizeObserver.observe(entry.body);
    }

    // Interactive Canvas Pan, Tilt/Bearing & Cursor-Centered Zoom (when MapLibre GL is not active)
    function setupCanvasInteraction() {
      const isWebGLActive = () => st.glReady && st.glTilesRendered;
      let onPointerMove = null;
      let onPointerUp = null;

      entry.body.addEventListener('contextmenu', (e) => {
        if (!isWebGLActive()) e.preventDefault();
      });

      entry.body.addEventListener('pointerdown', (e) => {
        if (isWebGLActive()) return;
        if (e.target.closest('button, .jsh-chip, .jsh-map-badge, .jsh-head, .jsh-foot')) return;
        if (e.button !== 0 && e.button !== 2) return;
        e.preventDefault();
        const isTiltDrag = e.button === 2 || (e.button === 0 && e.shiftKey);
        st.isDragging = true;
        st.animStart = 0;
        st.dragStartX = e.clientX;
        st.dragStartY = e.clientY;
        st.dragStartLon = st.lon;
        st.dragStartLat = st.lat;
        const startPitch = st.pitch;
        const startBearing = st.bearing;
        const startWorld = lonLatToWorldPx(st.lon, st.lat, st.zoom);
        entry.body.style.cursor = 'grabbing';

        onPointerMove = (ev) => {
          if (!st.isDragging || isWebGLActive()) return;
          ev.preventDefault();
          const dx = ev.clientX - st.dragStartX;
          const dy = ev.clientY - st.dragStartY;
          if (isTiltDrag) {
            st.bearing = startBearing + dx * 0.35;
            st.pitch = clamp(startPitch - dy * 0.25, 0, 75);
            if (st.mode === '2d' && st.pitch > 1) {
              st.mode = '3d';
              updateModeButtons();
              updateStatusBadge();
            }
          } else if (isCanvasGlobeMode()) {
            const rect = entry.body.getBoundingClientRect();
            const globeR = getGlobeRadius(rect.width, rect.height, st.zoom);
            const degPerPx = 180 / (Math.PI * Math.max(40, globeR));
            const cosLat = Math.max(0.25, Math.cos((st.dragStartLat * Math.PI) / 180));
            let newLon = st.dragStartLon - (dx * degPerPx) / cosLat;
            while (newLon > 180) newLon -= 360;
            while (newLon < -180) newLon += 360;
            st.lon = newLon;
            st.lat = clamp(st.dragStartLat + dy * degPerPx, -85, 85);
          } else {
            const street3d = isCanvasStreet3D();
            const cosP = street3d ? Math.max(0.25, Math.cos((clamp(st.pitch, 0, 75) * Math.PI) / 180)) : 1;
            const bearingRad = street3d ? (st.bearing * Math.PI) / 180 : 0;
            const cosB = Math.cos(bearingRad);
            const sinB = Math.sin(bearingRad);
            const sdx = dx;
            const sdy = dy / cosP;
            const wdx = sdx * cosB - sdy * sinB;
            const wdy = sdx * sinB + sdy * cosB;
            const [newLon, newLat] = worldPxToLonLat(startWorld[0] - wdx, startWorld[1] - wdy, st.zoom);
            st.lon = newLon;
            st.lat = newLat;
          }
          st.targetLon = st.lon;
          st.targetLat = st.lat;
          st.targetZoom = st.zoom;
          updateLabels();
          kickCanvas();
        };
        onPointerUp = () => {
          if (st.isDragging) {
            st.isDragging = false;
            entry.body.style.cursor = '';
            kickCanvas();
          }
          window.removeEventListener('pointermove', onPointerMove);
          window.removeEventListener('pointerup', onPointerUp);
          onPointerMove = null;
          onPointerUp = null;
        };
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
      });

      entry.body.addEventListener('wheel', (e) => {
        if (isWebGLActive()) return;
        e.preventDefault();
        const oldZoom = st.zoom;
        const zoomStep = e.deltaY < 0 ? 0.6 : -0.6;
        const newZoom = clamp(oldZoom + zoomStep, 1.5, 18.5);
        if (newZoom === oldZoom) return;

        if (!isCanvasGlobeMode()) {
          const rect = entry.body.getBoundingClientRect();
          const mx = e.clientX - rect.left - rect.width / 2;
          const my = e.clientY - rect.top - rect.height / 2;
          const street3d = isCanvasStreet3D();
          const cosP = street3d ? Math.max(0.25, Math.cos((clamp(st.pitch, 0, 75) * Math.PI) / 180)) : 1;
          const bearingRad = street3d ? (st.bearing * Math.PI) / 180 : 0;
          const cosB = Math.cos(bearingRad);
          const sinB = Math.sin(bearingRad);
          const sy = my / cosP;
          const wxOff = mx * cosB - sy * sinB;
          const wyOff = mx * sinB + sy * cosB;

          const [oldCxW, oldCyW] = lonLatToWorldPx(st.lon, st.lat, oldZoom);
          const [cursorLon, cursorLat] = worldPxToLonLat(oldCxW + wxOff, oldCyW + wyOff, oldZoom);
          const [newCwx, newCwy] = lonLatToWorldPx(cursorLon, cursorLat, newZoom);
          const [nextLon, nextLat] = worldPxToLonLat(newCwx - wxOff, newCwy - wyOff, newZoom);
          st.lon = nextLon;
          st.lat = nextLat;
        }
        st.zoom = newZoom;
        st.targetLon = st.lon;
        st.targetLat = st.lat;
        st.targetZoom = st.zoom;
        updateLabels();
        updateStatusBadge();
        kickCanvas();
      }, { passive: false });

      st.cleanupCanvasInteraction = () => {
        if (onPointerMove) window.removeEventListener('pointermove', onPointerMove);
        if (onPointerUp) window.removeEventListener('pointerup', onPointerUp);
      };
    }

    function desiredGlProjection() {
      return (st.mode === 'globe' || (st.mode === '3d' && st.zoom < 4.2)) ? 'globe' : 'mercator';
    }

    function syncGlProjection(force = false) {
      if (!st.glMap || typeof st.glMap.setProjection !== 'function') return;
      const nextProj = desiredGlProjection();
      if (!force && st.lastGlProjection === nextProj) return;
      try {
        st.glMap.setProjection({ type: nextProj });
        st.lastGlProjection = nextProj;
      } catch {}
    }

    function ensureGl3DBuildings(map) {
      try {
        if (map.getLayer?.('jarvis-3d-buildings')) return;
        const layers = map.getStyle?.()?.layers;
        if (!Array.isArray(layers)) return;
        const bLayer = layers.find((l) => l && l['source-layer'] === 'building' && l.source);
        if (!bLayer) return;
        const labelLayerId = layers.find((l) => l.type === 'symbol' && l.layout && l.layout['text-field'])?.id;
        const layerDef = {
          id: 'jarvis-3d-buildings',
          source: bLayer.source,
          'source-layer': 'building',
          type: 'fill-extrusion',
          minzoom: 13,
          paint: {
            'fill-extrusion-color': '#0f2d38',
            'fill-extrusion-height': ['coalesce', ['get', 'render_height'], ['get', 'height'], 14],
            'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0],
            'fill-extrusion-opacity': 0.78,
          },
        };
        if (labelLayerId) map.addLayer(layerDef, labelLayerId);
        else map.addLayer(layerDef);
      } catch {}
    }

    // Boot online street-level MapLibre GL v5 asynchronously with 3-style cascade + timeout fallback
    function bootMapLibre() {
      function teardownGlToCanvas() {
        if (st.glTilesRendered) return;
        if (st.glMap) {
          try { st.glMap.remove(); } catch {}
          st.glMap = null;
          st.glMarkers = [];
        }
        st.glReady = false;
        st.glTilesRendered = false;
        if (st.glLoadTimer) { clearTimeout(st.glLoadTimer); st.glLoadTimer = null; }
        updateStatusBadge();
        kickCanvas();
      }

      function advanceStyleFallback(reason) {
        if (st.glTilesRendered || !st.glMap || !windows.has(ID)) return;
        if (st.styleIndex < MAPLIBRE_STYLE_CHAIN.length - 1) {
          st.styleIndex += 1;
          st.glErrorCount = 0;
          st.glReady = false;
          st.lastGlProjection = null;
          console.debug(`[TacticalMap] Advancing MapLibre style fallback (#${st.styleIndex}) due to ${reason}`);
          try {
            st.glMap.setStyle(MAPLIBRE_STYLE_CHAIN[st.styleIndex]);
            startTileTimeout();
            updateStatusBadge();
          } catch {
            advanceStyleFallback('setStyle threw');
          }
        } else {
          console.debug(`[TacticalMap] All MapLibre styles failed (${reason}), staying in Canvas mode`);
          teardownGlToCanvas();
        }
      }

      function startTileTimeout() {
        if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
        st.glLoadTimer = setTimeout(() => {
          if (!st.glTilesRendered) {
            advanceStyleFallback('timeout');
          }
        }, 12000);
      }

      startTileTimeout();

      loadMapLibre().then((maplibregl) => {
        if (!maplibregl || !windows.has(ID)) return;
        try {
          st.styleIndex = 0;
          st.glErrorCount = 0;
          const map = new maplibregl.Map({
            container: glHost,
            style: MAPLIBRE_STYLE_CHAIN[0],
            center: [st.targetLon, st.targetLat],
            zoom: st.targetZoom,
            pitch: st.mode === '2d' ? 0 : st.pitch,
            bearing: st.mode === '2d' ? 0 : st.bearing,
            maxPitch: 75,
            attributionControl: false,
            failIfMajorPerformanceCaveat: false,
          });
          st.glMap = map;
          st.glMarkers = [];

          const markTilesRendered = () => {
            if (st.glTilesRendered) return;
            st.glReady = true;
            st.glTilesRendered = true;
            st.animStart = 0;
            if (st.glLoadTimer) { clearTimeout(st.glLoadTimer); st.glLoadTimer = null; }
            updateStatusBadge();
            kickCanvas();
          };

          const onStyleReady = () => {
            st.glReady = true;
            syncGlProjection(true);
            ensureGl3DBuildings(map);
            try {
              map.jumpTo({
                center: [st.targetLon, st.targetLat],
                zoom: st.targetZoom,
                pitch: st.mode === '2d' ? 0 : st.pitch,
                bearing: st.mode === '2d' ? 0 : st.bearing,
              });
            } catch {}
            syncGlPins();
            updateStatusBadge();
            kickCanvas();
          };

          map.on('style.load', onStyleReady);
          map.on('load', () => {
            onStyleReady();
            startTileTimeout();
          });

          map.on('idle', markTilesRendered);
          map.on('sourcedata', (e) => {
            if (e?.isSourceLoaded) markTilesRendered();
          });
          map.on('render', () => {
            if (!st.glTilesRendered && (map.loaded?.() || map.areTilesLoaded?.())) {
              markTilesRendered();
            }
          });

          map.on('move', () => {
            const c = map.getCenter();
            st.lat = c.lat;
            st.lon = c.lng;
            st.zoom = map.getZoom();
            st.pitch = map.getPitch();
            st.bearing = map.getBearing();
            st.targetLat = st.lat;
            st.targetLon = st.lon;
            st.targetZoom = st.zoom;
            syncGlProjection(false);
            updateLabels();
            updateStatusBadge();
          });

          map.on('error', (e) => {
            console.debug('[TacticalMap] MapLibre error:', e?.error?.message || e);
            if (!st.glTilesRendered) {
              st.glErrorCount += 1;
              if (!st.glReady || st.glErrorCount >= 3) {
                advanceStyleFallback('error');
              }
            }
          });

          map.on('style.error', (e) => {
            console.debug('[TacticalMap] Style load error:', e?.error?.message || e);
            if (!st.glTilesRendered) {
              advanceStyleFallback('style.error');
            }
          });
        } catch (e) {
          console.debug('[TacticalMap] MapLibre init failed:', e?.message || e);
          teardownGlToCanvas();
        }
      });
    }

    function syncGlPins() {
      if (!st.glMap || !window.maplibregl) return;
      for (const mk of st.glMarkers || []) mk.remove();
      st.glMarkers = [];
      for (const p of st.pins || []) {
        const el = document.createElement('div');
        el.style.cssText = `padding:2px 6px;border-radius:4px;background:rgba(4,16,20,0.9);border:1.5px solid ${p.color || '#78ffe2'};color:#e6fffa;font:700 10px monospace;box-shadow:0 0 10px ${p.color || '#78ffe2'};`;
        el.textContent = p.label || 'PIN';
        const mk = new window.maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(st.glMap);
        st.glMarkers.push(mk);
      }
    }

    entry.flyTo = ({ city, country, lat, lon, zoom, pins, mode, pitch, bearing } = {}) => {
      if (city) st.city = city;
      if (country !== undefined) st.country = country;
      if (Array.isArray(pins)) { st.pins = pins; syncGlPins(); }
      if (mode === '3d' || mode === '2d' || mode === 'globe') {
        st.mode = mode;
        if (mode === '2d') {
          if (typeof pitch !== 'number') st.pitch = 0;
          if (typeof bearing !== 'number') st.bearing = 0;
        } else if (mode === '3d') {
          if (typeof pitch !== 'number' && st.pitch === 0) st.pitch = 54;
          if (typeof bearing !== 'number' && st.bearing === 0) st.bearing = -16;
        }
      }
      if (typeof pitch === 'number' && Number.isFinite(pitch)) {
        st.pitch = clamp(pitch, 0, 75);
      }
      if (typeof bearing === 'number' && Number.isFinite(bearing)) {
        st.bearing = bearing;
      }

      const hasLatLon = typeof lat === 'number' && typeof lon === 'number';
      const hasZoom = typeof zoom === 'number';
      if (hasLatLon) {
        st.fromLat = st.lat;
        st.fromLon = st.lon;
        st.fromZoom = st.zoom;
        st.targetLat = lat;
        st.targetLon = lon;
        st.targetZoom = zoom ?? st.zoom ?? 11.5;
      } else if (hasZoom) {
        st.fromLat = st.lat;
        st.fromLon = st.lon;
        st.fromZoom = st.zoom;
        st.targetLat = st.lat;
        st.targetLon = st.lon;
        st.targetZoom = clamp(zoom, 1.5, 18.5);
      }

      if (st.glMap && st.glReady && st.glTilesRendered) {
        syncGlProjection(false);
        const targetPitch = st.mode === '2d' ? 0 : st.pitch;
        const targetBearing = st.mode === '2d' ? 0 : st.bearing;
        if (hasLatLon) {
          st.glMap.flyTo({
            center: [lon, lat],
            zoom: st.targetZoom,
            pitch: targetPitch,
            bearing: targetBearing,
            speed: 1.45,
            curve: 1.32,
            essential: true,
          });
        } else {
          st.glMap.easeTo({
            zoom: st.targetZoom,
            pitch: targetPitch,
            bearing: targetBearing,
            duration: 520,
            essential: true,
          });
        }
      } else {
        const moved = Math.abs(st.targetLat - st.fromLat) > 1e-5
          || Math.abs(st.targetLon - st.fromLon) > 1e-5
          || Math.abs(st.targetZoom - st.fromZoom) > 1e-3;
        if ((hasLatLon || hasZoom) && moved) {
          st.animStart = performance.now();
        }
        kickCanvas();
      }
      updateModeButtons();
      updateLabels();
      updateStatusBadge();
    };

    mode3dBtn.addEventListener('click', () => {
      const next = st.mode === '3d' ? '2d' : '3d';
      const opts = {
        mode: next,
        pitch: next === '3d' ? 54 : 0,
        bearing: next === '3d' ? (st.bearing || -16) : 0,
      };
      if (next === '3d' && (st.mode === 'globe' || st.zoom < 4.5)) {
        opts.zoom = Math.max(10.8, st.zoom);
      }
      entry.flyTo(opts);
      api.send?.({ type: 'workspace_action', action: 'map_set_mode', mode: st.mode, pitch: st.pitch, bearing: st.bearing, zoom: st.targetZoom });
    });

    globeBtn.addEventListener('click', () => {
      const next = st.mode === 'globe' ? '3d' : 'globe';
      entry.flyTo({
        mode: next,
        zoom: next === 'globe' ? 2.3 : Math.max(10.8, st.zoom),
        pitch: next === 'globe' ? 0 : 54,
        bearing: next === 'globe' ? 0 : (st.bearing || -16),
      });
      api.send?.({ type: 'workspace_action', action: 'map_set_mode', mode: st.mode, pitch: st.pitch, bearing: st.bearing, zoom: st.targetZoom });
    });

    northBtn.addEventListener('click', () => {
      entry.flyTo({ bearing: 0 });
      api.send?.({ type: 'workspace_action', action: 'map_set_mode', mode: st.mode, pitch: st.pitch, bearing: st.bearing, zoom: st.targetZoom });
    });

    zoomInBtn.addEventListener('click', () => entry.flyTo({ zoom: clamp((st.zoom || 11.4) + 1.5, 1.5, 18.5) }));
    zoomOutBtn.addEventListener('click', () => entry.flyTo({ zoom: clamp((st.zoom || 11.4) - 1.5, 1.5, 18.5) }));

    entry.onResize = () => {
      st.glMap?.resize();
      kickCanvas();
    };
    entry.cleanup = () => {
      if (st.raf) cancelAnimationFrame(st.raf);
      if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
      if (st.resizeObserver) st.resizeObserver.disconnect();
      try { st.glMap?.remove(); } catch {}
      st.rasterCache.clear();
      st.rasterLoading.clear();
      st.rasterDrawn = false;
      st.tileBufferCanvas = null;
      if (st.cleanupCanvasInteraction) st.cleanupCanvasInteraction();
    };

    updateModeButtons();
    updateLabels();
    updateStatusBadge();
    setupResizeObserver();
    setupCanvasInteraction();
    bootMapLibre();
    kickCanvas();
    return entry;
  }

  // ---------- Schematic & Engineering Document Viewer Widget ----------

  function ensureSchematicWidget(layout = 'floating') {
    const ID = 'schematic-viewer';
    if (windows.has(ID)) return windows.get(ID);

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.className = 'jsh-btn';
    zoomOutBtn.type = 'button';
    zoomOutBtn.textContent = '−';

    const resetBtn = document.createElement('button');
    resetBtn.className = 'jsh-btn';
    resetBtn.type = 'button';
    resetBtn.textContent = '100%';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.className = 'jsh-btn';
    zoomInBtn.type = 'button';
    zoomInBtn.textContent = '+';

    const nativeBtn = document.createElement('button');
    nativeBtn.className = 'jsh-btn';
    nativeBtn.type = 'button';
    nativeBtn.title = 'Open local file in native desktop viewer / KiCad';
    nativeBtn.textContent = 'OS App';
    nativeBtn.style.display = 'none';

    const w = Math.round(clamp(window.innerWidth * 0.48, 480, 820));
    const h = Math.round(clamp(window.innerHeight * 0.56, 360, 620));
    const x = Math.max(48, Math.round(window.innerWidth - w - 54));
    const entry = createWindowShell({
      id: ID,
      title: 'SCHEMATIC VIEWER',
      defaultRect: { x, y: 76, w, h },
      layout,
      extraButtons: [nativeBtn, zoomOutBtn, resetBtn, zoomInBtn],
    });

    const stage = document.createElement('div');
    stage.className = 'jsh-schem-stage';
    const inner = document.createElement('div');
    inner.className = 'jsh-schem-inner';
    stage.appendChild(inner);
    entry.body.appendChild(stage);

    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'jsh-chips';
    const metaEl = document.createElement('span');
    metaEl.textContent = 'SHEET 1/1 · 100%';
    entry.foot.append(chipsWrap, metaEl);

    const st = {
      zoom: 1,
      panX: 0,
      panY: 0,
      page: 1,
      localPath: null,
      highlight: null,
      ringEl: null,
    };

    function applyTransform() {
      inner.style.transform = `translate(${Math.round(st.panX)}px, ${Math.round(st.panY)}px) scale(${st.zoom.toFixed(3)})`;
      resetBtn.textContent = `${Math.round(st.zoom * 100)}%`;
      metaEl.textContent = `PAGE ${st.page} · ${Math.round(st.zoom * 100)}%`;
    }

    function renderHighlight(hl) {
      st.ringEl?.remove();
      st.ringEl = null;
      st.highlight = hl || null;
      if (!hl) return;
      const ring = document.createElement('div');
      ring.className = 'jsh-schem-ring';
      ring.style.left = `${(clamp(hl.normX ?? 0.5, 0.05, 0.95) * 100).toFixed(1)}%`;
      ring.style.top = `${(clamp(hl.normY ?? 0.5, 0.05, 0.95) * 100).toFixed(1)}%`;
      const lbl = document.createElement('div');
      lbl.className = 'jsh-schem-ring-label';
      lbl.textContent = hl.label || 'TARGET';
      ring.appendChild(lbl);
      inner.appendChild(ring);
      st.ringEl = ring;
    }

    // Pan + wheel zoom on stage
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      st.zoom = clamp(st.zoom * factor, 0.45, 4.5);
      applyTransform();
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('embed, iframe, pre')) return;
      e.preventDefault();
      const sx = e.clientX, sy = e.clientY, ox = st.panX, oy = st.panY;
      const onMove = (ev) => {
        st.panX = ox + (ev.clientX - sx);
        st.panY = oy + (ev.clientY - sy);
        applyTransform();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    zoomInBtn.addEventListener('click', () => { st.zoom = clamp(st.zoom * 1.28, 0.45, 4.5); applyTransform(); });
    zoomOutBtn.addEventListener('click', () => { st.zoom = clamp(st.zoom * 0.78, 0.45, 4.5); applyTransform(); });
    resetBtn.addEventListener('click', () => { st.zoom = 1; st.panX = 0; st.panY = 0; renderHighlight(null); applyTransform(); });
    nativeBtn.addEventListener('click', () => {
      api.send?.({ type: 'workspace_action', action: 'open_native', widgetId: ID });
    });

    entry.loadAsset = (asset, { zoom = 1, page = 1, highlight = null } = {}) => {
      entry.titleEl.textContent = asset.title || 'SCHEMATIC VIEWER';
      st.localPath = asset.localPath || null;
      nativeBtn.style.display = st.localPath ? '' : 'none';
      st.zoom = zoom || 1;
      st.page = page || 1;
      st.panX = 0;
      st.panY = 0;

      inner.innerHTML = '';
      stage.style.display = 'flex';
      entry.body.querySelectorAll('.jsh-schem-embed, .jsh-schem-pre').forEach((n) => n.remove());

      if (asset.sourceType === 'builtin_svg' || asset.sourceType === 'local_svg') {
        inner.innerHTML = asset.svgMarkup || '';
      } else if (asset.sourceType === 'local_pdf' || asset.sourceType === 'remote_pdf') {
        stage.style.display = 'none';
        const embed = document.createElement('iframe');
        embed.className = 'jsh-schem-embed';
        embed.setAttribute('sandbox', 'allow-same-origin');
        const baseSrc = asset.dataUrl || asset.url || '';
        embed.src = baseSrc ? `${baseSrc}#page=${st.page}` : 'about:blank';
        entry.body.appendChild(embed);
      } else if (asset.sourceType === 'local_text') {
        stage.style.display = 'none';
        const pre = document.createElement('pre');
        pre.className = 'jsh-schem-pre';
        pre.textContent = asset.textContent || '';
        entry.body.appendChild(pre);
      } else {
        const img = document.createElement('img');
        img.alt = asset.title || 'Schematic';
        img.src = asset.dataUrl || asset.url || '';
        inner.appendChild(img);
      }

      // Quick focus chips for interactive hardware schematics
      chipsWrap.innerHTML = '';
      const quickTargets = [
        ['Power / VREG', 'power'],
        ['I2C Bus', 'i2c'],
        ['SPI Bus', 'spi'],
        ['USB / UART', 'usb'],
      ];
      for (const [label, comp] of quickTargets) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'jsh-chip';
        chip.textContent = label;
        chip.addEventListener('click', () => {
          api.send?.({ type: 'workspace_action', action: 'schematic_focus', component: comp });
        });
        chipsWrap.appendChild(chip);
      }

      renderHighlight(highlight);
      applyTransform();
    };

    entry.focusComponent = (highlight, zoom = 1.9) => {
      st.zoom = clamp(zoom, 0.5, 4.5);
      if (highlight) {
        const rect = inner.getBoundingClientRect();
        const baseW = (rect.width / (st.zoom || 1)) || 780;
        const baseH = (rect.height / (st.zoom || 1)) || 460;
        st.panX = (0.5 - (highlight.normX ?? 0.5)) * baseW * 0.65;
        st.panY = (0.5 - (highlight.normY ?? 0.5)) * baseH * 0.65;
      }
      renderHighlight(highlight);
      applyTransform();
    };

    entry.setZoom = (zoom, reset = false) => {
      st.zoom = clamp(zoom, 0.45, 4.5);
      if (reset) { st.panX = 0; st.panY = 0; renderHighlight(null); }
      applyTransform();
    };

    entry.setPage = (page) => {
      st.page = Math.max(1, page | 0);
      const embed = entry.body.querySelector('.jsh-schem-embed');
      if (embed && embed.src) {
        embed.src = embed.src.replace(/#page=\d+$/, '') + `#page=${st.page}`;
      }
      applyTransform();
    };

    return entry;
  }

  // ---------- Adaptive Orb Docking Bridge ----------

  function syncOrbDock(explicitAnchor = null) {
    const hasVisible = [...windows.values()].some((w) => w.layout !== 'minimized');
    const anchor = explicitAnchor || (hasVisible ? 'corner' : 'auto');
    try { R.onOrbAnchorChange?.(anchor, hasVisible); } catch {}
  }

  // ---------- Public API & Hit-Rects for Linux Click-Through ----------

  const api = {
    send: null,
    onLayoutChange: null,
    get hasWidgets() {
      return windows.size > 0;
    },
    triggerWakePulse,
    closeAll() {
      for (const w of [...windows.values()]) w.destroy();
    },
    onEsc() {
      if (!windows.size) return false;
      // Close topmost non-pinned window on Esc (or restore backdrop to floating first)
      const top = [...windows.values()].sort((a, b) => Number(b.el.style.zIndex || 0) - Number(a.el.style.zIndex || 0))[0];
      if (!top) return false;
      if (top.layout === 'backdrop') {
        top.setLayout('floating');
        api.send?.({ type: 'workspace_action', action: 'set_layout', widgetId: top.id, layout: 'floating' });
        return true;
      }
      const id = top.id;
      top.destroy();
      api.send?.({ type: 'workspace_action', action: 'close', widgetId: id });
      return true;
    },
    onMessage(m) {
      if (!m || m.kind !== 'spatial_hud') return;
      if (m.type === 'wake') {
        triggerWakePulse(m.subtitle || 'ONLINE · READY FOR ORDERS');
        syncOrbDock(m.orbAnchor || 'center');
        return;
      }
      if (m.type === 'control') {
        if (m.action === 'close_all') api.closeAll();
        else if (m.action === 'orb_anchor') syncOrbDock(m.orbAnchor);
        return;
      }
      if (m.type === 'map') {
        if (m.action === 'close') {
          windows.get('tactical-map')?.destroy();
          return;
        }
        const initialTarget = m.target || (typeof m.lat === 'number' && typeof m.lon === 'number' ? m : null);
        const win = ensureMapWidget(m.layout || 'floating', initialTarget);
        win.el.style.zIndex = String(++zTop);
        if (m.layout) win.setLayout(m.layout);
        const modeOpts = {};
        const reqMode = m.mode ?? m.target?.mode;
        const reqPitch = m.pitch ?? m.target?.pitch;
        const reqBearing = m.bearing ?? m.target?.bearing;
        if (reqMode) modeOpts.mode = reqMode;
        if (typeof reqPitch === 'number') modeOpts.pitch = reqPitch;
        if (typeof reqBearing === 'number') modeOpts.bearing = reqBearing;

        if (m.action === 'open' || m.action === 'fly_to' || m.action === 'add_pin') {
          if (m.action === 'fly_to') playSfx('hud_focus');
          win.flyTo({ ...(m.target || {}), ...modeOpts, pins: m.target?.pins ?? m.pins });
        } else if (m.action === 'zoom') {
          win.flyTo({ zoom: m.zoom, ...modeOpts });
        } else if (m.action === 'pins') {
          win.flyTo({ pins: m.pins || [], ...modeOpts });
        } else if (m.action === 'set_mode') {
          const flyOpts = { ...modeOpts };
          const explicitZoom = m.zoom ?? m.target?.zoom;
          if (reqMode === 'globe' && typeof explicitZoom !== 'number') {
            flyOpts.zoom = 2.3;
          } else if (reqMode === '3d' && typeof explicitZoom !== 'number' && win.mapState && win.mapState.zoom < 4.2) {
            flyOpts.zoom = 10.8;
          } else if (typeof explicitZoom === 'number') {
            flyOpts.zoom = explicitZoom;
          }
          win.flyTo(flyOpts);
        } else if (Object.keys(modeOpts).length) {
          win.flyTo(modeOpts);
        }
        notifyLayout();
        return;
      }
      if (m.type === 'schematic') {
        if (m.action === 'close') {
          windows.get('schematic-viewer')?.destroy();
          return;
        }
        const win = ensureSchematicWidget(m.layout || 'floating');
        win.el.style.zIndex = String(++zTop);
        if (m.layout) win.setLayout(m.layout);
        if (m.action === 'open' && m.asset) {
          win.loadAsset(m.asset, { zoom: m.zoom, page: m.page, highlight: m.highlight });
        } else if (m.action === 'focus_component') {
          playSfx('hud_focus');
          win.focusComponent(m.highlight, m.zoom);
        } else if (m.action === 'zoom') {
          win.setZoom(m.zoom, !!m.reset);
        } else if (m.action === 'set_page') {
          win.setPage(m.page);
        }
        notifyLayout();
      }
    },
  };

  function getInteractiveRects() {
    const out = [];
    for (const w of windows.values()) {
      // When Ghost / Passthrough lock is active, only the window's 34px header bar intercepts clicks!
      const targetEl = w.passthrough ? w.head : w.el;
      const r = targetEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        out.push([r.left, r.top, r.width, r.height]);
      }
    }
    return out;
  }

  R.spatialHud = api;
  R.spatialHudRects = getInteractiveRects;
  R.spatialHudHit = (x, y) => getInteractiveRects().some(([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh);

  window.addEventListener('resize', () => {
    for (const w of windows.values()) w.applyRect?.();
  });
})();

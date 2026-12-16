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

  // ---- 3-Tier Tile Math (exported for unit testing) ----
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

  R.spatialHudTileMath = { lonLatToTileFloat, tileFloatToLonLat, tileBounds };
  R.spatialHudProject = projectLonLat;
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

      /* Map specific */
      .jsh-map-gl {
        position: absolute; inset: 0;
        filter: hue-rotate(155deg) saturate(1.35) brightness(0.92) contrast(1.12);
      }
      .jsh-map-canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
      .jsh-map-hud {
        position: absolute; inset: 8px; pointer-events: none;
        border: 1px solid rgba(var(--jsh-acc-rgb), 0.18);
      }
      .jsh-map-badge {
        position: absolute; left: 14px; top: 12px; pointer-events: none;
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

  function loadMapLibre() {
    if (window.maplibregl) return Promise.resolve(window.maplibregl);
    if (mapLibrePromise) return mapLibrePromise;
    mapLibrePromise = new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css';
      document.head.appendChild(link);

      const script = document.createElement('script');
      script.src = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js';
      script.async = true;
      script.onload = () => resolve(window.maplibregl || null);
      script.onerror = () => resolve(null);
      document.head.appendChild(script);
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

  function ensureMapWidget(layout = 'floating') {
    const ID = 'tactical-map';
    if (windows.has(ID)) return windows.get(ID);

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
      title: 'TACTICAL MAP · LONDON',
      defaultRect: { x: 36, y: 58, w, h },
      layout,
      extraButtons: [zoomOutBtn, zoomInBtn],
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
    badgeCity.textContent = 'LONDON';
    const badgeSub = document.createElement('span');
    badgeSub.className = 'jsh-map-sub';
    badgeSub.textContent = '51.5074° N, 0.1278° W · ZOOM 11.4';
    badge.append(badgeCity, badgeSub);

    // Online/Offline status badge (always visible, top-right)
    const statusBadge = document.createElement('div');
    statusBadge.className = 'jsh-map-badge';
    statusBadge.style.left = 'auto';
    statusBadge.style.right = '14px';
    statusBadge.style.top = '12px';
    statusBadge.textContent = 'TACTICAL VECTOR · INITIALIZING';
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
    telemetryEl.textContent = 'VECTOR HUD · ONLINE';
    entry.foot.append(chipsWrap, telemetryEl);

    const st = {
      city: 'London',
      country: 'United Kingdom',
      lat: 51.5074,
      lon: -0.1278,
      zoom: 11.4,
      fromLat: 51.5074,
      fromLon: -0.1278,
      fromZoom: 11.4,
      targetLat: 51.5074,
      targetLon: -0.1278,
      targetZoom: 11.4,
      animStart: 0,
      animDur: 1100,
      pins: [],
      glMap: null,
      glReady: false,
      glTilesRendered: false,
      glLoadTimer: null,
      // Tier 2: Canvas Raster Tile Layer state
      rasterCache: new Map(), // key: 'z/x/y' -> { img, loaded, failed, srcIndex, timestamp }
      rasterLoading: new Set(),
      rasterDrawn: false,
      rasterSubdomains: ['a', 'b', 'c', 'd'],
      // Interaction state for canvas pan/zoom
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

    function updateLabels() {
      const label = st.country ? `${st.city.toUpperCase()} · ${st.country.toUpperCase()}` : st.city.toUpperCase();
      entry.titleEl.textContent = `TACTICAL MAP · ${st.city.toUpperCase()}`;
      badgeCity.textContent = label;
      badgeSub.textContent = formatCoords(st.lat, st.lon, st.zoom);
    }

    function updateStatusBadge() {
      const isOnlineReady = st.glReady && st.glTilesRendered;
      const isRasterReady = st.rasterDrawn && !isOnlineReady;
      if (isOnlineReady) {
        statusBadge.textContent = 'STREET VECTOR · LIVE';
        statusBadge.style.borderColor = 'rgba(var(--jsh-acc-rgb), 0.6)';
        statusBadge.style.background = 'rgba(4, 14, 18, 0.9)';
        telemetryEl.textContent = 'STREET VECTOR · LIVE';
      } else if (isRasterReady) {
        statusBadge.textContent = 'RASTER MAP · LIVE';
        statusBadge.style.borderColor = 'rgba(56, 189, 248, 0.6)';
        statusBadge.style.background = 'rgba(4, 18, 24, 0.9)';
        telemetryEl.textContent = 'RASTER MAP · LIVE';
      } else if (st.glReady && !st.glTilesRendered) {
        statusBadge.textContent = 'STREET VECTOR · LOADING TILES…';
        statusBadge.style.borderColor = 'rgba(255, 207, 92, 0.6)';
        statusBadge.style.background = 'rgba(20, 14, 4, 0.9)';
        telemetryEl.textContent = 'STREET VECTOR · LOADING TILES…';
      } else {
        statusBadge.textContent = 'TACTICAL VECTOR · OFFLINE';
        statusBadge.style.borderColor = 'rgba(var(--jsh-acc-rgb), 0.38)';
        statusBadge.style.background = 'rgba(4, 14, 18, 0.84)';
        telemetryEl.textContent = 'TACTICAL VECTOR · OFFLINE';
      }
    }

    // ---- Tier 2: Canvas Raster Tile Layer ----
    function getRasterTileUrl(z, x, y, srcIndex) {
      // Primary: Carto Dark Matter
      const subdomain = st.rasterSubdomains[srcIndex % st.rasterSubdomains.length];
      return `https://${subdomain}.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}.png`;
    }
    function getFallbackTileUrl(z, x, y) {
      // Fallback: OpenStreetMap standard tiles
      return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    }

    function loadRasterTile(z, x, y, srcIndex = 0) {
      const key = `${z}/${x}/${y}`;
      if (st.rasterCache.has(key) || st.rasterLoading.has(key)) return;
      const cacheEntry = { loaded: false, failed: false, img: null, srcIndex, isFallback: false, timestamp: Date.now() };
      st.rasterCache.set(key, cacheEntry);
      st.rasterLoading.add(key);

      const tryLoad = (url, isFallback) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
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
          if (!isFallback && srcIndex < 3) {
            // Try next Carto subdomain
            loadRasterTile(z, x, y, srcIndex + 1);
          } else if (!isFallback) {
            // Try OSM fallback
            const fallbackUrl = getFallbackTileUrl(z, x, y);
            tryLoad(fallbackUrl, true);
          } else {
            cacheEntry.failed = true;
            st.rasterLoading.delete(key);
            kickCanvas();
          }
        };
        img.src = url;
      };

      tryLoad(getRasterTileUrl(z, x, y, srcIndex), false);
    }

    function pruneRasterCache(maxTiles = 96) {
      if (st.rasterCache.size <= maxTiles) return;
      // Remove oldest non-loading tiles
      const entries = [...st.rasterCache.entries()].filter(([k]) => !st.rasterLoading.has(k));
      entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
      const toRemove = entries.slice(0, st.rasterCache.size - maxTiles);
      for (const [key] of toRemove) st.rasterCache.delete(key);
    }

    function drawRasterTiles(ctx, cw, ch, dpr) {
      const tz = Math.max(1, Math.min(18, Math.floor(st.zoom)));
      const centerTile = lonLatToTileFloat(st.lon, st.lat, tz);
      const tileSize = 256;
      const tilesX = Math.ceil(cw / tileSize) + 2;
      const tilesY = Math.ceil(ch / tileSize) + 2;
      const centerTx = Math.floor(centerTile.x);
      const centerTy = Math.floor(centerTile.y);
      const startTx = centerTx - Math.floor(tilesX / 2);
      const startTy = centerTy - Math.floor(tilesY / 2);
      const n = Math.pow(2, tz);
      const scale = Math.pow(2, st.zoom - tz);

      let anyDrawn = false;
      for (let ty = startTy; ty < startTy + tilesY; ty++) {
        // Web Mercator Y does not wrap at poles
        if (ty < 0 || ty >= n) continue;
        for (let tx = startTx; tx < startTx + tilesX; tx++) {
          const wrappedTx = ((tx % n) + n) % n;
          const key = `${tz}/${wrappedTx}/${ty}`;
          const entry = st.rasterCache.get(key);
          if (entry?.loaded && entry.img) {
            const screenX = (tx - centerTile.x) * tileSize * scale + cw / 2;
            const screenY = (ty - centerTile.y) * tileSize * scale + ch / 2;
            const drawW = tileSize * scale;
            const drawH = tileSize * scale;
            // Apply dark tactical filter to OSM fallback tiles
            const isFallback = entry.isFallback === true;
            if (isFallback && 'filter' in ctx) {
              ctx.save();
              ctx.filter = 'invert(0.92) hue-rotate(165deg) brightness(0.85) contrast(1.15)';
              ctx.drawImage(entry.img, screenX, screenY, drawW, drawH);
              ctx.restore();
            } else {
              ctx.drawImage(entry.img, screenX, screenY, drawW, drawH);
            }
            anyDrawn = true;
          } else if (!entry?.failed) {
            loadRasterTile(tz, wrappedTx, ty);
          }
        }
      }
      pruneRasterCache();
      return anyDrawn;
    }

    function drawTacticalCanvas(ts) {
      const rect = entry.body.getBoundingClientRect();
      const cw = Math.max(1, Math.round(rect.width));
      const ch = Math.max(1, Math.round(rect.height));
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== cw * dpr || canvas.height !== ch * dpr) {
        canvas.width = cw * dpr;
        canvas.height = ch * dpr;
      }
      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cw, ch);

      // Interpolate flight animation when active
      if (st.animStart > 0) {
        const u = clamp((ts - st.animStart) / st.animDur, 0, 1);
        const e = easeInOutCubic(u);
        st.lat = lerp(st.fromLat, st.targetLat, e);
        st.lon = lerp(st.fromLon, st.targetLon, e);
        // Parabolic zoom dip on long flights
        const distDeg = Math.hypot(st.targetLat - st.fromLat, st.targetLon - st.fromLon);
        const dip = distDeg > 2 ? Math.sin(u * Math.PI) * Math.min(3.4, distDeg * 0.22) : 0;
        st.zoom = Math.max(2.2, lerp(st.fromZoom, st.targetZoom, e) - dip);
        updateLabels();
        if (u >= 1) st.animStart = 0;
      }

      const isOnlineReady = st.glReady && st.glTilesRendered;

      // Tier 3: Draw offline vector base layer FIRST whenever WebGL is not ready
      // This ensures no blank/transparent flashes when panning to uncached areas
      if (!isOnlineReady) {
        ctx.fillStyle = '#041015';
        ctx.fillRect(0, 0, cw, ch);

        // Tactical graticule grid
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.16)';
        ctx.lineWidth = 1;
        const stepDeg = st.zoom > 9 ? 0.5 : st.zoom > 6 ? 2 : 10;
        const startLon = Math.floor((st.lon - 30) / stepDeg) * stepDeg;
        const endLon = Math.ceil((st.lon + 30) / stepDeg) * stepDeg;
        for (let gLon = startLon; gLon <= endLon; gLon += stepDeg) {
          const [gx] = projectLonLat(gLon, st.lat, st.lon, st.lat, st.zoom, cw, ch);
          if (gx >= 0 && gx <= cw) {
            ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, ch); ctx.stroke();
          }
        }
        const startLat = Math.max(-80, Math.floor((st.lat - 20) / stepDeg) * stepDeg);
        const endLat = Math.min(80, Math.ceil((st.lat + 20) / stepDeg) * stepDeg);
        for (let gLat = startLat; gLat <= endLat; gLat += stepDeg) {
          const [, gy] = projectLonLat(st.lon, gLat, st.lon, st.lat, st.zoom, cw, ch);
          if (gy >= 0 && gy <= ch) {
            ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(cw, gy); ctx.stroke();
          }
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
              let [px, py] = projectLonLat(rx / q, ry / q, st.lon, st.lat, st.zoom, cw, ch);
              ctx.beginPath();
              ctx.moveTo(px, py);
              for (let i = 2; i < ring.length; i += 2) {
                rx += ring[i];
                ry += ring[i + 1];
                [px, py] = projectLonLat(rx / q, ry / q, st.lon, st.lat, st.zoom, cw, ch);
                ctx.lineTo(px, py);
              }
              ctx.closePath();
              ctx.fill();
              ctx.stroke();
            }
          }
        }

        // Simulated tactical urban arterial rings when zoomed into a city
        if (st.zoom >= 8.5) {
          const [cx, cy] = projectLonLat(st.targetLon, st.targetLat, st.lon, st.lat, st.zoom, cw, ch);
          const urbanScale = Math.pow(2, st.zoom - 10) * 42;
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
          ctx.lineWidth = 1;
          for (const rMul of [0.45, 0.9, 1.45, 2.1]) {
            ctx.beginPath();
            ctx.arc(cx, cy, urbanScale * rMul, 0, Math.PI * 2);
            ctx.stroke();
          }
          for (let a = 0; a < 12; a++) {
            const ang = (a / 12) * Math.PI * 2 + 0.22;
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(ang) * 12, cy + Math.sin(ang) * 12);
            ctx.lineTo(cx + Math.cos(ang) * urbanScale * 2.3, cy + Math.sin(ang) * urbanScale * 2.3);
            ctx.stroke();
          }
        }

        // Compass indicator (top-left)
        ctx.save();
        ctx.translate(30, 30);
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.45)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, -18);
        ctx.lineTo(0, 18);
        ctx.moveTo(-18, 0);
        ctx.lineTo(18, 0);
        ctx.stroke();
        ctx.fillStyle = 'rgba(120, 255, 226, 0.8)';
        ctx.beginPath();
        ctx.moveTo(0, -22);
        ctx.lineTo(-4, -12);
        ctx.lineTo(4, -12);
        ctx.closePath();
        ctx.fill();
        ctx.font = '500 8px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.6)';
        ctx.textAlign = 'center';
        ctx.fillText('N', 0, -26);
        ctx.restore();

        // Scale bar (bottom-left)
        const scaleKm = Math.round(40000 / Math.pow(2, st.zoom) * (cw / 800) * 1000);
        const scaleLabel = scaleKm >= 1000 ? `${(scaleKm / 1000).toFixed(1)} km` : `${scaleKm} m`;
        ctx.font = '500 8px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.45)';
        ctx.textAlign = 'left';
        ctx.fillText(scaleLabel, 8, ch - 22);
        ctx.strokeStyle = 'rgba(120, 255, 226, 0.45)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(8, ch - 14);
        ctx.lineTo(8 + 60, ch - 14);
        ctx.stroke();

        // Draw coordinate labels at bottom-left for orientation (top-right reserved for statusBadge)
        ctx.font = '500 9px "Martian Mono", monospace';
        ctx.fillStyle = 'rgba(120, 255, 226, 0.35)';
        ctx.textAlign = 'left';
        ctx.fillText(`${st.lat.toFixed(2)}° ${st.lat >= 0 ? 'N' : 'S'}  ${st.lon.toFixed(2)}° ${st.lon >= 0 ? 'E' : 'W'}`, 8, ch - 8);
        ctx.textAlign = 'right';
        ctx.fillText(`Z${st.zoom.toFixed(1)}`, cw - 8, ch - 8);
        ctx.textAlign = 'left';
      }

      // Tier 2: Draw raster tiles on top of Tier 3 base when WebGL is not ready
      // Raster tiles paint over the offline vector layer as they load
      let rasterDrawnThisFrame = false;
      if (!isOnlineReady) {
        rasterDrawnThisFrame = drawRasterTiles(ctx, cw, ch, dpr);
      }
      st.rasterDrawn = rasterDrawnThisFrame;

      // Always draw tactical HUD reticle & pins overlay cleanly on top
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

      // Render tactical pins (when using canvas projection / offline / raster)
      if (!isOnlineReady && Array.isArray(st.pins)) {
        for (const p of st.pins) {
          const [px, py] = projectLonLat(p.lon, p.lat, st.lon, st.lat, st.zoom, cw, ch);
          if (px < -20 || py < -20 || px > cw + 20 || py > ch + 20) continue;
          ctx.fillStyle = p.color || '#78ffe2';
          ctx.beginPath();
          ctx.arc(px, py, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.font = '600 10.5px "Martian Mono", monospace';
          ctx.fillText(String(p.label || ''), px + 9, py + 4);
        }
      }

      ctx.restore();
      // Continue animation loop if animating or if WebGL isn't fully ready with tiles
      if (st.animStart > 0 || !isOnlineReady) {
        st.raf = requestAnimationFrame(drawTacticalCanvas);
      } else {
        st.raf = 0;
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

    // Interactive Canvas Pan & Zoom (when MapLibre GL is not active)
    function setupCanvasInteraction() {
      const isWebGLActive = () => st.glReady && st.glTilesRendered;
      let onPointerMove = null;
      let onPointerUp = null;
      
      entry.body.addEventListener('pointerdown', (e) => {
        if (isWebGLActive()) return;
        if (e.target.closest('button, .jsh-chip, .jsh-map-badge, .jsh-head, .jsh-foot')) return;
        e.preventDefault();
        st.isDragging = true;
        st.dragStartX = e.clientX;
        st.dragStartY = e.clientY;
        st.dragStartLon = st.lon;
        st.dragStartLat = st.lat;
        entry.body.style.cursor = 'grabbing';

        onPointerMove = (ev) => {
          if (!st.isDragging || isWebGLActive()) return;
          ev.preventDefault();
          const dx = ev.clientX - st.dragStartX;
          const dy = ev.clientY - st.dragStartY;
          const rect = entry.body.getBoundingClientRect();
          // Simple degree-per-pixel pan matching projectLonLat
          const scale = 256 * Math.pow(2, st.zoom) / 360;
          const cosLat = Math.cos((clamp(st.lat, -82, 82) * Math.PI) / 180) || 0.0001;
          const dLon = dx / (rect.width * scale * cosLat * 1.35) * 360;
          const dLat = -dy / (rect.height * scale * 1.35) * 360;
          let newLon = st.dragStartLon - dLon;
          let newLat = st.dragStartLat - dLat;
          // Clamp latitude
          newLat = clamp(newLat, -82, 82);
          // Wrap longitude
          while (newLon > 180) newLon -= 360;
          while (newLon < -180) newLon += 360;
          st.lon = newLon;
          st.lat = newLat;
          updateLabels();
          kickCanvas();
        };
        onPointerUp = () => {
          if (st.isDragging) {
            st.isDragging = false;
            entry.body.style.cursor = '';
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
        // Additive zoom step
        const zoomStep = e.deltaY < 0 ? 0.6 : -0.6;
        const newZoom = clamp(st.zoom + zoomStep, 1.5, 18.5);
        // Zoom towards cursor position
        const rect = entry.body.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        // Adjust center to keep cursor over same geo point
        const oldScale = 256 * Math.pow(2, st.zoom) / 360;
        const newScale = 256 * Math.pow(2, newZoom) / 360;
        const cosLat = Math.cos((clamp(st.lat, -82, 82) * Math.PI) / 180) || 0.0001;
        const dLon = (cx - rect.width / 2) * (1 / oldScale - 1 / newScale) / cosLat / 1.35;
        const dLat = -(cy - rect.height / 2) * (1 / oldScale - 1 / newScale) / 1.35;
        st.zoom = newZoom;
        st.lon = clamp(st.lon + dLon, -180, 180);
        st.lat = clamp(st.lat + dLat, -82, 82);
        // Wrap longitude
        while (st.lon > 180) st.lon -= 360;
        while (st.lon < -180) st.lon += 360;
        updateLabels();
        kickCanvas();
      }, { passive: false });

      // Store cleanup handlers
      st.cleanupCanvasInteraction = () => {
        if (onPointerMove) window.removeEventListener('pointermove', onPointerMove);
        if (onPointerUp) window.removeEventListener('pointerup', onPointerUp);
      };
    }

    // Boot online street-level MapLibre GL asynchronously with timeout fallback
    function bootMapLibre() {
      // Timeout fallback: if MapLibre doesn't load and render tiles within 15s, stay in vector mode
      // This timer stays active until tiles actually render (glTilesRendered), not just when maplibregl loads
      function startTileTimeout() {
        if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
        st.glLoadTimer = setTimeout(() => {
          if (!st.glTilesRendered) {
            console.debug('[TacticalMap] Tile render timeout, falling back to vector mode');
            if (st.glMap) {
              try { st.glMap.remove(); } catch {}
              st.glMap = null;
              st.glMarkers = [];
            }
            st.glReady = false;
            st.glTilesRendered = false;
            updateStatusBadge();
            kickCanvas();
          }
        }, 15000);
      }

      startTileTimeout();

      loadMapLibre().then((maplibregl) => {
        if (!maplibregl || !windows.has(ID)) return;
        try {
          const map = new maplibregl.Map({
            container: glHost,
            style: 'https://tiles.openfreemap.org/styles/dark',
            center: [st.targetLon, st.targetLat],
            zoom: st.targetZoom,
            attributionControl: false,
            failIfMajorPerformanceCaveat: true, // Fail fast on WebKitGTK without WebGL
          });
          st.glMap = map;
          st.glMarkers = [];
          
          let tilesLoaded = false;
          map.on('load', () => {
            st.glReady = true;
            updateStatusBadge();
            syncGlPins();
            kickCanvas();
            // Map loaded, now wait for tiles - restart timeout for tile rendering
            startTileTimeout();
          });
          
          // Track actual tile rendering - style.load fires before tiles, render events indicate tiles drawn
          map.on('render', () => {
            if (!tilesLoaded && map.areTilesLoaded()) {
              tilesLoaded = true;
              st.glTilesRendered = true;
              if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
              updateStatusBadge();
              kickCanvas(); // One more frame to ensure clean handoff
            }
          });
          
          map.on('move', () => {
            const c = map.getCenter();
            st.lat = c.lat;
            st.lon = c.lng;
            st.zoom = map.getZoom();
            updateLabels();
          });
          
          map.on('error', (e) => {
            console.debug('[TacticalMap] MapLibre error:', e?.error?.message || e);
            if (!st.glTilesRendered) {
              // Tiles never rendered successfully, stay in vector mode
              st.glReady = false;
              st.glTilesRendered = false;
              try { map.remove(); } catch {}
              st.glMap = null;
              if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
              updateStatusBadge();
              kickCanvas();
            }
          });
          
          // Style load error (network, CORS, etc.)
          map.on('style.error', (e) => {
            console.debug('[TacticalMap] Style load error:', e?.error?.message || e);
            if (!st.glTilesRendered) {
              st.glReady = false;
              st.glTilesRendered = false;
              try { map.remove(); } catch {}
              st.glMap = null;
              if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
              updateStatusBadge();
              kickCanvas();
            }
          });
          
        } catch (e) {
          console.debug('[TacticalMap] MapLibre init failed:', e?.message || e);
          st.glReady = false;
          st.glTilesRendered = false;
          if (st.glLoadTimer) clearTimeout(st.glLoadTimer);
          updateStatusBadge();
          kickCanvas();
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

    entry.flyTo = ({ city, country, lat, lon, zoom, pins }) => {
      if (city) st.city = city;
      if (country !== undefined) st.country = country;
      if (Array.isArray(pins)) { st.pins = pins; syncGlPins(); }
      if (typeof lat === 'number' && typeof lon === 'number') {
        st.fromLat = st.lat;
        st.fromLon = st.lon;
        st.fromZoom = st.zoom;
        st.targetLat = lat;
        st.targetLon = lon;
        st.targetZoom = zoom ?? st.zoom ?? 11.5;
        if (st.glMap && st.glReady && st.glTilesRendered) {
          st.glMap.flyTo({ center: [lon, lat], zoom: st.targetZoom, speed: 1.45, curve: 1.32, essential: true });
        } else {
          st.animStart = performance.now();
          kickCanvas();
        }
      } else if (typeof zoom === 'number') {
        st.targetZoom = zoom;
        if (st.glMap && st.glReady && st.glTilesRendered) st.glMap.zoomTo(zoom, { duration: 450 });
        else { st.zoom = zoom; kickCanvas(); }
      }
      updateLabels();
    };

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
      // Clean up Tier 2 raster state
      st.rasterCache.clear();
      st.rasterLoading.clear();
      st.rasterDrawn = false;
      // Clean up canvas interaction handlers
      if (st.cleanupCanvasInteraction) st.cleanupCanvasInteraction();
    };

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
        const win = ensureMapWidget(m.layout || 'floating');
        win.el.style.zIndex = String(++zTop);
        if (m.layout) win.setLayout(m.layout);
        if (m.action === 'open' || m.action === 'fly_to' || m.action === 'add_pin') {
          if (m.action === 'fly_to') playSfx('hud_focus');
          win.flyTo({ ...(m.target || {}), pins: m.target?.pins });
        } else if (m.action === 'zoom') {
          win.flyTo({ zoom: m.zoom });
        } else if (m.action === 'pins') {
          win.flyTo({ pins: m.pins || [] });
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

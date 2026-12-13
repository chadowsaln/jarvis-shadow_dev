// Voice Overlay UI for JARVIS V2:
// - Voice HUD (top-center pill): mode badge (COMMAND / DICTATION / SLEEP), audio level meter, live transcript, quick mode toggle.
// - Click-Hints (full-screen click-through layer): numbered badges over AT-SPI interactive elements.
// - 3x3 Grid (full-screen click-through layer): recursive 1..9 screen grid when AT-SPI is unavailable.
// - Action Toast (bottom-right): last voice action outcome + Undo button (when undoable).
//
// Linux/Wayland XWayland invariant: ONLY the small interactive HUD pill and Action Toast are reported via
// Roamie.voiceHudRects() for set_hit_rects. Click-Hints and 3x3 Grid stay pointer-events:none and click-through.
(() => {
  const Roamie = (window.Roamie ??= {});

  const STYLE_ID = 'jarvis-voice-hud-style';
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
      .jvh-pill {
        position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
        z-index: 9500; display: none; align-items: center; gap: 10px;
        padding: 7px 14px; border-radius: 999px;
        background: rgba(14, 18, 26, 0.88); color: #eef4ff;
        border: 1px solid rgba(110, 168, 254, 0.35);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
        font: 500 12.5px/1.3 "Martian Mono", system-ui, -apple-system, sans-serif;
        max-width: min(560px, 88vw); user-select: none;
      }
      .jvh-pill.show { display: flex; }
      .jvh-mode {
        padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700;
        letter-spacing: 0.04em; text-transform: uppercase; cursor: pointer; border: none;
      }
      .jvh-mode[data-mode="command"] { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }
      .jvh-mode[data-mode="dictation"] { background: rgba(52, 211, 153, 0.22); color: #6ee7b7; }
      .jvh-mode[data-mode="sleep"] { background: rgba(148, 163, 184, 0.22); color: #cbd5e1; }
      .jvh-meter {
        width: 36px; height: 6px; border-radius: 99px; background: rgba(255,255,255,0.12); overflow: hidden; flex-shrink: 0;
      }
      .jvh-meter > i {
        display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #38bdf8, #34d399);
        transition: width 60ms linear;
      }
      .jvh-text {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: auto;
        color: #f8fafc; max-width: 340px;
      }
      .jvh-btn {
        background: rgba(255,255,255,0.08); color: #cbd5e1; border: none; border-radius: 999px;
        padding: 2px 8px; font-size: 11px; cursor: pointer;
      }
      .jvh-btn:hover { background: rgba(255,255,255,0.18); color: #fff; }
      .jvh-layer {
        position: fixed; inset: 0; z-index: 9400; pointer-events: none; display: none;
      }
      .jvh-layer.show { display: block; }
      .jvh-hint {
        position: fixed; pointer-events: none;
        padding: 2px 6px; border-radius: 6px;
        background: rgba(250, 204, 21, 0.96); color: #0f172a;
        border: 1.5px solid #0f172a;
        font: 800 12px/1.1 "Martian Mono", monospace;
        box-shadow: 0 2px 8px rgba(0,0,0,0.45);
        transform: translate(-50%, -50%);
      }
      .jvh-grid-box {
        position: fixed; pointer-events: none;
        display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr);
        border: 2px solid rgba(56, 189, 248, 0.85);
        background: rgba(14, 18, 26, 0.14);
      }
      .jvh-grid-cell {
        display: flex; align-items: center; justify-content: center;
        border: 1px dashed rgba(56, 189, 248, 0.65);
      }
      .jvh-grid-num {
        padding: 4px 10px; border-radius: 8px;
        background: rgba(14, 18, 26, 0.82); color: #7dd3fc;
        border: 1px solid rgba(125, 211, 252, 0.65);
        font: 800 18px/1 "Martian Mono", monospace;
      }
      .jvh-toast {
        position: fixed; right: 18px; bottom: 18px; z-index: 9500;
        display: none; align-items: center; gap: 10px;
        padding: 9px 14px; border-radius: 12px;
        background: rgba(14, 18, 26, 0.92); color: #f1f5f9;
        border: 1px solid rgba(110, 168, 254, 0.35);
        box-shadow: 0 10px 30px rgba(0,0,0,0.4);
        backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
        font: 500 12.5px/1.35 system-ui, -apple-system, sans-serif;
        max-width: min(380px, 84vw); direction: auto;
      }
      .jvh-toast.show { display: flex; }
      .jvh-toast[data-tone="error"] { border-color: rgba(248, 113, 113, 0.6); }
      .jvh-toast[data-tone="ok"] { border-color: rgba(52, 211, 153, 0.5); }
    `;
    document.head.appendChild(st);
  }

  // --- DOM elements ---
  const pill = document.createElement('div');
  pill.className = 'jvh-pill';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');

  const modeBtn = document.createElement('button');
  modeBtn.className = 'jvh-mode';
  modeBtn.type = 'button';
  modeBtn.dataset.mode = 'command';
  modeBtn.textContent = 'COMMAND';

  const meter = document.createElement('div');
  meter.className = 'jvh-meter';
  const meterBar = document.createElement('i');
  meter.appendChild(meterBar);

  const textEl = document.createElement('span');
  textEl.className = 'jvh-text';
  textEl.textContent = '';

  const sleepBtn = document.createElement('button');
  sleepBtn.className = 'jvh-btn';
  sleepBtn.type = 'button';
  sleepBtn.textContent = 'Sleep';

  pill.append(modeBtn, meter, textEl, sleepBtn);

  const layer = document.createElement('div');
  layer.className = 'jvh-layer';

  const toast = document.createElement('div');
  toast.className = 'jvh-toast';
  const toastText = document.createElement('span');
  const undoBtn = document.createElement('button');
  undoBtn.className = 'jvh-btn';
  undoBtn.type = 'button';
  undoBtn.textContent = 'تراجع / Undo';
  undoBtn.style.display = 'none';
  toast.append(toastText, undoBtn);

  document.body.append(pill, layer, toast);

  // --- State ---
  let mode = 'command';
  let voiceState = 'idle';
  let hasOverlay = false;
  let toastTimer = null;
  let hidePillTimer = null;
  let pillWasShowing = false;

  const MODE_LABELS = {
    command: 'أوامر · CMD',
    dictation: 'إملاء · DICT',
    sleep: 'سكون · SLEEP',
  };

  const notifyLayout = () => { try { api.onLayoutChange?.(); } catch {} };

  function syncPill() {
    clearTimeout(hidePillTimer);
    modeBtn.dataset.mode = mode;
    modeBtn.textContent = MODE_LABELS[mode] || mode.toUpperCase();
    sleepBtn.textContent = mode === 'sleep' ? 'Wake' : 'Sleep';
    const listening = voiceState === 'listening' || voiceState === 'processing';
    const persistent = mode === 'dictation' || mode === 'sleep';
    const show = listening || persistent || !!textEl.textContent;
    pill.classList.toggle('show', show);
    if (show && !pillWasShowing && !listening && !persistent) Roamie.sfx?.play?.('hud_open');
    pillWasShowing = show;
    if (show && !listening && !persistent) {
      hidePillTimer = setTimeout(() => {
        textEl.textContent = '';
        pill.classList.remove('show');
        notifyLayout();
      }, 2600);
    }
    notifyLayout();
  }

  function clearOverlay() {
    layer.innerHTML = '';
    layer.classList.remove('show');
    hasOverlay = false;
  }

  function showHints(items = []) {
    clearOverlay();
    const o = Roamie.origin ?? { x: 0, y: 0 };
    for (const item of items) {
      const cx = (item.x ?? 0) + (item.w ?? 0) / 2 - o.x;
      const cy = (item.y ?? 0) + (item.h ?? 0) / 2 - o.y;
      if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) continue;
      const badge = document.createElement('div');
      badge.className = 'jvh-hint';
      badge.style.left = `${Math.round(cx)}px`;
      badge.style.top = `${Math.round(cy)}px`;
      badge.textContent = String(item.index);
      layer.appendChild(badge);
    }
    if (layer.childElementCount > 0) {
      layer.classList.add('show');
      hasOverlay = true;
    }
  }

  function showGrid(bounds) {
    clearOverlay();
    const o = Roamie.origin ?? { x: 0, y: 0 };
    const x = (bounds?.x ?? o.x) - o.x;
    const y = (bounds?.y ?? o.y) - o.y;
    const w = bounds?.w ?? window.innerWidth;
    const h = bounds?.h ?? window.innerHeight;
    const box = document.createElement('div');
    box.className = 'jvh-grid-box';
    box.style.left = `${Math.round(x)}px`;
    box.style.top = `${Math.round(y)}px`;
    box.style.width = `${Math.round(w)}px`;
    box.style.height = `${Math.round(h)}px`;
    for (let i = 1; i <= 9; i++) {
      const cell = document.createElement('div');
      cell.className = 'jvh-grid-cell';
      const num = document.createElement('span');
      num.className = 'jvh-grid-num';
      num.textContent = String(i);
      cell.appendChild(num);
      box.appendChild(cell);
    }
    layer.appendChild(box);
    layer.classList.add('show');
    hasOverlay = true;
  }

  function showToast({ text = '', tone = 'ok', undoable = false } = {}) {
    clearTimeout(toastTimer);
    if (!text) {
      toast.classList.remove('show');
      notifyLayout();
      return;
    }
    toast.dataset.tone = tone;
    toastText.textContent = text;
    undoBtn.style.display = undoable ? '' : 'none';
    toast.classList.add('show');
    if (tone === 'ok') Roamie.sfx?.play?.('confirm');
    else if (tone === 'error') Roamie.sfx?.play?.('deny');
    notifyLayout();
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
      notifyLayout();
    }, 4000);
  }

  modeBtn.addEventListener('click', () => {
    const next = mode === 'dictation' ? 'command' : 'dictation';
    api.send?.({ type: 'voice_action', action: 'set_mode', mode: next });
  });
  sleepBtn.addEventListener('click', () => {
    const next = mode === 'sleep' ? 'command' : 'sleep';
    api.send?.({ type: 'voice_action', action: 'set_mode', mode: next });
  });
  undoBtn.addEventListener('click', () => {
    api.send?.({ type: 'voice_action', action: 'undo' });
    toast.classList.remove('show');
    notifyLayout();
  });

  const rectOf = (el) => {
    if (!el.classList.contains('show')) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? [r.left, r.top, r.width, r.height] : null;
  };

  const api = {
    send: null,
    onLayoutChange: null,
    get hasOverlay() { return hasOverlay; },
    clearOverlay,
    onEsc() {
      if (!hasOverlay) return false;
      clearOverlay();
      api.send?.({ type: 'voice_action', action: 'dismiss_overlay' });
      return true;
    },
    onMessage(m) {
      if (!m) return;
      if (m.kind === 'voice_mode' && m.mode) {
        mode = m.mode;
        syncPill();
      } else if (m.kind === 'voice_overlay') {
        if (m.action === 'show_hints') showHints(m.items || []);
        else if (m.action === 'show_grid') showGrid(m.bounds || null);
        else if (m.action === 'hide_hints' || m.action === 'hide_grid' || m.action === 'clear') clearOverlay();
      } else if (m.kind === 'voice_toast') {
        showToast(m);
      } else if (m.kind === 'voice') {
        if (m.type === 'state') {
          voiceState = m.state || 'idle';
          if (voiceState === 'idle') meterBar.style.width = '0%';
          syncPill();
        } else if (m.type === 'level') {
          const pct = Math.max(0, Math.min(100, Math.round((Number(m.v) || 0) * 100)));
          meterBar.style.width = `${pct}%`;
        } else if (m.type === 'partial' || m.type === 'final') {
          textEl.textContent = String(m.text || '').trim();
          syncPill();
        }
      }
    },
  };

  Roamie.voiceHud = api;
  Roamie.voiceHudRects = () => [rectOf(pill), rectOf(toast)].filter(Boolean);
  Roamie.voiceHudHit = (x, y) => Roamie.voiceHudRects().some(([rx, ry, rw, rh]) => x >= rx && x <= rx + rw && y >= ry && y <= ry + rh);
})();

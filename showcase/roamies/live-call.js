// Live Screen Call Overlay HUD: compact floating pill with always-visible red LIVE indicator,
// Mic Mute + level meter, Screen Pause/Resume, End Call, collapsible live captions, and warning/error toast.
// Follows ask-bar.js / agent-panel.js design language (Martian Mono, dark glass, notched pixel border, R.theme).
// Registers Roamie.liveCallRect() for Linux click-through (set_hit_rects in host.js) and Roamie.liveCallHit(x, y).
(() => {
  const R = (window.Roamie = window.Roamie || {});

  const formatTimer = (ms) => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  R.liveCallFormatTimer = formatTimer;
  if (typeof document === 'undefined') return;

  const css = `
.lc-wrap {
  --ink: #e8fffa; --ink-2: #b4d8d1; --ink-3: #8ab8b0; --accent: #78ffe2;
  --line-hi: #2f7c74; --line-hot: #4fbfa9; --live: #ff4d5a; --warn: #ffb020; --s: 2px;
  --notch: polygon(
    calc(var(--s) * 2) 0, calc(100% - var(--s) * 2) 0, calc(100% - var(--s) * 2) var(--s), calc(100% - var(--s)) var(--s),
    calc(100% - var(--s)) calc(var(--s) * 2), 100% calc(var(--s) * 2), 100% calc(100% - var(--s) * 2),
    calc(100% - var(--s)) calc(100% - var(--s) * 2), calc(100% - var(--s)) calc(100% - var(--s)),
    calc(100% - var(--s) * 2) calc(100% - var(--s)), calc(100% - var(--s) * 2) 100%, calc(var(--s) * 2) 100%,
    calc(var(--s) * 2) calc(100% - var(--s)), var(--s) calc(100% - var(--s)), var(--s) calc(100% - var(--s) * 2),
    0 calc(100% - var(--s) * 2), 0 calc(var(--s) * 2), var(--s) calc(var(--s) * 2), var(--s) var(--s), calc(var(--s) * 2) var(--s));
  position: fixed; left: 0; top: 0; z-index: 8; display: flex; flex-direction: column; align-items: center; gap: 6px;
  max-width: min(600px, calc(100vw - 24px)); font: 500 12px/1.35 "Martian Mono", ui-monospace, Menlo, monospace;
  color: var(--ink); opacity: 0; visibility: hidden; pointer-events: none; will-change: transform;
  transition: opacity .16s cubic-bezier(.2, .8, .2, 1), visibility 0s .16s;
  -webkit-user-select: none; user-select: none;
}
.lc-wrap.on { opacity: 1; visibility: visible; pointer-events: auto; transition: opacity .16s cubic-bezier(.2, .8, .2, 1); }

.lc-frame {
  padding: 2px; background: var(--line-hot); clip-path: var(--notch); box-sizing: border-box;
}
.lc-frame.live { background: var(--live); }
.lc-frame.privacy { background: var(--warn); }
.lc-frame.paused { background: var(--line-hi); }

.lc-pill {
  display: flex; align-items: center; gap: 8px; padding: 6px 10px;
  background: rgba(5, 18, 20, .96); color: var(--ink); clip-path: var(--notch);
}
.lc-pill.hidden { display: none; }

.lc-status {
  display: inline-flex; align-items: center; gap: 7px; padding-right: 4px; cursor: grab; white-space: nowrap;
}
.lc-status:active { cursor: grabbing; }
.lc-dot {
  width: 8px; height: 8px; flex: none; background: var(--live);
  box-shadow: 0 0 8px var(--live);
}
.lc-dot.pulse { animation: lcPulse 1.3s ease-in-out infinite; }
.lc-dot.privacy { background: var(--warn); box-shadow: 0 0 8px var(--warn); animation: none; }
.lc-dot.paused { background: var(--ink-3); box-shadow: none; animation: none; }
.lc-dot.sync { background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: lcPulse 1.1s ease-in-out infinite; }

.lc-badge { font-weight: 700; font-size: 11px; letter-spacing: .04em; color: var(--ink); max-width: 190px; overflow: hidden; text-overflow: ellipsis; }
.lc-timer { font-size: 11px; color: var(--ink-2); font-variant-numeric: tabular-nums; }

.lc-sep { width: 1px; height: 16px; background: rgba(120, 255, 226, .22); flex: none; }
.lc-hints { font-size: 8.5px; color: var(--ink-3); margin-top: 3px; text-align: center; letter-spacing: .02em; }

.lc-btns { display: inline-flex; align-items: center; gap: 5px; }
.lc-btn {
  position: relative; display: inline-flex; align-items: center; gap: 5px; height: 26px; min-width: 28px; padding: 0 8px;
  border: 1px solid rgba(120, 255, 226, .28); background: rgba(12, 34, 38, .92); color: var(--ink);
  font: 600 11px/1 "Martian Mono", ui-monospace, Menlo, monospace; cursor: pointer; white-space: nowrap;
}
.lc-btn:hover { border-color: var(--accent); background: rgba(20, 52, 58, .95); }
.lc-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.lc-btn.off { border-color: rgba(255, 176, 32, .55); color: #ffd480; background: rgba(54, 34, 8, .78); }
.lc-btn.active { border-color: var(--accent); color: var(--accent); }
.lc-btn.end {
  border-color: var(--live); background: rgba(145, 22, 34, .92); color: #fff4f5; font-weight: 700;
}
.lc-btn.end:hover { background: rgba(196, 28, 44, .96); border-color: #ff8089; }

.lc-meter {
  width: 20px; height: 6px; background: rgba(255, 255, 255, .14); overflow: hidden; display: inline-block;
}
.lc-meter-fill {
  display: block; height: 100%; width: 0%; background: var(--accent); transition: width .07s linear;
}
.lc-btn.off .lc-meter-fill { background: var(--ink-3); width: 0% !important; }

.lc-caps-frame {
  width: 100%; padding: 2px; background: var(--line-hi); clip-path: var(--notch); box-sizing: border-box;
  opacity: 1; transition: opacity .3s ease;
}
.lc-caps-frame.hidden { display: none; }
.lc-caps-frame.stale { opacity: .35; }
.lc-caps {
  display: flex; flex-direction: column; gap: 4px; padding: 7px 11px;
  background: rgba(5, 18, 20, .93); clip-path: var(--notch); font-size: 11.5px; line-height: 1.4;
}
.lc-line { display: flex; gap: 6px; align-items: baseline; }
.lc-role { flex: none; font-size: 10px; font-weight: 700; text-transform: uppercase; color: var(--accent); }
.lc-role.user { color: var(--ink-3); }
.lc-text { flex: 1; min-width: 0; color: var(--ink); word-break: break-word; }
.lc-tool-pill {
  display: inline-flex; align-items: center; gap: 6px; align-self: flex-start;
  padding: 2px 7px; border: 1px solid rgba(120, 255, 226, .35); background: rgba(16, 48, 52, .85);
  color: var(--accent); font-size: 10.5px;
}

.lc-toast-frame {
  width: 100%; padding: 2px; background: var(--warn); clip-path: var(--notch); box-sizing: border-box;
}
.lc-toast-frame.error { background: var(--live); }
.lc-toast-frame.hidden { display: none; }
.lc-toast {
  display: flex; align-items: flex-start; gap: 8px; padding: 8px 11px;
  background: rgba(5, 18, 20, .97); clip-path: var(--notch); font-size: 11.5px;
}
.lc-toast-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.lc-toast-msg { color: var(--ink); font-weight: 600; }
.lc-toast-rem { color: var(--ink-2); font-size: 11px; }
.lc-toast-x {
  flex: none; width: 24px; height: 24px; padding: 0; border: 1px solid rgba(255, 255, 255, .24);
  background: transparent; color: var(--ink); font: 700 12px/1 monospace; cursor: pointer;
}
.lc-toast-x:hover { border-color: var(--accent); color: var(--accent); }

@keyframes lcPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .45; transform: scale(.86); }
}
@media (prefers-reduced-motion: reduce) {
  .lc-wrap, .lc-wrap.on, .lc-caps-frame, .lc-meter-fill { transition: none; }
  .lc-dot.pulse, .lc-dot.sync { animation: none; }
}
@media (forced-colors: active) {
  .lc-frame, .lc-caps-frame, .lc-toast-frame { clip-path: none; padding: 0; border: 2px solid CanvasText; }
  .lc-pill, .lc-caps, .lc-toast { clip-path: none; }
  .lc-dot { box-shadow: none; background: CanvasText; }
  .lc-btn.active, .lc-btn[aria-pressed="true"] { border: 2px solid CanvasText; }
}
`;

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let st = {
    state: 'idle',
    micMuted: false,
    screenPaused: false,
    privacyPaused: false,
    privacyReason: null,
    speaking: false,
    modelThinking: false,
    videoEnabled: true,
    audioEnabled: true,
    screenMode: 'all',
    screenCount: 0,
    startedAt: null,
  };

  let captionsOpen = true;
  let captions = []; // [{ role, text, final }]
  let activeTools = new Map(); // id -> { name, detail }
  let toast = null; // { kind: 'warning' | 'error', message, remediation }
  let toastTimer = null;
  let staleTimer = null;
  let clockTimer = null;
  let lastEscAt = 0;
  let pos = null; // custom dragged [x, y], null = top-center inside R.safe

  let wrap, frame, pill, statusEl, dot, badge, timerEl, micBtn, micLabel, meterFill, screenBtn, modeBtn, ccBtn, endBtn;
  let capsFrame, capsEl, toastFrame, toastMsg, toastRem, toastClose;

  const safeBounds = () => {
    const S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
    return { l: S.left + 12, t: S.top + 12, r: innerWidth - S.right - 12, b: innerHeight - S.bottom - 12 };
  };

  const clampPos = (x, y) => {
    const B = safeBounds();
    const w = wrap?.offsetWidth || 360;
    const h = wrap?.offsetHeight || 42;
    return [
      Math.round(Math.max(B.l, Math.min(x, Math.max(B.l, B.r - w)))),
      Math.round(Math.max(B.t, Math.min(y, Math.max(B.t, B.b - h)))),
    ];
  };

  const place = () => {
    if (!wrap) return;
    const B = safeBounds();
    const w = wrap.offsetWidth || 360;
    const target = pos ? clampPos(pos[0], pos[1]) : clampPos((B.l + B.r - w) / 2, B.t);
    wrap.style.transform = `translate(${target[0]}px, ${target[1]}px)`;
  };

  const notifyLayout = () => {
    place();
    api.onLayoutChange?.();
    requestAnimationFrame(() => {
      place();
      api.onLayoutChange?.();
    });
  };

  const syncTheme = () => {
    const pal = R.theme?.palette;
    if (!pal || !wrap) return;
    wrap.style.setProperty('--accent', pal.ACC);
    wrap.style.setProperty('--line-hot', pal.ACC);
    wrap.style.setProperty('--line-hi', pal.MID);
    wrap.style.setProperty('--ink', pal.TEXT);
    wrap.style.setProperty('--ink-3', pal.DIM);
  };
  R.theme?.on?.(syncTheme);

  const isCallVisible = () => st.state !== 'idle';
  const isHudVisible = () => isCallVisible() || !!toast;

  const build = () => {
    if (wrap) return;
    wrap = document.createElement('div');
    wrap.className = 'lc-wrap';
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'Live Screen Call');

    frame = document.createElement('div');
    frame.className = 'lc-frame live';

    pill = document.createElement('div');
    pill.className = 'lc-pill';

    statusEl = document.createElement('div');
    statusEl.className = 'lc-status';
    statusEl.title = 'Drag to move';

    dot = document.createElement('span');
    dot.className = 'lc-dot pulse';
    dot.setAttribute('aria-hidden', 'true');

    badge = document.createElement('span');
    badge.className = 'lc-badge';
    badge.textContent = 'LIVE SCREEN';

    timerEl = document.createElement('span');
    timerEl.className = 'lc-timer';
    timerEl.textContent = '00:00';

    statusEl.append(dot, badge, timerEl);

    // Dragging the status badge repositions the HUD inside safe bounds.
    let drag = null;
    statusEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const r = wrap.getBoundingClientRect();
      drag = { ox: e.clientX - r.left, oy: e.clientY - r.top };
      statusEl.setPointerCapture?.(e.pointerId);
    });
    statusEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      pos = clampPos(e.clientX - drag.ox, e.clientY - drag.oy);
      wrap.style.transform = `translate(${pos[0]}px, ${pos[1]}px)`;
    });
    const endDrag = () => { if (drag) { drag = null; notifyLayout(); } };
    statusEl.addEventListener('pointerup', endDrag);
    statusEl.addEventListener('pointercancel', endDrag);

    const sep = document.createElement('span');
    sep.className = 'lc-sep';
    sep.setAttribute('aria-hidden', 'true');

    const btns = document.createElement('div');
    btns.className = 'lc-btns';

    micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.className = 'lc-btn';
    micBtn.setAttribute('aria-label', 'Mute microphone');
    micBtn.setAttribute('aria-pressed', 'false');
    micLabel = document.createElement('span');
    micLabel.textContent = 'MIC';
    const meter = document.createElement('span');
    meter.className = 'lc-meter';
    meter.setAttribute('aria-hidden', 'true');
    meterFill = document.createElement('span');
    meterFill.className = 'lc-meter-fill';
    meter.append(meterFill);
    micBtn.append(micLabel, meter);
    micBtn.addEventListener('click', () => {
      api.send?.({ type: 'live_call_toggle_mic', muted: !st.micMuted });
    });

    screenBtn = document.createElement('button');
    screenBtn.type = 'button';
    screenBtn.className = 'lc-btn';
    screenBtn.textContent = 'PAUSE';
    screenBtn.setAttribute('aria-label', 'Pause screen sharing');
    screenBtn.setAttribute('aria-pressed', 'false');
    screenBtn.addEventListener('click', () => {
      api.send?.({ type: 'live_call_toggle_screen', paused: !st.screenPaused });
    });

    modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'lc-btn';
    modeBtn.textContent = 'ALL';
    modeBtn.setAttribute('aria-label', 'Switch between all screens and single screen');
    modeBtn.setAttribute('aria-pressed', 'false');
    modeBtn.addEventListener('click', () => {
      const next = st.screenMode === 'single' ? 'all' : 'single';
      api.send?.({ type: 'live_call_set_screen_mode', mode: next });
    });

    ccBtn = document.createElement('button');
    ccBtn.type = 'button';
    ccBtn.className = 'lc-btn active';
    ccBtn.textContent = 'CC';
    ccBtn.setAttribute('aria-label', 'Toggle live captions');
    ccBtn.setAttribute('aria-expanded', 'true');
    ccBtn.setAttribute('aria-pressed', 'true');
    ccBtn.addEventListener('click', () => {
      captionsOpen = !captionsOpen;
      renderCaptions();
      notifyLayout();
    });

    endBtn = document.createElement('button');
    endBtn.type = 'button';
    endBtn.className = 'lc-btn end';
    endBtn.textContent = 'END';
    endBtn.setAttribute('aria-label', 'End Live Screen Call');
    endBtn.addEventListener('click', () => {
      api.send?.({ type: 'live_call_stop' });
    });

    btns.append(micBtn, screenBtn, modeBtn, ccBtn, endBtn);
    pill.append(statusEl, sep, btns);
    frame.append(pill);

    const hints = document.createElement('div');
    hints.className = 'lc-hints';
    hints.setAttribute('aria-hidden', 'true');
    hints.textContent = 'M · mic   P · pause   Esc · end call';
    frame.append(hints);

    capsFrame = document.createElement('div');
    capsFrame.className = 'lc-caps-frame hidden';
    capsEl = document.createElement('div');
    capsEl.className = 'lc-caps';
    capsEl.setAttribute('aria-live', 'polite');
    capsEl.setAttribute('aria-atomic', 'false');
    capsEl.setAttribute('aria-relevant', 'additions text');
    capsFrame.append(capsEl);

    toastFrame = document.createElement('div');
    toastFrame.className = 'lc-toast-frame hidden';
    const toastEl = document.createElement('div');
    toastEl.className = 'lc-toast';
    toastEl.setAttribute('role', 'status');
    const toastBody = document.createElement('div');
    toastBody.className = 'lc-toast-body';
    toastMsg = document.createElement('div');
    toastMsg.className = 'lc-toast-msg';
    toastRem = document.createElement('div');
    toastRem.className = 'lc-toast-rem';
    toastBody.append(toastMsg, toastRem);
    toastClose = document.createElement('button');
    toastClose.type = 'button';
    toastClose.className = 'lc-toast-x';
    toastClose.textContent = '×';
    toastClose.setAttribute('aria-label', 'Dismiss notice');
    toastClose.addEventListener('click', () => clearToast());
    toastEl.append(toastBody, toastClose);
    toastFrame.append(toastEl);

    wrap.append(frame, capsFrame, toastFrame);
    document.body.appendChild(wrap);
    syncTheme();
    addEventListener('resize', place);
  };

  const clearToast = () => {
    clearTimeout(toastTimer);
    toastTimer = null;
    toast = null;
    render();
  };

  const showToast = (kind, message, remediation = null) => {
    build();
    clearTimeout(toastTimer);
    toast = { kind, message: String(message || ''), remediation: remediation ? String(remediation) : '' };
    toastTimer = setTimeout(clearToast, kind === 'error' ? 18_000 : 10_000);
    render();
  };

  const updateClock = () => {
    if (!timerEl) return;
    if (st.startedAt && isCallVisible()) {
      timerEl.textContent = formatTimer(Date.now() - st.startedAt);
    } else {
      timerEl.textContent = '00:00';
    }
  };

  const syncClock = () => {
    if (isCallVisible() && !clockTimer) {
      updateClock();
      clockTimer = setInterval(updateClock, 1000);
    } else if (!isCallVisible() && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };

  const renderCaptions = () => {
    if (!capsFrame || !capsEl) return;
    ccBtn?.classList.toggle('active', captionsOpen);
    ccBtn?.setAttribute('aria-expanded', String(captionsOpen));
    ccBtn?.setAttribute('aria-pressed', String(captionsOpen));
    const hasTools = activeTools.size > 0;
    const hasLines = captions.length > 0;
    if (!isCallVisible() || !captionsOpen || (!hasLines && !hasTools)) {
      capsFrame.classList.add('hidden');
      return;
    }
    capsFrame.classList.remove('hidden');
    capsEl.textContent = '';
    for (const line of captions.slice(-2)) {
      const row = document.createElement('div');
      row.className = 'lc-line';
      const role = document.createElement('span');
      role.className = `lc-role ${line.role === 'user' ? 'user' : 'model'}`;
      role.textContent = line.role === 'user' ? 'YOU' : 'JARVIS';
      const text = document.createElement('span');
      text.className = 'lc-text';
      text.setAttribute('dir', 'auto');
      text.textContent = line.text;
      row.append(role, text);
      capsEl.append(row);
    }
    for (const tool of activeTools.values()) {
      const tp = document.createElement('div');
      tp.className = 'lc-tool-pill';
      tp.textContent = tool.detail ? `${tool.name}: ${tool.detail}…` : `${tool.name}…`;
      capsEl.append(tp);
    }
  };

  const render = () => {
    if (!wrap && !isHudVisible()) return;
    build();
    const visible = isHudVisible();
    wrap.classList.toggle('on', visible);

    const callOn = isCallVisible();
    frame.style.display = callOn ? '' : 'none';
    pill.classList.toggle('hidden', !callOn);

    if (callOn) {
      const liveScreen = st.state === 'active' && !st.screenPaused && !st.privacyPaused;
      frame.className = 'lc-frame';
      dot.className = 'lc-dot';

      if (st.state === 'starting') {
        dot.classList.add('sync');
        badge.textContent = 'CONNECTING…';
      } else if (st.state === 'reconnecting') {
        dot.classList.add('sync');
        badge.textContent = 'RECONNECTING…';
      } else if (st.state === 'stopping') {
        dot.classList.add('paused');
        badge.textContent = 'ENDING…';
      } else if (st.privacyPaused) {
        frame.classList.add('privacy');
        dot.classList.add('privacy');
        badge.textContent = `PAUSED · ${st.privacyReason || 'Private'}`;
      } else if (st.screenPaused) {
        frame.classList.add('paused');
        dot.classList.add('paused');
        badge.textContent = 'SCREEN PAUSED';
      } else if (liveScreen) {
        frame.classList.add('live');
        dot.classList.add('pulse');
        if (st.videoEnabled === false) badge.textContent = 'LIVE VOICE';
        else if (Number(st.screenCount) > 1) badge.textContent = `LIVE · ${st.screenCount} SCREENS`;
        else badge.textContent = 'LIVE SCREEN';
      }

      micBtn.classList.toggle('off', !!st.micMuted);
      micBtn.setAttribute('aria-pressed', String(!!st.micMuted));
      micBtn.setAttribute('aria-label', st.micMuted ? 'Unmute microphone' : 'Mute microphone');
      micLabel.textContent = st.micMuted ? 'MUTED' : 'MIC';

      screenBtn.style.display = st.videoEnabled === false ? 'none' : '';
      screenBtn.classList.toggle('off', !!st.screenPaused);
      screenBtn.setAttribute('aria-pressed', String(!!st.screenPaused));
      screenBtn.setAttribute('aria-label', st.screenPaused ? 'Resume screen sharing' : 'Pause screen sharing');
      screenBtn.textContent = st.screenPaused ? 'RESUME' : 'PAUSE';

      const isSingle = st.screenMode === 'single';
      modeBtn.style.display = st.videoEnabled === false ? 'none' : '';
      modeBtn.classList.toggle('active', !isSingle);
      modeBtn.textContent = isSingle ? '1 SCR' : (Number(st.screenCount) > 1 ? `ALL·${st.screenCount}` : 'ALL');
      modeBtn.title = isSingle
        ? 'Single screen mode (click to switch to all screens)'
        : 'All screens mode (click to switch to single screen)';
      modeBtn.setAttribute('aria-label', modeBtn.title);
      modeBtn.setAttribute('aria-pressed', String(!isSingle));
    }

    renderCaptions();

    if (toast) {
      toastFrame.classList.remove('hidden');
      toastFrame.classList.toggle('error', toast.kind === 'error');
      toastMsg.textContent = toast.message;
      toastRem.textContent = toast.remediation;
      toastRem.style.display = toast.remediation ? '' : 'none';
      toastEl.setAttribute('role', toast.kind === 'error' ? 'alert' : 'status');
      toastEl.setAttribute('aria-live', toast.kind === 'error' || toast.kind === 'warning' ? 'assertive' : 'polite');
    } else {
      toastFrame.classList.add('hidden');
    }

    syncClock();
    notifyLayout();
  };

  const pushTranscript = (role, text, final) => {
    const clean = String(text ?? '').trim();
    if (!clean) return;
    const prev = captions[captions.length - 1];
    if (prev && prev.role === role && !prev.final) {
      // Append streaming deltas cleanly or replace if prefix matches.
      if (clean.startsWith(prev.text)) prev.text = clean;
      else prev.text = `${prev.text}${prev.text.endsWith(' ') || clean.startsWith(' ') ? '' : ' '}${clean}`.trim();
      if (final) prev.final = true;
    } else {
      captions.push({ role, text: clean, final: !!final });
      if (captions.length > 4) captions = captions.slice(-4);
    }
    capsFrame?.classList.remove('stale');
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
      capsFrame?.classList.add('stale');
    }, 6000);
    renderCaptions();
    notifyLayout();
  };

  const api = {
    send: null,
    onLayoutChange: null,
    get isActive() { return isCallVisible(); },
    get isVisible() { return isHudVisible(); },
    getState() { return { ...st }; },
    onEsc() {
      if (!isCallVisible()) return false;
      const now = performance.now();
      if (now - lastEscAt < 900) {
        lastEscAt = 0;
        api.send?.({ type: 'live_call_stop' });
        return true;
      }
      lastEscAt = now;
      showToast('warning', 'Press Esc again to end Live Screen Call.');
      return true;
    },
    onMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'state': {
          const wasIdle = st.state === 'idle';
          st = { ...st, ...msg };
          if (st.state === 'starting' && wasIdle) {
            captions = [];
            activeTools.clear();
            if (toast?.kind === 'error') clearToast();
          }
          if (st.state === 'idle') {
            captions = [];
            activeTools.clear();
            clearTimeout(staleTimer);
            staleTimer = null;
          }
          render();
          break;
        }
        case 'transcript':
          pushTranscript(msg.role === 'user' ? 'user' : 'model', msg.text, !!msg.final);
          break;
        case 'level':
          if (msg.source === 'mic' && meterFill) {
            const pct = st.micMuted ? 0 : Math.min(100, Math.max(0, Math.round((Number(msg.level) || 0) * 180)));
            meterFill.style.width = `${pct}%`;
          }
          break;
        case 'tool':
          if (msg.status === 'running') {
            activeTools.set(msg.id || msg.name, { name: msg.name || 'tool', detail: msg.detail || '' });
          } else {
            activeTools.delete(msg.id || msg.name);
          }
          renderCaptions();
          notifyLayout();
          break;
        case 'warning':
          showToast('warning', msg.message, msg.remediation || null);
          break;
        case 'error':
          showToast('error', msg.message || 'Live Screen Call error.', msg.remediation || null);
          break;
      }
    },
  };

  R.liveCall = api;
  R.liveCallRect = () => {
    if (!wrap || !isHudVisible()) return null;
    const r = wrap.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return [r.left, r.top, r.width, r.height];
  };
  R.liveCallHit = (x, y) => {
    const r = R.liveCallRect();
    return !!r && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
  };
})();

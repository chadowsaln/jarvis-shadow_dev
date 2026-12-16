// Agent Cursor overlay for JARVIS V2 (desktop takeover visualization).
// - Pure zero-dep IIFE attaching window.Roamie.agentCursor.
// - Shows a glowing cyan reticle + "JARVIS" pill where the agent is acting.
// - Every element is pointer-events:none so Linux/Wayland hit-rects never block clicks.
// - Zero idle rAF loops; auto-hides after inactivity.
// - Instant human takeover: Escape or a real pointer move (>24px, >120ms after agent cmd)
//   hides the cursor, shows a brief toast, and emits { type: 'agent_takeover', reason }.
(() => {
  const R = (window.Roamie = window.Roamie || {});

  const MOVE_THRESHOLD_PX = 24;
  const IGNORE_MS = 120;
  const IDLE_HIDE_MS = 2000;

  function shouldTriggerTakeover({ active, lastCommandAt, now, lastX, lastY, clientX, clientY }) {
    if (!active) return false;
    const t = Number(now) - Number(lastCommandAt);
    if (!(t > IGNORE_MS)) return false;
    const dx = Number(clientX) - Number(lastX);
    const dy = Number(clientY) - Number(lastY);
    return Math.hypot(dx, dy) > MOVE_THRESHOLD_PX;
  }

  R.agentCursorMeta = { MOVE_THRESHOLD_PX, IGNORE_MS, IDLE_HIDE_MS, shouldTriggerTakeover };
  if (typeof document === 'undefined') return;

  const STYLE_ID = 'jarvis-agent-cursor-style';
  if (!document.getElementById(STYLE_ID)) {
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = `
      .jac-wrap {
        position: fixed; left: 0; top: 0; z-index: 9400;
        pointer-events: none !important;
        opacity: 0;
        transition: transform 110ms cubic-bezier(.2, .85, .25, 1), opacity 140ms ease;
        will-change: transform, opacity;
      }
      .jac-wrap.on { opacity: 1; }
      .jac-reticle {
        position: absolute; left: 0; top: 0;
        width: 28px; height: 28px; margin-left: -14px; margin-top: -14px;
        border-radius: 50%;
        border: 2px solid rgba(120, 255, 226, 0.95);
        box-shadow: 0 0 10px rgba(120, 255, 226, 0.85), 0 0 22px rgba(120, 255, 226, 0.45), inset 0 0 8px rgba(120, 255, 226, 0.35);
        background: radial-gradient(circle, rgba(120, 255, 226, 0.28) 0%, rgba(120, 255, 226, 0.08) 45%, transparent 70%);
        pointer-events: none !important;
      }
      .jac-reticle::before, .jac-reticle::after {
        content: ""; position: absolute; background: rgba(120, 255, 226, 0.9);
        box-shadow: 0 0 6px rgba(120, 255, 226, 0.8);
        pointer-events: none !important;
      }
      .jac-reticle::before { left: 50%; top: -5px; width: 2px; height: 38px; transform: translateX(-50%); }
      .jac-reticle::after { top: 50%; left: -5px; height: 2px; width: 38px; transform: translateY(-50%); }
      .jac-label {
        position: absolute; left: 16px; top: 14px;
        padding: 3px 7px; border-radius: 999px;
        font: 700 9px/1 "Martian Mono", ui-monospace, Menlo, monospace;
        letter-spacing: 0.08em; text-transform: uppercase;
        color: #eafffb;
        background: rgba(6, 24, 28, 0.88);
        border: 1px solid rgba(120, 255, 226, 0.55);
        box-shadow: 0 0 10px rgba(120, 255, 226, 0.35);
        white-space: nowrap;
        pointer-events: none !important;
      }
      .jac-ripple {
        position: absolute; left: 0; top: 0;
        width: 18px; height: 18px; margin-left: -9px; margin-top: -9px;
        border-radius: 50%;
        border: 2px solid rgba(120, 255, 226, 0.9);
        box-shadow: 0 0 10px rgba(120, 255, 226, 0.6);
        opacity: 0; transform: scale(0.4);
        pointer-events: none !important;
      }
      .jac-ripple.go { animation: jacRipple 420ms ease-out forwards; }
      @keyframes jacRipple {
        0% { opacity: 0.95; transform: scale(0.4); }
        100% { opacity: 0; transform: scale(2.8); }
      }
      .jac-toast {
        position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(8px);
        padding: 8px 14px; border-radius: 8px;
        font: 600 11px/1.2 "Martian Mono", ui-monospace, Menlo, monospace;
        letter-spacing: 0.02em;
        color: #eafffb;
        background: rgba(10, 22, 26, 0.94);
        border: 1px solid rgba(120, 255, 226, 0.45);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4), 0 0 12px rgba(120, 255, 226, 0.2);
        opacity: 0;
        transition: opacity 160ms ease, transform 160ms ease;
        pointer-events: none !important;
        z-index: 9401;
      }
      .jac-toast.on { opacity: 1; transform: translateX(-50%) translateY(0); }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  const wrap = document.createElement('div');
  wrap.className = 'jac-wrap';
  wrap.style.pointerEvents = 'none';

  const reticle = document.createElement('div');
  reticle.className = 'jac-reticle';
  reticle.style.pointerEvents = 'none';

  const ripple = document.createElement('div');
  ripple.className = 'jac-ripple';
  ripple.style.pointerEvents = 'none';

  const label = document.createElement('div');
  label.className = 'jac-label';
  label.style.pointerEvents = 'none';
  label.textContent = 'JARVIS';

  wrap.append(ripple, reticle, label);
  (document.body || document.documentElement).appendChild(wrap);

  const toast = document.createElement('div');
  toast.className = 'jac-toast';
  toast.style.pointerEvents = 'none';
  toast.textContent = 'Paused — you have control';
  (document.body || document.documentElement).appendChild(toast);

  let active = false;
  let lastX = 0;
  let lastY = 0;
  let lastCommandAt = 0;
  let idleTimer = null;
  let toastTimer = null;

  function clearIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  function hideCursor() {
    wrap.classList.remove('on');
  }

  function showCursor() {
    wrap.classList.add('on');
  }

  function scheduleIdleHide() {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      active = false;
      hideCursor();
      idleTimer = null;
    }, IDLE_HIDE_MS);
  }

  function showToast(msg) {
    toast.textContent = msg || 'Paused — you have control';
    toast.classList.add('on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('on');
      toastTimer = null;
    }, 1800);
  }

  function hideToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    toast.classList.remove('on');
  }

  function triggerRipple() {
    ripple.classList.remove('go');
    // Force reflow so the animation can restart on rapid clicks.
    void ripple.offsetWidth;
    ripple.classList.add('go');
  }

  function deactivate(reason, notify) {
    if (!active) return;
    active = false;
    clearIdleTimer();
    hideCursor();
    if (notify) {
      showToast('Paused — you have control');
      api.send?.({ type: 'agent_takeover', reason: reason || 'user' });
    }
  }

  const api = {
    send: null,
    get isActive() { return active; },
    onMessage(m) {
      if (!m || m.kind !== 'agent_cursor') return;
      const action = m.action;
      if (action === 'hide') {
        active = false;
        clearIdleTimer();
        hideCursor();
        return;
      }
      lastX = Number(m.x) || 0;
      lastY = Number(m.y) || 0;
      lastCommandAt = Date.now();
      active = true;
      wrap.style.transform = `translate3d(${Math.round(lastX)}px, ${Math.round(lastY)}px, 0)`;
      showCursor();
      label.textContent = m.label || 'JARVIS';
      if (action === 'click') triggerRipple();
      scheduleIdleHide();
    },
    hide() {
      active = false;
      clearIdleTimer();
      hideCursor();
      hideToast();
    },
  };

  window.addEventListener('pointermove', (e) => {
    if (!active) return;
    if (!shouldTriggerTakeover({
      active,
      lastCommandAt,
      now: Date.now(),
      lastX,
      lastY,
      clientX: e.clientX,
      clientY: e.clientY,
    })) return;
    deactivate('pointermove', true);
  }, { passive: true });

  window.addEventListener('keydown', (e) => {
    if (!active) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      deactivate('escape', true);
    }
  });

  R.agentCursor = api;
})();

// The panel that opens from the menu bar or tray icon: a sidebar of pages. Home (what's going on) and Memory,
// then a page per group of settings: Model, Appearance, Voice, Behavior and About, and What's new.
// The sidecar owns every value: it sends the whole state when the panel opens and after each change, and the
// panel sends back the same actions the menu used ({type:'menu', id}). Opened in a plain browser it shows a
// labelled preview with sample data instead.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const TAURI = window.__TAURI__?.core?.invoke;
  const invoke = TAURI ?? preview();
  const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});
  const hide = () => invoke('panel_hide').catch(() => {});
  // An action from the menu's list. away: it happens on the desktop, so the panel steps aside first.
  const act = (id, away = false) => { if (away) hide(); send({ type: 'menu', id }); };

  let state = null, tab = 'home', deferred = false;
  // What's open in the panel itself: a key field (provider id, 'fish' or 'gemini'), the row action waiting for its
  // Confirm, each long list's page (pg) and how many rows fit on one (per, measured), Memory's tab and its search.
  const ui = { key: null, kind: {}, arm: null, pg: {}, per: {}, mtab: 'facts', q: '', qg: '', qm: '', mtype: 'all', manual: '', geminiManual: '', recordTalk: false, bindShown: new Set(), editMem: null, newMem: false, secTab: 'overview', secArm: null };
  let armTimer = 0;
  const disarm = () => { clearTimeout(armTimer); if (ui.arm) { ui.arm = null; return true; } return false; };
  // Waiting for a talk key: it must end as soon as this page or the panel stops being the thing in front. A cancel
  // that isn't the user's own click (the window lost focus) redraws the row without taking focus back, so the app
  // they just clicked doesn't get the keyboard pulled out of it.
  const stopTalkCapture = (focus = true) => { if (!ui.recordTalk) return false; ui.recordTalk = false; render('talk-key-capture', false, focus); return true; };
  // The talk key's words (hint, summary, holdHint) and whether it can be changed right now (locked) come from the
  // sidekick, which decides and words them in one place (talkkey.mjs): the panel only shows them.

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, f] of Object.entries(v)) n.addEventListener(ev, f);
      else if (k.startsWith('aria-') || k === 'role' || k.startsWith('data-')) n.setAttribute(k, String(v));
      else n[k] = v;
    }
    n.append(...kids.flat().filter((c) => c != null && c !== false));
    return n;
  };
  const btn = (label, onclick, { kind = 'ghost', k, disabled, wide, aria, title } = {}) =>
    el('button', { className: `px btn ${kind}${wide ? ' wide' : ''}`, type: 'button', textContent: label, disabled, title, 'data-k': k, 'aria-label': aria, on: { click: onclick } });
  const link = (label, onclick, { k, danger, aria, disabled } = {}) =>
    el('button', { className: `link${danger ? ' danger' : ''}`, type: 'button', textContent: label, 'data-k': k, 'aria-label': aria, disabled, on: { click: onclick } });
  // A row's action, played out: the row steps out, then the action goes. Re-rendering brings the list in line.
  // A block opening in place grows into its room and fades in; closing, the reverse. Marked with data-anim (its id).
  const shown = (n) => !n.hidden && n.getClientRects().length > 0;
  function grow(n, open) {
    if (REDUCED.matches || !shown(n)) return Promise.resolve();
    const h = n.offsetHeight, gap = parseFloat(getComputedStyle(n.parentElement).rowGap) || 0;
    n.classList.remove('appear', 'vanish'); void n.offsetWidth; n.classList.add(open ? 'appear' : 'vanish');
    const shut = { height: '0px', marginTop: `${-gap}px` }, full = { height: `${h}px`, marginTop: '0px' };
    n.style.overflow = 'hidden';
    return n.animate(open ? [shut, full] : [full, shut], { duration: open ? 200 : 160, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: open ? 'none' : 'forwards' })
      .finished.catch(() => {}).then(() => { n.style.overflow = ''; if (open) n.classList.remove('appear'); });
  }
  // Closes the open block `id` (animated), then runs then().
  const shutBlock = (id, then) => { const n = document.querySelector(`.pane [data-anim="${CSS.escape(id)}"]`); return n && shown(n) ? grow(n, false).then(then) : then(); };
  // The key field under a row: opens (closing another first), or closes if it's the one open.
  function toggleKey(id) {
    const prev = ui.key;
    if (prev === id) return closeKey();
    const open = () => { ui.key = id; render(`key-${id}`); };
    return prev ? shutBlock(`key-${prev}`, open) : open();
  }
  function closeKey() {
    const id = ui.key;
    if (!id) return;
    shutBlock(`key-${id}`, () => { if (ui.key === id) { ui.key = null; render(`addkey:${id}`); } });
  }
  const leave = (from, id) => { from.closest('.item')?.classList.add('leaving'); setTimeout(() => act(id), REDUCED.matches ? 0 : 190); };
  // Asks first in the same spot: the first press turns it into Confirm (for 4 s), the second does it.
  const armed = (label, yes, k, id, aria) => {
    const on = ui.arm === k;
    const b = el('button', { className: 'link danger arm', type: 'button', 'data-k': k, 'aria-pressed': String(on), 'aria-label': on ? `Confirm: ${aria}` : aria },
      el('span', { className: 'no', textContent: label, 'aria-hidden': 'true' }), el('span', { className: 'yes', textContent: yes, 'aria-hidden': 'true' }));
    b.addEventListener('click', () => {
      if (ui.arm === k) { disarm(); b.setAttribute('aria-pressed', 'false'); return leave(b, id); }
      clearTimeout(armTimer); ui.arm = k; render(k);
      armTimer = setTimeout(() => { if (ui.arm === k) { ui.arm = null; render(); } }, 4000);
    });
    return b;
  };
  // A row's tick (done) or X (forget, drop) asks first, like Quit: pressed, it turns into Confirm in place while the
  // row's other button steps aside; pressed again it goes, left alone for 4 s it goes back.
  const ICON_PATHS = {
    tick: '<path d="M3 8.5l3.2 3.2L13 4.5"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
  };
  const pix = (name) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] ?? ''}</svg>`;
  // Asking, it has no tooltip: the word on it says what it does.
  const armIcon = (b, on) => { b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? `Confirm: ${b.dataset.aria}` : b.dataset.aria); if (on) b.removeAttribute('data-tip'); else b.dataset.tip = b.dataset.name; };
  const calmIcons = () => { for (const o of document.querySelectorAll('.pane .ibtn[aria-pressed="true"]')) armIcon(o, false); };
  function iconArmed(icon, tip, k, id, aria) {
    const no = el('span', { className: 'no', 'aria-hidden': 'true' });
    no.innerHTML = pix(icon);
    const b = el('button', { className: `link ibtn${icon === 'x' ? ' danger' : ''}`, type: 'button', 'data-k': k, 'data-name': tip, 'data-aria': aria },
      no, el('span', { className: 'yes', textContent: 'Confirm', 'aria-hidden': 'true' }));
    armIcon(b, ui.arm === k);
    b.addEventListener('click', () => {
      if (ui.arm === k) { disarm(); return leave(b, id); }
      const text = document.querySelector('.pane .arm[aria-pressed="true"]');
      disarm(); calmIcons(); if (text) render(k);
      const me = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`) ?? b;
      ui.arm = k; armIcon(me, true); hideTip();
      armTimer = setTimeout(() => { if (ui.arm !== k) return; ui.arm = null; const n = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`); if (n) armIcon(n, false); }, 4000);
    });
    return b;
  }
  const group = (title, desc, n, ...kids) => el('div', { className: 'group' },
    el('div', { className: 'ghead' }, el('h2', {}, title, n != null ? el('span', { className: 'n', textContent: String(n) }) : null), desc ? el('p', { textContent: desc }) : null),
    ...kids);
  const toggle = (label, hint, on, onflip, k) => el('div', { className: 'setting' },
    el('span', { id: `lbl-${k}` }, label, hint ? el('small', { textContent: hint }) : null),
    el('button', { className: 'px switch', type: 'button', role: 'switch', 'aria-checked': String(!!on), 'aria-labelledby': `lbl-${k}`, 'data-k': k, on: { click: onflip } }));
  // tips: { value: text } shown in a tooltip on hover or keyboard focus, and read out as the option's description.
  const picks = (label, list, value, pick, k, tips = null) => el('div', { className: 'picks', role: 'radiogroup', 'aria-label': label },
    list.map(([v, text]) => el('button', {
      className: 'px chord', type: 'button', role: 'radio', 'aria-checked': String(v === value), tabIndex: v === value ? 0 : -1, 'data-k': `${k}:${v}`,
      'data-tip': tips?.[v] ?? null, 'aria-describedby': tips?.[v] ? `tip-${k}-${v}` : null,
      on: { click: () => v !== value && pick(v) },
    }, el('span', { className: 'px cap', textContent: text }), tips?.[v] ? el('span', { className: 'sr-only', id: `tip-${k}-${v}`, textContent: tips[v] }) : null)));

  // ---- tooltip: one box, by whatever has a data-tip under the pointer or keyboard focus ----
  // It can be hovered (it sits right against its control), Esc closes it, and it never covers its control.
  let tipFor = null, tipTimer = 0;
  const tipBox = () => $('tip');
  function showTip(target) {
    clearTimeout(tipTimer);
    const t = tipBox(), text = target.dataset.tip;
    if (!text) return;
    if (tipFor !== target) { t.textContent = text; t.classList.remove('in'); void t.offsetWidth; t.classList.add('in'); }
    tipFor = target; t.hidden = false;
    const r = target.getBoundingClientRect(), gut = 12;
    // Fit the text, up to 300px (or the window): a one-word tip gets a small card.
    t.style.maxWidth = `${Math.min(300, innerWidth - gut * 2)}px`;
    const w = t.offsetWidth, h = t.offsetHeight, below = r.bottom + 6 + h <= innerHeight - 8;
    const x = Math.round(Math.min(Math.max(r.left, gut), innerWidth - gut - w)), y = Math.round(below ? r.bottom + 6 : r.top - 6 - h);
    t.style.left = `${x}px`; t.style.top = `${y}px`;
    // The frame can be what "fixed" is measured from (its open/close effects): correct by where it actually landed.
    const at = t.getBoundingClientRect();
    t.style.left = `${x + (x - Math.round(at.left))}px`; t.style.top = `${y + (y - Math.round(at.top))}px`;
  }
  function hideTip(soon = false) {
    clearTimeout(tipTimer);
    if (soon) { tipTimer = setTimeout(() => hideTip(), 120); return; }
    tipFor = null; const t = tipBox(); if (t) t.hidden = true;
  }
  document.addEventListener('pointerover', (e) => { const x = e.target.closest?.('[data-tip]'); if (x) showTip(x); else if (e.target.closest?.('#tip')) clearTimeout(tipTimer); });
  document.addEventListener('pointerout', (e) => { if (e.target.closest?.('[data-tip], #tip') && !e.relatedTarget?.closest?.('[data-tip], #tip')) hideTip(true); });
  document.addEventListener('focusin', (e) => { const x = e.target.closest?.('[data-tip]'); if (x && x.matches(':focus-visible')) showTip(x); else hideTip(); });
  document.addEventListener('focusout', () => hideTip(true));

  const ago = (at) => {
    const s = Math.max(0, (Date.now() - at) / 1000);
    if (s < 45) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  };
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  const tokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  // Why pick each voice model: a line under the choice, and more in its tooltip with the cost.
  const WHY = { 'drama-3': 'More emotion. Slower, and costs more.', 's2.1-pro': 'Natural pace. Less emotion, costs less.', 's2.1-pro-free': 'Fish\'s free tier: no credit needed, acts well, slightly less emotion than Drama 3.' };
  const WHY_LONG = {
    'drama-3': 'The most expressive: whispers, laughs and real excitement. It talks slower, with pauses between sentences.',
    's2.1-pro': 'A natural, quicker pace. Feelings only come through lightly.',
    's2.1-pro-free': 'The same S2.1 Pro voice on Fish\'s free tier: no credit card or balance needed. A little less drama than Drama 3, and a slightly more measured pace.',
  };
  // A spoken reply is about 200 characters (1 to 3 short sentences), so 100 replies are about 20,000. The offer's
  // last day is shown in Pacific time, as Fish states it (it ends Dec 1, 00:00 PT).
  const price = (c) => {
    if (c.perM == 0) return 'Free tier: no credit needed. Billed to your Fish Audio account only if you add credit.';
    const per100 = (perM) => `$${(perM * 0.02).toFixed(2)}`;
    const promo = c.promo && Date.now() < Date.parse(c.promo.until)
      ? ` (${per100(c.promo.perM)} until ${new Date(Date.parse(c.promo.until) - 1).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'America/Los_Angeles' })})` : '';
    return `$${c.perM} per million characters: about ${per100(c.perM)} per 100 replies${promo}. Billed to your Fish Audio account.`;
  };
  // Gemini's three: a reply is about 12 seconds of speech, so 100 replies are about 20 minutes.
  const GEMINI_WHY = { 'gemini-3.8-live': 'Talks as it thinks. Any language.', 'gemini-3.8-flash-lite-tts': 'Quick. Reads word for word.', 'gemini-3.8-flash-tts': 'Studio quality. Reads word for word.' };
  const GEMINI_WHY_LONG = {
    'gemini-3.8-live': 'Live over a realtime socket: it starts speaking as each sentence is ready and works the language out from the text itself, so Arabic and English both sound right in the same voice.',
    'gemini-3.8-flash-lite-tts': 'The quick, cheaper one, and it reads the reply exactly as written: good for everyday replies.',
    'gemini-3.8-flash-tts': "Google's best exact-reading voice, with more feeling in it.",
  };
  const geminiPrice = (c) => `About $${(c.per10s * 120).toFixed(2)} per 100 replies, billed to your Google AI Studio account (it has a free tier).`;
  const where = () => (state?.os === 'mac' ? 'your Keychain' : state?.os === 'win' ? 'Windows, encrypted for your account' : state?.os === 'linux' ? 'your keyring' : 'this computer');

  // ---------------------------------------------------------------- header
  function head() {
    const s = state.status;
    $('led').className = `led${s.state === 'ready' ? ' on' : s.state === 'busy' ? ' busy' : ''}`;
    // What it's doing, in words, under its name: the LED is the light, this is the sentence. The model is the quiet
    // second half, so "what is it doing" always reads before "which model".
    const now = $('now');
    const word = s.state === 'off' ? 'Not signed in' : s.text || (s.state === 'busy' ? 'Working…' : 'Ready');
    const model = s.state === 'off' ? 'Sign in on Model' : state.model?.name ?? null;
    // Written only when it changes: the line is a live region, and a redraw every 30 s must not keep announcing it.
    const line = model ? `${word} · ${model}` : word;
    if (now.dataset.line !== line) {
      now.dataset.line = line;
      now.replaceChildren(el('b', { className: 'state-t', textContent: word }), model ? el('span', { className: 'state-m', textContent: model }) : null);
      now.title = line;
    }
    $('ver').textContent = `v${state.version}`;
    updateButton();
    react();
    // The sidebar marks a page that needs you: no account to answer with.
    mark('model', s.state === 'off' ? 'not signed in' : null);
    // Security needs a person when an approval is waiting or something serious is open; quiet findings do not nag.
    const sec = state.security?.center;
    const waiting = sec?.ok ? (sec.approvals || []).length : 0;
    const serious = sec?.ok ? (sec.incidents || []).filter((i) => i.status === 'open' && ['high', 'critical'].includes(i.severity)).length : 0;
    mark('security', waiting ? `${waiting} approval${waiting === 1 ? '' : 's'} waiting` : serious ? `${serious} serious incident${serious === 1 ? '' : 's'}` : null);
  }
  // One button for updates, updated in place (not rebuilt) so it keeps focus: Check for updates, then Update to x
  // (it downloads, installs and restarts), then Done. "Up to date" shows for a few seconds after a check.
  const FRESH = 6000;
  let freshTimer = 0;
  function updateButton() {
    const u = state.update, b = $('head-update'), v = u.available;
    const fresh = u.result?.ok && Date.now() - (u.result.at ?? 0) < FRESH;
    const [label, aria, kind, off] =
      u.done ? ['Done', `JARVIS V2 ${u.done} is installed. Restarting`, 'ghost', true]
      : u.installing ? ['Updating…', `Installing JARVIS V2 ${v}`, 'ghost', true]
      : v ? [`Update to ${v}`, `Install JARVIS V2 ${v} and restart`, 'primary', false]
      : u.checking ? ['Checking…', 'Checking for updates', 'ghost', true]
      : fresh ? ['Up to date', `JARVIS V2 ${state.version} is up to date`, 'ghost', true]
      : u.result ? ['Check again', "Couldn't check for updates. Check again", 'ghost', false]
      : ['Check for updates', 'Check for updates', 'ghost', false];
    b.hidden = false; b.textContent = label; b.disabled = off;
    // Ghost, then quiet: only an update that is actually there earns the header's light.
    b.className = `px btn mini ${kind}${kind === 'ghost' ? ' quiet' : ''}`;
    b.setAttribute('aria-label', aria);
    b.title = u.result && !u.result.ok && !v && !u.checking ? u.result.error ?? "Couldn't check for updates." : '';
    clearTimeout(freshTimer);
    if (fresh) freshTimer = setTimeout(() => state && updateButton(), FRESH - (Date.now() - u.result.at) + 50);
  }
  $('head-update').addEventListener('click', () => act(state?.update?.available ? 'install_update' : 'update'));
  // Quit asks first: the first press turns it into Confirm for 4 s, the second quits.
  const quitB = $('head-quit');
  let quitTimer = 0;
  const unarmQuit = () => { clearTimeout(quitTimer); quitB.setAttribute('aria-pressed', 'false'); quitB.setAttribute('aria-label', 'Quit JARVIS V2'); };
  quitB.addEventListener('click', () => {
    if (quitB.getAttribute('aria-pressed') === 'true') { unarmQuit(); act('quit'); return; }
    quitB.setAttribute('aria-pressed', 'true'); quitB.setAttribute('aria-label', 'Confirm: quit JARVIS V2');
    quitTimer = setTimeout(unarmQuit, 4000);
  });
  function mark(page, why) {
    const b = $(`nav-${page}`);
    b.classList.toggle('flag', !!why);
    // The dot is the sign; the tooltip says what it is for anyone who hovers the page.
    if (why) b.title = `Needs you: ${why}`; else b.removeAttribute('title');
    let sr = b.querySelector('.sr-only');
    if (why && !sr) b.append(sr = el('span', { className: 'sr-only' }));
    if (sr) { if (why) sr.textContent = ` (${why})`; else sr.remove(); }
  }

  // ---------------------------------------------------------------- live Roamies
  // The same LED renderer as on the desktop and in the setup guide, drawn small: one in the header (the Roamie
  // you have, reacting to what's going on) and one per look on the Appearance page. One loop draws them all,
  // only while the panel is up and each canvas is on screen.
  const LED = [[4, 16, 18], [14, 92, 96], [40, 196, 184], [120, 255, 226], [230, 255, 250]];
  // Generate a 5-color LED palette from a base color (hex or rgb string)
  function paletteFromColor(base) {
    let r, g, b;
    if (base.startsWith('#')) {
      const hex = base.slice(1);
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
    } else if (base.startsWith('rgb')) {
      [r, g, b] = base.match(/\d+/g).map(Number);
    } else {
      return LED; // fallback
    }
    // Convert to HSL for easier manipulation
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 510;
    const d = max - min;
    if (d !== 0) {
      s = l > 0.5 ? d / (510 - max - min) : d / (max + min);
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h /= 6;
    }
    const hsl = (h, s, l) => {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      const hue2rgb = (t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      return [Math.round(hue2rgb(h + 1 / 3) * 255), Math.round(hue2rgb(h) * 255), Math.round(hue2rgb(h - 1 / 3) * 255)];
    };
    // Create 5 levels: dark edge, shadow, mid, bright, highlight
    return [
      hsl(h, Math.min(1, s * 1.2), Math.max(0.05, l * 0.15)),   // 0: darkest
      hsl(h, Math.min(1, s * 1.1), Math.max(0.1, l * 0.35)),   // 1: shadow
      hsl(h, s, l * 0.65),                                       // 2: mid
      hsl(h, Math.min(1, s * 0.9), Math.min(0.95, l * 1.15)),  // 3: bright
      hsl(h, Math.min(1, s * 0.7), Math.min(1, l * 1.4)),      // 4: highlight
    ];
  }
  const live = new Set();
  let pointer = null; // the cursor in page px, for their eyes
  addEventListener('pointermove', (e) => { pointer = [e.clientX, e.clientY]; }, { passive: true });
  document.addEventListener('mouseleave', () => { pointer = null; });
  const ACT_SECS = { hype: 2.8, upset: 3.4, wave: 3.1, remind: 3.1, motivate: 3.1 };
  const POSES = {
    think: (t) => ({ arms: 1, tl: [-0.08, 0.5 + Math.sin(t * 2) * 0.03], tr: [0.98, 0.34], mouth: Math.sin(t * 0.9) > 0.6 ? 'o' : 'flat', brow: 'raised' }),
    concerned: () => ({ arms: 0.7, tl: [-0.45, 0.95], tr: [0.45, 0.95], mouth: 'frown', brow: 'raised' }),
  };
  // A Roamie on a canvas of w×h CSS px: the one on screen at half scale (the app's unit, every dot half size), so
  // each size shows its own art (the full face, the small one, the pointer) at its real size next to the others.
  const ZOOM = 0.5, UNIT = 340;
  function liveRoamie(canvas, w, h, { look = 'hybrid', y = 0.56, form = 'default', pal = null } = {}) {
    if (!window.Roamie?.ditherKit) return null;
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    const z = ZOOM, unit = UNIT;
    w /= z; h /= z;
    const env = {
      w, h, dpr, t: 0, unit, transparent: true, spawn: { x: w / 2, y: h * y },
      safe: { left: 0, right: 0, top: 0, bottom: 0 }, mouse: { x: w / 2, y: h * y, inside: false, active: false }, sleepy: 0, reduced: REDUCED.matches,
    };
    let K = null, clock = 0, actUntil = 0;
    const me = {
      pose: null, look, form,
      kit: Roamie.ditherKit({
        id: 'panel', label: 'Panel', matrix: true, pixel: 1.3, glow: 0.55, speed: 80, pal: pal ?? LED,
        // busy: no acts of its own; pose: whatever's going on, except while it's acting something out.
        plugin: (kit) => { K = kit; return { busy: () => true, pose: () => (clock < actUntil ? null : POSES[me.pose]?.(clock) ?? null) }; },
      }).create(env),
      act(name) { if (!K || REDUCED.matches) return; K.startAct(name); actUntil = clock + (ACT_SECS[name] ?? 3); },
      setLook(l) { if (l === me.look) return; me.look = l; me.kit.setLook(l); },
      setForm(f) { if (f === me.form) return; me.form = f; me.kit.setForm(f); },
      appear(v = 'materialize') { me.kit.appear(REDUCED.matches ? 'crt' : v, w / 2, h * y); },
      step(dt) {
        clock += dt; env.t += dt; env.reduced = REDUCED.matches;
        // Eyes on the cursor, wherever it is in the panel; looking ahead when it's away.
        const r = canvas.getBoundingClientRect();
        if (pointer) Object.assign(env.mouse, { x: (pointer[0] - r.left) / z, y: (pointer[1] - r.top) / z, inside: true, active: true });
        else Object.assign(env.mouse, { x: w * 1.6, y: h * y, inside: true, active: true });
        me.kit.update(dt, env);
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
        ctx.save(); me.kit.draw(ctx, env); ctx.restore();
      },
    };
    me.kit.setLook(look); me.kit.setForm(form); me.kit.resize(env);
    me.kit.mover.anchor = { x: w / 2, y: h * y, r: 1.5 };
    me.kit.vanish(null, true);
    live.add({ me, canvas });
    return me;
  }
  let lastFrame = 0, rafId = 0;
  function loop(now) {
    rafId = 0;
    if (document.hidden || $('frame').classList.contains('shut')) { lastFrame = 0; return; }
    const minStep = window.Roamie?.ecoMode ? 50 : 16;
    if (lastFrame && now - lastFrame < minStep) { rafId = requestAnimationFrame(loop); return; }
    const dt = Math.min(1 / 20, (now - (lastFrame || now)) / 1000); lastFrame = now;
    for (const { me, canvas } of live) if (canvas.isConnected && canvas.offsetParent) me.step(dt);
    rafId = requestAnimationFrame(loop);
  }
  function wakeLoop() {
    if (!rafId && !document.hidden && !$('frame').classList.contains('shut')) {
      lastFrame = 0;
      rafId = requestAnimationFrame(loop);
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wakeLoop(); });
  wakeLoop();

  // The header's Roamie: your look, reacting to what's going on. A short line beside it when something changes.
  // The same size and detail as the look tiles (fewer dots than that and the faces turn to noise).
  // The sidekick's state arrives after this file runs, so the Roamie is made on the first one (reading it before
  // that threw, and took the whole panel with it). A look's palette is fixed when it's made, so a new custom colour
  // makes a new one.
  let avatar = null, avatarColor;
  function makeAvatar() {
    const pal = window.Roamie?.theme?.palette;
    const color = pal?.ACC || state?.customColor || '';
    if (avatar && color === avatarColor) return avatar;
    if (avatar) avatar.kit?.vanish?.(null, true);
    avatarColor = color;
    avatar = liveRoamie($('avatar'), 100, 74, { y: 0.55, pal: pal?.LED_RGB || (color ? paletteFromColor(color) : LED) });
    return avatar;
  }
  const QUIPS = { hybrid: 'Reactor core online.' };
  let quipTimer = 0, seen = { look: null, update: null, opened: 0 };
  function quip(text, secs = 2.6) {
    const q = $('saying'), n = $('by');
    clearTimeout(quipTimer);
    q.textContent = text; q.classList.add('on'); n.classList.add('quiet');
    quipTimer = setTimeout(() => { q.classList.remove('on'); n.classList.remove('quiet'); }, secs * 1000);
  }
  function react() {
    if (!makeAvatar()) return;
    avatar.pose = state.busy ? 'think' : state.status.state === 'off' ? 'concerned' : null;
    if (seen.look && state.look !== seen.look) { avatar.setLook(state.look); avatar.act('wave'); quip(QUIPS[state.look] ?? 'Hi!'); }
    else avatar.setLook(state.look);
    avatar.setForm(state.size);
    if (state.update.available && state.update.available !== seen.update && seen.look) { avatar.act('hype'); quip(`JARVIS V2 ${state.update.available} is here!`); }
    seen.look = state.look; seen.update = state.update.available;
  }

  // ---------------------------------------------------------------- Home
  function home() {
    const u = state.update;
    const mac = state.os === 'mac';
    // One lead action over the rest: Ask is the thing you came here to press, so it gets a row of its own, full
    // width, and everything else lines up under it as quieter equals. While it's working, Stop takes the lead (Ask
    // can't be pressed anyway) and the header's status line says what it is doing.
    // askKeys: the type-to-ask shortcut (a tap of two modifier keys), so it can be learnt from the button.
    const ask = btn('Ask', () => act('ask', true), { kind: u.available ? 'ghost' : 'primary', k: 'ask', disabled: state.busy,
      aria: state.askKeys ? `Ask ${state.name}, or tap ${state.askKeys} anywhere` : `Ask ${state.name}`,
      title: state.busy ? `${state.name} is busy` : state.askKeys ? `Or tap ${state.askKeys} anywhere` : null });
    const second = state.busy
      ? btn('Stop', () => act('stop'), { k: 'stop', kind: 'primary', aria: `Stop ${state.name}` })
      : btn('New chat', () => act('new'), { k: 'new', disabled: !state.canNew, aria: 'Start a new conversation' });
    const lsActive = !!state.liveScreen?.active;
    const liveCallBtn = btn(lsActive ? 'End Live Screen Call 🔴' : 'Live Screen Call', () => act('live_call', !lsActive), {
      k: 'live-call',
      kind: lsActive ? 'primary' : 'ghost',
      aria: lsActive ? 'End Live Screen Call' : 'Start Live Screen Call',
    });
    const secAudit = state.security?.lastAudit;
    const secLabel = secAudit ? `Security: ${secAudit.score}/100` : 'Security check';
    const secBtn = btn(secLabel, () => act('security_audit'), {
      k: 'security-audit-home',
      aria: 'Run local system security audit',
      title: secAudit ? `${secAudit.status.toUpperCase()} — ${secAudit.summary}` : 'Check open ports, firewall, and sensitive file permissions',
    });
    const desk = [
      liveCallBtn,
      secBtn,
      btn('Show list', () => act('list', true), { k: 'list' }),
      mac ? null : btn(`Show ${state.name}`, () => act('show', true), { k: 'show' }),
      state.snap ?? mac ? btn('Ask about an area', () => act('snap', true), { k: 'snap' }) : null,
    ].filter(Boolean);
    const more = [second, ...desk];
    // An odd number of equals across two columns: the last one takes the whole row rather than leaving a hole.
    if (more.length % 2) more[more.length - 1].classList.add('wide');
    return [
      el('div', { className: 'group' },
        el('h2', { className: 'sr-only', textContent: 'Actions' }),
        el('div', { className: 'actions lead' }, ask),
        el('div', { className: 'actions' }, more)),
      ...comingUp(),
      recentList(),
    ].flat();
  }
  // A glance at what's next: a few open commitments, overdue ones first. Nothing to press here (ticking and
  // dropping live on Memory → Commitments, where the whole list is); it's gone entirely when nothing is open.
  const SOON = 3;
  function comingUp() {
    const all = state.commitments ?? [];
    if (!all.length) return [];
    const rows = [...all].sort((a, b) => (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0)).slice(0, SOON);
    const late = all.filter((x) => x.overdue).length;
    // The link is gone once the page changes, so the keyboard lands on the tab it opened.
    const openAll = () => { ui.mtab = 'commits'; ui.pg.commits = 0; show('memory'); $('tab-commits')?.focus(); };
    return [el('div', { className: 'group soon' },
      el('div', { className: 'ghead row' },
        el('h2', {}, 'Coming up', el('span', { className: 'n', textContent: `${all.length} open${late ? ` · ${late} overdue` : ''}` })),
        link(all.length > rows.length ? `All ${all.length}` : 'Manage', openAll, { k: 'commits-open', aria: `Show all ${all.length} commitment${all.length === 1 ? '' : 's'} in Memory` })),
      el('ul', { className: 'list', 'aria-label': 'Coming up' }, rows.map((x) => el('li', { className: `item soon${x.overdue ? ' late' : ''}` },
        el('span', { className: 'mark', 'aria-hidden': 'true' }),
        el('span', { className: 'text', textContent: x.text, title: x.text }),
        // "Overdue" is a word, not just a colour: a date alone in red says nothing to a colour-blind eye.
        el('span', { className: 'meta' }, x.overdue ? el('span', { className: 'tag hot', textContent: 'Overdue' }) : null, x.when ?? null)))))]
      .flat();
  }
  function recentList() {
    const { box, nav } = paged('recent', state.recent, (r) => el('li', { className: `item ${r.kind}` },
      el('span', { className: 'mark', 'aria-hidden': 'true' }),
      // A failure is read whole: two lines, then it fades, rather than a sentence cut where it matters.
      el('span', { className: 'text', textContent: r.kind === 'ask' ? `“${r.text}”` : r.text, title: r.text }),
      el('span', { className: 'meta', textContent: ago(r.at) })), { label: 'Recent', empty: 'Nothing yet — press Ask to start.' });
    return [
      el('div', { className: 'group paged' }, el('div', { className: 'ghead' }, el('h2', { textContent: 'Recent' })), box),
      foot(state.usage ? el('p', { className: 'usage', textContent: `Today: ${state.usage.requests} request${state.usage.requests === 1 ? '' : 's'} · ${tokens(state.usage.tokens)} tokens` }) : null, nav),
    ];
  }

  // ---------------------------------------------------------------- pages of a long list
  // As many rows as fit (measured after drawing, see fit()), the rest a page away with the arrows in the footer.
  const EMPTY = 'Nothing yet…';
  // pin: the index of a row that must stay in view (an open key field), whatever page that puts it on.
  function paged(key, items, row, { label, empty = EMPTY, id, pin = -1 } = {}) {
    const per = ui.per[key] ?? 8, pages = Math.max(1, Math.ceil(items.length / per));
    if (pin >= 0) ui.pg[key] = Math.floor(pin / per);
    const pg = ui.pg[key] = Math.min(Math.max(0, ui.pg[key] ?? 0), pages - 1);
    const shown = items.slice(pg * per, pg * per + per);
    const box = el('div', { className: 'pagebox', 'data-pager': key, id },
      shown.length ? el('ul', { className: 'list', 'aria-label': label }, shown.map(row)) : el('p', { className: 'empty', textContent: empty }));
    // The whole list, not just this page: fit() tells a list that ends here from one that has more pages.
    box.dataset.total = String(items.length);
    return { box, nav: pages > 1 ? pager(key, pg, pages, label) : null };
  }
  function pager(key, pg, pages, label) {
    const go = (d) => {
      ui.pg[key] = pg + d; disarm();
      // Keep focus on an arrow that still works at the end of the list.
      const edge = pg + d === 0 || pg + d === pages - 1;
      refresh(`${key}:${edge ? (d < 0 ? 'next' : 'prev') : d < 0 ? 'prev' : 'next'}`);
    };
    return el('div', { className: 'pager', role: 'group', 'aria-label': `${label}: page ${pg + 1} of ${pages}` },
      btn('‹', () => go(-1), { kind: 'ghost mini', k: `${key}:prev`, disabled: pg === 0, aria: 'Previous page' }),
      el('span', { className: 'pnum', textContent: `${pg + 1} / ${pages}`, 'aria-hidden': 'true' }),
      btn('›', () => go(1), { kind: 'ghost mini', k: `${key}:next`, disabled: pg === pages - 1, aria: 'Next page' }));
  }
  // The page's footer: something about the whole list on the left, the arrows on the right; none when both are empty.
  const foot = (left, nav, id) => (left || nav ? el('div', { className: 'pfoot', id }, el('div', { className: 'pfoot-l' }, left), nav) : null);
  // How many rows fit in each list's box now; true when that changed (so it's drawn again). An open row (a key
  // field) takes its extra room off the page instead of setting the size of every row.
  // A list whose rows don't fill the box is marked .short: the page then ends under its own rows instead of
  // stretching to the window's edge, which would leave a hole between the list and its footer. Its page size is
  // the one measured at full height, so shrinking the box never changes it (a smaller box would measure fewer
  // rows, and the two sizes would fight each other).
  function fit() {
    let changed = false;
    for (const box of document.querySelectorAll(`#pane-${tab} .pagebox`)) {
      const group = box.closest('.group');
      if (group?.classList.contains('short')) continue;
      const rows = [...box.querySelectorAll('.list > li')];
      if (!rows.length || !box.clientHeight) { group?.classList.add('short'); continue; }
      // An open key field wants the room it asked for, not a page that hugs its own rows.
      if (rows.some((r) => r.classList.contains('open'))) { group?.classList.remove('short'); continue; }
      const shut = rows.filter((r) => !r.classList.contains('open'));
      const unit = Math.max(...(shut.length ? shut : rows).map((r) => r.offsetHeight));
      const extra = rows.filter((r) => r.classList.contains('open')).reduce((n, r) => n + Math.max(0, r.offsetHeight - unit), 0);
      const per = Math.max(3, Math.floor((box.clientHeight - extra) / unit));
      if (per !== ui.per[box.dataset.pager]) { ui.per[box.dataset.pager] = per; changed = true; }
      // The whole list is no longer than one page, or the page of rows it shows leaves better than half a row
      // spare: either way it stops stretching, so its footer comes up under the rows instead of leaving a hole
      // between the last row and the window's edge. A list that fills its room keeps it.
      const total = Number(box.dataset.total ?? rows.length);
      const content = shut.reduce((n, r) => n + r.offsetHeight, 0) + extra;
      group?.classList.toggle('short', total <= per || box.clientHeight - content >= unit * 0.5);
    }
    return changed;
  }

  // ---------------------------------------------------------------- Memory
  // Tabs: What I remember, Commitments, Saved memory (typed) and Skills. Get to know me sits at the end of the row.
  const MEM_TYPES = ['fact', 'episode', 'procedure', 'preference', 'commitment'];
  const MEM_TYPE_LABEL = { all: 'All', fact: 'Fact', episode: 'Episode', procedure: 'Procedure', preference: 'Preference', commitment: 'Commitment' };
  const memTypeOf = (m) => MEM_TYPES.includes(m?.memoryType) ? m.memoryType : 'fact';

  function memory() {
    const on = ui.mtab;
    const tabBtn = (id, label) => el('button', {
      className: 'tab', type: 'button', role: 'tab', id: `tab-${id}`, 'aria-selected': String(on === id), 'aria-controls': 'mem-panel', tabIndex: on === id ? 0 : -1, 'data-k': `tab-${id}`,
      on: { click: () => { if (ui.mtab !== id) { ui.mtab = id; disarm(); render(`tab-${id}`); } } },
    }, label);
    return [
      el('div', { className: 'mhead' },
        el('div', { className: 'tabs', role: 'tablist', 'aria-label': 'Memory' }, tabBtn('facts', 'What I remember'), tabBtn('commits', 'Commitments'), tabBtn('saved', 'Saved memory'), tabBtn('skills', 'Skills')),
        link('Get to know me', () => act('intro', true), { k: 'intro', disabled: state.intro })),
      ...(on === 'commits' ? commitList() : on === 'saved' ? savedMemoryList() : on === 'skills' ? skillList() : factList()),
    ];
  }
  function factList() {
    const f = state.facts, q = ui.q.trim().toLowerCase();
    const hits = q ? f.filter((x) => x.text.toLowerCase().includes(q)) : f;
    const { box, nav } = paged('facts', hits, (x) => el('li', { className: 'item mem' },
      el('span', { className: 'text', textContent: x.text, title: x.text }),
      el('span', { className: 'row-btns icons' }, iconArmed('x', 'Forget', `forget:${x.id}`, `forget:${x.id}`, `Forget: ${x.text}`))), { label: 'What I remember', empty: q ? `No match for "${ui.q.trim()}".` : 'Nothing remembered yet — press Get to know me and I start.', id: 'facts-box' });
    // Search once there's more than a page: it looks through all of them, and the pages follow the matches.
    const search = f.length > (ui.per.facts ?? 8) || q ? el('div', { className: 'find' }, el('span', { className: 'px field' },
      el('input', { type: 'search', id: 'find-facts', value: ui.q, placeholder: `Search ${f.length} memories`, 'aria-label': 'Search what I remember', autocomplete: 'off', spellcheck: false,
        on: { input: (e) => { ui.q = e.target.value; ui.pg.facts = 0; refreshFacts(); }, keydown: (e) => { if (e.key === 'Escape' && ui.q) { e.preventDefault(); e.stopPropagation(); e.target.value = ui.q = ''; refreshFacts(); } } } }))) : null;
    return [
      el('div', { className: 'group paged', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-facts' }, search, box),
      foot(f.length ? armed('Forget everything', `Forget all ${f.length}`, 'forget-all', 'forgetall:yes', `Forget all ${f.length} things I remember`) : null, nav, 'facts-foot'),
    ];
  }
  // Searching redraws just the list and its footer, so the search field keeps its focus and caret.
  function refreshFacts() {
    const [panel, ft] = factList(), box = $('facts-box');
    if (!box) return render();
    box.replaceWith(panel.querySelector('#facts-box'));
    const old = $('facts-foot');
    if (old && ft) old.replaceWith(ft); else if (old) old.remove(); else if (ft) $('mem-panel').after(ft);
    if (fit()) refreshFacts();
  }
  function commitList() {
    const { box, nav } = paged('commits', state.commitments, (x) => el('li', { className: 'item mem' },
      el('span', { className: 'text', title: x.text }, x.text, x.when ? el('small', { className: x.overdue ? 'late' : '', textContent: x.overdue ? `Overdue · ${x.when}` : x.when }) : null),
      el('span', { className: 'row-btns icons' },
        iconArmed('tick', 'Done', `done:${x.id}`, `done:${x.id}`, `Done: ${x.text}`),
        iconArmed('x', 'Drop', `drop:${x.id}`, `drop:${x.id}`, `Drop: ${x.text}`))), { label: 'Commitments', empty: 'Nothing to keep track of — ask me to remind you of something.' });
    const n = state.commitments.length;
    return [el('div', { className: 'group paged', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-commits' }, box), foot(n ? el('p', { className: 'usage', textContent: `${n} open` }) : null, nav)];
  }
  // A page arrow: the search field (if it has focus) is kept by redrawing only the list.
  const refreshSaved = () => { const pane = $('mem-panel'); if (!pane) return render(); const [panel] = savedMemoryList(); const box = pane.querySelector('#saved-box'); if (box) box.replaceWith(panel.querySelector('#saved-box')); else render(); if (fit()) refreshSaved(); };
  const refresh = (focusKey) => (tab === 'memory' && ui.mtab === 'facts' && document.activeElement?.id === 'find-facts' ? refreshFacts() : tab === 'memory' && ui.mtab === 'saved' && (document.activeElement?.id === 'find-saved' || document.activeElement?.closest?.('#saved-box')) ? refreshSaved() : render(focusKey));


  function memText(m) { return [m.title, m.content, m.category, memTypeOf(m)].filter(Boolean).join(' '); }
  function savedMemoryForm(entry = null, isNew = false) {
    const m = entry || { id: null, category: 'preferences', title: '', content: '', memoryType: 'fact' };
    const cat = el('select', { 'aria-label': 'Category', 'data-k': `memcat:${m.id || 'new'}` },
      ['preferences','projects','conversations','tasks'].map((c) => el('option', { value: c, textContent: c, selected: c === m.category })));
    const mtype = el('select', { 'aria-label': 'Memory type', 'data-k': `memtype:${m.id || 'new'}` },
      MEM_TYPES.map((t) => el('option', { value: t, textContent: MEM_TYPE_LABEL[t], selected: t === memTypeOf(m) })));
    const title = el('input', { type: 'text', value: m.title || '', placeholder: 'Title (optional)', 'aria-label': 'Memory title', maxLength: 200 });
    const content = el('textarea', { placeholder: 'Memory content', 'aria-label': 'Memory content', rows: 3, maxLength: 8000 });
    content.value = m.content || '';
    const save = () => {
      const entryOut = { category: cat.value, memoryType: mtype.value, title: title.value.trim(), content: content.value.trim() };
      if (!entryOut.content) return content.focus();
      if (isNew) send({ type: 'memory_save', entry: entryOut });
      else send({ type: 'memory_update', id: m.id, entry: entryOut });
      ui.editMem = null; ui.newMem = false;
    };
    const cancel = () => { ui.editMem = null; ui.newMem = false; render(); };
    return el('div', { className: 'keykinds memedit' },
      el('div', { className: 'setting' }, el('span', {}, 'Category'), cat),
      el('div', { className: 'setting' }, el('span', {}, 'Memory type'), mtype),
      el('span', { className: 'px field' }, title),
      el('span', { className: 'px field' }, content),
      el('div', { className: 'row-btns' }, btn('Save', save, { kind: 'primary', k: `memsave:${m.id || 'new'}` }), link('Cancel', cancel, { k: `memcancel:${m.id || 'new'}` })));
  }
  function savedMemoryList() {
    const all = Array.isArray(state.memories) ? state.memories : [];
    const q = (ui.qm || '').trim().toLowerCase();
    const type = MEM_TYPES.includes(ui.mtype) ? ui.mtype : 'all';
    const byType = type === 'all' ? all : all.filter((x) => memTypeOf(x) === type);
    const hits = q ? byType.filter((x) => memText(x).toLowerCase().includes(q)) : byType;
    const editRow = (x) => ui.editMem === x.id ? el('li', { className: 'item mem open' }, savedMemoryForm(x, false)) : el('li', { className: 'item mem' },
      el('span', { className: 'text', title: `${x.category || 'memory'} · ${memTypeOf(x)}: ${x.content || ''}` },
        el('span', { className: `sec-tag mem-type mem-type-${memTypeOf(x)}`, textContent: MEM_TYPE_LABEL[memTypeOf(x)] }),
        el('b', { textContent: ` [${x.category || 'memory'}] ` }),
        x.title ? `${x.title} — ` : '',
        x.content,
        el('small', { textContent: new Date(x.updatedAt || x.createdAt).toLocaleString() })),
      el('span', { className: 'row-btns icons' },
        btn('Edit', () => { ui.editMem = ui.editMem === x.id ? null : x.id; ui.newMem = false; render(`memedit:${x.id}`); }, { kind: 'ghost mini', k: `memedit:${x.id}`, aria: `Edit memory ${x.id}` }),
        iconArmed('x', 'Delete', `memdel:${x.id}`, `memory_delete:${x.id}`, `Delete memory ${x.id}`)));
    const empty = q && type !== 'all'
      ? `No ${MEM_TYPE_LABEL[type].toLowerCase()} memory matching "${(ui.qm||'').trim()}".`
      : q ? `No match for "${(ui.qm||'').trim()}".`
      : type !== 'all' ? `No ${MEM_TYPE_LABEL[type].toLowerCase()} memories yet.` : 'No saved memories yet.';
    const { box, nav } = paged('saved', hits, editRow, { label: 'Saved memory', empty, id: 'saved-box' });
    const search = all.length > (ui.per.saved ?? 8) || q ? el('div', { className: 'find' }, el('span', { className: 'px field' },
      el('input', { type: 'search', id: 'find-saved', value: ui.qm || '', placeholder: `Search ${all.length} saved memories`, 'aria-label': 'Search saved memory', autocomplete: 'off', spellcheck: false,
        on: { input: (e) => { ui.qm = e.target.value; ui.pg.saved = 0; refreshSaved(); }, keydown: (e) => { if (e.key === 'Escape' && ui.qm) { e.preventDefault(); e.stopPropagation(); e.target.value = ui.qm = ''; refreshSaved(); } } } }))) : null;
    const typeFilter = el('div', { className: 'sec-tabs mem-type-filter', role: 'group', 'aria-label': 'Filter saved memory by type' },
      ['all', ...MEM_TYPES].map((t) => btn(MEM_TYPE_LABEL[t], () => { if (ui.mtype === t) return; ui.mtype = t; ui.pg.saved = 0; render(`memtype-filter:${t}`); }, {
        kind: 'ghost', k: `memtype-filter:${t}`, aria: `Show ${MEM_TYPE_LABEL[t].toLowerCase()} memories`, title: `Filter: ${MEM_TYPE_LABEL[t]}`,
      })));
    // Reflect active state via aria-pressed for the chip-style buttons.
    for (const b of typeFilter.querySelectorAll('[data-k^="memtype-filter:"]')) {
      const t = b.dataset.k.split(':')[1];
      b.classList.toggle('sec-tab', true);
      b.setAttribute('aria-pressed', String(t === type));
    }
    const add = ui.newMem ? savedMemoryForm(null, true) : el('div', { className: 'links' }, btn(ui.newMem ? 'Cancel' : 'Add memory', () => { ui.newMem = !ui.newMem; ui.editMem = null; render('memnew'); }, { k: 'memnew', aria: 'Add a saved memory' }));
    const count = type === 'all' ? `${all.length} saved` : `${hits.length} of ${all.length} saved`;
    return [
      el('div', { className: 'group paged', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-saved' }, typeFilter, search, ui.newMem ? add : null, box, ui.newMem ? null : add),
      foot(all.length ? el('p', { className: 'usage', textContent: count }) : null, nav, 'saved-foot'),
    ];
  }

  function skillList() {
    const skills = Array.isArray(state.skills) ? state.skills : [];
    const replay = state.skillReplay && typeof state.skillReplay === 'object' ? state.skillReplay : null;
    const proactive = state.proactive && typeof state.proactive === 'object' ? state.proactive : null;
    const replayStatus = replay?.status ? String(replay.status) : 'ready';
    const replayTool = replay?.tool ? String(replay.tool) : '';
    const replayAt = replay?.at ? new Date(replay.at).toLocaleString() : '';
    const replayText = replayTool ? `${replayStatus} · ${replayTool}${replayAt ? ` · ${replayAt}` : ''}` : `${replayStatus}`;

    const statusRow = el('div', { className: 'setting' },
      el('span', {}, 'Skill replay', el('small', { textContent: replayText })),
      el('span', { className: `sec-tag state-${replayStatus === 'ready' ? 'live' : replayStatus === 'error' ? 'degraded' : 'live'}`, textContent: replayTool ? replayStatus : 'Ready', role: 'status', 'aria-label': `Skill replay status: ${replayTool ? replayStatus : 'Ready'}` }));

    const proactiveOn = !!proactive?.enabled;
    const proactiveRow = el('div', { className: 'setting' },
      el('span', {}, 'Proactive', el('small', { textContent: proactive ? (proactiveOn ? 'Proactive actions are enabled.' : 'Proactive actions are off.') : 'Proactive state unavailable.' })),
      el('span', { className: `sec-tag ${proactiveOn ? 'state-live' : 'state-unavailable'}`, textContent: proactive ? (proactiveOn ? 'On' : 'Off') : 'Unknown', role: 'status', 'aria-label': `Proactive: ${proactive ? (proactiveOn ? 'On' : 'Off') : 'Unknown'}` }));

    const row = (s) => {
      const name = s?.name || s?.id || 'Unnamed skill';
      const desc = s?.description ? String(s.description) : '';
      const steps = Number.isFinite(Number(s?.steps)) ? Number(s.steps) : Array.isArray(s?.steps) ? s.steps.length : 0;
      const perm = s?.permission ? String(s.permission) : 'unknown';
      const triggers = Array.isArray(s?.triggers) ? s.triggers.filter(Boolean).map(String) : [];
      return el('li', { className: 'item mem skill' },
        el('span', { className: 'text', title: desc || name },
          el('div', { className: 'skill-head' },
            el('b', { textContent: name }),
            el('span', { className: 'sec-tag', textContent: perm, 'aria-label': `Permission: ${perm}` })),
          desc ? el('small', { textContent: desc }) : null,
          el('small', { className: 'skill-meta', textContent: `${steps} step${steps === 1 ? '' : 's'}${triggers.length ? ` · triggers: ${triggers.join(', ')}` : ''}` })));
    };
    const { box, nav } = paged('skills', skills, row, { label: 'Skills', empty: 'No skills available yet.', id: 'skills-box' });
    return [
      el('div', { className: 'group', role: 'tabpanel', id: 'mem-panel', 'aria-labelledby': 'tab-skills' }, statusRow, proactiveRow),
      el('div', { className: 'group paged' }, box),
      foot(skills.length ? el('p', { className: 'usage', textContent: `${skills.length} skill${skills.length === 1 ? '' : 's'}` }) : null, nav, 'skills-foot'),
    ];
  }

  // ---------------------------------------------------------------- Settings
  // A masked key field that opens in place. id: a provider, or a voice service ('fish', 'gemini'). kinds: the kinds of key it takes
  // (Kimi and Xiaomi: a plan key or a pay-per-token key), picked above the field; onsave gets the kind's id.
  function keyForm(id, label, onsave, kinds = null) {
    const kind = kinds?.find((x) => x.id === ui.kind[id]) ?? kinds?.[0];
    const name = kind?.label ?? label;
    const input = el('input', { type: 'password', id: `key-${id}`, autocomplete: 'off', spellcheck: false, placeholder: `${name} key`, 'aria-label': `${name} API key`, maxLength: 1000 });
    const save = () => { const v = input.value.trim(); if (!v) return input.focus(); onsave(v, kind?.id); input.value = ''; closeKey(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); else if (e.key === 'Escape') { e.stopPropagation(); closeKey(); } });
    const row = el('div', { className: 'keyform', hidden: ui.key !== id, 'data-anim': `key-${id}` }, el('span', { className: 'px field' }, input), btn('Save', save, { k: `save:${id}` }));
    if (!kinds) return row;
    row.hidden = false; delete row.dataset.anim;
    return el('div', { className: 'keykinds', hidden: ui.key !== id, 'data-anim': `key-${id}` },
      picks(`${label} key type`, kinds.map((x) => [x.id, x.label]), kind.id, (v) => { ui.kind[id] = v; render(`kind-${id}:${v}`); }, `kind-${id}`,
        Object.fromEntries(kinds.map((x) => [x.id, x.billing]))),
      row);
  }

  const signIn = (p) => link('Sign in', () => act(`login:${p.id}`), { k: `login:${p.id}`, aria: `Sign in to ${p.label}`, disabled: !!state.loggingIn });
  const connect = (p) => link('Connect', () => act('local:connect'), { k: 'local:connect', aria: `Connect ${p.label}` });
  const addKey = (p) => link(ui.key === p.id ? 'Cancel' : 'Add key', () => toggleKey(p.id), { k: `addkey:${p.id}`, aria: `Add ${p.label} API key` });

  // A connected account's key: replace it (saving under the same kind overwrites it), or add one next to a sign-in.
  const changeKey = (p) => link(ui.key === p.id ? 'Cancel' : p.keySaved ? 'Change key' : 'Add key', () => toggleKey(p.id),
    { k: `addkey:${p.id}`, aria: `${p.keySaved ? 'Change the' : 'Add a'} ${p.label} API key` });

  // Settings, one page per concern.
  function modelPage() {
    const on = state.providers.filter((p) => p.on);
    const model = state.model ? `${state.model.provider}:${state.model.id}` : '';
    const select = on.length ? el('span', { className: 'px field select' },
      el('select', { 'aria-label': 'Model', 'data-k': 'model', on: { change: (e) => act(`model:${e.target.value}`) } },
        model ? null : el('option', { value: '', textContent: 'Pick a model', disabled: true, selected: true }),
        on.map((p) => el('optgroup', { label: p.label }, p.models.map((m) => el('option', { value: `${p.id}:${m.id}`, textContent: m.name, selected: `${p.id}:${m.id}` === model })))))) : null;
    // Google AI Studio / Gemini: discover models from https://generativelanguage.googleapis.com/v1beta/models
    const gemini = state.providers.find((p) => p.id === 'gemini');
    const gemStatus = gemini?.gemini?.status ?? (gemini?.on ? 'ready' : 'idle');
    const gemReady = gemStatus === 'ready' || (gemini?.on && (gemini?.models?.length ?? 0) > 0);
    const gemFailed = gemStatus === 'failed';
    const gemLoading = gemStatus === 'loading';
    const gemModels = gemini?.models ?? [];
    const geminiBox = gemini && gemini.on ? el('div', { className: 'reveal', 'data-anim': 'gemini' },
      el('p', { className: 'sub', textContent: 'Gemini models (Google AI Studio)' }),
      gemLoading ? el('p', { className: 'empty note', textContent: 'Discovering Gemini models…' }) : null,
      gemFailed ? el('div', { className: 'setting' },
        el('span', {}, geminiStatusError(gemini)),
        el('span', { className: 'row-btns' },
          link('Try again', () => send({ type: 'menu', id: 'gemini_retry' }), { k: 'gemini_retry', aria: 'Retry Gemini model discovery' }))) : null,
      gemReady ? el('div', { className: 'setting' },
        el('span', {}, 'Search Gemini models'),
        el('span', { className: 'row-btns' },
          el('span', { className: 'px field' },
            el('input', { type: 'search', id: 'gemini-search', value: ui.qg, placeholder: 'Search models…', 'aria-label': 'Search Gemini models', autocomplete: 'off', spellcheck: false, 'data-k': 'gemini-search', on: { input: (e) => { ui.qg = e.target.value; render('gemini-search'); } } })))) : null,
      gemReady ? el('span', { className: 'px field select' },
        el('select', { 'aria-label': 'Gemini model', 'data-k': 'gemini-model', on: { change: (e) => { if (e.target.value) act(`model:gemini:${e.target.value}`); } } },
          el('option', { value: '', textContent: 'Pick a Gemini model', disabled: true, selected: !model || !model.startsWith('gemini:') }),
          gemModels.filter((m) => !ui.qg || m.name.toLowerCase().includes(ui.qg) || m.id.toLowerCase().includes(ui.qg)).slice(0, 200).map((m) => el('option', { value: m.id, textContent: `${m.name} · Google`, selected: model === `gemini:${m.id}` })))) : null,
      el('div', { className: 'setting' },
        el('span', {}, 'Or enter a model ID', el('small', { textContent: 'Any Gemini model ID, e.g. gemini-2.5-flash or gemini-2.5-pro' })),
        el('span', { className: 'row-btns' },
          el('span', { className: 'px field' },
            el('input', { type: 'text', id: 'gemini-manual', value: ui.geminiManual ?? '', placeholder: 'model ID', 'aria-label': 'Gemini model ID', autocomplete: 'off', spellcheck: false, 'data-k': 'gemini-manual', on: { input: (e) => { ui.geminiManual = e.target.value; }, keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); const v = (ui.geminiManual ?? '').trim(); if (v) act(`model:gemini:${v}`); } } } })),
          btn('Use', () => { const v = (ui.geminiManual ?? '').trim(); if (v) act(`model:gemini:${v}`); }, { k: 'gemini_use', aria: 'Use the entered Gemini model ID' })))) : null;
    const geminiCard = !gemini?.on ? el('div', { className: 'setting' },
      el('span', {}, 'Google AI Studio (Gemini)', el('small', { textContent: 'Add your Gemini API key to run Google models directly' })),
      el('span', { className: 'row-btns' },
        addKey(gemini || { id: 'gemini', label: 'Gemini', method: 'key' }))) : null;
    const geminiKeyForm = !gemini?.on && ui.key === 'gemini' ? keyForm('gemini', 'Gemini', (key, kind) => send({ type: 'panel_key', provider: 'gemini', kind, key }), gemini?.kinds) : null;
    // OpenRouter: discover models from https://openrouter.ai/api/v1/models instead of a hardcoded list.
    const openRouter = state.providers.find((p) => p.id === 'openrouter');
    const orStatus = openRouter?.openRouter?.status ?? 'idle';
    const orReady = orStatus === 'ready';
    const orFailed = orStatus === 'failed';
    const orLoading = orStatus === 'loading';
    const orModels = orReady ? (openRouter?.models ?? []) : [];
    const orBox = openRouter && openRouter.on ? el('div', { className: 'reveal', 'data-anim': 'openrouter' },
      el('p', { className: 'sub', textContent: 'OpenRouter models' }),
      orLoading ? el('p', { className: 'empty note', textContent: 'Discovering OpenRouter models…' }) : null,
      orFailed ? el('div', { className: 'setting' },
        el('span', {}, orStatusError(openRouter)),
        el('span', { className: 'row-btns' },
          link('Try again', () => send({ type: 'menu', id: 'openrouter_retry' }), { k: 'openrouter_retry', aria: 'Retry OpenRouter model discovery' }))) : null,
      orReady ? el('div', { className: 'setting' },
        el('span', {}, 'Search OpenRouter models'),
        el('span', { className: 'row-btns' },
          el('span', { className: 'px field' },
            el('input', { type: 'search', id: 'openrouter-search', value: ui.q, placeholder: 'Search models…', 'aria-label': 'Search OpenRouter models', autocomplete: 'off', spellcheck: false, 'data-k': 'openrouter-search', on: { input: (e) => { ui.q = e.target.value; render('openrouter-search'); } } })))) : null,
      orReady ? el('span', { className: 'px field select' },
        el('select', { 'aria-label': 'OpenRouter model', 'data-k': 'openrouter-model', on: { change: (e) => { if (e.target.value) act(`model:openrouter:${e.target.value}`); } } },
          el('option', { value: '', textContent: 'Pick an OpenRouter model', disabled: true, selected: !model || !model.startsWith('openrouter:') }),
          orModels.filter((m) => !ui.q || m.name.toLowerCase().includes(ui.q) || m.id.toLowerCase().includes(ui.q)).slice(0, 200).map((m) => el('option', { value: m.id, textContent: `${m.name} · OpenRouter`, selected: model === `openrouter:${m.id}` })))) : null,
      el('div', { className: 'setting' },
        el('span', {}, 'Or enter a model ID', el('small', { textContent: 'Any OpenRouter model ID, e.g. google/gemini-2.5-flash or openrouter/auto' })),
        el('span', { className: 'row-btns' },
          el('span', { className: 'px field' },
            el('input', { type: 'text', id: 'openrouter-manual', value: ui.manual ?? '', placeholder: 'model ID', 'aria-label': 'OpenRouter model ID', autocomplete: 'off', spellcheck: false, 'data-k': 'openrouter-manual', on: { input: (e) => { ui.manual = e.target.value; }, keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); const v = (ui.manual ?? '').trim(); if (v) act(`model:openrouter:${v}`); } } } })),
          btn('Use', () => { const v = (ui.manual ?? '').trim(); if (v) act(`model:openrouter:${v}`); }, { k: 'openrouter_use', aria: 'Use the entered OpenRouter model ID' })))) : null;
    const accounts = state.providers.filter((p) => p.on || p.method);
    const { box, nav } = paged('accounts', accounts, (p) => el('li', { className: `acct${ui.key === p.id ? ' open' : ''}` },
      el('div', { className: 'setting' },
        // Connected: a lit dot by the name, its word in a tooltip (and for screen readers).
        el('span', { className: 'acct-name' }, p.label, p.on ? el('span', { className: 'led on', role: 'img', 'aria-label': p.method === 'local' ? 'Connected' : 'Signed in', 'data-tip': p.method === 'local' ? 'Connected' : 'Signed in' }) : null),
        p.on ? el('span', { className: 'row-btns' },
          p.key ? changeKey(p) : null,
          ui.key === p.id ? null : armed(p.signedIn && !p.keySaved ? 'Sign out' : 'Remove', 'Confirm', `signout:${p.id}`, `signout:${p.id}`, `Remove ${p.label} from JARVIS V2`))
          : state.loggingIn === p.id ? el('span', { className: 'waiting', textContent: 'Signing in…' })
          : p.method === 'local' ? connect(p)
          : p.method === 'oauth' ? (p.key ? el('span', { className: 'links' }, signIn(p), addKey(p)) : signIn(p))
          : addKey(p)),
      // Ollama: why its models aren't in the Model menu (not running, or none can see images).
      p.note ? el('p', { className: 'empty note', textContent: p.note }) : null,
      p.method === 'key' || p.key ? keyForm(p.id, p.label, (key, kind) => send({ type: 'panel_key', provider: p.id, kind, key }), p.kinds) : null),
    { label: 'Accounts', pin: accounts.findIndex((p) => p.id === ui.key) });
    // The line under the picker is only there when there is something to do there: no account to sign in to, or
    // no model picked yet. With a model answering, the page says nothing more.
    const pickHint = !on.length ? 'Sign in to an account below first.' : model ? null : 'Pick a model to answer you.';
    return [
      group('Model', 'Which AI answers you.', null,
        select, geminiBox, orBox, geminiCard, geminiKeyForm,
        (!on.length && !geminiCard && pickHint ? el('p', { className: 'empty', textContent: pickHint }) : null)),
      el('div', { className: 'group paged' }, el('div', { className: 'ghead' }, el('h2', { textContent: 'Accounts' }), el('p', { textContent: 'Sign in to use their models.' })), box),
      foot(null, nav),
    ];
  }
  // A short error line for the Gemini discovery state.
  function geminiStatusError(p) {
    const e = p?.gemini?.error;
    return e === 'gemini_invalid_key' ? "That Gemini key didn't work. Paste it again from aistudio.google.com."
      : e === 'gemini_rate_limited' ? "Gemini rate limited. Wait a moment and try again."
      : e === 'gemini_network' ? "Couldn't reach Google AI Studio. Check the connection and try again."
      : "Google AI Studio didn't return any models.";
  }
  // A short error line for the OpenRouter discovery state.
  function orStatusError(p) {
    const e = p?.openRouter?.error;
    return e === 'invalid_key' ? "That OpenRouter key didn't work. Paste it again from openrouter.ai/settings/keys."
      : e === 'network' ? "Couldn't reach OpenRouter. Check the connection and try again."
      : "OpenRouter didn't return any models.";
  }
  const COLOR_PRESETS = [
    ['#2bb8ff', 'JARVIS Blue', 'أزرق جارفيس'],
    ['#00f5d4', 'Electric Cyan', 'سيان نيون'],
    ['#10b981', 'Emerald Matrix', 'أخضر زمردي'],
    ['#f59e0b', 'Solar Gold', 'ذهبي شمسي'],
    ['#ef4444', 'Reactor Red', 'أحمر مفاعل'],
    ['#a855f7', 'Cyber Violet', 'بنفسجي سايبر'],
    ['#ec4899', 'Neon Pink', 'وردي نيون'],
    ['#e2e8f0', 'Titanium Ice', 'تيتانيوم فضي'],
  ];

  function appearancePage() {
    const T = themeKit();
    const t = themeOf();
    const currentColor = t?.customColor || state?.customColor || '#78ffe2';
    const currentShade = Number(t?.colorShade ?? 0);
    const currentSat = Number(t?.colorSaturation ?? 1.0);
    const pal = T?.paletteFrom ? T.paletteFrom(currentColor, currentShade, currentSat) : {
      LED: [currentColor, currentColor, currentColor, currentColor, currentColor],
      ACC: currentColor,
    };

    const applyColorChange = (newColor, newShade = currentShade, newSat = currentSat) => {
      ui.customColor = newColor;
      const patch = { customColor: newColor, colorShade: newShade, colorSaturation: newSat };
      if (T) {
        const computed = T.paletteFrom(newColor, newShade, newSat);
        patch.core = computed.HOT;
        patch.reactor = computed.MID;
        patch.neural = computed.ACC;
        patch.glow = computed.ACC;
      }
      themePreview(patch);
      themeCommit(patch);
      act(`customcolor:${newColor}`);
      render('appearance');
    };

    const shadeLabel = (n) => n < -15 ? `داكن / عميق (${n > 0 ? '+' : ''}${n})` : n > 15 ? `مضيء / ساطع (${n > 0 ? '+' : ''}${n})` : `متوازن (${n > 0 ? '+' : ''}${n})`;
    const satLabel = (n) => `${Math.round(n * 100)}% ${n < 0.6 ? '(هادئ)' : n > 1.1 ? '(نيون)' : '(طبيعي)'}`;

    const swatches = COLOR_PRESETS.map(([hex, enLabel, arLabel]) =>
      el('button', {
        className: `swatch-btn${currentColor.toLowerCase() === hex.toLowerCase() ? ' active' : ''}`,
        type: 'button',
        title: `${arLabel} (${enLabel})`,
        'aria-label': `${arLabel} (${enLabel})`,
        style: `background: ${hex}; color: ${hex};`,
        on: { click: () => applyColorChange(hex) }
      })
    );

    const strip = el('div', { className: 'palette-strip', title: 'Live Palette Tiers (قاعدة، هيكل، فرعي، توهج، إضاءة)' },
      ...pal.LED.map((tierColor) => el('div', { className: 'palette-tier', style: `background: ${tierColor};` }))
    );

    return [
      group('Color & Tone (اللون ودرجته)', 'تحكم كامل في اللون الرئيسي ودرجته وسطوعه وتشبعه عبر كافة النوافذ والبطاقات والمجسمات.', null,
        toggle(
          'Auto-harmonize with system color (تناسق تلقائي مع ألوان النظام)',
          state?.systemAccentColor
            ? `متزامن تلقائياً مع لون نظام KDE/سطح المكتب (${state.systemAccentColor.toUpperCase()}) في كل نافذة ومكوّن`
            : 'توحيد تلقائي للألوان عبر كافة النوافذ والبطاقات بدون استثناء',
          !!state?.syncSystemColor,
          () => act('sync_system_color'),
          'sync-system-color'
        ),
        // Color Picker & Quick Swatches
        el('div', { className: 'setting' },
          el('span', {}, 'Main color (اللون الأساسي)', el('small', { textContent: 'اختر أي لون بحرية تامة، أو اختر من الألوان السريعة.' })),
          el('div', { className: 'color-picker-row' },
            el('input', {
              type: 'color', id: 'custom-color', value: currentColor, 'aria-label': 'Custom tint color',
              on: {
                input: (e) => {
                  ui.customColor = e.target.value;
                  themePreview({ customColor: e.target.value, colorShade: currentShade, colorSaturation: currentSat });
                },
                change: (e) => applyColorChange(e.target.value),
              }
            }),
            el('span', { className: 'color-hex-tag', textContent: currentColor.toUpperCase() })
          )
        ),
        el('div', { className: 'color-swatches' }, ...swatches),

        // Shade / Degree slider
        el('div', { className: 'setting' },
          el('span', { id: 'lbl-theme-shade' }, 'Color shade (درجة اللون والسطوع)',
            el('small', { textContent: 'درجة عمق وسكون اللون: سالب للألوان الداكنة والعميقة، وموجب للألوان المضيئة والساطعة.' })),
          el('span', { className: 'row-btns' },
            el('span', { className: 'color-hex-tag', id: 'lbl-shade-val', textContent: shadeLabel(currentShade) }),
            el('input', {
              type: 'range', min: -50, max: 50, step: 1, value: currentShade, 'aria-labelledby': 'lbl-theme-shade',
              on: {
                input: (e) => {
                  const val = Number(e.target.value);
                  const lbl = $('lbl-shade-val');
                  if (lbl) lbl.textContent = shadeLabel(val);
                  themePreview({ customColor: currentColor, colorShade: val, colorSaturation: currentSat });
                },
                change: (e) => applyColorChange(currentColor, Number(e.target.value), currentSat),
              }
            })
          )
        ),

        // Saturation / Intensity slider
        el('div', { className: 'setting' },
          el('span', { id: 'lbl-theme-sat' }, 'Vibrancy / Saturation (شدة التشبع والحدة)',
            el('small', { textContent: 'من الألوان الهادئة والمعدنية إلى ألوان النيون الفاقعة والمشبعة.' })),
          el('span', { className: 'row-btns' },
            el('span', { className: 'color-hex-tag', id: 'lbl-sat-val', textContent: satLabel(currentSat) }),
            el('input', {
              type: 'range', min: 0.2, max: 1.5, step: 0.05, value: currentSat, 'aria-labelledby': 'lbl-theme-sat',
              on: {
                input: (e) => {
                  const val = Number(e.target.value);
                  const lbl = $('lbl-sat-val');
                  if (lbl) lbl.textContent = satLabel(val);
                  themePreview({ customColor: currentColor, colorShade: currentShade, colorSaturation: val });
                },
                change: (e) => applyColorChange(currentColor, currentShade, Number(e.target.value)),
              }
            })
          )
        ),

        // Live Palette Preview Strip
        el('div', { className: 'setting' },
          el('span', {}, 'Palette harmony (تناغم طبقات النوافذ والزجاج)', el('small', { textContent: 'تدرج المستويات الخمسة للبطاقات، النصوص، الإطارات، والتوهج.' })),
          strip
        ),

        // Reset button
        el('div', { className: 'row-btns', style: 'margin-top: 6px;' },
          btn('استعادة اللون الافتراضي (Reset to Default)', () => {
            applyColorChange('#78ffe2', 0, 1.0);
          }, { k: 'customcolor_reset', aria: 'Reset color and shade to default' })
        )
      ),
      group('Size', 'How big I am on your screen.', null, picks('Size', state.sizes, state.size, (x) => act(`size:${x}`), 'size')),
      themeGroup(),
    ];
  }

  // ---- the hybrid entity's theme ----
  // roamies/theme.js owns the values, the presets and the validation; this only edits them. A change is previewed
  // here at once (the tiles above use the same theme) and saved when the control is let go, so dragging a slider
  // never fights a re-render. The sidecar keeps the JSON and hands it to every page, so it survives a restart.
  const themeKit = () => window.Roamie?.theme ?? null;
  const themeOf = () => themeKit()?.current ?? state?.theme ?? null;
  const themePreview = (patch) => { themeKit()?.apply(patch); };
  const themeCommit = (patch) => {
    const T = themeKit();
    if (!T) return;
    T.apply(patch);
    act(`theme:${JSON.stringify(T.current)}`);
  };
  function themeGroup() {
    const T = themeKit(), t = themeOf();
    if (!T || !t) return null;
    const color = (key, label) => el('label', { className: 'theme-col' },
      el('span', { textContent: label }),
      el('input', { type: 'color', value: t[key], 'aria-label': `${label} color`, 'data-k': `theme-${key}`,
        on: { input: (e) => themePreview({ [key]: e.target.value }), change: (e) => themeCommit({ [key]: e.target.value }) } }));
    const range = (key, label, min, max, step, fmt) => {
      const out = el('span', { className: 'row-btns', 'aria-hidden': 'true', textContent: fmt(t[key]) });
      return el('div', { className: 'setting' },
        el('span', { id: `lbl-theme-${key}` }, label),
        el('span', { className: 'row-btns' }, out,
          el('input', { type: 'range', min, max, step, value: t[key], 'aria-labelledby': `lbl-theme-${key}`, 'data-k': `theme-${key}`,
            on: {
              input: (e) => { const v = Number(e.target.value); out.textContent = fmt(v); themePreview({ [key]: v }); },
              change: (e) => themeCommit({ [key]: Number(e.target.value) }),
            } })));
    };
    const file = el('input', { type: 'file', accept: 'application/json,.json', hidden: true, 'data-k': 'theme-import-file',
      on: { change: async (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (!f) return;
        const r = T.parse(await f.text());
        if (!r.theme) return note(`That file is not a theme: ${r.problems.join(', ')}.`, true);
        themeCommit(r.theme);
        note('Theme imported.');
      } } });
    const pct = (n) => `${Math.round(n * 100)}%`;
    // Following the work: the renderer asks theme.styleFor(state) each frame, so this is only the switch and the table
    // it reads; picking a chip goes back to one structure.
    const names = Object.fromEntries(T.STYLES.map(([id, label]) => [id, label]));
    const STATES = [['idle', 'Idle'], ['listening', 'Listening'], ['thinking', 'Thinking'], ['tool_execution', 'Running a tool'], ['speaking', 'Speaking'], ['success', 'Success'], ['error', 'Error'], ['offline', 'Offline'], ['sleeping', 'Asleep']];
    const map = STATES.map(([st, label]) => `${label}: ${names[T.STATE_STYLE?.[st]] ?? '\u2014'}`).join(' \u00b7 ');
    const auto = t.styleMode === 'auto';
    return group('Hybrid entity', auto
      ? 'The orb follows what I am doing, morphing between six structures. Pick a style below to keep one instead.'
      : 'The 3D orb\u2019s structure, colors, glow, particles and motion. Shown by the Hybrid look above. Each style brings its own palette; the colors below stay editable.', null,
      // Re-rendered here as well as saved: a switch that only moves after a round trip feels stuck, and the map
      // below only makes sense while the orb is following the work.
      toggle('Follow my state', auto ? 'Idle, listening, thinking, tools, speaking: each has its own structure.' : 'Off: the style picked below is the one kept.', auto, () => { themeCommit({ styleMode: auto ? 'fixed' : 'auto' }); render('appearance'); }, 'themestylemode'),
      picks('Style', T.STYLES.map(([id, name]) => [id, name]), t.style, (id) => { themeCommit({ ...T.withStyle(id), styleMode: 'fixed' }); render('appearance'); }, 'themestyle'),
      // A paragraph, not a hint inside a row: the row's hint is clamped to two lines and this is the whole table.
      auto ? el('p', { className: 'by', textContent: `State map \u2014 ${map}` }) : null,
      el('div', { className: 'setting' },
        el('span', {}, 'Preset', el('small', { textContent: 'A starting point; editing a color keeps it only while it still matches.' }))),
      picks('Preset', T.PRESETS.map(([id, name]) => [id, name]), t.preset, (id) => themeCommit(T.fromPreset(id)), 'themepreset'),
      el('div', { className: 'setting' },
        el('span', {}, 'Colors', el('small', { textContent: 'HEX, from the color picker.' }))),
      el('div', { className: 'theme-cols' }, color('core', 'Core'), color('reactor', 'Reactor'), color('neural', 'Neural'), color('glow', 'Glow')),
      range('glowIntensity', 'Glow', 0, 2, 0.05, (n) => pct(n / 2)),
      range('particleOpacity', 'Particle brightness', 0, 1, 0.05, pct),
      range('transparency', 'Transparency', 0, 0.9, 0.05, pct),
      el('div', { className: 'setting' },
        el('span', { id: 'lbl-theme-particles' }, 'Particles', el('small', { textContent: 'The neural field\u2019s points. Fewer is cheaper on an integrated GPU.' })),
        el('span', { className: 'row-btns' },
          el('span', { 'aria-hidden': 'true', textContent: String(t.particles) }),
          el('input', { type: 'range', min: 8, max: T.MAX_PARTICLES, step: 8, value: t.particles, 'aria-labelledby': 'lbl-theme-particles', 'data-k': 'theme-particles',
            on: {
              input: (e) => { const v = Number(e.target.value); themePreview({ particles: v }); },
              change: (e) => themeCommit({ particles: Number(e.target.value) }),
            } }))),
      el('div', { className: 'setting' },
        el('span', {}, 'Rendering quality', el('small', { textContent: 'Auto steps down when frames run long.' })),
        picks('Rendering quality', [['auto', 'Auto'], ['high', 'High'], ['low', 'Low']], t.quality, (q) => themeCommit({ quality: q }), 'theme-quality')),
      toggle('Animate', 'Off: the orb holds still (the LED fallback shows).', t.animate, () => themeCommit({ animate: !t.animate }), 'theme-animate'),
      toggle('Audio-reactive', 'The mic and the voice move the plasma.', t.audioReactive, () => themeCommit({ audioReactive: !t.audioReactive }), 'theme-audior'),
      el('div', { className: 'setting' },
        el('span', {}, 'Theme file', el('small', { textContent: 'Copy a theme to a file, or load one from a file.' })),
        el('span', { className: 'row-btns' },
          btn('Export', () => {
            const url = URL.createObjectURL(new Blob([T.serialize(t)], { type: 'application/json' }));
            const a = el('a', { href: url, download: 'jarvis-theme.json' });
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
          }, { k: 'theme-export' }),
          el('label', { className: 'px btn ghost', 'data-k': 'theme-import' }, 'Import', file))),
      el('div', { className: 'setting' },
        el('span', {}, 'Defaults', el('small', { textContent: 'JARVIS Blue, glow and particles back where they started.' })),
        btn('Reset to defaults', () => themeCommit(T.fromPreset('jarvis-blue')), { k: 'theme-reset' })),
    );
  }
  // The looks as live tiles: each one's character, playing, at the size picked below. Kept between renders (a state update mustn't restart
  // them); hovering or focusing one makes it wave; picking it makes it cheer.
  const tiles = new Map();
  function lookTiles() {
    const g = tiles.get('_group') ?? el('div', { className: 'looks', role: 'radiogroup', 'aria-label': 'Look' });
    tiles.set('_group', g);
    g.replaceChildren(...state.looks.map(([id, name]) => {
      let t = tiles.get(id);
      if (!t) {
        const cv = el('canvas', { 'aria-hidden': 'true' });
        const b = el('button', { className: 'px looktile', type: 'button', role: 'radio', 'data-k': `look:${id}` }, cv, el('span', { className: 'name', textContent: name }));
        const r = liveRoamie(cv, 104, 76, { look: id, y: 0.55, form: state.size, pal: state.customColor ? paletteFromColor(state.customColor) : LED });
        t = { b, r, waved: 0 };
        const wave = () => { if (r && Date.now() - t.waved > 3500) { t.waved = Date.now(); r.act('wave'); } };
        b.addEventListener('pointerenter', wave);
        b.addEventListener('focus', () => b.matches(':focus-visible') && wave());
        b.addEventListener('click', () => { if (state.look !== id) { r?.act('hype'); act(`look:${id}`); } });
        tiles.set(id, t);
        r?.appear('crt');
      }
      t.r?.setForm(state.size);
      const on = state.look === id;
      t.b.setAttribute('aria-checked', String(on)); t.b.tabIndex = on ? 0 : -1;
      return t.b;
    }));
    return g;
  }
  // VoiceStudio on this computer: whether it's ready (or exactly why not), its engine, the voice, and Check again.
  function studioRows() {
    const vs = state.studio ?? { checking: true };
    const status = vs.checking ? 'Checking VoiceStudio…' : vs.ok ? `Connected${vs.engine ? ` · ${vs.engine}` : ''}` : vs.message || "VoiceStudio isn't available.";
    const voices = vs.voices ?? [];
    return [
      el('div', { className: 'setting' },
        el('span', {}, 'VoiceStudio', el('small', { className: vs.ok || vs.checking ? '' : 'bad', textContent: status, role: vs.ok || vs.checking ? null : 'alert' })),
        el('span', { className: 'row-btns' }, link('Check again', () => act('voicestudio_check'), { k: 'voicestudio_check', aria: 'Check VoiceStudio again' }))),
      vs.ok ? el('div', { className: 'reveal', 'data-anim': 'studio-voice' },
        el('p', { className: 'sub', textContent: `Voice for ${state.name}` }),
        el('span', { className: 'px field select' },
          el('select', { 'aria-label': 'VoiceStudio voice', 'data-k': 'studiovoice', on: { change: (e) => act(`studiovoice:${e.target.value}`) } },
            el('option', { value: 'default', textContent: 'Engine default', selected: !vs.voice || !voices.some((x) => x.id === vs.voice) }),
            voices.map((x) => el('option', { value: x.id, textContent: x.name, selected: x.id === vs.voice })))),
        voices.length ? null : el('p', { className: 'why', textContent: 'Save a voice in VoiceStudio (clone or design one) to pick it here.' }),
      ) : null,
    ];
  }
  const TTS_NAMES = { fish: 'Fish Audio', gemini: 'Gemini', voicestudio: 'VoiceStudio' };
  function voicePage() {
    const v = state.voice;
    // The service that speaks, each with its own key: Fish Audio's voice is the look's and it has models to pick
    // from; Gemini has a list of voices and two models; VoiceStudio runs on this computer and needs no key.
    const tts = TTS_NAMES[state.tts] ? state.tts : 'fish', T = TTS_NAMES[tts], local = tts === 'voicestudio', hasKey = local || !!state[`${tts}Key`];
    // Gemini can speak with the key the AI already has (the Model page), until the voice gets one of its own.
    const shared = tts === 'gemini' && hasKey && !!state.geminiShared;
    // Arabic: whether this service can say it (its own docs, not a guess), and the voice picked for it when it has
    // a list to pick from (Gemini's voices, VoiceStudio's saved ones). Fish's voices are the looks' own: no picker.
    const ar = state.arabic ?? {};
    const arVoices = ar.voices ?? [];
    const m = state.mic ?? { status: 'idle', inputs: [], pick: '' };
    // Hearing: the on-device model, or Gemini's transcription (where the voice helper can hand its take over).
    const h = state.hearing ?? { provider: 'local', cloud: false, models: [] };
    const inputs = m.inputs ?? [];
    const def = inputs.find((x) => x.default);
    // Hearing: picking Gemini before a key is saved opens the field where the choice was made, with what it will do.
    // Sending the switch first would be refused by the sidecar (it keeps the on-device model without a key), and the
    // page would redraw unchanged, as if the press had done nothing.
    const pickHearing = (x) => {
      if (x === 'gemini' && !h.key) {
        disarm();
        if (ui.key !== 'stt') toggleKey('stt');
        note('Add a Gemini key to hear with Gemini.');
        return;
      }
      if (ui.key === 'stt') ui.key = null;
      act(`hearing:${x}`);
    };
    const micLabel = (name) => inputs.find((x) => x.name === name)?.description || name;
    const micStatus = m.state === 'fallback'
      ? `${micLabel(m.wanted ?? m.pick) || 'That microphone'} isn't connected: recording from ${m.using ?? 'the default'}.`
      : m.using ? `Recording from ${micLabel(m.using)}.`
        : m.why ? m.why
          : m.status === 'loading' ? 'Asking the system which microphones there are…'
            : m.pick ? "Saved: this one when it's connected." : "The system's default microphone (the one your desktop uses).";
    return [
      group('Spoken replies', 'Hear me as well as read me.', null,
        picks('Replies', [['text', 'Text only'], ['voice', 'Voice and text']], state.replies, (x) => {
          if (x === 'voice' && !hasKey) { ui.key = tts; render(`key-${tts}`); note(`Add a ${T} key to hear me talk.`); return; }
          act(`replies:${x}`);
        }, 'replies'),
        // A line said on the spot: the model isn't asked, so an outage or an empty quota can't hide a broken voice.
        el('div', { className: 'setting' },
          el('span', {}, 'Test', el('small', { textContent: 'Hear the voice now, without asking me anything' })),
          el('span', { className: 'row-btns' }, link('Test voice', () => act('voicetest'), { k: 'voicetest', aria: 'Hear a test line in my voice' }))),
        picks('Speaking speed', [[0.9, 'Slower'], [1, 'Normal'], [1.1, 'Faster']], state.speechRate ?? 1, (x) => act(`speechrate:${x}`), 'speechrate',
          { 0.9: 'A little slower. Pitch drops with it, like a tape.', 1: "The service's own pace.", 1.1: 'A little quicker. Pitch rises with it.' }),
        el('p', { className: 'sub', textContent: 'Voice provider' }),
        picks('Voice provider', Object.entries(TTS_NAMES), tts, (x) => {
          if (x !== 'voicestudio' && !state[`${x}Key`]) { ui.key = x; note(`Add a ${TTS_NAMES[x]} key to hear me talk.`); } // its key field opens with it
          act(`tts:${x}`);
        }, 'tts', { fish: 'A voice for each look, acted out with feeling. Billed to your Fish Audio account.', gemini: "Google's voices: pick one of 30. Billed to your Google AI Studio account.", voicestudio: 'The free VoiceStudio app on this computer, in the engine and voices you set up there. Nothing leaves your computer.' }),
        local ? el('div', { className: 'reveal', 'data-anim': 'studio' }, studioRows()) : null,
        tts === 'gemini' && hasKey && state.geminiVoices?.length ? el('div', { className: 'reveal', 'data-anim': 'gemini-voice' },
          el('p', { className: 'sub', textContent: `Voice for ${state.name}` }),
          el('span', { className: 'px field select' },
            el('select', { 'aria-label': 'Gemini voice', 'data-k': 'geminivoice', on: { change: (e) => act(`geminivoice:${e.target.value}`) } },
              state.geminiVoices.map((g) => el('option', { value: g.id, textContent: `${g.id} · ${g.style}`, selected: g.id === state.geminiVoice })))),
        ) : null,
        tts === 'gemini' && hasKey && state.geminiModels?.length ? el('div', { className: 'reveal', 'data-anim': 'gemini-model' },
          el('p', { className: 'sub', textContent: 'Voice model' }),
          picks('Voice model', state.geminiModels.map((c) => [c.id, c.name]), state.geminiModel, (x) => act(`geminimodel:${x}`), 'geminimodel',
            Object.fromEntries(state.geminiModels.map((c) => [c.id, `${GEMINI_WHY_LONG[c.id] ?? ''} ${geminiPrice(c)}`.trim()]))),
          el('p', { className: 'why', textContent: GEMINI_WHY[state.geminiModel] ?? '' }),
        ) : null,
        tts === 'fish' && state.replies === 'voice' && state.fishModels?.length ? el('div', { className: 'reveal', 'data-anim': 'fish-model' },
          el('p', { className: 'sub', textContent: 'Voice model' }),
          picks('Voice model', state.fishModels.map((c) => [c.id, c.name]), state.fishModel, (x) => act(`fishmodel:${x}`), 'fishmodel',
            Object.fromEntries(state.fishModels.map((c) => [c.id, `${WHY_LONG[c.id] ?? ''} ${price(c)}`.trim()]))),
          el('p', { className: `why${state.fishFree ? ' late' : ''}`, textContent: state.fishFree ? "No credit left, so it's on Fish's free tier" : WHY[state.fishModel] ?? '' }),
        ) : null,
        local ? null : el('div', { className: 'setting' },
          el('span', {}, `${T} key`, el('small', { textContent: shared ? 'Shared with the Model page' : hasKey ? `Saved in ${where()}` : 'Needed for spoken replies' })),
          el('span', { className: 'row-btns' },
            link(ui.key === tts ? 'Cancel' : shared ? 'Use another' : hasKey ? 'Change' : 'Add', () => toggleKey(tts), { k: `addkey:${tts}`, aria: hasKey ? `Change the ${T} key` : `Add a ${T} key` }),
            hasKey && !shared && ui.key !== tts ? armed('Remove', 'Confirm', `${tts}key-remove`, `${tts}key_remove`, `Remove the ${T} key`) : null)),
        local ? null : keyForm(tts, T, (key) => send({ type: `panel_${tts}key`, key })),
        // Arabic follows the reply's own text (never a setting to remember): this is the voice it's read in.
        el('div', { className: 'setting' },
          el('span', {}, 'Arabic'),
          arVoices.length ? el('span', { className: 'px field select' },
            el('select', { 'aria-label': 'Voice for Arabic', 'data-k': 'arvoice', on: { change: (e) => act(`arvoice:${e.target.value}`) } },
              el('option', { value: 'default', textContent: tts === 'gemini' ? `Same as English (${state.geminiVoice})` : "The engine's default", selected: !ar.voice }),
              arVoices.map((x) => el('option', { value: x.id, textContent: x.name ?? `${x.id} · ${x.style ?? ''}`, selected: x.id === ar.voice })))) : null),
        ar.note ? el('p', { className: `why wrap${ar.support === false ? ' late' : ''}`, textContent: ar.note }) : null),
      group('Microphone', 'Which one I listen from.', null,
        // Its own row: device names are long, and a label squeezed next to one becomes "Mic".
        el('p', { className: 'sub', textContent: 'Input device' }),
        el('div', { className: 'links' },
          inputs.length ? el('span', { className: 'px field select' },
            el('select', { 'aria-label': 'Microphone', 'data-k': 'mic', on: { change: (e) => act(`mic:${e.target.value}`) } },
              el('option', { value: '', textContent: `System default${def ? ` · ${def.description}` : ''}`, selected: !m.pick }),
              inputs.map((x) => el('option', { value: x.name, textContent: x.description || x.name, selected: x.name === m.pick })))) : null,
          link(m.status === 'loading' ? 'Checking…' : inputs.length ? 'Refresh' : 'Find microphones', () => act('mics'), { k: 'mics', aria: 'List the microphones' })),
        el('p', { className: `why wrap${m.state === 'fallback' ? ' late' : ''}`, textContent: micStatus }),
        m.state === 'fallback' ? el('p', { className: 'why wrap late', textContent: 'Plug it back in, or pick another one here; until then the default is used, so talking still works.' }) : null),
      v ? group('Talking to me', 'Speak instead of typing.', null,
        toggle('Voice control', v.download
          ? (v.download.status === 'downloading' ? `Downloading the voice model… ${v.download.pct}%` : v.download.status === 'error' ? 'The download failed' : `Needs a ${v.download.size} download`)
          : v.summary, v.on, () => act('voice'), 'voice'),
        // Listening needs the speech model (Windows and Linux download it first), so it isn't offered before then.
        v.on && v.ready ? link('Listen', () => act('listen'), { k: 'listen', aria: 'Start listening' }) : null,
        v.download && v.download.status !== 'downloading' ? el('div', { className: 'links' }, link(v.download.status === 'error' ? 'Retry the download' : `Download (${v.download.size})`, () => act('voicedl'), { k: 'voicedl' })) : null,
        (v.mac || v.canMute) ? toggle(v.mac ? 'Mute Mac while talking' : 'Mute audio while talking', 'Other sounds go quiet while you talk', v.mute, () => act('mutetalk'), 'mutetalk') : null) : null,
      // Hearing: what turns a take into words. On-device is the default; Gemini identifies Arabic, English and the
      // two mixed in one sentence by itself, which the on-device model on Windows and Linux can't read at all.
      v && v.ready && h.cloud ? group('Hearing', 'What turns your voice into words.', null,
        picks('Speech to text', [['local', 'On this computer'], ['gemini', 'Gemini']], h.provider, pickHearing, 'hearing', {
          local: h.where ? `The speech model on ${h.where}. Nothing leaves your computer.` : 'Nothing leaves your computer.',
          gemini: 'Google writes down each take, in whatever language you speak. The audio goes to Gemini. A Gemini key is needed first.',
        }),
        // Chosen Gemini, no key yet: what is missing and what happens next, then the one field that fixes it.
        !h.key && h.provider !== 'gemini' && ui.key === 'stt' ? el('div', { className: 'reveal', 'data-anim': 'hearing-key' },
          el('p', { className: 'why wrap', textContent: 'Gemini writes down each take — Arabic, English, or both in one sentence — and its audio goes to Google. Until a key is saved here, this computer keeps listening.' }),
          keyForm('stt', 'Gemini', (key) => send({ type: 'panel_sttkey', key })),
        ) : null,
        h.provider === 'gemini' ? el('div', { className: 'reveal', 'data-anim': 'hearing-gemini' },
          h.models?.length > 1 ? picks('Hearing model', h.models.map((m2) => [m2.id, m2.name]), h.model, (x) => act(`sttmodel:${x}`), 'sttmodel') : null,
          el('div', { className: 'setting' },
            el('span', {}, 'Gemini key', el('small', { textContent: h.own ? `Saved in ${where()}` : h.voice ? 'Shared with my Gemini voice' : h.shared ? 'Shared with the Model page' : 'Needed for Gemini hearing' })),
            el('span', { className: 'row-btns' },
              link(ui.key === 'stt' ? 'Cancel' : h.own ? 'Change' : h.key ? 'Use another' : 'Add', () => { ui.key = ui.key === 'stt' ? null : 'stt'; render('key-stt'); }, { k: 'addkey:stt', aria: h.own ? 'Change the Gemini hearing key' : 'Add a Gemini hearing key' }),
              h.own && ui.key !== 'stt' ? armed('Remove', 'Confirm', 'sttkey-remove', 'sttkey_remove', 'Remove the Gemini hearing key') : null)),
          keyForm('stt', 'Gemini', (key) => send({ type: 'panel_sttkey', key })),
          el('p', { className: 'why wrap', textContent: "Each take's audio goes to Google to be written down, and nowhere else. If Gemini can't be reached, what this computer heard is used instead." }),
        ) : null,
        h.provider === 'gemini' && !h.key ? el('p', { className: 'why wrap late', textContent: 'Add a Gemini key, or the Gemini voice key is used. The Model page key works too.' }) : null,
      ) : null,
    ];
  }
  // Connections: the two optional outside services. Each one is off until it's set up here, and JARVIS V2 works the
  // same without either; the browser bridge is a third thing with the same vendor name, so it says so.
  const CONN = {
    development: 'Anything you test. Traces are labelled with it, nothing more.',
    production: 'Your everyday use. Traces are labelled with it, nothing more.',
  };
  function connectionsPage() {
    const r = state.respan ?? {};
    const e = state.exa ?? {};
    const g = state.gmail ?? {};
    const setRespan = (settings) => send({ type: 'panel_respan', settings });
    const respanLine = !r.enabled ? 'Off: nothing is recorded and nothing leaves this computer.'
      : r.ready ? `Connected. ${r.stats?.traces ? `${r.stats.traces} trace${r.stats.traces === 1 ? '' : 's'} so far this session.` : 'Traces are sent as you use JARVIS.'}`
        : r.status === 'not_configured' ? 'On, but no key is saved yet: nothing is sent until one is.'
          : r.status === 'failed' ? `Not connected: ${r.reason || 'the SDK could not start'}.`
            : r.keySaved ? 'Starting…' : 'On, but no key is saved yet.';
    const exaLine = !e.enabled ? 'Off: the research tools say they are unavailable.'
      : e.configured ? `Ready${e.source === 'env' ? ' (key from the environment)' : ''}.`
        : 'No key saved yet: searching with Exa is unavailable.';
    const gmailLine = !g.enabled ? 'Off: Gmail tools are disabled.'
      : g.connected ? `Connected as ${g.email || 'Gmail'} — agent can read, send & manage emails.`
        : g.clientSaved ? 'Client credentials saved. Click Connect Gmail to authorize.'
          : g.hasEnvClient ? 'OAuth client detected in environment. Click Connect Gmail to authorize.'
            : 'Not configured: add a Desktop OAuth Client ID + Secret (or paste credentials.json), then click Connect Gmail. Or set GMAIL_ACCESS_TOKEN / GMAIL_REFRESH_TOKEN in the environment.';
    return [
      group('Respan tracing', 'What each request did: model, provider, tokens, timing, tool calls and errors. Optional, and never needed for JARVIS to work.', null,
        toggle('Send traces to Respan', 'Off means nothing is recorded', r.enabled, () => setRespan({ enabled: !r.enabled }), 'respan'),
        el('div', { className: 'setting' },
          el('span', {}, 'API key', el('small', { textContent: r.keySaved ? `Saved in ${where()}` : 'Needed to send traces' })),
          el('span', { className: 'row-btns' },
            link(ui.key === 'respan' ? 'Cancel' : r.keySaved ? 'Change' : 'Add', () => toggleKey('respan'), { k: 'addkey:respan', aria: r.keySaved ? 'Change the Respan API key' : 'Add a Respan API key' }),
            r.keySaved && ui.key !== 'respan' ? armed('Remove', 'Confirm', 'respankey-remove', 'respankey_remove', 'Remove the Respan API key') : null)),
        keyForm('respan', 'Respan', (key) => send({ type: 'panel_respankey', key })),
        el('p', { className: `why wrap${r.status === 'failed' ? ' late' : ''}`, textContent: respanLine }),
        r.keySaved ? el('div', { className: 'links' }, link('Test connection', () => send({ type: 'panel_respantest' }), { k: 'respantest', aria: 'Send a test trace to Respan' })) : null,
        r.keySaved ? group(null, null, null,
          el('p', { className: 'sub', textContent: 'Environment' }),
          picks('Environment', [['development', 'Development'], ['production', 'Production']], r.env === 'production' ? 'production' : 'development', (v) => setRespan({ env: v }), 'respanenv', CONN),
          toggle('Trace model requests', 'Model, provider, tokens, latency and errors', r.traceLlmRequests, () => setRespan({ traceLlm: !r.traceLlmRequests }), 'tracespan-llm'),
          toggle('Trace tool calls', 'Which tools ran, how long they took and whether they failed', r.traceToolCalls, () => setRespan({ traceTools: !r.traceToolCalls }), 'tracespan-tools'),
          toggle('Trace agent steps', 'Each planned step and whether it was allowed', r.traceAgentSteps, () => setRespan({ traceSteps: !r.traceAgentSteps }), 'tracespan-steps'),
          toggle('Include prompts and replies', 'Needed for evaluation. Keys and e-mail addresses are removed first', r.capturePayloads, () => setRespan({ capturePayloads: !r.capturePayloads }), 'tracespan-payloads'),
          toggle('Include tool arguments and results', 'Off: screen text and file contents stay on this computer', r.captureToolPayloads, () => setRespan({ captureToolPayloads: !r.captureToolPayloads }), 'tracespan-toolpayloads'),
          toggle('Route model calls through Respan', 'OpenAI and OpenRouter only; your own providers are used otherwise', r.gateway, () => setRespan({ gateway: !r.gateway }), 'respangateway')) : null),
      group('Respan browser bridge', 'Page reading, not tracing: an optional local bridge that lets JARVIS read authenticated Respan pages from your signed-in browser session.', null,
        el('div', { className: 'setting' },
          el('span', {}, 'Bridge URL', el('small', { textContent: 'http://localhost:18791 (default) or custom' })),
          el('span', { className: 'row-btns' },
            el('span', { className: 'px field' },
              el('input', { type: 'url', id: 'respan-bridge-url', value: state.respanBridgeUrl ?? '', placeholder: 'http://localhost:18791', 'aria-label': 'Respan browser bridge URL', autocomplete: 'off', spellcheck: false, 'data-k': 'respan-bridge-url', on: { input: (ev) => { ui.respanBridgeUrl = ev.target.value; } } })),
            btn(ui.respanBridgeUrl !== undefined ? 'Save' : 'Set', () => { const v = (ui.respanBridgeUrl ?? '').trim(); send({ type: 'panel_respanbridge', url: v }); }, { k: 'respan-bridge-save', aria: (ui.respanBridgeUrl ?? '').trim() ? 'Save Respan bridge URL' : 'Set Respan bridge URL' }),
            (ui.respanBridgeUrl ?? '').trim() ? link('Clear', () => send({ type: 'panel_respanbridge', url: '' }), { k: 'respan-bridge-clear', aria: 'Clear Respan bridge URL' }) : null))),
      group('Exa', 'Web search and multi-source research the agent can use instead of opening a browser. Optional: without it the other search providers are used.', null,
        toggle('Use Exa for search and research', 'Off means the research tools say they are unavailable', e.enabled !== false, () => send({ type: 'panel_exa', settings: { enabled: e.enabled === false } }), 'exa'),
        el('div', { className: 'setting' },
          el('span', {}, 'API key', el('small', { textContent: e.keySaved ? `Saved in ${where()}` : 'Needed for search and research' })),
          el('span', { className: 'row-btns' },
            link(ui.key === 'exa' ? 'Cancel' : e.keySaved ? 'Change' : 'Add', () => toggleKey('exa'), { k: 'addkey:exa', aria: e.keySaved ? 'Change the Exa API key' : 'Add an Exa API key' }),
            e.keySaved && ui.key !== 'exa' ? armed('Remove', 'Confirm', 'exakey-remove', 'exakey_remove', 'Remove the Exa API key') : null)),
        keyForm('exa', 'Exa', (key) => send({ type: 'panel_exakey', key })),
        el('p', { className: 'why wrap', textContent: exaLine }),
        el('p', { className: 'why wrap', textContent: 'A key is checked with one real search before it is saved. Research runs are paid per run, so JARVIS asks before starting one.' }),
        e.configured ? el('div', { className: 'links' }, link('Test connection', () => send({ type: 'panel_exatest' }), { k: 'exatest', aria: 'Run one small Exa search to test the key' })) : null),
      group('Gmail', 'Email tools the agent can use: list, search, read, draft, send, and modify messages. Optional: without it the Gmail tools are unavailable.', null,
        toggle('Use Gmail tools', 'Off means the Gmail tools say they are unavailable', g.enabled !== false, () => send({ type: 'panel_gmail', settings: { enabled: g.enabled === false } }), 'gmail'),
        el('div', { className: 'setting' },
          el('span', {}, 'Client ID', el('small', { textContent: g.clientSaved ? `Saved in ${where()}` : 'Desktop OAuth Client ID (required)' })),
          el('span', { className: 'row-btns' },
            link(ui.key === 'gmail' ? 'Cancel' : g.clientSaved ? 'Change' : 'Add', () => toggleKey('gmail'), { k: 'addkey:gmail', aria: g.clientSaved ? 'Change the Gmail Client ID' : 'Add a Gmail Client ID' }),
            g.clientSaved && ui.key !== 'gmail' ? armed('Remove', 'Confirm', 'gmailkey-remove', 'gmailkey_remove', 'Remove Gmail OAuth credentials') : null)),
        el('div', { className: 'keykinds', hidden: ui.key !== 'gmail', 'data-anim': 'key-gmail' },
          el('div', { className: 'px field' }, el('input', { type: 'text', id: 'gmail-client-id', autocomplete: 'off', spellcheck: false, placeholder: 'Client ID or paste credentials.json', 'aria-label': 'Gmail Client ID or credentials.json', maxLength: 8000 })),
          el('div', { className: 'px field' }, el('input', { type: 'password', id: 'gmail-client-secret', autocomplete: 'off', spellcheck: false, placeholder: 'Client Secret', 'aria-label': 'Gmail Client Secret', maxLength: 512 })),
          btn('Save', () => {
            const clientId = document.getElementById('gmail-client-id')?.value.trim();
            const clientSecret = document.getElementById('gmail-client-secret')?.value.trim();
            if (!clientId || (!clientId.startsWith('{') && !clientSecret)) return;
            send({ type: 'panel_gmail_config', clientId, clientSecret });
            closeKey();
          }, { k: 'gmailkey-save', aria: 'Save Gmail Client ID and Secret' })),
        el('p', { className: 'why wrap', textContent: gmailLine }),
        el('p', { className: 'why wrap', textContent: 'Client credentials are saved locally. Connect Gmail opens a browser for OAuth consent; the refresh token is then stored. Alternatively, set GMAIL_ACCESS_TOKEN and GMAIL_REFRESH_TOKEN in the environment to skip OAuth.' }),
        (g.clientSaved || g.hasEnvClient || g.connected) ? el('div', { className: 'links' },
          link('Connect Gmail', () => send({ type: 'panel_gmail_connect' }), { k: 'gmailconnect', aria: 'Open browser to authorize Gmail access' }),
          link('Test connection', () => send({ type: 'panel_gmail_test' }), { k: 'gmailtest', aria: 'Verify Gmail connection works' }),
          armed('Disconnect', 'Confirm', 'gmail-disconnect', 'gmail_disconnect', 'Disconnect Gmail')) : null),
    ];
  }
  // Wayland: the commands to bind to keys in the desktop's settings (no app may hold its own shortcuts there).
  // A command shows only after copying it failed, so it can be copied by hand.
  const BIND_ROWS = [['talk', 'Talk to me'], ['summon', 'Show or hide me'], ['ask', 'Ask me'], ['list', 'Your list'], ['panel', 'This panel']];
  function behaviorPage() {
    const b = state.bind;
    const v = state.voice;
    const ls = state.liveScreen ?? { mode: 'all', active: false, screenCount: 0 };
    const lsMode = ls.mode === 'single' ? 'single' : 'all';
    const sec = state.security ?? { strictPrivacyMode: true, guardianOn: true, lastAudit: null, alerts: [] };
    const audit = sec.lastAudit;
    return [
      group('Live Screen Call', 'Start a real-time screen + voice call or choose which monitors JARVIS sees.', null,
        el('div', { className: 'setting' },
          el('span', {}, ls.active ? 'Live Screen Call is active 🔴' : 'Real-time Screen Vision & Voice',
            el('small', { textContent: ls.active
              ? 'JARVIS can currently see your shared screen and talk in real time'
              : 'Share your screen with JARVIS over Gemini 3.8 Live with automatic privacy protection' })),
          btn(ls.active ? 'End call' : 'Start Live Call', () => act('live_call', !ls.active), {
            k: 'livescreen-toggle',
            kind: ls.active ? 'ghost' : 'primary',
            aria: ls.active ? 'End Live Screen Call' : 'Start Live Screen Call',
          })),
        el('div', { className: 'setting' },
          el('span', {}, 'Screens to share',
            el('small', { textContent: lsMode === 'all'
              ? 'All monitors combined in one view (works on single-screen and multi-screen devices)'
              : 'Pick one specific monitor or window to share' })),
          picks('Live Screen mode', [['all', 'All screens'], ['single', 'Single screen']], lsMode,
            (mode) => act(`livescreen:${mode}`), 'livescreen', {
              all: 'Capture every monitor together in one combined view. On a single-screen device, captures that screen directly.',
              single: 'Capture one monitor or window at a time.',
            })),
        el('div', { className: 'setting' },
          el('span', {}, 'Screen permission',
            el('small', { textContent: 'Reset the remembered screen picker so you can choose monitors again' })),
          link('Choose again', () => act('livescreen_reset'), { k: 'livescreen-reset', aria: 'Clear remembered Live Screen selection' }))),
      group('Security Guardian', 'JARVIS protects your privacy, audits network & firewall posture, checks key permissions, and fails closed on sensitive windows.', null,
        toggle('Strict screen privacy (fail-closed)', 'Pause screen sharing automatically on password managers, incognito, .env/SSH keys, or window lookup errors', sec.strictPrivacyMode, () => act('strict_privacy'), 'strict-privacy'),
        toggle('Background Security Guardian', 'Watch for newly opened public ports, firewall drops, and weakened ~/.ssh, ~/.gg, or KWallet permissions', sec.guardianOn, () => act('security_guardian'), 'security-guardian'),
        el('div', { className: 'setting' },
          el('span', {}, audit ? `Security score: ${audit.score}/100 (${audit.status.toUpperCase()})` : 'System & network security audit',
            el('small', { textContent: audit
              ? (audit.findings?.length
                ? `${audit.summary} · ${audit.findings.slice(0, 2).map((f) => `[${f.severity}] ${f.title}`).join(' · ')}`
                : `${audit.summary} — ports, firewall, SELinux, and key permissions look good.`)
              : 'Check listening ports, active connections, firewalld/ufw, SELinux, kernel network hardening, and key permissions' })),
          el('span', { className: 'row-btns' },
            btn('Network audit', () => act('network_audit'), { k: 'network-audit', kind: 'ghost', aria: 'Run local network security audit' }),
            btn('Full audit', () => act('security_audit'), { k: 'security-audit', kind: 'ghost', aria: 'Run full local system security audit' })))),
      group('Performance & Hardware', state.lowSpecHost ? 'Auto-tuned for light CPU/GPU and low RAM usage on this system.' : 'Control visual effects and frame rate to keep hardware load minimal.', null,
        toggle('Eco Mode (Low CPU/RAM)', 'Caps animation FPS, disables heavy blur filters, pauses idle WebGL/panel loops, and lowers memory pressure', !!state.ecoMode, () => act('eco_mode'), 'eco-mode')),
      group('Permissions & startup', 'Choose what JARVIS V2 can do and when it starts.', null,
        toggle('Sound effects', 'Short cues for listening and actions', state.sound, () => act('sound'), 'sound'),
        toggle('Full permissions (auto-approve)', 'Grant all tool levels and run actions automatically without confirmation prompts', state.fullPermissions !== false, () => act('full_permissions'), 'full-permissions'),
        toggle('Allow file edits and commands', state.fullPermissions !== false ? 'Auto-approved (confirmation prompts off)' : 'Sensitive actions still ask first', state.actions, () => act('actions'), 'actions'),
        state.login ? toggle('Open at login', 'Start JARVIS V2 when you sign in', state.login.on, () => act('login'), 'login') : null),
      state.voice ? group('Listening', 'Control when the microphone opens.', null,
        toggle('Auto-listen', state.voice.on ? 'Listen after a spoken reply that asks a question' : 'Turn on Voice control first', state.voice.autoListen, () => act('autolisten'), 'autolisten'),
        state.voice.mac ? toggle('Wake word', state.voice.on ? 'Say “Hey JARVIS” to start listening; mic stays active' : 'Turn on Voice control first', state.voice.wakeWord, () => act('wakeword'), 'wakeword') : null) : null,
      v ? group('Talk shortcut', state.wayland ? 'How you start listening; Wayland needs its keys set in your desktop.' : 'Hold the modifier keys, or add a single key to toggle listening.', null,
        el('div', { className: 'setting' },
          el('span', {}, 'Hold to talk', el('small', { textContent: v.holdHint })),
          el('span', { className: 'px cap', textContent: v.keys ?? 'Desktop shortcut' })),
        el('div', { className: 'setting' },
          el('span', {}, 'Talk key', el('small', { textContent: ui.recordTalk ? 'Press F1 to F24, or Esc to cancel.' : v.hint })),
          el('span', { className: 'row-btns' },
            v.talkKey ? el('span', { className: 'px cap', textContent: v.talkKey }) : el('span', { className: 'empty', textContent: 'Not set' }),
            btn(ui.recordTalk ? 'Cancel' : v.talkKey ? 'Change' : 'Set',
              () => { if (ui.recordTalk) stopTalkCapture(); else { ui.recordTalk = true; render('talk-key-capture'); } },
              { k: 'talk-key-capture', disabled: !!v.locked && !ui.recordTalk, aria: ui.recordTalk ? 'Cancel changing the talk key' : `${v.talkKey ? 'Change' : 'Set'} the talk key` }),
            v.talkKey ? link('Clear', () => act('talkkey:'), { k: 'talk-key-clear', aria: 'Clear the talk key' }) : null))) : null,
      b ? group('Desktop shortcuts', 'Wayland requires keys to be assigned in your desktop settings. Copy a command, then choose its key.', null,
        BIND_ROWS.filter(([k]) => b[k]).map(([k, label]) => el('div', { className: 'setting' },
          el('span', {}, label, ui.bindShown.has(k) ? el('small', { className: 'cmd', textContent: b[k] }) : null),
          link('Copy', () => send({ type: 'copy_bind', which: k }), { k: `bind-${k}`, aria: `Copy the command for ${label.toLowerCase()}` })))) : null,
    ];
  }
  // Who made JARVIS V2: Ken, live (he's drawn like the looks but isn't one), and where to find him.
  const KEN = [
    ['Skool', 'Learn with Ken, or support him', 'https://www.skool.com/kenkai', "Open Ken Kai's Skool community"],
    ['YouTube', '@kenkaidoesai', 'https://www.youtube.com/@kenkaidoesai', "Open Ken Kai's YouTube channel"],
    ['TikTok', '@ggkenkai', 'https://www.tiktok.com/@ggkenkai', "Open Ken Kai's TikTok"],
    ['Source code', 'Open source under AGPL-3.0', 'https://github.com/KenKaiii/Roamies', 'Open the JARVIS V2 source code on GitHub'],
  ];
  let ken = null;
  function maker() {
    if (!ken) {
      const cv = el('canvas', { 'aria-hidden': 'true' });
      const r = liveRoamie(cv, 100, 74, { look: 'hybrid', y: 0.55, pal: state.customColor ? paletteFromColor(state.customColor) : LED });
      const card = el('div', { className: 'maker' }, cv, el('span', {}, 'Ken Kai', el('small', { textContent: 'Creator of JARVIS V2' })));
      let waved = 0;
      card.addEventListener('pointerenter', () => { if (r && Date.now() - waved > 3500) { waved = Date.now(); r.act('wave'); } });
      r?.appear('crt');
      ken = card;
    }
    return ken;
  }
  // Startup: the steps the shell wrote down while it was coming up (main.rs's ~/.gg/lifecycle.log), each with its
  // timing. This is the answer to "it sat on Starting": the step that came late, or never, is right there.
  const span = (ms) => (ms == null ? '' : ms < 950 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`);
  function startupGroup() {
    const s = state.startup;
    if (!s) return null;
    const rows = Array.isArray(s.stages) ? s.stages : [];
    const total = s.readyMs != null ? span(s.readyMs) : rows.length ? span(rows[rows.length - 1].sinceStart) : null;
    // The total is the badge; the line under the title says whose launch this was, and anything that went wrong.
    const when = !rows.length ? null : s.current ? 'This launch' : s.stale ? 'From an earlier launch' : 'The last launch';
    const desc = !rows.length ? null
      : [when, s.failed ? 'something failed' : s.provider === 'unavailable' ? `AI unavailable${s.providerDetail ? ` (${s.providerDetail.replace(/_/g, ' ')})` : ''}` : null].filter(Boolean).join(' · ');
    return group('Startup', desc, total && rows.length ? total : null,
      rows.length
        ? el('ul', { className: 'list', 'aria-label': 'Startup steps' }, rows.map((r) => el('li', { className: `item${r.bad ? ' bad' : ' did'}` },
            el('span', { className: 'mark', 'aria-hidden': 'true' }),
            el('span', { className: 'text' }, r.label, r.detail ? el('small', { textContent: r.detail }) : null),
            // The step that went wrong says so in a word, not only in red.
            el('span', { className: 'meta' }, r.bad ? el('span', { className: 'tag hot', textContent: 'Problem' }) : null, `+${span(r.sinceStart)}`))))
        : el('p', { className: 'empty', textContent: s.error ? `Couldn't read the startup log: ${s.error}` : 'No startup log yet: one is written every time JARVIS V2 starts.' }));
  }
  function aboutPage() {
    return [
      // Startup first on About: it is what someone opens this page to check when the app looked stuck.
      startupGroup(),
      group('Made by', null, null, maker(),
        KEN.map(([label, hint, url, aria]) => el('div', { className: 'setting' },
          el('span', {}, label, el('small', { textContent: hint })),
          link('Open', () => send({ type: 'open_link', url }), { k: `ken-${label.toLowerCase()}`, aria })))),
      group('Help', null, null,
        el('div', { className: 'links' },
          link('Setup guide', () => act('setup', true), { k: 'setup' }),
          link('Show logs', () => act('logs'), { k: 'logs' }),
          link('Save diagnostics', () => act('diagnostics'), { k: 'diagnostics', aria: 'Save a diagnostics file to send when something goes wrong' }),
          // Only once there is one: the latest error anyone saw, in full, for pasting into a report.
          state.problem ? link('Copy last error', copyProblem, { k: 'copy-problem' }) : null)),
    ];
  }

  // ---------------------------------------------------------------- What's new
  // One change per row, from whatsnew.json (written with each commit): this update's first, lit, then the rest.
  // This update: everything since the version they updated from (whatsNewFrom), else this version's own.
  let news = null;
  fetch('whatsnew.json').then((r) => r.json()).then((d) => { news = Array.isArray(d?.updates) ? d.updates : []; })
    .catch(() => { news = []; }).finally(() => { if (state && tab === 'whatsnew') render(); });
  const KIND = { new: 'New', improved: 'Improved', fixed: 'Fixed', removed: 'Removed' };
  const later = (a, b) => {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  };
  function whatsNewPage() {
    if (!news) return [];
    const from = state.whatsNewFrom, now = state.version;
    const fresh = (u) => u.version == null || (from ? later(u.version, from) && !later(u.version, now) : u.version === now);
    const all = news.flatMap((u) => (u.items ?? []).map((it) => ({ ...it, version: u.version, date: u.date, fresh: fresh(u) })));
    all.sort((a, b) => b.fresh - a.fresh);
    const lit = all.filter((r) => r.fresh).length;
    const day = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const { box, nav } = paged('whatsnew', all, (r) => el('li', { className: `item wn${r.fresh ? ' fresh' : ''}` },
        el('div', { className: 'wn-top' },
          el('span', { className: 'wn-title', textContent: r.title }),
          el('span', { className: `wn-kind k-${r.kind}`, textContent: KIND[r.kind] ?? r.kind })),
        el('span', { className: 'wn-date', textContent: `${day(r.date)} · ${r.version ? `v${r.version}` : 'Not out yet'}` }),
        el('p', { className: 'wn-text', textContent: r.text }),
        r.fresh ? el('span', { className: 'sr-only', textContent: 'In this update.' }) : null),
    { label: "What's new", empty: 'Nothing here yet.' });
    return [
      el('div', { className: 'group paged' }, el('div', { className: 'ghead' },
        el('h2', {}, "What's new", el('span', { className: 'n', textContent: `v${now}` })),
        el('p', { textContent: lit ? `The lit ${lit === 1 ? 'one is' : `${lit} are`} what's new in this update.` : 'Everything I changed lately, newest first.' })), box),
      foot(null, nav),
    ];
  }

  // ---------------------------------------------------------------- render
  // ---------- Security Center ----------
  // One page for the guardian plane: what the daemon sees, what it concluded, and the only place a containment can
  // be approved. Nothing here executes: a click either asks the daemon for an approval card or answers one.
  const SEC_TABS = [['overview', 'Overview'], ['activity', 'Activity'], ['network', 'Network'], ['inbox', 'Inbox'], ['approvals', 'Approvals'], ['sensors', 'Sensors'], ['audit', 'Audit']];
  const secAgo = (ts) => {
    const n = Number(ts) || 0;
    if (!n) return 'never';
    const s = Math.max(0, Math.round((Date.now() - n) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  };
  const secLeft = (ts) => Math.max(0, Math.round(((Number(ts) || 0) - Date.now()) / 1000));
  const secTag = (sev) => el('span', { className: `sec-tag sev-${String(sev || 'info').toLowerCase()}`, textContent: String(sev || 'info') });
  const secEmpty = (text) => el('p', { className: 'sec-empty', textContent: text });
  const secEvidence = (value) => el('details', { className: 'sec-evidence' },
    el('summary', { textContent: 'Evidence' }),
    el('pre', { textContent: typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 1).slice(0, 1200) }));

  function securityPage() {
    const sec = state.security ?? {};
    const c = sec.center;
    const audit = sec.lastAudit;
    const tab = ui.secTab && SEC_TABS.some(([id]) => id === ui.secTab) ? ui.secTab : 'overview';
    const tabs = el('div', { className: 'sec-tabs', role: 'tablist', 'aria-label': 'Security Center' },
      SEC_TABS.map(([id, label]) => el('button', {
        className: 'px btn ghost sec-tab', type: 'button', textContent: label, role: 'tab',
        'aria-pressed': tab === id ? 'true' : 'false', 'aria-selected': tab === id ? 'true' : 'false',
        'data-k': `sectab-${id}`,
        on: { click: () => { ui.secTab = id; ui.secArm = null; render(null, false); } },
      })));

    if (!c || !c.ok) {
      return [tabs, group('Security Guardian', 'An observer that keeps watching after JARVIS is closed, and never contains anything without your click.', null,
        el('p', { className: 'why wrap', textContent: c?.message || 'The Security Guardian daemon is not running (or has not answered yet).' }),
        el('p', { className: 'why wrap', textContent: 'Chat, voice, tools and memory work the same; only the Security Center is offline. Detection resumes the moment the daemon is back.' }),
        c?.canInstall ? btn('Enable background monitoring', () => act('security_service_install'), { kind: 'primary', k: 'sec-install', aria: 'Install and start the Security Guardian systemd user unit' }) : null,
        el('div', { className: 'row-btns' },
          btn('Try again', () => act('security_refresh'), { k: 'sec-retry' }),
          btn('Full audit', () => act('security_audit'), { k: 'sec-audit' })),
        c?.socket ? el('p', { className: 'why wrap sec-mono', textContent: `socket ${c.socket}` }) : null)];
    }

    const d = c.daemon || {};
    const catalog = new Map((c.actionsCatalog || []).map((a) => [a.id, a]));
    const incidents = c.incidents || [];
    const approvals = c.approvals || [];
    const open = incidents.filter((i) => i.status === 'open');
    const policyOn = d.policy === 'active';
    const counts = d.counts || {};
    const stateTag = (st) => el('span', { className: `sec-tag state-${st}`, textContent: st });

    if (tab === 'overview') {
      const incidentRows = open.slice(0, 3).map((i) => el('div', { className: 'setting' },
        el('span', {}, i.title, el('small', { textContent: `${i.ruleId} · confidence ${i.confidence}/100 · ${i.count}×` })),
        el('span', { className: 'row-btns' },
          secTag(i.severity),
          link('Open', () => { ui.secTab = 'inbox'; act(`security_detail:${i.id}`); }, { k: `sec-open-${i.id}` }))));
      const approvalRows = approvals.slice(0, 2).map((a) => el('div', { className: 'setting sec-approval' },
        el('span', {}, `Approve: ${catalog.get(a.actionId)?.label || a.actionId}`,
          el('small', { textContent: `${a.impact} · expires in ${secLeft(a.expiresAt)}s` })),
        el('span', { className: 'row-btns' },
          link('Review', () => { ui.secTab = 'approvals'; render(null, false); }, { k: `sec-review-${a.id}` }),
          link('Deny', () => act(`security_deny:${a.id}`), { k: `sec-deny-${a.id}`, danger: true }))));
      return [tabs,
        group('Guardian daemon', 'A systemd --user service. Closing JARVIS leaves it running; stopping it never disturbs JARVIS.', null,
          el('div', { className: 'setting' },
            el('span', {}, policyOn ? 'Containment enabled (approval required)' : 'Observe only',
              el('small', { textContent: `v${d.version || '?'} · up ${Math.round((d.uptimeMs || 0) / 60000)}m · ${Math.round((d.rssKb || 0) / 1024)} MB RSS · last scan ${secAgo(d.lastScanAt)}${d.dropped ? ` · ${d.dropped} events shed` : ''}` })),
            el('span', { className: 'row-btns' },
              secTag(policyOn ? 'high' : 'info'),
              btn('Scan now', () => act('security_scan'), { k: 'sec-scan' }),
              btn('Refresh', () => act('security_refresh'), { k: 'sec-refresh' }))),
          el('p', { className: 'why wrap', textContent: `${counts.events || 0} events · ${counts.incidents_open || 0} open incidents · ${counts.approvals_pending || 0} approvals waiting · ${counts.actions || 0} actions recorded. Store: ${Math.round((d.dbBytes || 0) / 1024)} KB SQLite (WAL), pruned by age and a hard cap.` }),
          el('div', { className: 'sec-policy' },
            el('button', { className: 'px btn ghost', type: 'button', textContent: 'Observe only', 'aria-pressed': policyOn ? 'false' : 'true', 'data-k': 'sec-policy-observe', on: { click: () => act('security_policy:observe') } }),
            el('button', { className: 'px btn ghost', type: 'button', textContent: 'Allow approved actions', 'aria-pressed': policyOn ? 'true' : 'false', 'data-k': 'sec-policy-active', on: { click: () => act('security_policy:active') } })),
          el('p', { className: 'why wrap', textContent: policyOn
            ? 'Every action still needs a click, and approvals expire in 120 seconds. Nothing runs when the window closes, the daemon restarts, or the target changes.'
            : 'Detection and logging still run; no approval can even be created. Switch only when you want the option to contain something.' })),
        group('Posture audit', 'Read-only checks of this computer: firewall, ports, SELinux, kernel network hardening, DNS and key permissions.', null,
          el('div', { className: 'setting' },
            el('span', {}, audit ? `Score ${audit.score}/100 (${String(audit.status).toUpperCase()})` : 'Not audited yet',
              el('small', { textContent: audit ? `${audit.summary || ''} · checked ${secAgo(audit.checkedAt)}` : 'Runs locally; never reads secret file contents.' })),
            el('span', { className: 'row-btns' },
              btn('Full audit', () => act('security_audit'), { k: 'sec-audit' }),
              btn('Network audit', () => act('network_audit'), { k: 'sec-netaudit' }))),
          audit?.findings?.length
            ? el('ul', { className: 'sec-list' }, audit.findings.slice(0, 4).map((f) => el('li', { className: 'sec-row' },
              secTag(f.severity),
              el('span', { className: 'sec-row-main' }, el('span', { textContent: f.title }),
                el('small', { textContent: f.detail || '' })))))
            : null),
        group('Sensors', 'What is actually watching, and what is not installed. JARVIS never claims protection it does not have.', null,
          (c.sensors || []).filter((x) => ['socket', 'proc', 'fim', 'journal'].includes(x.id)).map((x) => el('div', { className: 'setting' },
            el('span', {}, x.label, el('small', { textContent: x.detail || '' })),
            el('span', { className: 'row-btns' }, stateTag(x.state), el('small', { textContent: secAgo(x.lastEventAt) }))))),
        group('Needs you', 'Open incidents and approval cards, newest first.', null,
          open.length === 0 && approvals.length === 0 ? secEmpty('Nothing open. This is what quiet looks like.') : null,
          ...incidentRows,
          ...approvalRows)];
    }

    if (tab === 'activity') {
      const events = c.events || [];
      const rows = events.map((e) => el('div', { className: 'sec-row' },
        el('span', { className: 'sec-when', textContent: secAgo(e.ts) }),
        secTag(e.severity),
        el('span', { className: 'sec-row-main' },
          el('span', { className: 'sec-mono', textContent: `${e.source} · ${e.type}` }),
          el('small', { textContent: [e.process ? `${e.process.comm || e.process.exe} (pid ${e.process.pid})` : '', e.network ? `${e.network.proto} ${e.network.local} → ${e.network.remote}` : ''].filter(Boolean).join(' · ') }),
          secEvidence(e.evidence))));
      return [tabs,
        group('Live activity', `The latest ${events.length} events the daemon kept (it sheds the oldest first). Each one is data: names and paths are clipped.`, null,
          events.length ? el('div', { className: 'sec-table' }, rows) : secEmpty('No events yet.'))];
    }

    if (tab === 'network') {
      const n = c.network;
      const listeners = n?.listeners || [];
      const connections = n?.connections || [];
      const listenerRows = listeners.map((l) => el('div', { className: 'sec-row' },
        secTag(l.exposed ? 'medium' : 'info'),
        el('span', { className: 'sec-row-main sec-mono', textContent: `${l.proto} ${l.state} ${l.local} → ${l.peer}` }),
        el('small', { textContent: [l.process ? `${l.process} (pid ${l.pid})` : 'process not visible', l.exposed ? 'all interfaces' : 'local only'].filter(Boolean).join(' · ') })));
      const connectionRows = connections.map((x) => el('div', { className: 'sec-row sec-mono', textContent: `${x.proto} ${x.local} → ${x.peer}${x.process ? ` · ${x.process}` : ''}` }));
      return [tabs,
        group('Sockets now', n
          ? `Read-only snapshot taken ${secAgo(n.takenAt)}; ${listeners.length} listeners, ${connections.length} established connections, ${n.processes || 0} processes.`
          : 'No snapshot yet: the daemon has not finished a scan.', null,
          el('div', { className: 'row-btns' },
            btn('Scan now', () => act('security_scan'), { k: 'sec-scan' }),
            btn('Network audit', () => act('network_audit'), { k: 'sec-netaudit' })),
          listeners.length ? el('div', { className: 'sec-table' }, listenerRows) : secEmpty('No listeners reported.'),
          connections.length
            ? el('details', { className: 'sec-evidence' },
              el('summary', { textContent: `Established connections (${connections.length})` }),
              el('div', {}, connectionRows))
            : null)];
    }

    if (tab === 'inbox') {
      const detail = c.detail;
      const detailIncident = detail?.incident || null;
      const actionsFor = (ruleId) => {
        const ids = String(ruleId || '').startsWith('fim.') ? ['quarantine_file', 'scan_file']
          : String(ruleId || '').startsWith('network.') ? ['block_connection', 'terminate_process', 'suspend_process']
            : String(ruleId || '').startsWith('listener.') ? ['suspend_process', 'terminate_process']
              : String(ruleId || '').startsWith('process.') ? ['suspend_process', 'terminate_process'] : [];
        return ids.filter((id) => catalog.has(id));
      };
      return [tabs,
        group('Threat inbox', 'Deterministic findings, newest first. Severity is how bad it would be; confidence is how sure the evidence is.', null,
          incidents.length ? incidents.map((i) => el('div', { className: 'sec-row' },
            el('span', { className: 'sec-when', textContent: secAgo(i.lastTs) }),
            secTag(i.severity),
            el('span', { className: 'sec-row-main' },
              el('span', { textContent: i.title }),
              el('small', { textContent: `${i.ruleId} · confidence ${i.confidence}/100 · seen ${i.count}× · ${i.status}` })),
            el('span', { className: 'row-btns' },
              link(detail?.incidentId === i.id ? 'Close' : 'Open', () => act(`security_detail:${detail?.incidentId === i.id ? '' : i.id}`), { k: `sec-detail-${i.id}` }),
              i.status === 'open' ? link('Analyze', () => act(`security_analyze:${i.id}`), { k: `sec-analyze-${i.id}`, aria: 'Ask the on-demand analyst to read this incident' }) : null,
              i.status === 'open' ? link('Ack', () => act(`security_incident_status:${i.id}:acknowledged`), { k: `sec-ack-${i.id}` }) : null))) : secEmpty('No incidents. A quiet machine writes very little.'),
          detailIncident && detailIncident.id ? el('div', { className: 'sec-detail' },
            el('h2', { textContent: detailIncident.title }),
            el('p', { className: 'why wrap', textContent: detailIncident.summary }),
            el('div', { className: 'row-btns' },
              el('small', { textContent: `${detailIncident.rule_id || detailIncident.ruleId} · ${detailIncident.evidence_ids?.length || 0} evidence item(s)` }),
              link('Close', () => act('security_detail:'), { k: 'sec-detail-close' })),
            detailIncident.analysis ? el('div', { className: 'sec-analysis' },
              el('p', { className: 'why wrap', textContent: `Analyst (${detailIncident.analysis.model || 'model'}): ${detailIncident.analysis.summary}` }),
              el('p', { className: 'why wrap', textContent: `Severity ${detailIncident.analysis.severity}, confidence ${Math.round((detailIncident.analysis.confidence || 0) * 100)}%.` }),
              detailIncident.analysis.uncertainties?.length ? el('ul', { className: 'sec-list' }, detailIncident.analysis.uncertainties.map((u) => el('li', { textContent: `Uncertain: ${u}` }))) : null,
              (detailIncident.analysis.recommended_actions || []).map((a) => el('div', { className: 'setting' },
                el('span', {}, catalog.get(a.action_id)?.label || a.action_id, el('small', { textContent: a.why || 'Suggested by the analyst; it cannot run it.' })),
                el('span', { className: 'row-btns' }, btn('Ask to approve', () => act(`security_action:${detailIncident.id}:${a.action_id}`), { k: `sec-req-${a.action_id}`, aria: 'Create a single-use approval card for this action' }))))) : null,
            el('p', { className: 'why small', textContent: 'Observed facts are the evidence below; the analyst is a reading of them, not a decision.' }),
            (detail.evidence || []).map((e) => el('div', { className: 'sec-row' },
              el('span', { className: 'sec-when', textContent: secAgo(e.timestamp) }),
              secTag(e.severity),
              el('span', { className: 'sec-row-main' },
                el('span', { className: 'sec-mono', textContent: `${e.source} · ${e.event_type}` }),
                el('small', { textContent: e.process ? `${e.process.comm || e.process.exe} (pid ${e.process.pid}, start ${e.process.start_time})` : '' }),
                secEvidence(e.evidence)))),
            actionsFor(detailIncident.rule_id || detailIncident.ruleId).length ? el('div', { className: 'row-btns' },
              el('small', { textContent: 'Containment (each opens an approval card):' }),
              actionsFor(detailIncident.rule_id || detailIncident.ruleId).map((id) => btn(catalog.get(id)?.label || id, () => act(`security_action:${detailIncident.id}:${id}`), { k: `sec-act-${id}` }))) : el('p', { className: 'why wrap', textContent: 'This finding has no typed target to contain, so no action is offered.' })) : null)];
    }

    if (tab === 'approvals') {
      return [tabs,
        group('Approval Center', 'One card per action, single use, 120 seconds. Closing this window, a target change, or the timeout cancels it without running anything.', null,
          approvals.length ? approvals.map((a) => {
            const armed = ui.secArm === a.id;
            const confirm = a.confirmRequired;
            return el('div', { className: 'sec-card sec-approval' },
              el('div', { className: 'sec-row-main' },
                el('span', { className: 'sec-mono', textContent: catalog.get(a.actionId)?.label || a.actionId }),
                el('small', { textContent: a.impact || '' }),
                el('small', { className: 'sec-when', textContent: `target ${a.target?.kind || '?'} · ${a.target?.path || a.target?.exe || a.target?.remote || a.target?.pid || ''} · expires in ${secLeft(a.expiresAt)}s` }),
                a.reason ? el('small', { textContent: `why: ${a.reason}` }) : null),
              el('div', { className: 'row-btns' },
                confirm && !armed ? btn('Review', () => { ui.secArm = a.id; render(null, false); }, { k: `sec-arm-${a.id}` })
                  : btn(confirm ? 'Confirm — cannot be undone' : 'Approve once', () => act(`security_approve:${a.id}`), { kind: 'primary', k: `sec-approve-${a.id}` }),
                link('Deny', () => act(`security_deny:${a.id}`), { k: `sec-deny-${a.id}`, danger: true })));
          }) : secEmpty('No approvals waiting. Nothing can run without one of these cards, so this is the safe state.'),
          el('p', { className: 'why wrap', textContent: 'The proof that authorizes an action never leaves the daemon: this page only carries the approval id.' }))];
    }

    if (tab === 'sensors') {
      return [tabs,
        group('Sensor health', 'Live means it reported in the last minute; degraded means it stopped; unavailable means it is not installed and JARVIS does not pretend it is.', null,
          (c.sensors || []).map((x) => el('div', { className: 'setting' },
            el('span', {}, x.label, el('small', { textContent: x.detail || '' })),
            el('span', { className: 'row-btns' }, stateTag(x.state), el('small', { textContent: `last ${secAgo(x.lastEventAt)}${x.dropped ? ` · ${x.dropped} shed` : ''}` })))),
          (c.plannedActions || []).length ? el('p', { className: 'why wrap', textContent: `Planned, not faked: ${(c.plannedActions || []).map((p) => p.id).join(', ')} wait on their own adapters.` }) : null)];
    }

    // audit
    return [tabs,
      group('Audit history', 'Every approval, execution and rollback, with what it touched. Reversible actions keep their rollback here.', null,
        (c.records || []).length ? (c.records || []).map((r) => el('div', { className: 'sec-row' },
          el('span', { className: 'sec-when', textContent: secAgo(r.ts) }),
          el('span', { className: 'sec-row-main' },
            el('span', { className: 'sec-mono', textContent: `${r.actionId} · ${r.result}${r.rolledBack ? ' · rolled back' : ''}` }),
            el('small', { textContent: r.detail || '' })),
          el('span', { className: 'row-btns' }, r.canRollback ? btn('Roll back', () => act(`security_rollback:${r.id}`), { k: `sec-rollback-${r.id}` }) : el('small', { textContent: r.rolledBack ? 'undone' : 'irreversible' })))) : secEmpty('No actions have run.'),
        (c.audit || []).map((a) => el('div', { className: 'sec-row' },
          el('span', { className: 'sec-when', textContent: secAgo(a.ts) }),
          el('span', { className: 'sec-row-main' },
            el('span', { className: 'sec-mono', textContent: `${a.actor} · ${a.action} · ${a.result}` }),
            el('small', { textContent: `${a.target || ''}${a.detail ? ` — ${a.detail}` : ''}` })))))];
  }

  const PANES = { home, memory, security: securityPage, model: modelPage, appearance: appearancePage, voice: voicePage, behavior: behaviorPage, connections: connectionsPage, about: aboutPage, whatsnew: whatsNewPage };
  // focusKey: what to focus after (a data-k, or an element id); otherwise whatever had focus keeps it.
  function render(focusKey, animate = false, refocus = true) {
    if (!state) return;
    const active = document.activeElement;
    // Never rebuild under someone typing a key: catch up when they leave the field.
    if (!focusKey && !animate && active?.tagName === 'INPUT' && active.closest('.pane')) { deferred = true; return; }
    deferred = false;
    const keep = focusKey ?? active?.dataset?.k ?? (active?.id?.startsWith('key-') ? active.id : null);
    hideTip();
    const scroll = $('pane-' + tab).closest('.body').scrollTop;
    head();
    const pane = $(`pane-${tab}`);
    const same = render.tab === tab; render.tab = tab;
    const before = new Set([...pane.querySelectorAll('[data-anim]')].filter(shown).map((n) => n.dataset.anim));
    const draw = () => { pane.replaceChildren(...PANES[tab]().flat().filter(Boolean)); pane.classList.toggle('paged', !!pane.querySelector('.pagebox')); };
    draw();
    // Lists show as many rows as fit: drawn once to measure, again if a different number fits.
    if (fit()) draw();
    pane.closest('.body').scrollTop = scroll;
    if (same && !animate) for (const n of pane.querySelectorAll('[data-anim]')) if (shown(n) && !before.has(n.dataset.anim)) grow(n, true);
    // Rows fill in one after another (a page's worth; the rest come with the last), only when it opens or
    // the tab changes, never on the updates that arrive while it's open.
    pane.classList.toggle('enter', animate);
    if (animate) {
      let i = 0;
      for (const n of pane.children) { n.style.setProperty('--i', Math.min(i++, 6)); for (const li of n.querySelectorAll('.list > li')) li.style.setProperty('--i', Math.min(i++, 6)); }
      clearTimeout(render.t); render.t = setTimeout(() => pane.classList.remove('enter'), 600);
    }
    if (keep && refocus) (document.querySelector(`.pane [data-k="${CSS.escape(keep)}"]`) ?? document.getElementById(keep))?.focus();
  }
  document.addEventListener('focusout', (e) => { if (deferred && e.target.tagName === 'INPUT') setTimeout(() => deferred && render(), 0); });
  // The window changes size with the screen it opens on: as many rows as fit there. The measured page sizes go
  // with it, since a shrunk (short) page was measured at the old height.
  let resizeTimer = 0;
  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (!state) return; for (const k of Object.keys(ui.per)) delete ui.per[k]; render(); }, 120); });
  // The panel lost the keyboard (another app was clicked) or went away behind another window: a key capture left
  // waiting would eat that app's keys, and the F1-F24 it swallows are the app's own.
  addEventListener('blur', () => stopTalkCapture(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopTalkCapture(false); });

  // copy: the app has the full error behind this line; Copy details puts it on the clipboard (and the note stays
  // up longer, to leave time to press it).
  const copyProblem = () => send({ type: 'copy_problem', from: 'panel' });
  let noteTimer = 0;
  function note(text, bad = false, copy = false) {
    const n = $('note');
    n.replaceChildren(el('span', { textContent: text, title: text }), ...(copy ? [link('Copy details', copyProblem, { k: 'note-copy' })] : []));
    n.removeAttribute('title'); n.className = `note${bad ? ' bad' : ''}`; n.hidden = false;
    clearTimeout(noteTimer); noteTimer = setTimeout(() => { n.hidden = true; }, copy ? 20000 : bad ? 9000 : 5000);
  }

  // ---------------------------------------------------------------- approval
  // A tool call waiting for a yes. The sidecar holds the action itself (its id, tool, arguments, fingerprint and
  // expiry) and takes one answer for that exact one. This sheet only repeats back what it was shown: closing it,
  // letting it run out, or losing the panel is never a yes, and a yes is never remembered for the next call.
  const APPROVAL = import('./approval.js').catch(() => null);
  let approvalMod = null, approval = null, approveTick = 0, approveHide = 0;
  APPROVAL.then((m) => { approvalMod = m; if (approval) drawApproval(); });

  // Put the sheet away. Once answered it has nothing left to say, so nothing keeps it on screen.
  function dismissApproval() {
    clearTimeout(approveHide);
    approveHide = 0;
    if (!approval) return;
    approval = null;
    drawApproval();
  }

  // One answer, sent once: the buttons die on the press, so a second one can never go out.
  function decide(decision) {
    if (!approval || !approvalMod || approval.decision || approval.closed) return;
    const msg = approvalMod.answerFor(approval.request, decision, Date.now());
    if (!msg) { approval.closed = 'expired'; drawApproval(); return; }
    approval.decision = decision;
    drawApproval();
    invoke('sidecar_send', { msg }).catch(() => { if (approval) { approval.decision = null; approval.closed = 'failed'; drawApproval(); } });
  }

  function drawApproval() {
    const box = $('approve');
    if (!box) return;
    clearInterval(approveTick);
    clearTimeout(approveHide);
    approveHide = 0;
    if (!approval) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    // No module (or a request it can't read) means no answer from here: the sidecar's own timer denies it.
    const v = approvalMod ? approvalMod.viewOf(approval.request, Date.now(), approval) : null;
    if (!v) {
      box.replaceChildren(el('div', { className: 'approve px', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': 'Approval needed', tabIndex: -1 },
        el('h2', {}, 'Approval needed'),
        el('p', { className: 'why', textContent: 'This request cannot be read here, so it will not be answered. It runs out by itself and nothing happens.' })));
      return;
    }
    const hot = v.risk === 'high' || v.risk === 'critical';
    const facts = el('div', { className: 'facts' },
      el('div', {}, 'Permission ', el('b', { textContent: v.permissionLabel })),
      el('div', { className: hot ? 'hot' : null }, 'Risk ', el('b', { textContent: v.riskLabel })),
      el('div', {}, v.done ? 'Clock ' : 'Expires in ', el('b', { className: 'left', textContent: v.done ? '—' : v.leftLabel })));
    const args = v.args.length
      ? el('div', { className: 'args' }, v.args.map((l) => el('div', { className: 'arg' },
        l.key ? el('span', { className: 'k', textContent: `${l.key}: ` }) : null, el('span', { className: 'v', textContent: l.value }))))
      : el('p', { className: 'args none', textContent: 'No arguments.' });
    const acts = v.canAnswer
      ? el('div', { className: 'acts' },
        btn('Approve', () => decide('approve'), { kind: 'primary', k: 'approve-yes', wide: true, aria: `Approve ${v.tool}` }),
        btn('Reject', () => decide('reject'), { kind: 'ghost', k: 'approve-no', wide: true, aria: `Reject ${v.tool}` }))
      : el('p', { className: 'done', role: 'status', 'data-why': v.closing ?? 'unknown', textContent: approvalMod.DECISION_TEXT[v.closing] ?? approvalMod.DECISION_TEXT.unknown });
    box.replaceChildren(el('div', {
      className: 'approve px', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'approve-title', 'aria-describedby': 'approve-op', tabIndex: -1,
    },
      el('h2', { id: 'approve-title', textContent: v.canAnswer ? 'Approve this?' : 'Answered' }),
      el('p', { className: 'op', id: 'approve-op' }, el('b', { textContent: v.tool }), v.operation ? el('span', { textContent: v.operation }) : null),
      facts, args, acts));
    // The countdown ticks in place (redrawing would take the focus off the sheet); at zero the sheet redraws dead.
    if (v.canAnswer) approveTick = setInterval(() => {
      if (!approval || approval.decision || approval.closed) return clearInterval(approveTick);
      const now = approvalMod.viewOf(approval.request, Date.now(), approval);
      if (!now?.canAnswer) { clearInterval(approveTick); return drawApproval(); }
      const n = box.querySelector('.left');
      if (n) n.textContent = now.leftLabel;
    }, 1000);
    // Answered, refused, ran out of time or taken away: it stays just long enough to read, then goes.
    else approveHide = setTimeout(dismissApproval, 2600);
  }

  // A click on the dimmed area (or on the sheet itself, away from its buttons) puts an answered sheet away at
  // once. While it still needs an answer it stays: the two buttons are the only way to answer.
  $('approve').addEventListener('pointerdown', (e) => {
    if (!approval || e.target.closest?.('button')) return;
    const v = approvalMod ? approvalMod.viewOf(approval.request, Date.now(), approval) : null;
    if (!v || !v.canAnswer) dismissApproval();
  });

  // ---------------------------------------------------------------- sidebar and keys
  const TABS = Object.keys(PANES);
  const navi = (t) => $(`nav-${t}`);
  function show(name, focus = false) {
    if (!PANES[name]) name = name === 'settings' ? 'model' : 'home';
    const changed = name !== tab;
    if (!changed && !focus) return;
    tab = name;
    disarm(); ui.key = null; ui.recordTalk = false;
    for (const t of TABS) {
      if (t === name) navi(t).setAttribute('aria-current', 'page'); else navi(t).removeAttribute('aria-current');
      $(`pane-${t}`).hidden = t !== name;
    }
    $('pane-' + name).closest('.body').scrollTop = 0;
    render(null, changed);
    const t = navi(name);
    if (changed) { t.classList.remove('ping'); void t.offsetWidth; t.classList.add('ping'); }
    if (focus) t.focus();
  }
  document.querySelector('.side').addEventListener('animationend', (e) => e.target.classList.remove('ping'));
  for (const t of TABS) navi(t).addEventListener('click', () => show(t));
  // Up and down walk the sidebar (Home and End jump to its ends); Tab goes on into the page.
  document.querySelector('.side').addEventListener('keydown', (e) => {
    const i = TABS.indexOf(e.target.dataset?.page);
    if (i < 0) return;
    const n = TABS.length;
    const j = e.key === 'ArrowDown' ? (i + 1) % n : e.key === 'ArrowUp' ? (i + n - 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (j >= 0) { e.preventDefault(); show(TABS[j], true); }
  });
  // Radio groups: arrows move the choice, like the setup guide's.
  document.addEventListener('keydown', (e) => {
    if (ui.recordTalk) {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { stopTalkCapture(); return; }
      if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(e.code)) {
        ui.recordTalk = false; act(`talkkey:${e.code}`); render('talk-key-capture');
      }
      return;
    }
    // While the approval sheet is up it has the keyboard: Escape rejects (never approves), Tab stays on it.
    if (approval && !$('approve').hidden) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); decide('reject'); return; }
      if (e.key === 'Tab') {
        const items = [...$('approve').querySelectorAll('button:not([disabled])')];
        e.preventDefault();
        if (!items.length) return;
        const i = items.indexOf(document.activeElement);
        (e.shiftKey ? items[(i <= 0 ? items.length : i) - 1] : items[(i + 1) % items.length]).focus();
        return;
      }
      return;
    }
    if (e.key === 'Escape' && !e.defaultPrevented && tipFor) { e.preventDefault(); hideTip(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented) { const was = ui.arm; if (ui.key) closeKey(); else if (disarm()) render(was ?? undefined); else hide(); return; }
    const tl = e.target.closest?.('[role="tablist"]');
    if (tl && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      const all = [...tl.querySelectorAll('[role="tab"]')], i = all.indexOf(e.target);
      all[(i + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.click();
      return;
    }
    const g = e.target.closest?.('[role="radiogroup"]');
    if (!g || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const all = [...g.querySelectorAll('[role="radio"]')], i = all.indexOf(e.target);
    const next = all[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length];
    next?.click();
    // Focus follows the choice (the group may be redrawn when the new state arrives).
    const k = next?.dataset.k;
    if (k) { next.focus(); setTimeout(() => document.querySelector(`[data-k="${CSS.escape(k)}"]`)?.focus(), 200); }
  });
  // The recent list's "2m ago" stays true while it's open.
  setInterval(() => { if (tab === 'home' && !document.hidden) render(); }, 30000);

  // Switching on and off. main.rs calls these as it shows the window and before it hides it. One listener, and it
  // only acts on the animation that's playing now: a close cut short (the window hides on the last frame, which
  // pauses it) must never finish later and blank the panel it just reopened.
  const body = $('frame');
  body.addEventListener('animationend', (e) => {
    if (e.target !== body) return;
    if (e.animationName === 'crt-on' && body.classList.contains('opening')) body.classList.remove('opening');
    else if (e.animationName === 'crt-off' && body.classList.contains('shutting')) { body.classList.remove('shutting'); body.classList.add('shut'); }
  });
  window.__panelOpen = (fromBottom = false) => {
    body.classList.remove('shut', 'shutting', 'opening');
    wakeLoop();
    // The Roamie switches on with the panel, and waves if it's been a while.
    makeAvatar();
    if (avatar) { avatar.kit.vanish(null, true); setTimeout(() => { avatar.appear(); if (Date.now() - seen.opened > 10 * 60e3) setTimeout(() => avatar.act('wave'), 500); seen.opened = Date.now(); }, REDUCED.matches ? 0 : 120); }
    body.classList.toggle('from-bottom', !!fromBottom);
    if (REDUCED.matches || window.Roamie?.ecoMode) return render(null, false);
    void body.offsetWidth;
    body.classList.add('opening');
    render(null, true);
  };
  window.__panelShut = () => {
    disarm(); ui.key = null; ui.recordTalk = false; unarmQuit();
    // A dialog going away is not a yes: it reads as cancelled here, and the sidecar denies it when the panel closes.
    if (approval && !approval.decision && !approval.closed) { approval.closed = 'cancelled'; drawApproval(); }
    clearTimeout(approveHide);
    body.classList.remove('opening');
    if (REDUCED.matches) { body.classList.add('shut'); return; }
    body.classList.add('shutting');
  };
  // A click anywhere else puts an armed Confirm back.
  document.addEventListener('pointerdown', (e) => {
    // A click anywhere else gives up the key capture (after the click lands, so it isn't swallowed).
    if (ui.recordTalk && !e.target.closest?.('[data-k="talk-key-capture"]')) { ui.recordTalk = false; setTimeout(() => !ui.recordTalk && render('talk-key-capture'), 0); }
    if (!e.target.closest?.('#head-quit')) unarmQuit();
    if (ui.arm && !e.target.closest?.('.arm[aria-pressed="true"], .ibtn[aria-pressed="true"]')) {
      const text = document.querySelector('.pane .arm[aria-pressed="true"]');
      disarm(); calmIcons(); if (text) render(); // a tick or X goes back in place, so it can ease back
    }
  }, true);

  window.__panel = (m) => {
    if (m.kind === 'state') {
      const first = !state; state = m.state;
      // The saved theme, applied on the panel's own tiles (theme.js validates it; a bad one leaves the last good one).
      if (typeof m.state.ecoMode === 'boolean') {
        if (window.Roamie) window.Roamie.ecoMode = m.state.ecoMode;
        document.documentElement.classList.toggle('eco', m.state.ecoMode);
      }
      if (m.state.theme) window.Roamie?.theme?.apply(m.state.theme, { silent: true });
      syncPanelTheme();
      if (ui.arm && !document.querySelector(`[data-k="${CSS.escape(ui.arm)}"]`)) ui.arm = null;
      render(null, first);
      if (m.state.tab) show(m.state.tab, true); // opened for a reason (asked with nothing signed in: the Model page)
    }
    else if (m.kind === 'approval') {
      if (!m.request?.id) return;
      // A new request replaces any finished one in place; a second dialog never stacks on the first.
      approval = { request: m.request, decision: null, closed: null };
      drawApproval();
      // Reading the sheet, not choosing for them: the buttons are the only way to answer.
      $('approve').querySelector('.approve')?.focus();
    }
    else if (m.kind === 'approval_closed') {
      if (!approval || String(m.id ?? '') !== String(approval.request.id)) return;
      approval.decision = null;
      approval.closed = approvalMod ? approvalMod.closedWord(m) : 'unknown';
      drawApproval();
    }
    else if (m.kind === 'note') note(m.text, m.bad, m.copy);
    else if (m.kind === 'copied' && m.which === 'problem') note(m.ok ? 'Copied the error details. Paste them into your report.' : "Couldn't copy the error details. Try Save diagnostics.", !m.ok);
    else if (m.kind === 'copied') {
      if (!m.ok && state?.bind?.[m.which]) { ui.bindShown.add(m.which); render(`bind-${m.which}`); }
      note(m.ok ? 'Copied. Paste it into a new custom shortcut.' : "Couldn't copy it. Select the command and copy it instead.", !m.ok);
    }
  };
  send({ type: 'panel_open' });
  // The first show: the window was made hidden, so the switch-on is played here (main.rs's call may land
  // before this script has run).
  window.__panelOpen();

  // Sync the panel's surface colors to the shared theme palette across :root and #frame so every element harmonizes.
  const syncPanelTheme = () => {
    const pal = window.Roamie?.theme?.palette;
    if (!pal) return;
    window.Roamie?.theme?.applyToRoot?.(document.documentElement, pal);
    if (body) window.Roamie?.theme?.applyToRoot?.(body, pal);
  };
  syncPanelTheme();
  window.Roamie?.theme?.on?.(syncPanelTheme);

  // ---------------------------------------------------------------- browser preview
  function preview() {
    document.title = 'JARVIS V2 panel (preview with sample data)';
    const at = Date.now();
    const s = {
      version: '0.1.2', os: /Win/.test(navigator.platform) ? 'win' : /Linux/.test(navigator.platform) ? 'linux' : 'mac',
      status: { state: 'ready', text: 'Ready' }, busy: false, canNew: true,
      model: { provider: 'anthropic', id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', providerLabel: 'Anthropic' },
      providers: [
        { id: 'anthropic', label: 'Anthropic', on: true, method: 'oauth', key: true, signedIn: true, models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' }, { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }] },
        { id: 'openai', label: 'OpenAI', on: false, method: 'oauth', key: true, models: [] },
        { id: 'gemini', label: 'Gemini', on: true, method: 'key', key: true, keySaved: true, models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
        { id: 'moonshot', label: 'Kimi (Moonshot)', on: false, method: 'key', models: [], kinds: [
          { id: 'kimi-code', label: 'Kimi Code', billing: 'Uses your Kimi Code plan. Create the key in the Kimi Code Console.' },
          { id: 'moonshot', label: 'Moonshot', billing: 'Pay-per-token from platform.moonshot.ai.' }] },
        { id: 'local', label: 'Ollama (on this computer)', on: false, method: 'local', models: [] },
        ...['xAI', 'GLM (Z.ai)', 'MiniMax', 'Xiaomi', 'DeepSeek', 'Sakana', 'OpenRouter', 'Hugging Face'].map((label) => ({ id: label.toLowerCase().replace(/\W/g, ''), label, on: false, method: 'key', models: [] })),
      ],
      loggingIn: null,
      recent: [
        { at: at - 20e3, kind: 'did', text: 'Saved to memory' },
        { at: at - 25e3, kind: 'did', text: 'Searched the web' },
        { at: at - 30e3, kind: 'ask', text: "what's a good name for the new release?" },
        { at: at - 9 * 60e3, kind: 'bad', text: "Couldn't finish: read budget.xlsx" },
        { at: at - 9.2 * 60e3, kind: 'did', text: 'Looked at your screen' },
        { at: at - 9.4 * 60e3, kind: 'ask', text: 'what does this error mean' },
      ],
      usage: { requests: 14, tokens: 31240 },
      facts: [{ id: 'f1', text: 'Prefers short answers in the morning' }, { id: 'f2', text: 'Working on the JARVIS V2 launch, due end of month' }, { id: 'f3', text: 'Has a cat called Miso' }],
      memories: [{ id: 'm1', category: 'preferences', title: 'Style', content: 'Prefers short answers', updatedAt: at, createdAt: at }, { id: 'm2', category: 'projects', title: 'JARVIS V2', content: 'Working on JARVIS V2 launch', updatedAt: at, createdAt: at }],
      commitments: [{ id: 'c1', text: 'Send the launch email', when: 'Fri 7 Nov, 10:00', overdue: false }, { id: 'c2', text: 'Book the dentist', when: 'Mon 3 Nov, 09:00', overdue: true }],
      name: 'Hybrid', look: 'hybrid', looks: [['hybrid', 'Hybrid']],
      size: 'default', sizes: [['default', 'Default'], ['small', 'Small'], ['cursor', 'Cursor']],
      replies: 'voice', fishKey: true, fishModel: 'drama-3', fishFree: false,
      // ?tts=gemini: Gemini as the voice, its key saved.
      tts: new URLSearchParams(location.search).get('tts') === 'gemini' ? 'gemini' : 'fish', geminiKey: new URLSearchParams(location.search).get('tts') === 'gemini', geminiVoice: 'Kore',
      geminiVoices: [['Zephyr', 'Bright'], ['Puck', 'Upbeat'], ['Charon', 'Informative'], ['Kore', 'Firm']].map(([id, style]) => ({ id, style })),
      // &shared: speaking with the AI's Gemini key, none saved for the voice.
      geminiShared: new URLSearchParams(location.search).has('shared'), geminiModel: 'gemini-3.8-live',
      geminiModels: [{ id: 'gemini-3.8-live', name: 'Live', per10s: 0.003, live: true }, { id: 'gemini-3.8-flash-tts', name: 'Flash (exact)', per10s: 0.00225 }, { id: 'gemini-3.8-flash-lite-tts', name: 'Flash Lite (exact)', per10s: 0.0015 }],

      fishModels: [{ id: 'drama-3', name: 'Drama 3', perM: 50, promo: { perM: 10, until: '2026-12-01T08:00:00Z' } }, { id: 's2.1-pro', name: 'S2.1 Pro', perM: 15 }],
      voice: { on: true, keys: '⌃⌥', talkKey: '', ready: true, mac: true, mute: true, wakeWord: false, download: null }, askKeys: '⌥⌘',
      // ?micfallback: the picked microphone is gone, so the default is recording (the row says so).
      mic: new URLSearchParams(location.search).has('micfallback')
        ? { status: 'ready', capture: 'pipewire', pick: 'bluez_input.41:42:EF:AB:FC:2C', using: 'Default Audio Device', state: 'fallback', wanted: 'bluez_input.41:42:EF:AB:FC:2C',
          inputs: [{ name: 'alsa_input.pci-0000_00_1f.3.analog-stereo', description: 'Built-in Audio Analog Stereo', default: true }] }
        : { status: 'ready', capture: 'pipewire', pick: '', using: 'bluez_input.41:42:EF:AB:FC:2C', state: 'default',
          inputs: [{ name: 'alsa_input.pci-0000_00_1f.3.analog-stereo', description: 'Built-in Audio Analog Stereo', default: false },
            { name: 'bluez_input.41:42:EF:AB:FC:2C', description: 'Pro 10s', default: true }] },
      arabic: { support: true, evidence: 'model', note: "Fish's S2 models list Arabic. How it sounds depends on the voice.", voice: null, voices: null },
      // ?hearing=gemini: Gemini hears instead of the on-device model; &sttkey: its key is saved.
      speechRate: 1,
      hearing: {
        provider: new URLSearchParams(location.search).get('hearing') === 'gemini' ? 'gemini' : 'local',
        cloud: true, own: new URLSearchParams(location.search).has('sttkey'),
        voice: new URLSearchParams(location.search).has('voicekey'), shared: new URLSearchParams(location.search).has('shared'),
        // Any of the three gives hearing a key: its own, the voice's, or the Model page's.
        key: ['sttkey', 'voicekey', 'shared'].some((k) => new URLSearchParams(location.search).has(k)),
        model: 'gemini-3.5-transcribe', models: [{ id: 'gemini-3.5-transcribe', name: 'Gemini Transcribe' }], where: "this computer's speech model",
      },
      sound: true, actions: false, fullPermissions: true, login: { on: true },
      update: { available: new URLSearchParams(location.search).has('update') && new URLSearchParams(location.search).get('update') !== 'failed' ? '0.9.1' : null, installing: false, checking: false, result: null },
      intro: false,
      // ?slow: a launch where the tray menu came late; ?stale: last launch's log, not this one's.
      startup: {
        current: !new URLSearchParams(location.search).has('stale'), readyMs: new URLSearchParams(location.search).has('slow') ? 41200 : 2140,
        provider: 'ready', providerDetail: null, failed: false, stale: false, error: null, path: '~/.gg/lifecycle.log',
        stages: [
          { label: 'Starting', sinceStart: 0, detail: null, bad: false },
          { label: 'Sidecar ready', sinceStart: 1740, detail: null, bad: false },
          { label: 'Interface ready', sinceStart: 1990, detail: null, bad: false },
          { label: 'Tray menu ready', sinceStart: new URLSearchParams(location.search).has('slow') ? 41010 : 2120, detail: null, bad: false },
          { label: 'Desktop ready', sinceStart: new URLSearchParams(location.search).has('slow') ? 41200 : 2140, detail: null, bad: false },
        ],
      },
    // Gmail preview defaults
    gmail: { enabled: true, configured: false, clientSaved: false, hasEnvClient: false, connected: false, email: '' },
  };
  const q = new URLSearchParams(location.search);
    // The talk key's words and whether its button is locked come from the sidekick's rules (talkkey.mjs), not a copy here.
    let talk = null;
    const talkNow = () => {
      const t = talk?.({ key: s.voice.talkKey, voiceOn: s.voice.on, ready: s.voice.ready, hotkeys: true, hold: s.voice.keys, error: s.voice.talkError ?? '' }) ?? {};
      return { locked: t.locked, hint: t.hint, summary: t.summary, holdHint: t.holdHint };
    };
    import('../tauri/sidecar/talkkey.mjs').then((m) => { talk = m.talkKeyState; Object.assign(s.voice, talkNow()); window.__panel({ kind: 'state', state: s }); }).catch(() => {});
    if (q.has('busy')) Object.assign(s, { busy: true, status: { state: 'busy', text: 'Reading notes.md' } });
    if (q.has('empty')) Object.assign(s, { recent: [], facts: [], commitments: [], usage: null });
    if (q.has('many')) {
      const things = ['Prefers short answers', 'Drinks oat flat whites', 'Works late on Thursdays', 'Has a cat called Miso', 'Training for a 10k in March', 'Learning Japanese', 'Uses Figma for design', 'Ships on Fridays', 'Allergic to peanuts', 'Sister is called Ana'];
      s.facts = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, text: `${things[i % things.length]}${i >= things.length ? ` (${Math.floor(i / things.length) + 1})` : ''}` }));
      s.commitments = Array.from({ length: 14 }, (_, i) => ({ id: `c${i}`, text: `Follow up on item ${i + 1}`, when: 'Fri 7 Nov, 10:00', overdue: i < 2 }));
      s.recent = Array.from({ length: 30 }, (_, i) => ({ ...s.recent[i % s.recent.length], at: at - i * 70e3 }));
    }
    // ?problem: an error was shown earlier (About gets Copy last error). ?note=bad: a failed save, with Copy details.
    // ?update=failed: the last check for updates failed (the button's tooltip says why).
    if (q.has('problem') || q.get('note') === 'bad') s.problem = { code: 'E30', at };
    if (q.get('note') === 'bad') setTimeout(() => window.__panel({ kind: 'note', text: "That key didn't save (E30). Try again.", bad: true, copy: true }), 400);
    if (q.get('update') === 'failed') s.update.result = { ok: false, error: "Couldn't check for updates. Check your internet." };
    if (q.has('checking')) s.update.checking = true;
    // ?studio: VoiceStudio is the voice provider (?studio=off: it isn't running; ?studio=engine: its engine isn't ready; ?studio=empty: no saved voices).
    const STUDIO = {
      on: { ok: true, engine: 'OmniVoice', voices: [{ id: 'a642d572', name: 'Ben' }, { id: 'fa08aff1', name: 'British · Female · Young Adult · High' }], voice: 'fa08aff1' },
      empty: { ok: true, engine: 'KittenTTS', voices: [], voice: null },
      off: { ok: false, reason: 'offline', message: 'Run VoiceStudio first.' },
      engine: { ok: false, reason: 'engine', message: "VoiceStudio's voice engine isn't ready (CosyVoice): not installed. Pick or install an engine in VoiceStudio, then press Check again." },
    };
    if (q.has('studio')) Object.assign(s, { tts: 'voicestudio', studio: STUDIO[q.get('studio')] ?? STUDIO.on });
    // ?tab=security: the Security Center with sample data (two incidents, one approval card, one rollback-able action,
    // one executed block). Read-only preview: the buttons say what they would ask the daemon for.
    const secEvent = (id, ts, source, type, severity, extra = {}) => ({ id, ts, source, type, severity, process: null, network: null, evidence: null, ...extra });
    const secSensor = (id, label, state, detail, lastEventAt, dropped = 0) => ({ id, label, state, detail, lastEventAt, dropped });
    const secIncident = (id, ruleId, title, summary, severity, confidence, count, ageMs, analysis = null) => ({
      id, ruleId, title, summary, severity, confidence, status: 'open', count, firstTs: at - ageMs, lastTs: at - ageMs / 7, analysis });
    const sampleDetail = {
      incidentId: 'inc_fim_1',
      incident: {
        id: 'inc_fim_1', rule_id: 'fim.key', title: 'authorized_keys changed',
        summary: '~/.ssh/authorized_keys was modified by an editor (pid 39880), three minutes after a sudo session started.',
        severity: 'medium', confidence: 66, status: 'open', count: 1, evidence_ids: ['ev_1', 'ev_2'],
        analysis: { summary: 'A key was added to authorized_keys by a local editor. That is either you enrolling another machine or someone granting themselves access; nothing here proves which.', severity: 'medium', confidence: 0.66, uncertainties: ['No command line was available.', 'The editor could be yours or one started by something else.'], recommended_actions: [{ action_id: 'quarantine_file', why: 'Moves the file aside intact; restorable from Audit History.' }], model: 'claude-haiku-5-5' },
      },
      evidence: [
        { timestamp: at - 9 * 60e3, source: 'fim', event_type: 'file.modified', severity: 'medium', process: { pid: 39880, comm: 'kate', exe: '/usr/bin/kate', start_time: 908123 },
          evidence: { path: '/home/shadow/.ssh/authorized_keys', sha256: '3f9c…', mode: '0600', size: 742 } },
        { timestamp: at - 12 * 60e3, source: 'journal', event_type: 'auth.sudo', severity: 'info', process: { pid: 39870, comm: 'sudo', exe: '/usr/bin/sudo', start_time: 907980 },
          evidence: { line: 'shadow : TTY=pts/1 ; PWD=/home/shadow ; USER=root ; COMMAND=/usr/bin/dnf upgrade' } },
      ],
    };
    s.security = {
      strictPrivacyMode: true, guardianOn: true, alerts: [],
      lastAudit: {
        score: 78, status: 'warn', checkedAt: at - 4 * 60e3,
        summary: 'Firewall on. SSH is reachable from every interface; two key files are group-readable.',
        findings: [
          { severity: 'medium', title: 'sshd listens on 0.0.0.0:22', detail: 'Reachable from every interface. Restrict it if you do not need remote login.' },
          { severity: 'low', title: '~/.ssh/id_ed25519 is group-readable', detail: 'chmod 600 keeps other accounts on this computer out of it.' },
          { severity: 'info', title: 'DNS uses the provider default', detail: 'systemd-resolved takes the DHCP resolvers; no encrypted DNS is configured.' },
        ],
      },
      center: {
        ok: true, canInstall: false, socket: '/run/user/1000/ai.jarvis.v2/security/guardian.sock',
        daemon: {
          version: '0.1.0', state: 'live', uptimeMs: 3 * 3600e3 + 12 * 60e3, rssKb: 41_200, dbBytes: 1_540_096,
          policy: 'active', dropped: 3, lastScanAt: at - 8e3,
          counts: { events: 812, incidents_open: 2, approvals_pending: 1, actions: 3 },
        },
        sensors: [
          secSensor('socket', 'Sockets and listeners', 'live', 'ss -tunap: exposed listeners, risky ports, outbound connections', at - 8e3),
          secSensor('proc', 'Processes', 'live', 'procfs scan for tunnel and sniffer tools (nc, socat, nmap, chisel, ngrok)', at - 8e3, 2),
          secSensor('fim', 'Key files', 'live', 'hashes ~/.ssh, ~/.gg, ~/.gnupg, autostart and /etc/sudoers (60 s, 32 MiB budget)', at - 46e3),
          secSensor('journal', 'Authentication log', 'live', 'journalctl: sudo, pkexec, polkit, sshd, logind (read-only)', at - 31e3),
          secSensor('opensnitch', 'OpenSnitch', 'unavailable', 'not running — JARVIS does not install it and does not claim it', 0),
          secSensor('falco', 'Falco', 'unavailable', 'not running — its events would arrive through /v1/ingest', 0),
          secSensor('wazuh', 'Wazuh agent', 'unavailable', 'not running', 0),
          secSensor('crowdsec', 'CrowdSec', 'unavailable', 'not running', 0),
        ],
        actionsCatalog: [
          { id: 'suspend_process', label: 'Suspend process', confirm: false, privileged: false },
          { id: 'resume_process', label: 'Resume process', confirm: false, privileged: false },
          { id: 'terminate_process', label: 'End process', confirm: true, privileged: false },
          { id: 'quarantine_file', label: 'Quarantine file', confirm: false, privileged: false },
          { id: 'restore_file', label: 'Restore file', confirm: false, privileged: false },
          { id: 'scan_file', label: 'Scan file', confirm: false, privileged: false },
          { id: 'block_connection', label: 'Block connection', confirm: false, privileged: true },
        ],
        plannedActions: [{ id: 'allow_connection_once' }, { id: 'block_application' }],
        incidents: [
          secIncident('inc_net_1', 'network.outbound_suspicious', 'Connection to a known C2 port',
            'curl (pid 40211) opened 203.0.113.9:4444 while no browser or editor was in front. That port belongs to common C2 frameworks.', 'high', 72, 2, 14 * 60e3),
          secIncident('inc_fim_1', 'fim.key', 'authorized_keys changed',
            '~/.ssh/authorized_keys was modified by an editor (pid 39880), three minutes after a sudo session started.', 'medium', 66, 1, 9 * 60e3, sampleDetail.incident.analysis),
        ],
        approvals: [{
          id: 'apr_1', actionId: 'block_connection',
          impact: 'Drops traffic to 203.0.113.9:4444 with a temporary nftables rule. Removable in one click.',
          expiresAt: at + 74e3, createdAt: at - 40e3, target: { kind: 'connection', remote: '203.0.113.9', port: 4444 },
          confirmRequired: false, reason: 'Connection to a known C2 port',
        }],
        events: [
          secEvent('ev_1', at - 8e3, 'socket', 'listener.open', 'medium', { network: { proto: 'tcp', local: '0.0.0.0:8080', remote: '', port: 8080 }, evidence: { address: '0.0.0.0:8080', exposure: 'all interfaces' } }),
          secEvent('ev_2', at - 9e3, 'fim', 'file.modified', 'medium', { process: { pid: 39880, comm: 'kate', exe: '/usr/bin/kate', start_time: 908123 }, evidence: { path: '/home/shadow/.ssh/authorized_keys', mode: '0600', sha256: '3f9c…' } }),
          secEvent('ev_3', at - 31e3, 'journal', 'auth.sudo', 'info', { process: { pid: 39870, comm: 'sudo', exe: '/usr/bin/sudo', start_time: 907980 }, evidence: { line: 'shadow : TTY=pts/1 ; USER=root ; COMMAND=/usr/bin/dnf upgrade' } }),
          secEvent('ev_4', at - 2 * 60e3, 'socket', 'network.outbound_suspicious', 'high', { process: { pid: 40211, comm: 'curl', exe: '/usr/bin/curl', start_time: 908455 }, network: { proto: 'tcp', local: '192.168.1.24:51222', remote: '203.0.113.9:4444', port: 4444 } }),
          secEvent('ev_5', at - 6 * 60e3, 'proc', 'process.watchtool', 'info', { process: { pid: 40190, comm: 'nc', exe: '/usr/bin/nc', start_time: 908401 }, evidence: { argv: 'nc -lvnp 9001' } }),
        ],
        audit: [
          { id: 'au_4', ts: at - 40e3, actor: 'user', action: 'approval.requested', target: 'connection 203.0.113.9:4444', result: 'pending', detail: 'block_connection' },
          { id: 'au_3', ts: at - 2 * 60e3, actor: 'rule', action: 'incident.opened', target: 'network.outbound_suspicious', result: 'ok', detail: 'pid 40211 curl' },
          { id: 'au_2', ts: at - 8 * 60e3, actor: 'daemon', action: 'policy.set', target: 'containment mode', result: 'active', detail: '' },
          { id: 'au_1', ts: at - 3 * 3600e3, actor: 'daemon', action: 'service.start', target: 'jarvis-securityd', result: 'ok', detail: 'systemd --user' },
        ],
        records: [
          { id: 'rec_2', ts: at - 26 * 60e3, actionId: 'block_connection', result: 'executed', detail: 'inet jarvis_guardian: drop ip daddr 203.0.113.9 tcp dport 4444', target: { kind: 'connection', remote: '203.0.113.9', port: 4444 }, canRollback: true, rolledBack: false },
          { id: 'rec_1', ts: at - 52 * 60e3, actionId: 'quarantine_file', result: 'executed', detail: 'moved to quarantine/2026-12-08/authorized_keys.bak', target: { kind: 'file', path: '/home/shadow/.ssh/authorized_keys' }, canRollback: false, rolledBack: true },
          { id: 'rec_0', ts: at - 71 * 60e3, actionId: 'terminate_process', result: 'executed', detail: 'signal 15 to pid 40190 (nc)', target: { kind: 'process', pid: 40190, start_time: 908401, exe: '/usr/bin/nc' }, canRollback: false, rolledBack: false },
        ],
        network: {
          takenAt: at - 9e3, processes: 214,
          listeners: [
            { proto: 'tcp', state: 'LISTEN', local: '0.0.0.0:22', peer: '', process: 'sshd', pid: 1188 },
            { proto: 'tcp', state: 'LISTEN', local: '127.0.0.1:631', peer: '', process: 'cupsd', pid: 1420 },
            { proto: 'tcp', state: 'LISTEN', local: '0.0.0.0:8080', peer: '', process: 'python3', pid: 39881 },
          ],
          connections: [
            { proto: 'tcp', local: '192.168.1.24:51222', peer: '203.0.113.9:4444', process: 'curl (pid 40211)' },
            { proto: 'tcp', local: '192.168.1.24:49880', peer: '140.82.121.4:443', process: 'git (pid 39770)' },
          ],
        },
        detail: null,
      },
    };
    // The Arabic picker appears where the service has voices to pick (Gemini's, VoiceStudio's saved ones).
    if (s.tts === 'gemini') Object.assign(s.arabic, { voices: s.geminiVoices, note: 'Gemini speaks Standard Arabic and picks the language from the text.' });
    if (s.tts === 'voicestudio') Object.assign(s.arabic, { voices: s.studio?.voices ?? [], note: 'OmniVoice lists Standard Arabic.' });
    if (q.has('arang')) Object.assign(s.arabic, { support: false, note: "KittenTTS doesn't list Arabic. Pick an OmniVoice engine in VoiceStudio for Arabic replies." });
    if (q.has('uptodate')) s.update.result = { ok: true, at: Date.now() + 60e3 };
    // ?v=0.1.36&from=0.1.35: What's new as it looks just after updating from one version to the other.
    if (q.get('v')) s.version = q.get('v');
    if (q.get('from')) s.whatsNewFrom = q.get('from');
    if (q.get('tab')) setTimeout(() => { if (q.get('mtab')) ui.mtab = q.get('mtab'); show(q.get('tab')); }, 0);
    setTimeout(() => window.__panel({ kind: 'state', state: s }), 0);
    // ?approval: a tool call waiting for a yes, as the sidecar asks it (and answers it back once decided).
    if (q.has('approval')) setTimeout(() => window.__panel({ kind: 'approval', request: {
      id: 'apr_preview_1', tool: 'list_commitments', fingerprint: 'preview0000', args: { dir: '~/Documents/notes', pattern: 'launch' },
      detail: 'Read the open commitments from memory', risk: q.get('approval') === 'high' ? 'high' : 'low', permissionLevel: q.get('approval') === 'high' ? 'sensitive' : 'observe',
      reason: 'approval required', expiresAt: Date.now() + 47e3,
    } }), 60);
    return async (cmd, args) => {
      if (cmd !== 'sidecar_send') return null;
      console.log('[preview] would send', JSON.stringify(args.msg));
      // A look change comes back as new state, as from the sidecar, so the Roamie's reaction can be seen.
      if (args.msg?.type === 'copy_problem') setTimeout(() => window.__panel({ kind: 'copied', which: 'problem', ok: q.get('copy') !== 'fail' }), 150);
      // The sidecar closes the dialog as it takes the answer: the sheet ends on that word.
      if (args.msg?.type === 'agentcore_approval') setTimeout(() => window.__panel({ kind: 'approval_closed', id: args.msg.id, why: args.msg.decision === 'approve' ? 'approved' : 'rejected' }), 160);
      const id = args.msg?.id ?? '';
      if (id === 'full_permissions') { s.fullPermissions = !(s.fullPermissions !== false); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('livescreen:')) { s.liveScreen = { ...(s.liveScreen ?? {}), mode: id.slice(11) === 'single' ? 'single' : 'all' }; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('size:')) { s.size = id.slice(5); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('tts:')) { s.tts = id.slice(4); s.studio = s.tts === 'voicestudio' ? STUDIO[q.get('studio')] ?? STUDIO.on : null; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('studiovoice:') && s.studio) { s.studio.voice = id.slice(12) === 'default' ? null : id.slice(12); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      // A key picked or cleared replaces a refused one, so the row unlocks (the sidekick clears its error the same way).
      if (id.startsWith('talkkey:')) { s.voice.talkKey = id.slice(8); s.voice.talkError = ''; Object.assign(s.voice, talkNow()); setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      if (id.startsWith('look:')) { s.look = id.slice(5); s.name = s.looks.find(([v]) => v === s.look)?.[1] ?? s.name; setTimeout(() => window.__panel({ kind: 'state', state: s }), 120); }
      // Security: opening an incident shows the same detail card the sidecar sends (sample evidence, read-only).
      if (id === 'security_detail:' || id === 'security_detail') { s.security.center.detail = null; setTimeout(() => window.__panel({ kind: 'state', state: s }), 60); }
      if (id.startsWith('security_detail:')) {
        const incidentId = id.slice('security_detail:'.length);
        s.security.center.detail = { ...sampleDetail, incidentId, incident: { ...sampleDetail.incident, id: incidentId } };
        ui.secTab = 'inbox';
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 60);
      }
      // Hearing: the sidecar keeps the on-device model when Gemini has no key, and saving a key turns Gemini on.
      if (id === 'hearing:gemini' || id === 'hearing:local') {
        if (id === 'hearing:local' || s.hearing.key) s.hearing.provider = id.slice(8);
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (args.msg?.type === 'panel_sttkey') {
        Object.assign(s.hearing, { key: true, kind: 'own', own: true, voice: false, shared: false, provider: 'gemini' });
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      return null;
    };
  }
})();

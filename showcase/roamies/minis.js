// The mini agent: a compact, vector JARVIS orb drawn on a small canvas in the poses of a
// background agent's life (hatch, fly, work, wait, done, fail, stop), plus crisp vector file
// icons for the "made" shelf and fileKind. No pixel grids, no ordered dither, no crispEdges.
// API: Roamie.minis.draw(ctx, { size, dpr, pose, t, time, glyph, vx, vy, squash, reduce, seed }),
//      .icon(kind), .fileKind(name, dir), .KINDS, .GLYPHS
(() => {
  const R = window.Roamie;

  // ---------- which icon a file gets ----------
  const EXT = {
    doc: 'txt md markdown rtf doc docx odt pages', pdf: 'pdf', web: 'html htm',
    image: 'png jpg jpeg gif webp svg bmp tif tiff heic ico avif',
    sheet: 'csv tsv xls xlsx ods numbers', slides: 'ppt pptx key odp',
    code: 'js mjs cjs ts tsx jsx py rb go rs java c cc cpp h hpp cs css scss json yml yaml toml sh bash zsh swift kt php sql xml lua',
    model: 'stl obj glb gltf fbx 3mf usdz ply blend', audio: 'mp3 wav m4a aac flac ogg opus aiff aif',
    video: 'mp4 mov webm mkv avi m4v', archive: 'zip tar gz tgz bz2 xz 7z rar dmg',
  };
  const BY_EXT = new Map(Object.entries(EXT).flatMap(([k, list]) => list.split(' ').map((e) => [e, k])));
  const KINDS = ['folder', 'doc', 'pdf', 'web', 'image', 'sheet', 'slides', 'code', 'model', 'audio', 'video', 'archive', 'other'];
  const fileKind = (name, dir = false) => {
    const n = String(name ?? '');
    if (dir || n.endsWith('/')) return 'folder';
    const m = /\\.([a-z0-9]+)$/i.exec(n);
    return (m && BY_EXT.get(m[1].toLowerCase())) || 'other';
  };

  // ---------- crisp vector file icons: 24x24 SVG in the theme family ----------
  let INK = { k: '#051214', d: '#0e5c60', m: '#28c4b8', a: '#78ffe2', h: '#e6fffa' };
  const ic = (ch) => INK[ch] || INK.m;
  // Each body is a function so INK resolves at render time (after theme sync).
  const ICONS = {
    folder: () => `
      <path d="M3 7.5 C3 6.4 3.9 5.5 5 5.5 H9.2 L10.6 7 H19 C20.1 7 21 7.9 21 9 V17 C21 18.1 20.1 19 19 19 H5 C3.9 19 3 18.1 3 17 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M3 9 H21" stroke="${ic('m')}" stroke-width="1" stroke-linecap="round"/>
      <path d="M6 12 H14" stroke="${ic('h')}" stroke-width="1" stroke-linecap="round" opacity="0.7"/>
      <path d="M6 14.5 H18" stroke="${ic('h')}" stroke-width="1" stroke-linecap="round" opacity="0.5"/>`,
    doc: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M8.5 11 H15.5 M8.5 14 H15.5 M8.5 17 H12.5" stroke="${ic('h')}" stroke-width="1.1" stroke-linecap="round"/>`,
    pdf: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <rect x="7.5" y="12" width="9" height="5.5" rx="1.2" fill="${ic('a')}" opacity="0.18"/>
      <path d="M8.5 13.2 H11 M12.5 13.2 H15.5 M8.5 15.2 H10 M11.5 15.2 H15.5" stroke="${ic('h')}" stroke-width="1" stroke-linecap="round"/>
      <circle cx="16" cy="19" r="1.3" fill="${ic('m')}"/>`,
    web: () => `
      <rect x="3" y="4" width="18" height="14" rx="2.2" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2"/>
      <path d="M3 7.5 H21" stroke="${ic('m')}" stroke-width="1" stroke-linecap="round"/>
      <circle cx="6" cy="5.7" r="0.7" fill="${ic('k')}"/>
      <circle cx="8.2" cy="5.7" r="0.7" fill="${ic('k')}"/>
      <circle cx="10.4" cy="5.7" r="0.7" fill="${ic('k')}"/>
      <circle cx="12" cy="13" r="4" fill="none" stroke="${ic('h')}" stroke-width="1.1"/>
      <path d="M8 13 H16 M12 9 V17" stroke="${ic('m')}" stroke-width="0.9" stroke-linecap="round"/>
      <path d="M9.3 10.4 C10.6 11.6 13.4 11.6 14.7 10.4 M9.3 15.6 C10.6 14.4 13.4 14.4 14.7 15.6" stroke="${ic('m')}" stroke-width="0.9" stroke-linecap="round" fill="none"/>`,
    image: () => `
      <rect x="3" y="4" width="18" height="16" rx="2.2" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2"/>
      <circle cx="8" cy="9" r="1.9" fill="${ic('h')}"/>
      <path d="M4 18 L9 12.5 L12.5 15.5 L15.5 11 L20 18 Z" fill="${ic('m')}" opacity="0.85" stroke="${ic('a')}" stroke-width="0.8" stroke-linejoin="round"/>`,
    sheet: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M8 10 H16 M8 13 H16 M8 16 H16 M10.5 9 V17 M13.5 9 V17" stroke="${ic('h')}" stroke-width="0.9" stroke-linecap="round"/>`,
    slides: () => `
      <rect x="3" y="4" width="18" height="12" rx="2" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2"/>
      <path d="M8 16 L10 18.5 L14 18.5 L16 16" fill="none" stroke="${ic('m')}" stroke-width="1.1" stroke-linejoin="round"/>
      <rect x="10.5" y="18.5" width="3" height="1.5" rx="0.6" fill="${ic('m')}"/>
      <path d="M6 7.5 L9 10.5 L6 13.5" stroke="${ic('h')}" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <path d="M11 12.5 H16" stroke="${ic('h')}" stroke-width="1.1" stroke-linecap="round"/>`,
    code: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M9 13 L7 15 L9 17 M15 13 L17 15 L15 17 M13 12.5 L11 17.5" stroke="${ic('h')}" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`,
    model: () => `
      <path d="M12 4 L19 8 L12 12 L5 8 Z" fill="${ic('a')}" opacity="0.35" stroke="${ic('h')}" stroke-width="1.1" stroke-linejoin="round"/>
      <path d="M5 8 L12 12 L12 20 L5 16 Z" fill="${ic('d')}" stroke="${ic('m')}" stroke-width="1.1" stroke-linejoin="round"/>
      <path d="M19 8 L12 12 L12 20 L19 16 Z" fill="${ic('m')}" opacity="0.5" stroke="${ic('a')}" stroke-width="1.1" stroke-linejoin="round"/>`,
    audio: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <circle cx="11" cy="16" r="2.2" fill="${ic('h')}" opacity="0.9"/>
      <path d="M13.2 16 V10.5 L15.5 9" stroke="${ic('h')}" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`,
    video: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M10 11.5 L10 17.5 L16 14.5 Z" fill="${ic('h')}" stroke="${ic('a')}" stroke-width="0.8" stroke-linejoin="round"/>`,
    archive: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M9 10.5 H15 M12 10.5 V18" stroke="${ic('h')}" stroke-width="1.1" stroke-linecap="round"/>
      <circle cx="12" cy="12" r="0.9" fill="${ic('k')}"/>
      <circle cx="12" cy="15" r="0.9" fill="${ic('k')}"/>`,
    other: () => `
      <path d="M6 3 H14 L18 7 V21 H6 Z" fill="${ic('d')}" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M14 3 V7 H18" fill="none" stroke="${ic('a')}" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M8.5 12 H15.5 M8.5 15 H13" stroke="${ic('m')}" stroke-width="1.1" stroke-linecap="round"/>
      <circle cx="16" cy="18" r="1.1" fill="${ic('h')}"/>`,
  };

  const icons = new Map();
  const icon = (kind) => {
    if (icons.has(kind)) return icons.get(kind);
    const body = (ICONS[kind] ?? ICONS.other)();
    const svg = `<svg viewBox="0 0 24 24" width="36" height="36" fill="none" aria-hidden="true" focusable="false">${body}</svg>`;
    icons.set(kind, svg);
    return svg;
  };

  // ---------- the mini agent orb ----------
  let PAL = ['#051214', '#0e5c60', '#28c4b8', '#78ffe2', '#e6fffa'];
  function syncMinisTheme() {
    const pal = R.theme?.palette;
    if (pal) {
      INK = {
        k: pal.LED?.[0] ?? INK.k,
        d: pal.DEEP ?? INK.d,
        m: pal.MID ?? INK.m,
        a: pal.ACC ?? INK.a,
        h: pal.HOT ?? INK.h,
      };
      if (Array.isArray(pal.LED) && pal.LED.length) {
        PAL = pal.LED.slice();
      }
    }
    icons.clear();
  }
  syncMinisTheme();
  R.theme?.on?.(syncMinisTheme);

  const clampv = (v, a, b) => Math.max(a, Math.min(b, v));
  const ease = (u) => 1 - Math.pow(1 - clampv(u, 0, 1), 3);

  // Vector glyph strokes (pen / lens / gear / eye) drawn in CSS px.
  const GLYPH_NAMES = ['pen', 'lens', 'gear', 'eye'];
  const GLYPHS = {
    pen: (ctx, x, y, s, color) => {
      ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, s * 0.13); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(x + s * 0.1, y + s * 0.9);
      ctx.lineTo(x + s * 0.9, y + s * 0.1);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x + s * 0.78, y + s * 0.02);
      ctx.lineTo(x + s * 0.98, y + s * 0.22);
      ctx.stroke();
    },
    lens: (ctx, x, y, s, color) => {
      ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, s * 0.13); ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(x + s * 0.4, y + s * 0.4, s * 0.32, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x + s * 0.62, y + s * 0.62); ctx.lineTo(x + s * 0.95, y + s * 0.95); ctx.stroke();
    },
    gear: (ctx, x, y, s, color) => {
      ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, s * 0.12); ctx.lineCap = 'round';
      ctx.beginPath(); ctx.arc(x + s * 0.5, y + s * 0.5, s * 0.3, 0, Math.PI * 2); ctx.stroke();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(x + s * 0.5 + Math.cos(a) * s * 0.36, y + s * 0.5 + Math.sin(a) * s * 0.36);
        ctx.lineTo(x + s * 0.5 + Math.cos(a) * s * 0.48, y + s * 0.5 + Math.sin(a) * s * 0.48);
        ctx.stroke();
      }
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(x + s * 0.5, y + s * 0.5, s * 0.1, 0, Math.PI * 2); ctx.fill();
    },
    eye: (ctx, x, y, s, color) => {
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = Math.max(1, s * 0.12); ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x + s * 0.08, y + s * 0.5);
      ctx.quadraticCurveTo(x + s * 0.5, y + s * 0.05, x + s * 0.92, y + s * 0.5);
      ctx.quadraticCurveTo(x + s * 0.5, y + s * 0.95, x + s * 0.08, y + s * 0.5);
      ctx.stroke();
      ctx.beginPath(); ctx.arc(x + s * 0.5, y + s * 0.5, s * 0.16, 0, Math.PI * 2); ctx.fill();
    },
  };

  const ell = (ctx, x, y, rx, ry, rot = 0) => {
    if (typeof ctx.ellipse === 'function') {
      ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
    } else {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.scale(rx, ry);
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      ctx.restore();
    }
  };

  function orb(ctx, cx, cy, r, opts = {}) {
    const { sx = 1, sy = 1, rot = 0, open = 1, look = [0, 0], alpha = 1, pulse = 0, T = 0, seed = 0 } = opts;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.scale(sx, sy);

    // Soft halo.
    const haloR = r * (1.45 + pulse * 0.1);
    try {
      const g = ctx.createRadialGradient(0, 0, r * 0.4, 0, 0, haloR);
      g.addColorStop(0, rgba(PAL[2], 0.32));
      g.addColorStop(0.6, rgba(PAL[1], 0.16));
      g.addColorStop(1, rgba(PAL[1], 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(0, 0, haloR, 0, Math.PI * 2); ctx.fill();
    } catch {
      ctx.fillStyle = rgba(PAL[1], 0.16);
      ctx.beginPath(); ctx.arc(0, 0, haloR, 0, Math.PI * 2); ctx.fill();
    }

    // Body core with vertical gradient.
    let bodyGrad = null;
    try {
      bodyGrad = ctx.createLinearGradient(0, -r, 0, r);
      bodyGrad.addColorStop(0, PAL[3]);
      bodyGrad.addColorStop(0.55, PAL[2]);
      bodyGrad.addColorStop(1, PAL[1]);
    } catch {}
    ctx.fillStyle = bodyGrad || PAL[2];
    ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();

    // Inner glow offset top-left.
    ctx.fillStyle = rgba(PAL[4], 0.45);
    ctx.beginPath(); ctx.arc(-r * 0.18, -r * 0.22, r * 0.58, 0, Math.PI * 2); ctx.fill();

    // Hot core.
    ctx.fillStyle = PAL[4];
    ctx.beginPath(); ctx.arc(r * 0.05, r * 0.02, r * 0.28, 0, Math.PI * 2); ctx.fill();

    // Orbital rings.
    const ringAngle1 = T * 0.9 + seed * 1.7;
    const ringAngle2 = -T * 0.65 + seed * 0.9;
    ctx.lineWidth = Math.max(1.2, r * 0.06);
    ctx.strokeStyle = rgba(PAL[3], 0.75);
    ctx.save();
    ctx.rotate(-0.42 + ringAngle1);
    ctx.beginPath(); ell(ctx, 0, 0, r * 1.22, r * 0.46, 0); ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = rgba(PAL[2], 0.85);
    ctx.save();
    ctx.rotate(0.55 + ringAngle2);
    ctx.beginPath(); ell(ctx, 0, 0, r * 1.15, r * 0.38, 0); ctx.stroke();
    ctx.restore();

    // Ring highlight arc.
    ctx.strokeStyle = rgba(PAL[4], 0.9);
    ctx.lineWidth = Math.max(1, r * 0.05);
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.22, ringAngle1 - 0.5, ringAngle1 + 0.5);
    ctx.stroke();

    // Eyes.
    const lx = look[0] * r * 0.08;
    const ly = look[1] * r * 0.08;
    ctx.fillStyle = PAL[0];
    if (open >= 0.9) {
      for (const s of [-1, 1]) {
        ctx.beginPath(); ell(ctx, s * r * 0.34 + lx, -r * 0.12 + ly, r * 0.13, r * 0.18, 0); ctx.fill();
      }
    } else {
      ctx.strokeStyle = PAL[0];
      ctx.lineWidth = Math.max(1.2, r * 0.09);
      ctx.lineCap = 'round';
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(s * r * 0.46 + lx, -r * 0.12 + ly);
        ctx.lineTo(s * r * 0.22 + lx, -r * 0.12 + ly);
        ctx.stroke();
      }
    }

    ctx.restore();
    ctx.globalAlpha = 1;
  }

  function rgba(hex, a) {
    const h = String(hex || '').replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const r = parseInt(full.slice(0, 2), 16) || 0;
    const g = parseInt(full.slice(2, 4), 16) || 0;
    const b = parseInt(full.slice(4, 6), 16) || 0;
    return `rgba(${r},${g},${b},${a})`;
  }

  const blinkAt = (T, seed) => ((T + seed * 1.7) % 3.4) < 0.12;

  function draw(ctx, { size = 32, dpr = 1, pose = 'work', t = 0, time = 0, glyph = null, vx = 0, vy = 0, squash = 0, reduce = false, seed = 0 } = {}) {
    const S = size;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, S, S);
    const T = reduce ? 0 : time;
    const r = S * 0.34;
    let cx = S / 2;
    let cy = S / 2 + 2;
    let sx = 1, sy = 1, rot = 0, open = 1, alpha = 1, pulse = 0;
    const openEyes = reduce ? 1 : (blinkAt(T, seed) ? 0.5 : 1);

    if (pose === 'hatch') {
      const u = reduce ? 1 : clampv(t / 0.6, 0, 1);
      if (u < 1) {
        for (let i = 0; i < 3; i++) {
          const a = (i * Math.PI * 2) / 3 + t * 6;
          const d = (1 - ease(u)) * S * 0.32;
          orb(ctx, cx + Math.cos(a) * d, cy + Math.sin(a) * d, S * 0.09 + u * S * 0.08, { alpha: 0.7 + u * 0.3, T, seed });
        }
        return;
      }
      const pulseAmt = reduce ? 0 : Math.sin((t - 0.6) * 6) * 0.05;
      orb(ctx, cx, cy, r * (0.72 + pulseAmt), { sx: 0.86, sy: 1.1, T, seed });
      return;
    }

    if (pose === 'fly') {
      const sp = Math.hypot(vx, vy);
      const k = clampv(sp / 1600, 0, 0.35);
      sx = 1 + k - squash * 0.2;
      sy = 1 - k * 0.6 + squash * 0.25;
      rot = sp > 1 ? Math.atan2(vy, vx) : 0;
      if (squash < 0) { sx = 1 - squash * 0.35; sy = 1 + squash * 0.3; rot = 0; }
      orb(ctx, cx, cy, r, { sx, sy, rot, open: 1, look: [clampv(vx / 600, -1, 1), clampv(vy / 600, -1, 1)], T, seed });
      return;
    }

    if (pose === 'work') {
      cy += Math.sin(T * 2.4 + seed) * 1.2;
      sy = 1 + Math.sin(T * 4.8 + seed) * 0.03;
      sx = 2 - sy;
      orb(ctx, cx, cy, r, { sx, sy, open: openEyes, look: [0.3, 0], T, seed });
      if (glyph && GLYPHS[glyph]) GLYPHS[glyph](ctx, S - 8, 1, 7, (R.glass?.HOT) || INK.h);
      return;
    }

    if (pose === 'wait') {
      const p = T % 2;
      let hop = 0;
      if (!reduce && p < 0.45) hop = Math.sin((p / 0.45) * Math.PI) * 4;
      if (!reduce && p >= 0.45 && p < 0.6) { sy = 0.86; sx = 1.12; }
      orb(ctx, cx, cy - hop + (1 - sy) * r, r, { sx, sy, open: 1, look: [0, -1], T, seed });
      // Question bubble.
      const bx = S - 5, by = 5;
      ctx.fillStyle = 'rgba(5,18,20,0.92)';
      ctx.beginPath(); ctx.arc(bx, by, 4.6, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = INK.a; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(bx, by, 4.6, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = (R.glass?.ACC) || INK.a;
      ctx.font = `700 ${Math.max(8, Math.round(S * 0.28))}px sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('?', bx, by + 0.5);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      return;
    }

    if (pose === 'done') {
      const hop = reduce ? 0 : (t < 0.5 ? Math.sin((t / 0.5) * Math.PI) * 5 : 0);
      if (!reduce && t >= 0.5 && t < 0.62) { sy = 0.86; sx = 1.12; }
      let eyesOpen = 1;
      if (!reduce && t > 0.3 && t < 0.9) eyesOpen = 0.5;
      orb(ctx, cx, cy - hop, r, { sx, sy, open: eyesOpen, look: [0, -1], T, seed });
      // Sparkles.
      if (!reduce && t < 1.2) {
        for (let i = 0; i < 4; i++) {
          const a = -Math.PI / 2 + (i - 1.5) * 0.9;
          const d = 6 + t * 8;
          const f = clampv(1 - Math.abs(t - 0.5) / 0.6, 0, 1);
          ctx.globalAlpha = f;
          ctx.fillStyle = i % 2 ? ((R.glass?.ACC) || INK.a) : ((R.glass?.HOT) || INK.h);
          const x = S / 2 + Math.cos(a) * (S * 0.3 + d);
          const y = S / 2 - 4 + Math.sin(a) * (S * 0.3 + d);
          ctx.beginPath();
          ctx.moveTo(x, y - 2.5); ctx.lineTo(x, y + 2.5);
          ctx.moveTo(x - 2.5, y); ctx.lineTo(x + 2.5, y);
          ctx.strokeStyle = ctx.fillStyle;
          ctx.lineWidth = 1.2; ctx.lineCap = 'round';
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
      const G = R.glass;
      if (G) G.pen(ctx, [[S - 10, 6], [S - 7.5, 8.5], [S - 3, 2.5]], G.HOT, 2, reduce ? 1 : clampv((t - 0.4) / 0.3, 0, 1));
      else {
        const prog = reduce ? 1 : clampv((t - 0.4) / 0.3, 0, 1);
        ctx.strokeStyle = INK.h; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.globalAlpha = prog;
        ctx.beginPath(); ctx.moveTo(S - 10, 6); ctx.lineTo(S - 7.5, 8.5); ctx.lineTo(S - 3, 2.5); ctx.stroke();
        ctx.globalAlpha = 1;
      }
      return;
    }

    if (pose === 'fail') {
      sx = 1.14; sy = 0.8; cy += 2;
      orb(ctx, cx, cy, r, { sx, sy, open: 0.5, look: [0, 1], alpha: 0.9, T, seed });
      const G = R.glass;
      const prog1 = reduce ? 1 : clampv(t / 0.15, 0, 1);
      const prog2 = reduce ? 1 : clampv((t - 0.1) / 0.15, 0, 1);
      ctx.strokeStyle = (G?.CORAL) || '#ff7a8a';
      ctx.lineWidth = 2; ctx.lineCap = 'round';
      ctx.globalAlpha = prog1;
      ctx.beginPath(); ctx.moveTo(S - 9, 2.5); ctx.lineTo(S - 3, 8.5); ctx.stroke();
      ctx.globalAlpha = prog2;
      ctx.beginPath(); ctx.moveTo(S - 3, 2.5); ctx.lineTo(S - 9, 8.5); ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (pose === 'stop') {
      const u = reduce ? 1 : clampv(t / 0.45, 0, 1);
      if (u < 0.7) orb(ctx, cx, cy, r * (1 - u / 0.7), { alpha: 1 - u, T, seed });
      ctx.globalAlpha = 1 - u;
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2 + seed;
        const d = (0.2 + ease(u) * 0.5) * S;
        ctx.fillStyle = i % 2 ? (PAL[3]) : (PAL[4]);
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, Math.max(1.2, S * 0.04), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    } else {
      orb(ctx, cx, cy, r, { open: openEyes, T, seed });
    }
  }

  R.minis = { draw, icon, fileKind, KINDS, GLYPHS: Object.keys(GLYPHS) };
})();

// JARVIS V2 Holographic Acoustic Engine — synthesised live with Web Audio.
// Warm harmonic glass chimes, smooth resonant sweeps, subtle dual-tap spatial shimmer,
// and dynamics compression. Zero 8-bit square waves, zero clicks or pops.
(() => {
  const R = window.Roamie;
  const KEY = 'roamie-sound';
  const VOL_KEY = 'roamie-sound-volume';
  const DEFAULT_VOL = 0.28;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // Concert-pitch crystalline register (D / A / E luminous Stark HUD palette).
  const N = {
    D3: 146.83, A3: 220.0,
    D4: 293.66, E4: 329.63, Fs4: 369.99, G4: 392.0, A4: 440.0, B4: 493.88,
    Cs5: 554.37, D5: 587.33, E5: 659.25, Fs5: 739.99, G5: 783.99, A5: 880.0, B5: 987.77,
    Cs6: 1108.73, D6: 1174.66, E6: 1318.51, Fs6: 1479.98, A6: 1760.0,
  };

  const GAP = {
    hop: 0.12, stomp: 0.2, bonk: 0.14, pip: 0.08, snore: 1.0, blip: 0.05,
    tick: 0.16, key: 0.03, scribble: 0.06, ping: 0.08,
    hud_focus: 0.07, hud_open: 0.15, hud_close: 0.15, hud_alert: 0.3,
    lock_on: 0.08, confirm: 0.12, deny: 0.2, approval: 0.25,
    agent_launch: 0.2, agent_done: 0.25, wake_jarvis: 0.5,
  };

  let live = null, enabled = true, unlocked = false, volume = DEFAULT_VOL;
  try { enabled = localStorage.getItem(KEY) !== 'off'; } catch {}
  try {
    const raw = localStorage.getItem(VOL_KEY);
    if (raw != null && raw !== '') {
      const saved = parseFloat(raw);
      if (Number.isFinite(saved)) volume = clamp(saved, 0, 1);
    }
  } catch {}
  const last = {};

  // Master acoustic bus: HPF (45 Hz) -> warm LPF (7600 Hz, Q=0.5) -> DynamicsCompressor
  // -> subtle dual-tap spatial shimmer echo (37ms & 69ms, fb=0.15, dry=0.88 / wet=0.14) -> master volume.
  const rig = (ac, dest) => {
    const out = ac.createGain();
    out.gain.value = 1;

    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 45;
    hp.Q.value = 0.7;

    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 7600;
    lp.Q.value = 0.5;

    out.connect(hp);
    hp.connect(lp);

    let stage = lp;
    if (typeof ac.createDynamicsCompressor === 'function') {
      const comp = ac.createDynamicsCompressor();
      if (comp.threshold) comp.threshold.value = -14;
      if (comp.knee) comp.knee.value = 12;
      if (comp.ratio) comp.ratio.value = 3.5;
      if (comp.attack) comp.attack.value = 0.005;
      if (comp.release) comp.release.value = 0.12;
      stage.connect(comp);
      stage = comp;
    }

    const master = ac.createGain();
    master.gain.value = volume;
    master.connect(dest);

    if (typeof ac.createDelay === 'function') {
      const dry = ac.createGain();
      dry.gain.value = 0.88;
      stage.connect(dry);
      dry.connect(master);

      const wet = ac.createGain();
      wet.gain.value = 0.14;
      wet.connect(master);

      const d1 = ac.createDelay(0.2);
      d1.delayTime.value = 0.037;
      const d2 = ac.createDelay(0.2);
      d2.delayTime.value = 0.069;

      const damp = ac.createBiquadFilter();
      damp.type = 'lowpass';
      damp.frequency.value = 3800;
      damp.Q.value = 0.5;

      const fb1 = ac.createGain();
      fb1.gain.value = 0.15;
      const fb2 = ac.createGain();
      fb2.gain.value = 0.15;

      stage.connect(d1);
      stage.connect(d2);
      d1.connect(wet);
      d2.connect(wet);
      d1.connect(fb1);
      fb1.connect(d2);
      d2.connect(fb2);
      fb2.connect(damp);
      damp.connect(d1);
    } else {
      stage.connect(master);
    }

    // Soft pink-tilted noise buffer for airy holographic transitions.
    const len = Math.max(1, Math.ceil((ac.sampleRate || 44100) * 0.6));
    const nb = ac.createBuffer(1, len, ac.sampleRate || 44100);
    const ch = nb.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < ch.length; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.997 * b0 + w * 0.029;
      b1 = 0.985 * b1 + w * 0.032;
      b2 = 0.950 * b2 + w * 0.048;
      ch[i] = clamp((b0 + b1 + b2 + w * 0.18) * 1.4, -1, 1);
    }

    return { ac, out, master, noise: nb };
  };

  const safeFreq = (f, fallback = 440) => {
    const v = Number.isFinite(f) ? f : fallback;
    return clamp(v, 24, 19200);
  };
  const safePitch = (arg) => (Number.isFinite(arg) && arg > 0 ? clamp(arg, 0.45, 2.4) : 1);

  // Clean additive / gentle-FM glass voice with click-free exponential envelope.
  const harmonic = (X, t, {
    f0, f1, dur = 0.14, vol = 0.24, attack = 0.008,
    partials = [[1, 1], [2, 0.2]], fmRatio = 0, fmDepth = 0, wave = 'sine',
  }) => {
    const { ac, out } = X;
    const base0 = safeFreq(f0);
    const base1 = f1 != null ? safeFreq(f1, base0) : null;
    const d = Math.max(0.025, Number.isFinite(dur) ? dur : 0.14);
    const att = clamp(Number.isFinite(attack) ? attack : 0.008, 0.004, d * 0.45);
    const v = clamp(Number.isFinite(vol) ? vol : 0.24, 0.001, 0.95);
    const oscWave = wave === 'triangle' ? 'triangle' : 'sine';
    const list = Array.isArray(partials) && partials.length ? partials : [[1, 1]];
    const norm = list.reduce((s, [, a]) => s + Math.abs(a), 0) || 1;

    list.forEach(([ratio, amp], idx) => {
      const pf0 = base0 * ratio;
      if (pf0 < 24 || pf0 > 19200) return;
      const pf1 = base1 != null ? clamp(base1 * ratio, 24, 19200) : null;
      const pv = clamp((v * Math.abs(amp)) / Math.max(1, norm * 0.85), 0.0005, 0.95);
      // Upper partials decay slightly faster for a natural crystalline glass tail.
      const pd = Math.max(att + 0.012, d * (idx === 0 ? 1 : clamp(1 / Math.pow(ratio, 0.45), 0.35, 0.95)));

      const o = ac.createOscillator();
      o.type = idx === 0 ? oscWave : 'sine';
      o.frequency.setValueAtTime(pf0, t);
      if (pf1 != null && Math.abs(pf1 - pf0) > 0.01) {
        o.frequency.exponentialRampToValueAtTime(pf1, t + pd);
      }

      if (idx === 0 && fmRatio > 0 && fmDepth > 0) {
        const mod = ac.createOscillator();
        const mg = ac.createGain();
        mod.type = 'sine';
        mod.frequency.setValueAtTime(safeFreq(base0 * fmRatio, base0 * 2), t);
        if (pf1 != null && Math.abs(pf1 - pf0) > 0.01) {
          mod.frequency.exponentialRampToValueAtTime(safeFreq(base1 * fmRatio, base1 * 2), t + pd);
        }
        const depth = clamp(fmDepth, 0.5, 420);
        mg.gain.setValueAtTime(depth, t);
        mg.gain.exponentialRampToValueAtTime(0.01, t + Math.min(pd, 0.22));
        mod.connect(mg);
        mg.connect(o.frequency);
        mod.start(t);
        mod.stop(t + pd + 0.03);
      }

      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(pv, t + att);
      g.gain.exponentialRampToValueAtTime(0.0001, t + pd);
      o.connect(g);
      g.connect(out);
      o.start(t);
      o.stop(t + pd + 0.03);
    });
  };

  // Airy filtered noise sweep for holographic transitions and materialization.
  const sweep = (X, t, {
    dur = 0.18, vol = 0.15, f0 = 1400, f1, q = 1.2, type = 'bandpass', attack = 0.014,
  }) => {
    const { ac, out } = X;
    const d = Math.max(0.02, Number.isFinite(dur) ? dur : 0.18);
    const att = clamp(Number.isFinite(attack) ? attack : 0.014, 0.004, d * 0.45);
    const v = clamp(Number.isFinite(vol) ? vol : 0.15, 0.001, 0.85);
    const s = ac.createBufferSource();
    s.buffer = X.noise;
    s.loop = true;

    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = clamp(Number.isFinite(q) ? q : 1.2, 0.2, 12);
    const sf0 = safeFreq(f0, 1400);
    f.frequency.setValueAtTime(sf0, t);
    if (f1 != null) {
      const sf1 = safeFreq(f1, sf0);
      if (Math.abs(sf1 - sf0) > 1) f.frequency.exponentialRampToValueAtTime(sf1, t + d);
    }

    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(v, t + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    s.connect(f);
    f.connect(g);
    g.connect(out);
    s.start(t);
    s.stop(t + d + 0.03);
  };

  // Crystalline harmonic chord voicing with staggered shimmer entry.
  const chord = (X, t, freqs, {
    stagger = 0.024, dur = 0.32, vol = 0.2, attack = 0.01,
    partials = [[1, 1], [2, 0.18], [3, 0.06]], fmRatio = 2, fmDepth = 14, wave = 'sine',
  } = {}) => {
    const scale = 1 / Math.sqrt(Math.max(1, freqs.length));
    freqs.forEach((f, i) => {
      harmonic(X, t + i * stagger, {
        f0: f, dur, vol: clamp(vol * scale, 0.01, 0.8), attack, partials, fmRatio, fmDepth, wave,
      });
    });
  };

  const SOUNDS = {
    // ---- Core 42 cues, redesigned as authentic Stark / JARVIS holographic acoustics ----
    boop: (X, t) => {
      harmonic(X, t, { f0: N.A5, f1: N.D6, dur: 0.09, vol: 0.24, attack: 0.005, fmRatio: 2, fmDepth: 16 });
      harmonic(X, t + 0.045, { f0: N.E6, dur: 0.11, vol: 0.16, attack: 0.006, partials: [[1, 1], [2, 0.12]] });
    },
    grab: (X, t) => {
      harmonic(X, t, { f0: N.D5, f1: N.A5, dur: 0.11, vol: 0.26, attack: 0.006, wave: 'triangle', partials: [[1, 1], [2, 0.15]] });
      sweep(X, t, { dur: 0.08, vol: 0.08, f0: 1200, f1: 2800, q: 1.5 });
    },
    pip: (X, t) => {
      harmonic(X, t, { f0: N.E6, dur: 0.055, vol: 0.16, attack: 0.004, partials: [[1, 1], [2, 0.15]], fmRatio: 3, fmDepth: 10 });
    },
    whoosh: (X, t) => {
      sweep(X, t, { dur: 0.24, vol: 0.2, f0: 2600, f1: 520, q: 1.1, attack: 0.025 });
      harmonic(X, t, { f0: N.A4, f1: N.D4, dur: 0.18, vol: 0.08, attack: 0.02, partials: [[1, 1]] });
    },
    bonk: (X, t) => {
      harmonic(X, t, { f0: 220, f1: 115, dur: 0.12, vol: 0.3, attack: 0.004, wave: 'triangle', partials: [[1, 1], [1.5, 0.25]] });
      sweep(X, t, { dur: 0.05, vol: 0.12, type: 'lowpass', f0: 780, attack: 0.004 });
      harmonic(X, t + 0.06, { f0: 520, f1: 370, dur: 0.22, vol: 0.1, attack: 0.01, partials: [[1, 1]] });
    },
    wave: (X, t) => {
      chord(X, t, [N.A5, N.D6, N.E6], { stagger: 0.055, dur: 0.2, vol: 0.22, fmRatio: 2, fmDepth: 12 });
    },
    hype: (X, t) => {
      chord(X, t, [N.D5, N.Fs5, N.A5, N.D6, N.E6], { stagger: 0.042, dur: 0.26, vol: 0.28, fmRatio: 2, fmDepth: 18 });
      sweep(X, t + 0.04, { dur: 0.22, vol: 0.09, f0: 1400, f1: 5200, q: 1.6 });
    },
    hop: (X, t) => {
      harmonic(X, t, { f0: 420, f1: 310, dur: 0.065, vol: 0.16, attack: 0.005, partials: [[1, 1], [2, 0.1]] });
    },
    remind: (X, t) => {
      for (const d of [0, 0.22]) {
        chord(X, t + d, [N.A5, N.E6], { stagger: 0.012, dur: 0.24, vol: 0.24, fmRatio: 2, fmDepth: 16 });
      }
    },
    upset: (X, t) => {
      harmonic(X, t, { f0: 330, f1: 277, dur: 0.16, vol: 0.18, attack: 0.01, wave: 'triangle', partials: [[1, 1], [1.5, 0.15]] });
      harmonic(X, t + 0.15, { f0: 277, f1: 220, dur: 0.22, vol: 0.18, attack: 0.012, wave: 'triangle', partials: [[1, 1]] });
    },
    stomp: (X, t) => {
      harmonic(X, t, { f0: 130, f1: 68, dur: 0.12, vol: 0.34, attack: 0.004, partials: [[1, 1], [2, 0.2]] });
      sweep(X, t, { dur: 0.06, vol: 0.14, type: 'lowpass', f0: 340, attack: 0.004 });
    },
    motivate: (X, t) => {
      chord(X, t, [N.D5, N.A5, N.Cs6, N.E6], { stagger: 0.055, dur: 0.34, vol: 0.26, fmRatio: 2, fmDepth: 20 });
      sweep(X, t, { dur: 0.28, vol: 0.08, f0: 1200, f1: 4800, q: 1.4 });
    },
    yawn: (X, t) => {
      harmonic(X, t, { f0: 520, f1: 260, dur: 0.48, vol: 0.14, attack: 0.09, partials: [[1, 1], [2, 0.1]] });
    },
    snore: (X, t) => {
      harmonic(X, t, { f0: 165, f1: 128, dur: 0.56, vol: 0.08, attack: 0.22, partials: [[1, 1]] });
    },
    wake: (X, t) => {
      harmonic(X, t, { f0: N.D5, f1: N.A5, dur: 0.16, vol: 0.22, attack: 0.01, partials: [[1, 1], [2, 0.2]] });
      harmonic(X, t + 0.05, { f0: N.D6, dur: 0.18, vol: 0.14, attack: 0.012, fmRatio: 2, fmDepth: 12 });
    },
    blip: (X, t, f = 1) => {
      const p = safePitch(f);
      harmonic(X, t, { f0: 660 * p, f1: 710 * p, dur: 0.042, vol: 0.1, attack: 0.004, partials: [[1, 1], [2, 0.12]] });
    },
    pop: (X, t) => {
      harmonic(X, t, { f0: 440, f1: 940, dur: 0.075, vol: 0.22, attack: 0.005, partials: [[1, 1], [2, 0.16]] });
      harmonic(X, t + 0.025, { f0: N.E6, dur: 0.055, vol: 0.1, attack: 0.004, partials: [[1, 1]] });
    },
    poof: (X, t) => {
      sweep(X, t, { dur: 0.17, vol: 0.12, f0: 3400, f1: 950, q: 0.9, attack: 0.01 });
      harmonic(X, t, { f0: 740, f1: 360, dur: 0.11, vol: 0.1, attack: 0.008, partials: [[1, 1]] });
    },
    hmm: (X, t) => {
      harmonic(X, t, { f0: N.D4, f1: N.E4, dur: 0.22, vol: 0.11, attack: 0.04, partials: [[1, 1], [2, 0.12]] });
      harmonic(X, t + 0.2, { f0: N.E4, f1: N.A4, dur: 0.24, vol: 0.1, attack: 0.04, partials: [[1, 1], [2, 0.1]] });
    },
    tick: (X, t) => {
      harmonic(X, t, { f0: 1960, dur: 0.028, vol: 0.08, attack: 0.004, partials: [[1, 1]] });
    },
    toolstart: (X, t) => {
      harmonic(X, t, { f0: N.A5, dur: 0.06, vol: 0.14, attack: 0.005, partials: [[1, 1], [2, 0.18]], fmRatio: 2, fmDepth: 12 });
      harmonic(X, t + 0.045, { f0: N.E6, dur: 0.09, vol: 0.15, attack: 0.005, partials: [[1, 1], [2, 0.15]] });
    },
    done: (X, t) => {
      chord(X, t, [N.A5, N.D6, N.Fs6], { stagger: 0.045, dur: 0.26, vol: 0.22, fmRatio: 2, fmDepth: 14 });
    },
    error: (X, t) => {
      harmonic(X, t, { f0: 415.3, dur: 0.12, vol: 0.18, attack: 0.006, wave: 'triangle', partials: [[1, 1], [1.5, 0.18]] });
      harmonic(X, t + 0.105, { f0: 311.13, dur: 0.22, vol: 0.2, attack: 0.008, wave: 'triangle', partials: [[1, 1], [1.5, 0.12]] });
    },
    focus: (X, t) => {
      for (let i = 0; i < 2; i++) {
        harmonic(X, t + i * 0.065, { f0: 1760 + i * 440, dur: 0.045, vol: 0.09, attack: 0.004, partials: [[1, 1]] });
      }
    },
    shutter: (X, t) => {
      sweep(X, t, { dur: 0.045, vol: 0.22, type: 'highpass', f0: 2600, attack: 0.004 });
      harmonic(X, t, { f0: 1520, f1: 760, dur: 0.055, vol: 0.14, attack: 0.004, partials: [[1, 1]] });
      sweep(X, t + 0.06, { dur: 0.04, vol: 0.16, type: 'highpass', f0: 3200, attack: 0.004 });
    },
    scan: (X, t) => {
      harmonic(X, t, { f0: 540, f1: 1480, dur: 0.46, vol: 0.09, attack: 0.04, partials: [[1, 1], [2, 0.14]] });
      sweep(X, t, { dur: 0.44, vol: 0.07, f0: 1100, f1: 3800, q: 2.4, attack: 0.05 });
    },
    gulp: (X, t) => {
      harmonic(X, t, { f0: 340, f1: 680, dur: 0.09, vol: 0.2, attack: 0.006, partials: [[1, 1], [2, 0.14]] });
    },
    page: (X, t) => {
      sweep(X, t, { dur: 0.14, vol: 0.14, f0: 3800, f1: 1600, q: 0.85, attack: 0.01 });
      harmonic(X, t + 0.02, { f0: N.A5, dur: 0.08, vol: 0.06, attack: 0.008, partials: [[1, 1]] });
    },
    scribble: (X, t) => {
      sweep(X, t, { dur: 0.05, vol: 0.07, f0: 4400, f1: 3200, q: 2.2, attack: 0.005 });
    },
    crunch: (X, t) => {
      for (let i = 0; i < 3; i++) {
        sweep(X, t + i * 0.055, { dur: 0.045, vol: 0.12, type: 'bandpass', f0: 1500 - i * 240, q: 1.6, attack: 0.004 });
      }
    },
    key: (X, t, f = 1) => {
      const p = safePitch(f);
      sweep(X, t, { dur: 0.02, vol: 0.08, f0: 3200 * p, q: 2.8, attack: 0.004 });
      harmonic(X, t, { f0: 1560 * p, dur: 0.025, vol: 0.05, attack: 0.004, partials: [[1, 1]] });
    },
    ping: (X, t) => {
      harmonic(X, t, { f0: N.A6, f1: N.A6 * 1.03, dur: 0.09, vol: 0.12, attack: 0.005, partials: [[1, 1], [2, 0.1]] });
    },
    listen: (X, t) => {
      harmonic(X, t, { f0: N.E5, dur: 0.09, vol: 0.16, attack: 0.006, partials: [[1, 1], [2, 0.15]] });
      harmonic(X, t + 0.065, { f0: N.B5, dur: 0.14, vol: 0.17, attack: 0.008, fmRatio: 2, fmDepth: 10 });
    },
    heard: (X, t) => {
      chord(X, t, [N.E6, N.A6], { stagger: 0.04, dur: 0.12, vol: 0.16, fmRatio: 2, fmDepth: 10 });
    },
    materialize: (X, t) => {
      sweep(X, t, { dur: 0.44, vol: 0.1, f0: 1200, f1: 6200, q: 1.5, attack: 0.06 });
      harmonic(X, t, { f0: N.D3, f1: N.D4, dur: 0.36, vol: 0.14, attack: 0.05, partials: [[1, 1], [2, 0.2]] });
      chord(X, t + 0.06, [N.D5, N.A5, N.E6, N.Fs6], { stagger: 0.055, dur: 0.32, vol: 0.18, fmRatio: 2, fmDepth: 16 });
    },
    dematerialize: (X, t) => {
      chord(X, t, [N.Fs6, N.E6, N.A5, N.D5], { stagger: 0.05, dur: 0.24, vol: 0.15, fmRatio: 2, fmDepth: 10 });
      sweep(X, t + 0.04, { dur: 0.46, vol: 0.09, f0: 5600, f1: 1100, q: 1.4, attack: 0.04 });
    },
    crt_on: (X, t) => {
      sweep(X, t, { dur: 0.03, vol: 0.12, type: 'bandpass', f0: 2200, q: 1.4, attack: 0.004 });
      harmonic(X, t + 0.01, { f0: 180, f1: N.A5, dur: 0.24, vol: 0.15, attack: 0.015, partials: [[1, 1], [2, 0.22]] });
      harmonic(X, t + 0.07, { f0: N.E6, dur: 0.14, vol: 0.1, attack: 0.01, fmRatio: 2, fmDepth: 12 });
    },
    crt_off: (X, t) => {
      harmonic(X, t, { f0: N.A5, f1: 140, dur: 0.24, vol: 0.14, attack: 0.008, partials: [[1, 1], [2, 0.14]] });
      harmonic(X, t + 0.22, { f0: N.E6, dur: 0.05, vol: 0.08, attack: 0.005, partials: [[1, 1]] });
    },
    drop: (X, t) => {
      harmonic(X, t, { f0: 1480, f1: 520, dur: 0.3, vol: 0.1, attack: 0.012, partials: [[1, 1], [2, 0.12]] });
    },
    land: (X, t) => {
      harmonic(X, t, { f0: 210, f1: 88, dur: 0.12, vol: 0.26, attack: 0.005, wave: 'triangle', partials: [[1, 1], [2, 0.16]] });
      sweep(X, t, { dur: 0.06, vol: 0.1, type: 'lowpass', f0: 680, attack: 0.004 });
    },
    jump: (X, t) => {
      harmonic(X, t, { f0: 280, f1: 780, dur: 0.17, vol: 0.18, attack: 0.008, partials: [[1, 1], [2, 0.18]] });
    },
    expand: (X, t) => {
      chord(X, t, [N.D5, N.A5, N.E6], { stagger: 0.032, dur: 0.18, vol: 0.18, fmRatio: 2, fmDepth: 12 });
    },

    // ---- 11 Dedicated Stark / JARVIS Holographic HUD Cues ----
    wake_jarvis: (X, t) => {
      // Arc-reactor warm sub-harmonic bloom + crystalline Dmaj9 holographic shimmer.
      harmonic(X, t, { f0: N.D3, f1: N.D4, dur: 0.52, vol: 0.2, attack: 0.06, partials: [[1, 1], [2, 0.28], [3, 0.1]] });
      sweep(X, t, { dur: 0.42, vol: 0.11, f0: 900, f1: 5800, q: 1.6, attack: 0.06 });
      chord(X, t + 0.08, [N.D5, N.A5, N.Cs6, N.E6, N.Fs6], {
        stagger: 0.045, dur: 0.56, vol: 0.28, attack: 0.018, fmRatio: 2, fmDepth: 22,
      });
    },
    hud_open: (X, t) => {
      sweep(X, t, { dur: 0.22, vol: 0.12, f0: 1400, f1: 4800, q: 1.5, attack: 0.018 });
      chord(X, t + 0.02, [N.D5, N.A5, N.E6], { stagger: 0.034, dur: 0.26, vol: 0.24, fmRatio: 2, fmDepth: 16 });
    },
    hud_close: (X, t) => {
      chord(X, t, [N.E6, N.A5, N.D5], { stagger: 0.03, dur: 0.2, vol: 0.18, fmRatio: 2, fmDepth: 10 });
      sweep(X, t + 0.02, { dur: 0.22, vol: 0.1, f0: 4200, f1: 980, q: 1.3, attack: 0.015 });
    },
    hud_focus: (X, t) => {
      harmonic(X, t, { f0: N.A5, dur: 0.06, vol: 0.15, attack: 0.004, partials: [[1, 1], [2, 0.18]], fmRatio: 3, fmDepth: 14 });
      harmonic(X, t + 0.055, { f0: N.E6, dur: 0.14, vol: 0.18, attack: 0.006, partials: [[1, 1], [2, 0.16]], fmRatio: 2, fmDepth: 12 });
      sweep(X, t, { dur: 0.12, vol: 0.07, f0: 2200, f1: 4200, q: 2.2, attack: 0.01 });
    },
    hud_alert: (X, t) => {
      // Composed Stark tactical amber double-pulse (sus4 tension -> alert clarity).
      for (const d of [0, 0.18]) {
        chord(X, t + d, [N.G5, N.D6], { stagger: 0.015, dur: 0.16, vol: 0.24, attack: 0.006, fmRatio: 2.5, fmDepth: 20 });
      }
    },
    lock_on: (X, t) => {
      // Optical telemetry micro-pulses converging onto a clean crystalline fifth lock.
      [0, 0.04, 0.08].forEach((d, i) => {
        harmonic(X, t + d, { f0: 1200 + i * 260, dur: 0.035, vol: 0.11, attack: 0.004, partials: [[1, 1]] });
      });
      chord(X, t + 0.12, [N.A5, N.E6], { stagger: 0.012, dur: 0.22, vol: 0.24, fmRatio: 2, fmDepth: 16 });
    },
    confirm: (X, t) => {
      chord(X, t, [N.A5, N.E6], { stagger: 0.04, dur: 0.24, vol: 0.24, fmRatio: 2, fmDepth: 14 });
    },
    deny: (X, t) => {
      harmonic(X, t, { f0: N.E5, dur: 0.1, vol: 0.18, attack: 0.006, wave: 'triangle', partials: [[1, 1], [2, 0.12]] });
      harmonic(X, t + 0.085, { f0: N.D5 * 0.94, dur: 0.18, vol: 0.18, attack: 0.008, wave: 'triangle', partials: [[1, 1]] });
    },
    approval: (X, t) => {
      // Dignified security clearance request chime (open D-A-E).
      chord(X, t, [N.D5, N.A5], { stagger: 0.02, dur: 0.22, vol: 0.22, fmRatio: 2, fmDepth: 14 });
      harmonic(X, t + 0.14, { f0: N.E6, dur: 0.28, vol: 0.2, attack: 0.01, fmRatio: 2, fmDepth: 16 });
    },
    agent_launch: (X, t) => {
      sweep(X, t, { dur: 0.28, vol: 0.13, f0: 950, f1: 5200, q: 1.5, attack: 0.025 });
      harmonic(X, t, { f0: N.D4, f1: N.D5, dur: 0.24, vol: 0.16, attack: 0.02, partials: [[1, 1], [2, 0.2]] });
      chord(X, t + 0.07, [N.A5, N.D6, N.E6], { stagger: 0.038, dur: 0.28, vol: 0.22, fmRatio: 2, fmDepth: 16 });
    },
    agent_done: (X, t) => {
      // Resolved major-9th holographic completion cadence.
      chord(X, t, [N.D5, N.Fs5, N.A5, N.E6], { stagger: 0.048, dur: 0.42, vol: 0.26, attack: 0.012, fmRatio: 2, fmDepth: 18 });
    },
  };

  const start = () => {
    if (!live) {
      const Ctx = typeof AudioContext !== 'undefined' ? AudioContext : window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ac = new Ctx();
      live = rig(ac, ac.destination);
    }
    try { live.ac.resume()?.catch?.(() => {}); } catch {}
    unlocked = true;
  };
  if (window.ROAMIE_AUTOSOUND) start();
  if (typeof addEventListener === 'function') {
    ['pointerdown', 'keydown', 'focus', 'click'].forEach((ev) => addEventListener(ev, start, { capture: true, passive: true }));
  }

  R.sfx = {
    preset: 'jarvis',
    names: Object.keys(SOUNDS),
    play(name, arg) {
      const fn = SOUNDS[name];
      if (!fn || !enabled) return;
      if (!live || !unlocked) start();
      if (!live) return;
      if (live.ac.state !== 'running') { try { live.ac.resume()?.catch?.(() => {}); } catch {} }
      const now = live.ac.currentTime;
      if (now - (last[name] ?? -1) < (GAP[name] ?? 0.09)) return;
      last[name] = now;
      fn(live, now + 0.005, arg);
    },
    // Offline render, used to check length and loudness of each sound.
    async render(name, secs = 1.2, arg) {
      const fn = SOUNDS[name];
      if (!fn) throw new Error(`unknown sound: ${name}`);
      const Offline = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : window.OfflineAudioContext;
      const ac = new Offline(1, Math.ceil(44100 * secs), 44100);
      fn(rig(ac, ac.destination), 0.01, arg);
      return (await ac.startRendering()).getChannelData(0);
    },
    get enabled() { return enabled; },
    set enabled(v) { enabled = !!v; try { localStorage.setItem(KEY, enabled ? 'on' : 'off'); } catch {} },
    get volume() { return volume; },
    set volume(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return;
      volume = clamp(n, 0, 1);
      if (live?.master?.gain) live.master.gain.value = volume;
      try { localStorage.setItem(VOL_KEY, String(volume)); } catch {}
    },
    bindToggle(btn) {
      const sync = () => btn.setAttribute('aria-pressed', String(enabled));
      btn.addEventListener('click', () => { R.sfx.enabled = !enabled; sync(); if (enabled) R.sfx.play('pip'); });
      sync();
    },
  };
})();

// JARVIS V2 Holographic Acoustic SFX Engine tests (showcase/roamies/sfx.js). Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const LEGACY_CUES = [
  'boop', 'grab', 'pip', 'whoosh', 'bonk', 'wave', 'hype', 'hop', 'remind', 'upset',
  'stomp', 'motivate', 'yawn', 'snore', 'wake', 'blip', 'pop', 'poof', 'hmm', 'tick',
  'toolstart', 'done', 'error', 'focus', 'shutter', 'scan', 'gulp', 'page', 'scribble',
  'crunch', 'key', 'ping', 'listen', 'heard', 'materialize', 'dematerialize', 'crt_on',
  'crt_off', 'drop', 'land', 'jump', 'expand',
];

const JARVIS_CUES = [
  'wake_jarvis', 'hud_open', 'hud_close', 'hud_focus', 'hud_alert',
  'lock_on', 'confirm', 'deny', 'approval', 'agent_launch', 'agent_done',
];

function createAudioParam(initial = 0, name = 'param') {
  const events = [];
  let _val = initial;
  return {
    __isAudioParam: true,
    name,
    events,
    get value() { return _val; },
    set value(v) {
      assert.ok(typeof v === 'number' && Number.isFinite(v), `${name}.value must be finite number, got ${v}`);
      _val = v;
      events.push({ kind: 'value', v });
    },
    setValueAtTime(v, t) {
      assert.ok(Number.isFinite(v) && Number.isFinite(t), `${name}.setValueAtTime finite (${v}, ${t})`);
      _val = v;
      events.push({ kind: 'set', v, t });
    },
    linearRampToValueAtTime(v, t) {
      assert.ok(Number.isFinite(v) && Number.isFinite(t), `${name}.linearRamp finite (${v}, ${t})`);
      _val = v;
      events.push({ kind: 'linear', v, t });
    },
    exponentialRampToValueAtTime(v, t) {
      assert.ok(Number.isFinite(v) && v > 0 && Number.isFinite(t), `${name}.expRamp positive finite (${v}, ${t})`);
      _val = v;
      events.push({ kind: 'exp', v, t });
    },
  };
}

function createMockAudioContext({ includeDelay = true, includeCompressor = true } = {}) {
  const state = {
    currentTime: 10,
    sampleRate: 44100,
    state: 'suspended',
    resumes: 0,
    periodicWaveCalls: 0,
    oscillators: [],
    gains: [],
    filters: [],
    sources: [],
    delays: [],
    compressors: [],
  };

  class MockAudioContext {
    constructor(channels = 1, length = 44100, sampleRate = 44100) {
      this._channels = channels;
      this._length = length;
      this.sampleRate = sampleRate || state.sampleRate;
      this.destination = { __node: 'destination' };
      this._ctx = state;
      MockAudioContext.instances.push(this);
    }
    get currentTime() { return state.currentTime; }
    get state() { return state.state; }
    resume() {
      state.resumes++;
      state.state = 'running';
      return Promise.resolve();
    }
    createPeriodicWave() {
      state.periodicWaveCalls++;
      return { __periodicWave: true };
    }
    createOscillator() {
      const osc = {
        __node: 'oscillator',
        type: 'sine',
        frequency: createAudioParam(440, 'osc.frequency'),
        startTime: null,
        stopTime: null,
        connected: [],
        setPeriodicWave() {
          state.periodicWaveCalls++;
        },
        connect(dest) { this.connected.push(dest); return dest; },
        start(t = 0) { this.startTime = t; },
        stop(t = 0) { this.stopTime = t; },
      };
      state.oscillators.push(osc);
      return osc;
    }
    createGain() {
      const g = {
        __node: 'gain',
        gain: createAudioParam(1, 'gain'),
        connected: [],
        connect(dest) { this.connected.push(dest); return dest; },
      };
      state.gains.push(g);
      return g;
    }
    createBiquadFilter() {
      const f = {
        __node: 'biquad',
        type: 'lowpass',
        frequency: createAudioParam(1000, 'filter.frequency'),
        Q: createAudioParam(1, 'filter.Q'),
        connected: [],
        connect(dest) { this.connected.push(dest); return dest; },
      };
      state.filters.push(f);
      return f;
    }
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length);
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: () => data,
      };
    }
    createBufferSource() {
      const s = {
        __node: 'bufferSource',
        buffer: null,
        loop: false,
        startTime: null,
        stopTime: null,
        connected: [],
        connect(dest) { this.connected.push(dest); return dest; },
        start(t = 0) { this.startTime = t; },
        stop(t = 0) { this.stopTime = t; },
      };
      state.sources.push(s);
      return s;
    }
    startRendering() {
      const buf = new Float32Array(this._length);
      return Promise.resolve({ getChannelData: () => buf });
    }
  }
  MockAudioContext.instances = [];

  if (includeDelay) {
    MockAudioContext.prototype.createDelay = function createDelay(maxDelayTime = 1) {
      const d = {
        __node: 'delay',
        maxDelayTime,
        delayTime: createAudioParam(0, 'delay.delayTime'),
        connected: [],
        connect(dest) { this.connected.push(dest); return dest; },
      };
      state.delays.push(d);
      return d;
    };
  }
  if (includeCompressor) {
    MockAudioContext.prototype.createDynamicsCompressor = function createDynamicsCompressor() {
      const c = {
        __node: 'compressor',
        threshold: createAudioParam(-24, 'comp.threshold'),
        knee: createAudioParam(30, 'comp.knee'),
        ratio: createAudioParam(12, 'comp.ratio'),
        attack: createAudioParam(0.003, 'comp.attack'),
        release: createAudioParam(0.25, 'comp.release'),
        connected: [],
        connect(dest) { this.connected.push(dest); return dest; },
      };
      state.compressors.push(c);
      return c;
    };
  }

  return { MockAudioContext, state };
}

function loadSfx({ storage = {}, includeDelay = true, includeCompressor = true, autosound = false } = {}) {
  const store = new Map(Object.entries(storage));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  const { MockAudioContext, state } = createAudioContextPair({ includeDelay, includeCompressor });
  const listeners = new Map();
  const window = { Roamie: {}, ROAMIE_AUTOSOUND: autosound, AudioContext: MockAudioContext, OfflineAudioContext: MockAudioContext };
  const ctx = {
    window,
    localStorage,
    AudioContext: MockAudioContext,
    OfflineAudioContext: MockAudioContext,
    Math,
    Number,
    Object,
    Array,
    Float32Array,
    Promise,
    parseFloat,
    addEventListener: (ev, fn) => { listeners.set(ev, fn); },
  };
  const src = fs.readFileSync(new URL('../../../roamies/sfx.js', import.meta.url), 'utf8');
  vm.runInNewContext(src, ctx, { filename: 'sfx.js' });
  return { sfx: window.Roamie.sfx, state, store, listeners };
}

function createAudioContextPair(opts) {
  return createMockAudioContext(opts);
}

// 1. Preset, cue inventory (all 42 legacy + all 11 new JARVIS cues = 53)
{
  const { sfx, state } = loadSfx();
  assert.equal(sfx.preset, 'jarvis', 'exposes jarvis preset');
  assert.equal(sfx.volume, 0.28, 'default master volume is 0.28');
  assert.equal(sfx.enabled, true, 'enabled by default');

  const expected = [...LEGACY_CUES, ...JARVIS_CUES];
  assert.equal(sfx.names.length, expected.length, `expected ${expected.length} cues`);
  for (const name of expected) {
    assert.ok(sfx.names.includes(name), `cue "${name}" exists`);
  }

  // Play every single cue (advancing clock so GAP never drops one)
  for (const name of expected) {
    const oscBefore = state.oscillators.length;
    const srcBefore = state.sources.length;
    state.currentTime += 2.0;
    sfx.play(name);
    const created = (state.oscillators.length - oscBefore) + (state.sources.length - srcBefore);
    assert.ok(created > 0, `cue "${name}" synthesizes at least one audio source`);
  }

  // Exercise pitch-argument cues with normal and edge/invalid arguments
  for (const arg of [0.7, 1.0, 1.6, NaN, -3, Infinity, 999]) {
    state.currentTime += 0.5;
    sfx.play('blip', arg);
    state.currentTime += 0.5;
    sfx.play('key', arg);
  }

  // ZERO 8-bit square/pulse PeriodicWave calls anywhere!
  assert.equal(state.periodicWaveCalls, 0, 'setPeriodicWave / createPeriodicWave must NEVER be called');

  // Verify master chain: HPF (45Hz), LPF (7600Hz, Q=0.5), compressor, dual-tap delay (37ms & 69ms)
  assert.ok(state.filters.some((f) => f.type === 'highpass' && f.frequency.value === 45), 'master 45 Hz highpass rumble filter');
  assert.ok(state.filters.some((f) => f.type === 'lowpass' && f.frequency.value === 7600 && f.Q.value === 0.5), 'master 7600 Hz Q=0.5 warm lowpass');
  assert.equal(state.compressors.length, 1, 'master dynamics compressor active');
  assert.equal(state.delays.length, 2, 'dual-tap spatial shimmer delay active');
  const delayTimes = state.delays.map((d) => d.delayTime.value).sort((a, b) => a - b);
  assert.deepEqual(delayTimes, [0.037, 0.069], 'dual-tap shimmer delays are 37ms and 69ms');

  // Validate EVERY oscillator: clean waveform, finite valid frequency (20..20000 Hz), positive duration
  assert.ok(state.oscillators.length > 60, 'many harmonic oscillators created');
  for (const osc of state.oscillators) {
    assert.ok(osc.type === 'sine' || osc.type === 'triangle', `clean waveform (got ${osc.type})`);
    assert.ok(Number.isFinite(osc.startTime) && Number.isFinite(osc.stopTime), 'finite start/stop times');
    assert.ok(osc.stopTime > osc.startTime, `positive duration (${osc.startTime} -> ${osc.stopTime})`);
    assert.ok(osc.frequency.events.length > 0, 'oscillator frequency scheduled');
    for (const ev of osc.frequency.events) {
      assert.ok(Number.isFinite(ev.v) && ev.v >= 20 && ev.v <= 20000, `valid oscillator frequency ${ev.v} Hz`);
    }
  }

  // Validate EVERY buffer source: positive duration
  for (const src of state.sources) {
    assert.ok(Number.isFinite(src.startTime) && Number.isFinite(src.stopTime) && src.stopTime > src.startTime, 'positive sweep duration');
  }

  // Validate EVERY gain node: audio-path gains strictly in [0, 1], modulation gains finite & >= 0
  for (const g of state.gains) {
    const isModulation = g.connected.some((dest) => dest && dest.__isAudioParam);
    for (const ev of g.gain.events) {
      assert.ok(Number.isFinite(ev.v), 'gain value is finite');
      if (isModulation) {
        assert.ok(ev.v >= 0 && ev.v <= 500, `FM depth gain safe (${ev.v})`);
      } else {
        assert.ok(ev.v >= 0 && ev.v <= 1, `audio gain strictly in 0..1 (got ${ev.v})`);
      }
    }
  }
}

// 2. Volume clamping, persistence, live master update, and enabled toggle
{
  const { sfx, state, store } = loadSfx({ storage: { 'roamie-sound-volume': '0.45' }, autosound: true });
  assert.equal(sfx.volume, 0.45, 'restores persisted volume from localStorage');

  sfx.volume = 1.8;
  assert.equal(sfx.volume, 1, 'clamps volume above 1');
  assert.equal(store.get('roamie-sound-volume'), '1');

  sfx.volume = -0.5;
  assert.equal(sfx.volume, 0, 'clamps volume below 0');
  assert.equal(store.get('roamie-sound-volume'), '0');

  sfx.volume = Number.NaN;
  assert.equal(sfx.volume, 0, 'ignores NaN volume');

  sfx.volume = 0.33;
  assert.equal(sfx.volume, 0.33);
  assert.ok(state.gains.some((g) => g.gain.value === 0.33), 'updates live master gain node');

  sfx.enabled = false;
  assert.equal(sfx.enabled, false);
  assert.equal(store.get('roamie-sound'), 'off');
  const before = state.oscillators.length;
  state.currentTime += 5;
  sfx.play('wake_jarvis');
  assert.equal(state.oscillators.length, before, 'disabled engine produces zero sound');

  sfx.enabled = true;
  assert.equal(store.get('roamie-sound'), 'on');
}

// 3. Rate-limiting (GAP)
{
  const { sfx, state } = loadSfx();
  state.currentTime = 20;
  sfx.play('ping');
  const afterFirst = state.oscillators.length;
  assert.ok(afterFirst > 0);

  // Within ping GAP (0.08s): suppressed
  state.currentTime = 20.03;
  sfx.play('ping');
  assert.equal(state.oscillators.length, afterFirst, 'rate-limited inside GAP window');

  // Beyond ping GAP: plays again
  state.currentTime = 20.12;
  sfx.play('ping');
  assert.ok(state.oscillators.length > afterFirst, 'plays again after GAP window');
}

// 4. bindToggle(btn)
{
  const { sfx, state } = loadSfx();
  const attrs = {};
  let onClick = null;
  const btn = {
    setAttribute: (k, v) => { attrs[k] = v; },
    addEventListener: (ev, fn) => { if (ev === 'click') onClick = fn; },
  };
  sfx.bindToggle(btn);
  assert.equal(attrs['aria-pressed'], 'true', 'initial aria-pressed synced');

  onClick();
  assert.equal(sfx.enabled, false, 'first click disables');
  assert.equal(attrs['aria-pressed'], 'false');

  const oscBefore = state.oscillators.length;
  state.currentTime += 1;
  onClick();
  assert.equal(sfx.enabled, true, 'second click re-enables');
  assert.equal(attrs['aria-pressed'], 'true');
  assert.ok(state.oscillators.length > oscBefore, 'plays confirmation pip when re-enabled');
}

// 5. Offline render() + graceful fallback when createDelay / createDynamicsCompressor are missing
{
  const { sfx, state } = loadSfx({ includeDelay: false, includeCompressor: false });
  const pcm = await sfx.render('wake_jarvis', 0.8);
  assert.ok(pcm instanceof Float32Array, 'render returns Float32Array');
  assert.equal(pcm.length, Math.ceil(44100 * 0.8));
  assert.equal(state.delays.length, 0, 'gracefully bypasses delay when unavailable');
  assert.equal(state.compressors.length, 0, 'gracefully bypasses compressor when unavailable');
  assert.equal(state.periodicWaveCalls, 0, 'zero periodicWave in offline render');

  // Unknown cue renders error cleanly; play ignores unknown cue safely
  sfx.play('nonexistent_cue_xyz');
  await assert.rejects(() => sfx.render('nonexistent_cue_xyz'), /unknown sound/);
}

console.log('sfx tests: all passed');

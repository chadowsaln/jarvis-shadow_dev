// Voice control state machine, hallucination guard, bilingual lexicon, and deterministic fast-path router tests.
import assert from 'node:assert/strict';
import {
  VOICE_MODE,
  computeGridCell,
  createVoiceControl,
  isDictationExit,
  isHallucination,
  normalizeTechTerms,
  parseFastCommand,
  toAsciiDigits,
} from '../voice-control.mjs';

// 1. Hallucination filter
for (const h of ['', '   ', 'Thank you for watching.', 'Thanks for watching!', 'شكراً للمشاهدة.', 'شكرا على المشاهدة', 'اشترك في القناة']) {
  assert.ok(isHallucination(h), `expected hallucination: ${JSON.stringify(h)}`);
}
for (const real of ['افتح المتصفح', 'Thank you for helping me fix the bug in this repository', 'مرر للأسفل']) {
  assert.ok(!isHallucination(real), `expected real speech: ${JSON.stringify(real)}`);
}

// 2. Bilingual technical lexicon normalization (preserves raw separately)
assert.equal(normalizeTechTerms('شغل جيت ستاتس في التيرمينال'), 'شغل git status في terminal');
assert.equal(normalizeTechTerms('افتح في اس كود ثم شغل إن بي إم تيست'), 'افتح VS Code ثم شغل npm test');
assert.equal(normalizeTechTerms('افتح دولفين'), 'افتح Dolphin');
assert.equal(toAsciiDigits('اضغط رقم ١٢'), 'اضغط رقم 12');

// 3. Deterministic fast-path parser (Arabic + English)
assert.equal(parseFastCommand('وضع الإملاء').mode, VOICE_MODE.DICTATION);
assert.equal(parseFastCommand('dictation mode').mode, VOICE_MODE.DICTATION);
assert.equal(parseFastCommand('إيقاف الإملاء').mode, VOICE_MODE.COMMAND);
assert.equal(parseFastCommand('وضع السكون').mode, VOICE_MODE.SLEEP);
assert.equal(parseFastCommand('توقف عن الاستماع').mode, VOICE_MODE.SLEEP);
assert.equal(parseFastCommand('إلغاء').type, 'cancel');
assert.equal(parseFastCommand('أظهر الأرقام').action, 'show_hints');
assert.equal(parseFastCommand('أخف التلميحات').action, 'hide_hints');
assert.equal(parseFastCommand('أظهر الشبكة').action, 'show_grid');
assert.deepEqual(parseFastCommand('اضغط رقم ١٥'), { type: 'overlay', action: 'select_hint', index: 15, label: 'hint_15' });
assert.deepEqual(parseFastCommand('click 7'), { type: 'overlay', action: 'select_hint', index: 7, label: 'hint_7' });
assert.equal(parseFastCommand('انتر').args.key, 'Return');
assert.equal(parseFastCommand('هروب').args.key, 'Escape');
assert.equal(parseFastCommand('تراجع').args.key, 'Control+z');
assert.equal(parseFastCommand('بدل النافذة').args.key, 'Alt+Tab');
assert.equal(parseFastCommand('مرر للأسفل').args.dy, 5);
assert.equal(parseFastCommand('scroll up').args.dy, -5);
// Complex multi-step utterances must NOT match fast path (they go to Agent Core LLM)
assert.equal(parseFastCommand('افتح المتصفح وابحث عن أفضل مكتبات بايثون'), null);
assert.equal(parseFastCommand('delete all files in Documents'), null);

// 4. Mode isolation & ADR-001 execution through Agent Core wrapper
{
  const calls = [];
  const modes = [];
  const overlays = [];
  let cancelled = 0;

  const vc = createVoiceControl({
    hasTool: (name) => name === 'desktop_key' || name === 'desktop_type' || name === 'desktop_scroll',
    executeTool: async (name, args) => {
      calls.push({ name, args });
      if (args?.text === 'BLOCK_ME') throw new Error('Blocked: Konsole is off-limits');
      return `ok:${name}`;
    },
    onModeChange: (next, prev) => modes.push([prev, next]),
    onOverlay: (cmd) => overlays.push(cmd),
    onCancel: () => { cancelled++; },
  });

  // Hallucination dropped cleanly without calling any tool
  const h = await vc.handleSpoken('شكراً للمشاهدة.');
  assert.equal(h.handled, true);
  assert.equal(h.outcome, 'dropped_hallucination');
  assert.equal(calls.length, 0);

  // Fast-path key goes through executeTool (Agent Core wrapper)
  const k = await vc.handleSpoken('مرر للأسفل');
  assert.equal(k.handled, true);
  assert.equal(k.outcome, 'fast_executed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'desktop_scroll');
  assert.ok(k.elapsedMs <= 50, `fast path should be <=50ms, got ${k.elapsedMs}ms`);

  // Overlay hint selection
  const ov = await vc.handleSpoken('اضغط رقم 3');
  assert.equal(ov.handled, true);
  assert.equal(ov.outcome, 'overlay_command');
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].index, 3);

  // Switch to DICTATION: commands must NOT execute as commands — they are typed verbatim!
  const toDict = await vc.handleSpoken('وضع الإملاء');
  assert.equal(toDict.outcome, 'mode_changed');
  assert.equal(vc.getMode(), VOICE_MODE.DICTATION);

  const dictCmd = await vc.handleSpoken('مرر للأسفل');
  assert.equal(dictCmd.handled, true);
  assert.equal(dictCmd.outcome, 'dictated');
  assert.equal(calls.at(-1).name, 'desktop_type');
  assert.equal(calls.at(-1).args.text, 'مرر للأسفل');

  // Agent Core block during dictation surfaces cleanly (fail-closed)
  const blocked = await vc.handleSpoken('BLOCK_ME');
  assert.equal(blocked.handled, true);
  assert.equal(blocked.outcome, 'dictation_blocked');
  assert.match(blocked.error, /off-limits/);

  // Explicit exit phrase returns to COMMAND
  assert.ok(isDictationExit('إيقاف الإملاء'));
  const exitDict = await vc.handleSpoken('إيقاف الإملاء');
  assert.equal(exitDict.outcome, 'mode_changed');
  assert.equal(vc.getMode(), VOICE_MODE.COMMAND);

  // Switch to SLEEP: spoken commands are ignored until explicitly woken
  await vc.handleSpoken('وضع السكون');
  assert.equal(vc.getMode(), VOICE_MODE.SLEEP);
  const slept = await vc.handleSpoken('انتر');
  assert.equal(slept.handled, true);
  assert.equal(slept.outcome, 'ignored_sleep');

  // Explicit wake restores COMMAND
  vc.wake('hotkey');
  assert.equal(vc.getMode(), VOICE_MODE.COMMAND);

  // Cancel triggers callback
  const c = await vc.handleSpoken('إلغاء');
  assert.equal(c.outcome, 'cancelled');
  assert.equal(cancelled, 1);

  // Complex command routes to Agent Core LLM with normalized text and intent
  const complex = await vc.handleSpoken('شغل جيت ستاتس ثم احفظ النتيجة في ملف');
  assert.equal(complex.handled, false);
  assert.equal(complex.outcome, 'route_to_agent');
  assert.equal(complex.normalized, 'شغل git status ثم احفظ النتيجة في ملف');
  assert.equal(complex.raw, 'شغل جيت ستاتس ثم احفظ النتيجة في ملف');
  assert.equal(complex.intent.kind, 'task');
  assert.equal(complex.intent.risk, 'medium');

  // Circled screen area always goes to multimodal agent even if utterance looks short
  const withArea = await vc.handleSpoken('انتر', { area: { file: '/tmp/a.png' } });
  assert.equal(withArea.handled, false);
  assert.equal(withArea.outcome, 'route_to_agent');

  assert.deepEqual(modes, [
    ['command', 'dictation'],
    ['dictation', 'command'],
    ['command', 'sleep'],
    ['sleep', 'command'],
  ]);
}

// 5. 3x3 recursive grid cell math
{
  const root = { x: 0, y: 0, w: 900, h: 600 };
  assert.deepEqual(computeGridCell(root, 1), { x: 0, y: 0, w: 300, h: 200, centerX: 150, centerY: 100 });
  assert.deepEqual(computeGridCell(root, 5), { x: 300, y: 200, w: 300, h: 200, centerX: 450, centerY: 300 });
  assert.deepEqual(computeGridCell(root, 9), { x: 600, y: 400, w: 300, h: 200, centerX: 750, centerY: 500 });
  // Second-level zoom into cell 5 -> cell 1
  const sub = computeGridCell(computeGridCell(root, 5), 1);
  assert.deepEqual(sub, { x: 300, y: 200, w: 100, h: 67, centerX: 350, centerY: 233 });
  assert.equal(computeGridCell(root, 0), null);
  assert.equal(computeGridCell(root, 10), null);
  assert.equal(computeGridCell({ x: 0, y: 0, w: 0, h: 100 }, 5), null);
}

// 6. Bilingual Wake-Word & Spatial HUD Fast-Path (<= 50 ms, still via Agent Core)
{
  const executed = [];
  let activeWidget = null;
  let wakes = 0;
  const vc = createVoiceControl({
    initialMode: VOICE_MODE.SLEEP,
    hasTool: (name) => ['workspace_map', 'workspace_schematic', 'workspace_control'].includes(name),
    getActiveWidget: () => activeWidget,
    onWake: () => { wakes++; },
    executeTool: async (name, args) => {
      executed.push({ name, args });
      if (name === 'workspace_map') activeWidget = args.action === 'close' ? null : 'map';
      if (name === 'workspace_schematic') activeWidget = args.action === 'close' ? null : 'schematic';
      if (name === 'workspace_control' && args.action === 'close_all') activeWidget = null;
      return `ok:${name}`;
    },
  });

  // Non-wake phrases stay ignored in SLEEP mode
  const ignored = await vc.handleSpoken('Show me a map of London');
  assert.equal(ignored.outcome, 'ignored_sleep');
  assert.equal(executed.length, 0);

  // Explicit wake phrase wakes JARVIS in < 50 ms with tactical greeting
  const woke = await vc.handleSpoken('Okay, wake up Jarvis.');
  assert.equal(woke.outcome, 'woken');
  assert.equal(vc.getMode(), VOICE_MODE.COMMAND);
  assert.equal(wakes, 1);
  assert.match(woke.greeting, /awake, sir/i);
  assert.ok(woke.elapsedMs <= 50);

  // Full video flow in < 50 ms each, routed through Agent Core wrapped tools!
  const m1 = await vc.handleSpoken('Show me a map of London.');
  assert.equal(m1.outcome, 'fast_executed');
  assert.equal(m1.tool, 'workspace_map');
  assert.deepEqual(m1.command.args, { action: 'open', location: 'London' });
  assert.match(m1.reply, /London/);

  const m2 = await vc.handleSpoken('Uh, switch to Paris.');
  assert.equal(m2.outcome, 'fast_executed');
  assert.deepEqual(m2.command.args, { action: 'fly_to', location: 'Paris' });

  const m3 = await vc.handleSpoken('Switch to Edinburgh please, mate.');
  assert.equal(m3.outcome, 'fast_executed');
  assert.deepEqual(m3.command.args, { action: 'fly_to', location: 'Edinburgh' });

  const s1 = await vc.handleSpoken('Thank you. Can you open up a schematic of an ESP32 please?');
  assert.equal(s1.outcome, 'fast_executed');
  assert.equal(s1.tool, 'workspace_schematic');
  assert.equal(s1.command.args.query.toLowerCase(), 'esp32');

  // Arabic wake + inline fast-path command from SLEEP mode
  await vc.handleSpoken('وضع السكون');
  assert.equal(vc.getMode(), VOICE_MODE.SLEEP);
  const arWakeCmd = await vc.handleSpoken('يا جارفيس افتح خريطة الرياض');
  assert.equal(vc.getMode(), VOICE_MODE.COMMAND);
  assert.equal(arWakeCmd.outcome, 'fast_executed');
  assert.equal(arWakeCmd.tool, 'workspace_map');
  assert.equal(arWakeCmd.command.args.location, 'Riyadh');
  assert.match(arWakeCmd.reply, /الرياض/);

  // Contextual zoom on active map
  const zIn = await vc.handleSpoken('قرّب');
  assert.equal(zIn.outcome, 'fast_executed');
  assert.equal(zIn.tool, 'workspace_map');
  assert.equal(zIn.command.args.action, 'zoom_in');

  // Arabic phonetic lexicon -> schematic fast-path
  const arSchem = await vc.handleSpoken('افتح مخطط إي إس بي 32');
  assert.equal(arSchem.outcome, 'fast_executed');
  assert.equal(arSchem.tool, 'workspace_schematic');
  assert.equal(arSchem.command.args.query, 'ESP32');
}

console.log('voice control tests: all passed');

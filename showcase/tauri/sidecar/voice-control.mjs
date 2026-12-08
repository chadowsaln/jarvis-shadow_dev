// Voice control state machine, hallucination filter, bilingual technical lexicon, and deterministic fast-path router.
//
// ADR-001 invariant: the fast path skips the LLM for low-latency commands (<= 50 ms after transcript),
// but EVERY desktop action still executes through the Agent Core wrapped tools (router -> permissions -> safety -> executor).
// No raw input backend is ever called directly from here.

import { classifyIntent } from './agentcore/intent.mjs';

export const VOICE_MODE = Object.freeze({
  COMMAND: 'command',
  DICTATION: 'dictation',
  SLEEP: 'sleep',
});

const VALID_MODES = new Set(Object.values(VOICE_MODE));

// Whisper / Parakeet silence-hallucination artifacts (only dropped when the whole utterance is the artifact).
const HALLUCINATIONS = [
  /^(thank you( very much)?|thanks)( for watching| for listening)?[.!؟?]*$/i,
  /^(please )?(like and )?subscribe[.!؟?]*$/i,
  /^(you|bye|goodbye|mbc|amara\.org)[.!؟?]*$/i,
  /^(شكراً|شكرا)( جزيلاً| جزيلا)?( للمشاهدة| على المشاهدة| للاستماع| على الاستماع)[.!؟?]*$/u,
  /^(اشترك في القناة|لا تنس الاشتراك|ترجمة نانسي قنقر|مع السلامة)[.!؟?]*$/u,
];

/** True when a short transcript is a known STT silence hallucination rather than real speech. */
export function isHallucination(text) {
  const s = String(text ?? '').trim();
  if (!s) return true;
  if (s.length > 64) return false;
  return HALLUCINATIONS.some((re) => re.test(s));
}

// Convert Arabic-Indic / Eastern Arabic digits to ASCII digits for number parsing.
export function toAsciiDigits(text) {
  return String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
}

// Post-STT bilingual technical lexicon: fixes common Arabic phonetic transcriptions of dev/Linux terms.
// Raw transcript is always preserved separately for audit/display.
const DEFAULT_LEXICON = [
  [/(?:جيت|غيت|قيت)\s+(?:ستاتس|ستيتس)/gu, 'git status'],
  [/(?:جيت|غيت|قيت)\s+(?:بول|بل)/gu, 'git pull'],
  [/(?:جيت|غيت|قيت)\s+(?:بوش|بش)/gu, 'git push'],
  [/(?:جيت|غيت|قيت)\s+(?:ديف|دف)/gu, 'git diff'],
  [/(?:جيت|غيت|قيت)\s+(?:لوج|لوغ)/gu, 'git log'],
  [/(?:جيت|غيت|قيت)\s+(?:كوميت|كومت)/gu, 'git commit'],
  [/(?:إن|ان)\s*(?:بي|بى)\s*(?:إم|ام)\s*(?:تيست|تست)/gu, 'npm test'],
  [/(?:كارجو|كارغو)\s+(?:تيست|تست)/gu, 'cargo test'],
  [/(?:كارجو|كارغو)\s+(?:بيلد|بلد)/gu, 'cargo build'],
  [/(?:في|فى)\s*(?:إس|اس)\s*(?:كود)/gu, 'VS Code'],
  [/(?:تيرمينال|ترمينال|التيرمينال|الترمينال)/gu, 'terminal'],
  [/(?:دولفين|الدولفين)/gu, 'Dolphin'],
  [/(?:كونسول|الكونسول)/gu, 'Konsole'],
  [/(?:بايثون|البايثون)/gu, 'Python'],
  [/(?:دوكر|الدكر)/gu, 'Docker'],
  [/(?:كروم|كروميوم)/gu, 'Chromium'],
  [/(?:فايرفوكس)/gu, 'Firefox'],
];

/**
 * Normalize Arabic-transcribed developer and app terms while leaving the original untouched.
 * @param {string} text
 * @param {Array<[RegExp|string, string]>} [extraLexicon]
 */
export function normalizeTechTerms(text, extraLexicon = []) {
  let out = String(text ?? '').trim();
  if (!out) return '';
  for (const [pattern, replacement] of DEFAULT_LEXICON) {
    out = out.replace(pattern, replacement);
  }
  for (const entry of extraLexicon || []) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [pat, rep] = entry;
    if (pat instanceof RegExp) out = out.replace(pat, rep);
    else if (typeof pat === 'string' && pat) out = out.split(pat).join(String(rep));
  }
  return out.replace(/\s+/g, ' ').trim();
}

// Strip trailing punctuation for exact fast-path command matching.
const cleanCmd = (s) => toAsciiDigits(String(s ?? '').trim()).replace(/[.!,،؛؟?]+$/g, '').replace(/\s+/g, ' ').trim();

const DICTATION_EXIT_RE = /^(?:إيقاف الإملاء|ايقاف الاملاء|أوقف الإملاء|اوقف الاملاء|إنهاء الإملاء|انهاء الاملاء|وضع الأوامر|وضع الاوامر|stop dictation|exit dictation|end dictation|command mode)$/iu;

/** True when a dictation utterance is an explicit command to exit dictation mode. */
export function isDictationExit(text) {
  return DICTATION_EXIT_RE.test(cleanCmd(text));
}

/**
 * Pure deterministic parser for low-latency voice commands (Arabic + English).
 * Returns null if the utterance is complex and should be handled by the Agent Core LLM.
 */
export function parseFastCommand(text) {
  const s = cleanCmd(text);
  if (!s) return null;

  // --- Mode transitions ---
  if (/^(?:وضع الإملاء|وضع الاملاء|ابدأ الإملاء|ابدا الاملاء|تفعيل الإملاء|dictation mode|start dictation|enable dictation)$/iu.test(s)) {
    return { type: 'mode', mode: VOICE_MODE.DICTATION, label: 'dictation' };
  }
  if (DICTATION_EXIT_RE.test(s)) {
    return { type: 'mode', mode: VOICE_MODE.COMMAND, label: 'command' };
  }
  if (/^(?:وضع السكون|توقف عن الاستماع|إيقاف الاستماع|ايقاف الاستماع|أوقف الاستماع|اوقف الاستماع|نام|sleep mode|go to sleep|stop listening)$/iu.test(s)) {
    return { type: 'mode', mode: VOICE_MODE.SLEEP, label: 'sleep' };
  }

  // --- Immediate cancel / stop ---
  if (/^(?:إلغاء|الغاء|توقف|أوقف|اوقف|كنسل|cancel|stop|abort)$/iu.test(s)) {
    return { type: 'cancel', label: 'cancel' };
  }

  // --- Overlay Click-Hints & 3x3 Grid ---
  if (/^(?:أظهر الأرقام|اظهر الارقام|أظهر التلميحات|اظهر التلميحات|ارقام الشاشة|أرقام الشاشة|show hints|click hints|show numbers)$/iu.test(s)) {
    return { type: 'overlay', action: 'show_hints', label: 'show_hints' };
  }
  if (/^(?:أخف الأرقام|أخفِ الأرقام|اخف الارقام|اخفي الارقام|أخف التلميحات|اخف التلميحات|hide hints|hide numbers)$/iu.test(s)) {
    return { type: 'overlay', action: 'hide_hints', label: 'hide_hints' };
  }
  if (/^(?:أظهر الشبكة|اظهر الشبكة|شبكة الشاشة|show grid|grid mode)$/iu.test(s)) {
    return { type: 'overlay', action: 'show_grid', label: 'show_grid' };
  }
  if (/^(?:أخف الشبكة|أخفِ الشبكة|اخف الشبكة|اخفي الشبكة|hide grid)$/iu.test(s)) {
    return { type: 'overlay', action: 'hide_grid', label: 'hide_grid' };
  }
  const hintMatch = /^(?:(?:اضغط|انقر|اختر)\s+(?:رقم\s+)?|رقم\s+|(?:click|select|hint|number)\s+)(\d{1,3})$/iu.exec(s);
  if (hintMatch) {
    const index = Number(hintMatch[1]);
    if (index >= 1 && index <= 200) {
      return { type: 'overlay', action: 'select_hint', index, label: `hint_${index}` };
    }
  }

  // --- Deterministic key presses (routed through Agent Core wrapped tools) ---
  if (/^(?:إدخال|ادخال|انتر|إنتر|اضغط انتر|اضغط إدخال|enter|press enter|return)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Return' }, label: 'key_enter' };
  }
  if (/^(?:هروب|اسكيب|إسكيب|اضغط هروب|escape|esc|press escape)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Escape' }, label: 'key_escape' };
  }
  if (/^(?:تاب|اضغط تاب|tab|press tab)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Tab' }, label: 'key_tab' };
  }
  if (/^(?:مسح حرف|باك سبيس|backspace)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'BackSpace' }, label: 'key_backspace' };
  }
  if (/^(?:تراجع|اعمل تراجع|undo)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Control+z' }, label: 'undo', undoable: false };
  }
  if (/^(?:نسخ|انسخ|copy)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Control+c' }, label: 'copy' };
  }
  if (/^(?:لصق|الصق|paste)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Control+v' }, label: 'paste', undoable: true };
  }
  if (/^(?:بدل النافذة|بدّل النافذة|النافذة التالية|غير النافذة|switch window|next window|alt tab)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_key', fallbackTool: 'linux_press_key', args: { key: 'Alt+Tab' }, label: 'switch_window' };
  }

  // --- Deterministic scrolling ---
  if (/^(?:مرر للأسفل|مرّر للأسفل|مرر للاسفل|انزل|انزل تحت|انزل للأسفل|scroll down|page down)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_scroll', args: { x: 0, y: 0, dx: 0, dy: 5 }, label: 'scroll_down' };
  }
  if (/^(?:مرر للأعلى|مرّر للأعلى|مرر للاعلى|اصعد|اطلع فوق|اصعد للأعلى|scroll up|page up)$/iu.test(s)) {
    return { type: 'tool', tool: 'desktop_scroll', args: { x: 0, y: 0, dx: 0, dy: -5 }, label: 'scroll_up' };
  }

  return null;
}

/**
 * Compute the 1..9 sub-rectangle of a 3x3 grid (row-major: 1=top-left .. 9=bottom-right).
 * Returns null if index is out of range or bounds are invalid.
 */
export function computeGridCell(bounds, index) {
  const n = Number(index);
  if (!bounds || !Number.isInteger(n) || n < 1 || n > 9) return null;
  const x = Number(bounds.x ?? 0), y = Number(bounds.y ?? 0);
  const w = Number(bounds.w ?? bounds.width ?? 0), h = Number(bounds.h ?? bounds.height ?? 0);
  if (!(w > 0 && h > 0)) return null;
  const col = (n - 1) % 3;
  const row = Math.floor((n - 1) / 3);
  const cw = w / 3;
  const ch = h / 3;
  const cx = x + col * cw;
  const cy = y + row * ch;
  return {
    x: Math.round(cx),
    y: Math.round(cy),
    w: Math.round(cw),
    h: Math.round(ch),
    centerX: Math.round(cx + cw / 2),
    centerY: Math.round(cy + ch / 2),
  };
}

/**
 * Create the JARVIS voice control coordinator.
 *
 * @param {object} [opts]
 * @param {'command'|'dictation'|'sleep'} [opts.initialMode='command']
 * @param {(name: string, args: object) => Promise<any>} [opts.executeTool]  Must invoke Agent Core wrapped tools.
 * @param {(name: string) => boolean} [opts.hasTool]
 * @param {(mode: string, prev: string, reason: string) => void} [opts.onModeChange]
 * @param {(cmd: object) => Promise<any>|any} [opts.onOverlay]
 * @param {(reason: string) => Promise<any>|any} [opts.onCancel]
 * @param {Array<[RegExp|string, string]>} [opts.customLexicon]
 * @param {() => number} [opts.now]
 */
export function createVoiceControl({
  initialMode = VOICE_MODE.COMMAND,
  executeTool = null,
  hasTool = null,
  onModeChange = null,
  onOverlay = null,
  onCancel = null,
  customLexicon = [],
  now = () => Date.now(),
} = {}) {
  let mode = VALID_MODES.has(initialMode) ? initialMode : VOICE_MODE.COMMAND;

  function setMode(next, reason = 'manual') {
    const m = String(next ?? '').toLowerCase().trim();
    if (!VALID_MODES.has(m)) return false;
    if (m === mode) return true;
    const prev = mode;
    mode = m;
    try { onModeChange?.(mode, prev, reason); } catch {}
    return true;
  }

  function pickTool(primary, fallback) {
    if (typeof hasTool === 'function') {
      if (primary && hasTool(primary)) return primary;
      if (fallback && hasTool(fallback)) return fallback;
    }
    return primary || fallback || null;
  }

  async function runViaAgentCore(primary, fallback, args) {
    if (typeof executeTool !== 'function') {
      return { ok: false, error: 'agent core tool executor unavailable' };
    }
    const name = pickTool(primary, fallback);
    if (!name) return { ok: false, error: 'no desktop tool available' };
    try {
      const result = await executeTool(name, args);
      return { ok: true, tool: name, result };
    } catch (e) {
      return { ok: false, tool: name, error: String(e?.message || e) };
    }
  }

  return {
    getMode: () => mode,
    setMode,
    wake: (reason = 'wake') => (mode === VOICE_MODE.SLEEP ? setMode(VOICE_MODE.COMMAND, reason) : true),

    /**
     * Process a finalized transcript according to current mode and dual-path rules.
     * Returns `{ handled: true, ... }` when completed locally, or `{ handled: false, normalized, raw, intent }`
     * when it should continue to the Agent Core LLM pipeline.
     */
    async handleSpoken(rawText, { area = null } = {}) {
      const t0 = now();
      const raw = String(rawText ?? '').trim();
      if (isHallucination(raw)) {
        return { handled: true, outcome: 'dropped_hallucination', mode, raw, normalized: '', elapsedMs: now() - t0 };
      }

      // SLEEP mode: ignore all spoken input until explicitly woken (e.g. --talk shortcut or UI toggle).
      if (mode === VOICE_MODE.SLEEP) {
        return { handled: true, outcome: 'ignored_sleep', mode, raw, normalized: raw, elapsedMs: now() - t0 };
      }

      // DICTATION mode: never interpret text as commands, except explicit dictation-exit phrases.
      if (mode === VOICE_MODE.DICTATION) {
        if (isDictationExit(raw)) {
          setMode(VOICE_MODE.COMMAND, 'voice_exit_dictation');
          return { handled: true, outcome: 'mode_changed', mode, raw, normalized: raw, elapsedMs: now() - t0 };
        }
        // In dictation mode, type the raw text verbatim through Agent Core's wrapped typing tool.
        const exec = await runViaAgentCore('desktop_type', 'linux_type_text', { text: raw });
        return {
          handled: true,
          outcome: exec.ok ? 'dictated' : 'dictation_blocked',
          mode,
          raw,
          normalized: raw,
          tool: exec.tool,
          result: exec.result,
          error: exec.error,
          undoable: exec.ok,
          elapsedMs: now() - t0,
        };
      }

      // COMMAND mode: normalize technical terms, try deterministic fast path first (still via Agent Core).
      const normalized = normalizeTechTerms(raw, customLexicon);
      // If user circled a screen area while talking, route to the multimodal agent with the area image.
      if (!area?.file) {
        const fast = parseFastCommand(normalized) || parseFastCommand(raw);
        if (fast) {
          if (fast.type === 'mode') {
            setMode(fast.mode, 'voice_command');
            return { handled: true, outcome: 'mode_changed', mode, raw, normalized, command: fast, elapsedMs: now() - t0 };
          }
          if (fast.type === 'cancel') {
            try { await onCancel?.('voice_cancel'); } catch {}
            return { handled: true, outcome: 'cancelled', mode, raw, normalized, command: fast, elapsedMs: now() - t0 };
          }
          if (fast.type === 'overlay') {
            let result = null;
            try { result = await onOverlay?.(fast); } catch {}
            return { handled: true, outcome: 'overlay_command', mode, raw, normalized, command: fast, result, elapsedMs: now() - t0 };
          }
          if (fast.type === 'tool') {
            const exec = await runViaAgentCore(fast.tool, fast.fallbackTool, fast.args);
            return {
              handled: true,
              outcome: exec.ok ? 'fast_executed' : 'fast_blocked',
              mode,
              raw,
              normalized,
              command: fast,
              tool: exec.tool,
              result: exec.result,
              error: exec.error,
              undoable: !!fast.undoable && exec.ok,
              elapsedMs: now() - t0,
            };
          }
        }
      }

      // Complex command -> pass normalized text + intent classification to Agent Core LLM path.
      const intent = classifyIntent(normalized);
      return {
        handled: false,
        outcome: 'route_to_agent',
        mode,
        raw,
        normalized,
        intent,
        elapsedMs: now() - t0,
      };
    },
  };
}

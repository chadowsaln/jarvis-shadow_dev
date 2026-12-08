// Intent recognition for the agent core (Batch 1: heuristics + pluggable hook).
// Classifies user input into kinds/categories and attaches risk hints for routing.
// This module never grants execution permission; routing/executor enforce policy.

const QUESTION_START = /^(what|who|when|where|why|how|is|are|was|were|do|does|did|can|could|would|should|will|may|might|am|have|has|had)\b/i;
const AR_QUESTION_START = /^(ما|ماذا|من|متى|أين|اين|لماذا|كيف|هل|كم|أي|اي|وش|ايش|إيش|شو|ليش|وين)(?=\s|$)/u;
const COMMAND_HINT = /^(run|open|show|find|search|list|read|write|create|make|build|delete|remove|move|copy|install|start|stop|send|reply|edit|fix|change|update|add|set|check|test|summarize|explain|translate|click|scroll|press|type|switch|close)\b/i;
const AR_COMMAND_HINT = /^(شغل|شغّل|افتح|أفتح|اعرض|أظهر|اظهر|اخف|أخفِ|ابحث|اقرأ|اقرا|اكتب|أنشئ|انشئ|اصنع|ابنِ|احذف|امسح|أزل|ازل|انقل|انسخ|ثبت|ثبّت|ابدأ|ابدا|أوقف|اوقف|توقف|أرسل|ارسل|رد|عدل|عدّل|أصلح|اصلح|غير|غيّر|حدث|حدّث|أضف|اضف|اضبط|افحص|اختبر|لخص|لخّص|اشرح|ترجم|اضغط|انقر|اختر|مرر|مرّر|انزل|اصعد|بدل|بدّل|أغلق|اغلق|تراجع|نفذ|نفّذ)(?=\s|$)/u;
const TASK_HINT = /\b(and then|after that|step by step|plan|multiple|batch|refactor|migrate|implement|debug|investigate|deploy|set up|configure)\b/i;
const AR_TASK_HINT = /(ثم|وبعد ذلك|بعد ذلك|بعدها|خطوة بخطوة|خطة|عدة|أعد هيكلة|انشر|جهز|جهّز|اضبط إعدادات)/u;
const SYSTEM_RISK = /\b(rm\b|delete|remove|install|sudo|chmod|chown|kill|format|deploy|push|publish|overwrite|shutdown|reboot)\b/i;
const AR_SYSTEM_RISK = /(احذف|امسح|حذف|إزالة|ازالة|ثبت|ثبّت|تثبيت|فرمت|فرمتة|انشر|نشر|أغلق الجهاز|ايقاف التشغيل|إيقاف التشغيل|أعد التشغيل|استبدل|ادفع|اشتر|شراء|حول الأموال|تسجيل الخروج)/u;
const WRITE_RISK = /\b(write|edit|change|update|rename|move|create|save)\b/i;
const AR_WRITE_RISK = /(اكتب|عدل|عدّل|غير|غيّر|حدث|حدّث|انقل|أنشئ|انشئ|احفظ|سمّ|أعد تسمية)/u;

/** @typedef {'question'|'command'|'task'|'chat'} IntentKind */
/** @typedef {'low'|'medium'|'high'} RiskHint */

/**
 * Classify a user message. Pure and deterministic by default.
 * @param {string} text
 * @param {{ context?: object, llmClassify?: (text: string, base: object) => Promise<object|null> }} [opts]
 */
export function classifyIntent(text, opts = {}) {
  const raw = String(text ?? '').trim();
  const lower = raw.toLowerCase();
  const signals = [];

  const hasQuestionMark = /[?؟]\s*$/.test(raw);
  const isQuestionStart = QUESTION_START.test(raw) || AR_QUESTION_START.test(raw);
  const isCommandHint = COMMAND_HINT.test(raw) || AR_COMMAND_HINT.test(raw);
  const isTaskHint = TASK_HINT.test(lower) || AR_TASK_HINT.test(raw);
  const isSystemRisk = SYSTEM_RISK.test(lower) || AR_SYSTEM_RISK.test(raw);
  const isWriteRisk = WRITE_RISK.test(lower) || AR_WRITE_RISK.test(raw);

  if (hasQuestionMark) signals.push('question_mark');
  if (isQuestionStart) signals.push('question_start');
  if (isCommandHint) signals.push('command_verb');
  if (isTaskHint) signals.push('task_language');
  if (isSystemRisk) signals.push('system_risk_term');
  if (isWriteRisk) signals.push('write_risk_term');

  let kind = 'chat';
  if (hasQuestionMark || isQuestionStart) kind = 'question';
  if (isCommandHint) kind = 'command';
  if (isTaskHint || (isCommandHint && (/\band\b|,/.test(lower) || /(?:،|\sو(?=\S))/.test(raw)))) {
    kind = kind === 'question' ? 'question' : 'task';
  }

  /** @type {RiskHint} */
  let risk = 'low';
  if (isWriteRisk) risk = 'medium';
  if (isSystemRisk) risk = 'high';

  let category = 'general';
  if (/\b(file|folder|directory|path|read|write|edit)\b/.test(lower) || /(ملف|مجلد|مسار|اقرأ|اكتب|احفظ)/u.test(raw)) category = 'files';
  else if (/\b(run|command|terminal|shell|script|build|test)\b/.test(lower) || /(طرفية|ترمينال|تيرمينال|أمر|امر|شغل|شغّل|نفذ|نفّذ|اختبر)/u.test(raw)) category = 'execution';
  else if (/\b(open|app|window|click|type|screen|scroll|press)\b/.test(lower) || /(افتح|تطبيق|برنامج|نافذة|اضغط|انقر|شاشة|مرر|مرّر|انزل|اصعد|إملاء|املاء)/u.test(raw)) category = 'interaction';
  else if (/\b(web|url|search|browse|http)\b/.test(lower) || /(متصفح|موقع|رابط|ابحث|ويب)/u.test(raw)) category = 'web';
  else if (/\b(remember|memory|note|commitment)\b/.test(lower) || /(تذكر|ذاكرة|ملاحظة|التزام)/u.test(raw)) category = 'memory';

  const confidence = signals.length === 0 ? 0.35 : Math.min(0.95, 0.45 + signals.length * 0.12);
  return { kind, category, confidence: Number(confidence.toFixed(2)), risk, signals, text: raw };
}

/**
 * Create an intent classifier with an optional async LLM refinement hook.
 * Hook may return a partial override object; failures fall back to heuristics.
 */
export function createIntentClassifier({ llmClassify = null } = {}) {
  return {
    async classify(text, ctx = {}) {
      const base = classifyIntent(text, ctx);
      if (typeof llmClassify !== 'function') return base;
      try {
        const extra = await llmClassify(text, base);
        if (!extra || typeof extra !== 'object') return base;
        // Only allow known, non-authorizing fields from hook.
        const out = { ...base };
        if (['question', 'command', 'task', 'chat'].includes(extra.kind)) out.kind = extra.kind;
        if (typeof extra.category === 'string' && extra.category) out.category = extra.category.slice(0, 64);
        if (['low', 'medium', 'high'].includes(extra.risk)) out.risk = extra.risk;
        if (Number.isFinite(extra.confidence)) out.confidence = Math.max(0, Math.min(1, extra.confidence));
        if (Array.isArray(extra.signals)) out.signals = [...base.signals, ...extra.signals.filter((s) => typeof s === 'string')];
        return out;
      } catch {
        return base;
      }
    },
  };
}

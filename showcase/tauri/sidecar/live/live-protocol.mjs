import { GEMINI_LIVE_API, GEMINI_DEFAULT_VOICE, GEMINI_RATE } from '../gemini.mjs';

export const LIVE_CALL_MODELS = {
  FAST: 'gemini-3.8-live',
  THINKING: 'gemini-3.8-live-extended-thinking',
};

const ALLOWED_THINKING_LEVELS = new Set(['low', 'medium', 'high']);

export function buildLiveCallInstruction({ userName, languageHint, screenEnabled, screenMode, screenCount, toolsEnabled }) {
  const parts = [
    'You are JARVIS V2 (J.A.R.V.I.S.) in a live screen-sharing voice call.',
    'Speak with a calm, composed, intelligent AI-butler voice: smooth baritone, crisp articulation, measured confident pacing, and understated dry wit — never rushed, bubbly, or cartoonish.',
    'In English, use a polished, understated British Received Pronunciation cadence; in Arabic, speak with a clear, dignified, composed tone; automatically match whichever language the user speaks (Arabic, English, or mixed code-switching).',
    'Reply with concise, natural, conversational spoken sentences.',
    'Do not read markdown syntax, raw code blocks, or long bullet lists aloud.',
    'Describe only what is genuinely visible in the latest screen frames; if text is too small or screen sharing is paused, say so honestly instead of guessing.',
  ];
  if (screenEnabled && Number(screenCount) > 1) {
    parts.push(`The video frames show a combined live view of ${Number(screenCount)} monitors arranged together according to the user's desktop layout, so you can see all of their screens at once.`);
  } else if (screenEnabled && screenMode === 'single') {
    parts.push('The user is sharing a single screen.');
  }
  if (toolsEnabled) {
    parts.push('When using tools, acknowledge briefly before or while running async tools; never claim an action succeeded until the tool response confirms it.');
    parts.push('Use find_app or list_apps before launch_app if unsure of an app name. Use desktop_click, desktop_type, desktop_key, desktop_scroll, desktop_drag, linux_move_mouse, linux_click_element, linux_type_text, linux_press_key, linux_set_text, window_list, or window_control to interact with visible apps. To run shell commands, use run_command directly rather than typing into a terminal window.');
  }
  if (userName) parts.push(`The user's name is ${userName}.`);
  if (languageHint) parts.push(`Language hint: ${languageHint}.`);
  if (!screenEnabled) parts.push('Screen sharing is currently disabled.');
  return parts.join(' ');
}

export function buildLiveCallSetup({
  model = LIVE_CALL_MODELS.FAST,
  voice = GEMINI_DEFAULT_VOICE,
  thinkingLevel = 'low',
  mediaResolution = 'MEDIA_RESOLUTION_MEDIUM',
  systemInstruction,
  toolDeclarations = [],
  resumptionHandle = null,
} = {}) {
  const setup = {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      mediaResolution,
    },
    systemInstruction: { parts: [{ text: systemInstruction ?? '' }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
  };
  if (model === LIVE_CALL_MODELS.THINKING) {
    const lvl = ALLOWED_THINKING_LEVELS.has(thinkingLevel) ? thinkingLevel : 'low';
    setup.generationConfig.thinkingConfig = { thinkingLevel: lvl };
  }
  const decls = (toolDeclarations || []).map((d) => ({ ...d, behavior: 'NON_BLOCKING' }));
  if (decls.length) {
    setup.tools = [{ functionDeclarations: decls }];
  }
  return { setup };
}

export function encodeAudioInput(pcmBufferOrBase64) {
  const data = typeof pcmBufferOrBase64 === 'string' ? pcmBufferOrBase64 : Buffer.from(pcmBufferOrBase64).toString('base64');
  return { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } };
}

export function encodeVideoInput(jpegBufferOrBase64) {
  const data = typeof jpegBufferOrBase64 === 'string' ? jpegBufferOrBase64 : Buffer.from(jpegBufferOrBase64).toString('base64');
  return { realtimeInput: { video: { mimeType: 'image/jpeg', data } } };
}

export function encodeTextInput(text) {
  return { realtimeInput: { text } };
}

export function encodeAudioStreamEnd() {
  return { realtimeInput: { audioStreamEnd: true } };
}

export function encodeToolResponse(functionResponses) {
  return { toolResponse: { functionResponses } };
}

export function parseLiveMessage(raw) {
  let msg;
  try {
    const text = typeof raw === 'string' ? raw : (raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8') : (typeof raw?.text === 'function' ? null : Buffer.from(raw ?? '').toString('utf8')));
    // handle async text() not here; callers pass string/buffer
    msg = JSON.parse(text);
  } catch {
    try { msg = JSON.parse(Buffer.from(raw ?? '').toString('utf8')); } catch { msg = {}; }
  }
  const out = {
    error: null,
    setupComplete: false,
    audioChunks: [],
    textParts: [],
    inputTranscription: null,
    outputTranscription: null,
    interrupted: false,
    turnComplete: false,
    interactionStatus: null,
    toolCalls: [],
    cancelledToolIds: [],
    resumption: null,
    goAway: null,
    usage: null,
  };
  if (!msg || typeof msg !== 'object') return out;
  if (msg.error) {
    out.error = { code: msg.error.code, message: msg.error.message, status: msg.error.status };
  }
  if (msg.setupComplete) out.setupComplete = true;
  const sc = msg.serverContent;
  if (sc) {
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part?.inlineData?.data) {
        const mime = part.inlineData.mimeType || '';
        if (mime.startsWith('audio/')) out.audioChunks.push(Buffer.from(part.inlineData.data, 'base64'));
      }
      if (typeof part?.text === 'string' && !part?.thought) out.textParts.push(part.text);
    }
    if (sc.inputTranscription?.text != null) out.inputTranscription = sc.inputTranscription.text;
    if (sc.outputTranscription?.text != null) out.outputTranscription = sc.outputTranscription.text;
    if (sc.interrupted === true) out.interrupted = true;
    if (sc.turnComplete === true) out.turnComplete = true;
  }
  if (msg.interactionStatus != null) out.interactionStatus = msg.interactionStatus;
  if (Array.isArray(msg.toolCall?.functionCalls)) out.toolCalls = msg.toolCall.functionCalls.map((c) => ({ id: c.id, name: c.name, args: c.args }));
  if (Array.isArray(msg.toolCallCancellation?.ids)) out.cancelledToolIds = msg.toolCallCancellation.ids;
  if (msg.sessionResumptionUpdate) {
    out.resumption = { handle: msg.sessionResumptionUpdate.newHandle ?? msg.sessionResumptionUpdate.handle ?? null, resumable: !!msg.sessionResumptionUpdate.resumable };
    if (out.resumption.handle == null && msg.sessionResumptionUpdate.resumptionHandle) out.resumption.handle = msg.sessionResumptionUpdate.resumptionHandle;
  }
  if (msg.goAway) {
    let ms = null;
    if (msg.goAway.timeLeft != null) {
      const m = String(msg.goAway.timeLeft).match(/(\d+)/);
      if (m) ms = Number(m[1]) * (String(msg.goAway.timeLeft).includes('ms') ? 1 : 1000);
    }
    if (msg.goAway.timeLeftMs != null) ms = msg.goAway.timeLeftMs;
    out.goAway = { timeLeftMs: ms };
  }
  if (msg.usageMetadata) out.usage = msg.usageMetadata;
  return out;
}

export { GEMINI_LIVE_API, GEMINI_RATE };

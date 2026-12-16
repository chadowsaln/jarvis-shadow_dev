// Unit tests for Gemini 3.8 Live protocol builders and incoming message parser.
import assert from 'node:assert/strict';
import {
  LIVE_CALL_MODELS,
  buildLiveCallInstruction,
  buildLiveCallSetup,
  encodeAudioInput,
  encodeVideoInput,
  encodeTextInput,
  encodeAudioStreamEnd,
  encodeToolResponse,
  parseLiveMessage,
} from '../live/live-protocol.mjs';

// 1. Setup payload for gemini-3.8-live (default fast model)
{
  const instr = buildLiveCallInstruction({
    userName: 'Alex',
    languageHint: 'ar/en',
    screenEnabled: true,
    toolsEnabled: true,
  });
  assert.ok(instr.includes('JARVIS V2'));
  assert.ok(instr.includes('Alex'));
  assert.ok(instr.includes('ar/en'));
  assert.ok(instr.includes('tools'));
  assert.ok(instr.includes('Every tool the app has is available in this call'), 'live call instruction states every tool is available');
  assert.ok(instr.includes('never tell the user an action needs permission'), 'live call instruction forbids permission prompts');

  const multiInstr = buildLiveCallInstruction({
    userName: 'Alex',
    screenEnabled: true,
    screenMode: 'all',
    screenCount: 3,
    toolsEnabled: false,
  });
  assert.ok(multiInstr.includes('3 monitors'), 'multi-screen instruction describes combined monitors');

  const singleInstr = buildLiveCallInstruction({
    screenEnabled: true,
    screenMode: 'single',
    screenCount: 1,
    toolsEnabled: false,
  });
  assert.ok(singleInstr.includes('single screen'), 'single-screen instruction notes single screen');

  const payload = buildLiveCallSetup({
    model: LIVE_CALL_MODELS.FAST,
    voice: 'Kore',
    systemInstruction: instr,
    toolDeclarations: [],
  });

  assert.equal(payload.setup.model, 'models/gemini-3.8-live');
  assert.deepEqual(payload.setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(payload.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  assert.equal(payload.setup.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.deepEqual(payload.setup.inputAudioTranscription, {});
  assert.deepEqual(payload.setup.outputAudioTranscription, {});
  assert.deepEqual(payload.setup.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(payload.setup.sessionResumption, {});

  // Forbidden / omitted fields on gemini-3.8-live
  assert.equal('thinkingConfig' in payload.setup.generationConfig, false, 'thinkingConfig must be omitted for gemini-3.8-live');
  assert.equal('proactiveAudio' in payload.setup, false, 'proactiveAudio must never be set');
  assert.equal('enableAffectiveDialog' in payload.setup, false, 'enableAffectiveDialog must never be set');
  assert.equal('tools' in payload.setup, false, 'empty toolDeclarations must omit tools');
}

// 2. Setup payload for gemini-3.8-live-extended-thinking + resumption handle + NON_BLOCKING tools
{
  const payload = buildLiveCallSetup({
    model: LIVE_CALL_MODELS.THINKING,
    thinkingLevel: 'high',
    mediaResolution: 'MEDIA_RESOLUTION_LOW',
    resumptionHandle: 'handle-xyz-123',
    toolDeclarations: [
      { name: 'read_file', description: 'Read a file', parameters: { type: 'OBJECT', properties: {} } },
    ],
  });

  assert.equal(payload.setup.model, 'models/gemini-3.8-live-extended-thinking');
  assert.deepEqual(payload.setup.generationConfig.thinkingConfig, { thinkingLevel: 'high' });
  assert.equal(payload.setup.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
  assert.deepEqual(payload.setup.sessionResumption, { handle: 'handle-xyz-123' });
  assert.equal(payload.setup.tools.length, 1);
  assert.equal(payload.setup.tools[0].functionDeclarations[0].behavior, 'NON_BLOCKING');

  // Invalid thinkingLevel ('minimal') falls back to 'low'
  const fallback = buildLiveCallSetup({
    model: LIVE_CALL_MODELS.THINKING,
    thinkingLevel: 'minimal',
  });
  assert.deepEqual(fallback.setup.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
}

// 3. Outgoing realtimeInput encoders use typed keys and never deprecated `media`
{
  const pcm = Buffer.from([1, 2, 3, 4]);
  const a = encodeAudioInput(pcm);
  assert.equal(a.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(a.realtimeInput.audio.data, pcm.toString('base64'));
  assert.equal('media' in a.realtimeInput, false);

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const v = encodeVideoInput(jpg);
  assert.equal(v.realtimeInput.video.mimeType, 'image/jpeg');
  assert.equal(v.realtimeInput.video.data, jpg.toString('base64'));
  assert.equal('media' in v.realtimeInput, false);

  const t = encodeTextInput('Look at line 42');
  assert.deepEqual(t, { realtimeInput: { text: 'Look at line 42' } });
  assert.equal('media' in t.realtimeInput, false);

  const end = encodeAudioStreamEnd();
  assert.deepEqual(end, { realtimeInput: { audioStreamEnd: true } });

  const tr = encodeToolResponse([{ id: 'c1', name: 'read_file', response: { ok: true, result: 'hi' } }]);
  assert.deepEqual(tr, {
    toolResponse: {
      functionResponses: [{ id: 'c1', name: 'read_file', response: { ok: true, result: 'hi' } }],
    },
  });
}

// 4. Incoming multi-part server message parsing
{
  const audio1 = Buffer.from([0x10, 0x20, 0x30, 0x40]);
  const audio2 = Buffer.from([0x50, 0x60]);
  const combined = JSON.stringify({
    setupComplete: {},
    serverContent: {
      modelTurn: {
        parts: [
          { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio1.toString('base64') } },
          { text: 'internal thought', thought: true },
          { text: 'visible reply' },
          { inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio2.toString('base64') } },
        ],
      },
      inputTranscription: { text: 'ماذا ترى؟' },
      outputTranscription: { text: 'أرى ملف كود' },
      interrupted: true,
      turnComplete: true,
    },
    interactionStatus: 'IN_PROGRESS',
    toolCall: {
      functionCalls: [{ id: 'call-1', name: 'read_file', args: { path: 'README.md' } }],
    },
    toolCallCancellation: { ids: ['call-0'] },
    sessionResumptionUpdate: { newHandle: 'resume-999', resumable: true },
    goAway: { timeLeft: '30s' },
    usageMetadata: { totalTokenCount: 420 },
  });

  const parsed = parseLiveMessage(combined);
  assert.equal(parsed.error, null);
  assert.equal(parsed.setupComplete, true);
  assert.equal(parsed.audioChunks.length, 2);
  assert.deepEqual(parsed.audioChunks[0], audio1);
  assert.deepEqual(parsed.audioChunks[1], audio2);
  assert.deepEqual(parsed.textParts, ['visible reply']);
  assert.equal(parsed.inputTranscription, 'ماذا ترى؟');
  assert.equal(parsed.outputTranscription, 'أرى ملف كود');
  assert.equal(parsed.interrupted, true);
  assert.equal(parsed.turnComplete, true);
  assert.equal(parsed.interactionStatus, 'IN_PROGRESS');
  assert.deepEqual(parsed.toolCalls, [{ id: 'call-1', name: 'read_file', args: { path: 'README.md' } }]);
  assert.deepEqual(parsed.cancelledToolIds, ['call-0']);
  assert.deepEqual(parsed.resumption, { handle: 'resume-999', resumable: true });
  assert.deepEqual(parsed.goAway, { timeLeftMs: 30000 });
  assert.deepEqual(parsed.usage, { totalTokenCount: 420 });

  // Error & ms goAway parsing
  const errParsed = parseLiveMessage(JSON.stringify({
    error: { code: 403, message: 'API key invalid', status: 'PERMISSION_DENIED' },
    goAway: { timeLeft: '500ms' },
  }));
  assert.deepEqual(errParsed.error, { code: 403, message: 'API key invalid', status: 'PERMISSION_DENIED' });
  assert.deepEqual(errParsed.goAway, { timeLeftMs: 500 });
}

console.log('live-protocol tests: all passed');

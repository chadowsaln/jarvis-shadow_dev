// Skill Recording Engine (V2.4): Captures sidecar tool calls into declarative skill drafts.
import { validateSkillManifest } from './manifest.mjs';

const MAX_STEPS = 50;

export class SkillRecordingEngine {
  constructor(opts = {}) {
    this.registry = opts.registry;
    this.maxSteps = opts.maxSteps || MAX_STEPS;
    this.recording = false;
    this.recordedCalls = [];
    this.currentDraft = null;
  }

  startRecording(name, description = '', triggers = []) {
    if (this.recording) {
      throw new Error('Recording already in progress. Call stopRecording() first.');
    }
    this.recording = true;
    this.recordedCalls = [];
    this.currentDraft = {
      name,
      description,
      triggers,
      steps: [],
    };
  }

  recordCall(tool, args, result) {
    if (!this.recording) return;
    if (this.recordedCalls.length >= this.maxSteps) {
      return;
    }
    const step = {
      id: `step-${this.recordedCalls.length + 1}`,
      tool,
      args: this.sanitizeArgs(args),
    };
    this.recordedCalls.push({ tool, args, result, step });
    this.currentDraft.steps.push(step);
  }

  sanitizeArgs(args) {
    if (!args || typeof args !== 'object') return args;
    const sanitized = {};
    const sensitiveKeys = /^(password|secret|token|key|auth|credential|api[_-]?key|apikey)$/i;
    for (const [k, v] of Object.entries(args)) {
      if (sensitiveKeys.test(k)) {
        sanitized[k] = '[REDACTED]';
      } else if (typeof v === 'object' && v !== null) {
        sanitized[k] = this.sanitizeArgs(v);
      } else {
        sanitized[k] = v;
      }
    }
    return sanitized;
  }

  stopRecording() {
    if (!this.recording) {
      throw new Error('No recording in progress. Call startRecording() first.');
    }
    this.recording = false;
    const draft = { ...this.currentDraft };
    this.currentDraft = null;
    this.recordedCalls = [];
    return draft;
  }

  getDraft() {
    if (!this.currentDraft) return null;
    return { ...this.currentDraft };
  }

  isRecording() {
    return this.recording;
  }

  getStepCount() {
    return this.recordedCalls.length;
  }

  async saveDraft(draft, id) {
    if (!draft || !draft.steps || !Array.isArray(draft.steps) || draft.steps.length === 0) {
      throw new Error('Cannot save empty skill draft.');
    }
    if (draft.steps.length > this.maxSteps) {
      throw new Error(`Skill draft exceeds maximum step limit (${draft.steps.length} > ${this.maxSteps}).`);
    }
    if (!id || typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) {
      throw new Error('Invalid skill ID. Must be alphanumeric with dashes/underscores.');
    }

    const manifest = {
      id,
      name: draft.name || 'Recorded Skill',
      description: draft.description || '',
      triggers: draft.triggers || [],
      steps: draft.steps,
      registeredAt: Date.now(),
    };

    const validation = validateSkillManifest(manifest);
    if (!validation.ok) {
      throw new Error(`Invalid skill manifest: ${validation.errors.join(', ')}`);
    }

    if (this.registry) {
      const skill = this.registry.register(validation.manifest);
      await this.registry.saveToDisk(skill.id);
      return skill;
    }

    return validation.manifest;
  }

  clear() {
    this.recording = false;
    this.recordedCalls = [];
    this.currentDraft = null;
  }
}

let defaultRecordingEngine = null;
export function getRecordingEngine(opts = {}) {
  if (!defaultRecordingEngine) defaultRecordingEngine = new SkillRecordingEngine(opts);
  return defaultRecordingEngine;
}
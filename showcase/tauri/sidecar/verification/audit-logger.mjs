// Audit Logger (V2.3): Structured JSONL audit logging for tool executions.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { envValue } from '../env-compat.mjs';
import { redactArgs, redactLiveEvent } from '../safety.mjs';

export class AuditLogger {
  constructor(opts = {}) {
    const envDir = envValue('DATA_DIR');
    this.logDir = opts.logDir || (envDir ? path.join(envDir, 'audit') : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'audit'));
    this.sessionId = opts.sessionId || `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.logFile = path.join(this.logDir, `${this.sessionId}.jsonl`);
    this.buffer = [];
    this.flushInterval = opts.flushInterval || 5000;
    this.timer = null;
  }

  async initialize() {
    await fs.mkdir(this.logDir, { recursive: true, mode: 0o700 });
    // A failed write must never become an unhandled rejection (which exits Node and takes the
    // sidecar with it): flush catches its own errors and re-buffers the entries.
    this.timer = setInterval(() => { this.flush().catch(() => {}); }, this.flushInterval);
    if (this.timer.unref) this.timer.unref();
  }

  log(entry) {
    const redactedEntry = redactLiveEvent(entry || {});
    if (redactedEntry && redactedEntry.args) redactedEntry.args = redactArgs(redactedEntry.tool || '', redactedEntry.args);
    const auditEntry = {
      timestamp: Date.now(),
      sessionId: this.sessionId,
      ...redactedEntry,
    };
    this.buffer.push(auditEntry);
    // Flush immediately for critical phases
    if (['approval', 'execute', 'verify', 'recover'].includes(entry.phase)) {
      this.flush().catch(() => {});
    }
  }

  async flush() {
    if (this.buffer.length === 0) return;
    const lines = this.buffer.map(e => JSON.stringify(e)).join('\n') + '\n';
    this.buffer = [];
    try {
      await fs.appendFile(this.logFile, lines, { mode: 0o600 });
    } catch (error) {
      // Re-buffer on failure, one entry per line; never throw from this catch. The old code
      // called JSON.parse on the whole joined block (and then again via .map(JSON.parse)), which
      // always threw and left the write failure as an unhandled rejection.
      const entries = [];
      for (const line of lines.split('\n')) {
        if (!line) continue;
        try { entries.push(JSON.parse(line)); } catch { /* skip an unparseable line */ }
      }
      this.buffer.unshift(...entries);
    }
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  async exportAudit(format = 'json') {
    return AuditLogger.export(this.sessionId, format, this.logDir);
  }

  // Static method to read audit logs
  static async readLog(sessionId, logDir) {
    const file = path.join(logDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'audit'), `${sessionId}.jsonl`);
    try {
      const content = await fs.readFile(file, 'utf8');
      return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  // Export audit log in various formats
  static async export(sessionId, format = 'json', logDir, outputPath) {
    const entries = await AuditLogger.readLog(sessionId, logDir);
    if (format === 'json') {
      const content = JSON.stringify(entries, null, 2);
      if (outputPath) await fs.writeFile(outputPath, content);
      return content;
    }
    if (format === 'jsonl') {
      const content = entries.map(e => JSON.stringify(e)).join('\n');
      if (outputPath) await fs.writeFile(outputPath, content);
      return content;
    }
    if (format === 'csv') {
      const headers = ['timestamp', 'sessionId', 'planId', 'stepId', 'phase', 'action', 'outcome', 'durationMs'];
      const rows = entries.map(e => headers.map(h => e[h] ?? '').join(','));
      const content = [headers.join(','), ...rows].join('\n');
      if (outputPath) await fs.writeFile(outputPath, content);
      return content;
    }
    if (format === 'sarif') {
      // Basic SARIF export for compliance
      const sarif = {
        version: '2.1.0',
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
        runs: [{
          tool: { driver: { name: 'JARVIS V2', version: '0.1.0' } },
          results: entries.filter(e => e.phase === 'verify' || e.phase === 'recover').map(e => ({
            ruleId: e.action || 'verification',
            level: e.outcome === 'failure' ? 'error' : 'warning',
            message: { text: `${e.phase}: ${e.action} - ${e.outcome}` },
            locations: [{ physicalLocation: { artifactLocation: { uri: e.sessionId } } }],
          })),
        }],
      };
      const content = JSON.stringify(sarif, null, 2);
      if (outputPath) await fs.writeFile(outputPath, content);
      return content;
    }
    throw new Error(`Unknown export format: ${format}`);
  }

  // List all audit sessions
  static async listSessions(logDir) {
    const dir = logDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'audit');
    try {
      const files = await fs.readdir(dir);
      return files
        .filter(f => f.endsWith('.jsonl'))
        .map(f => {
          const sessionId = f.slice(0, -'.jsonl'.length);
          const match = sessionId.match(/session_(\d+)_(.+)/);
          return { sessionId, timestamp: match ? parseInt(match[1]) : null };
        })
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    } catch {
      return [];
    }
  }
}

let defaultLogger = null;
export function getAuditLogger(opts = {}) {
  if (!defaultLogger) {
    defaultLogger = new AuditLogger(opts);
  }
  return defaultLogger;
}

export async function initializeAuditLogger(opts = {}) {
  const logger = getAuditLogger(opts);
  await logger.initialize();
  return logger;
}
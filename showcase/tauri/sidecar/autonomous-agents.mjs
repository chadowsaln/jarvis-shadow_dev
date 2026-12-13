// Autonomous Agents (V2.5 / Desired Tech Plan #5): background tasks that work alone, in their own folder, while
// the conversation carries on. The manager is the honest bookkeeping layer: it validates where a task may write,
// decides what tools its permission level allows, enforces a hard time ceiling, and reports exactly once.
//
// Two runtimes, picked by `provider`:
//   • 'camelrun' — a camelRun Managed Agents session (./camelrun.mjs). Needs CAMELRUN_API_KEY (cr_live_…). With no
//     key and no injected client nothing is attempted and no request leaves the machine.
//   • 'local'    — an isolated local runner the host injects (`localRunner`), given an AbortSignal and a `runTool`
//     that refuses any tool outside the task's allowlist.
// 'auto' prefers camelRun when it is configured, else the local runner; with neither it refuses cleanly.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { camelRunClient, camelRunKey, camelRunModel, createCamelRunSession, readCamelRunTurn } from './camelrun.mjs';

export const AGENT_PERMISSION_LEVELS = Object.freeze(['observe', 'assist', 'trusted', 'sensitive']);
const LEVEL_RANK = Object.freeze({ observe: 0, assist: 1, trusted: 2, sensitive: 3 });
// What each level may use. A level carries everything below it; a task may ask for fewer, never for more.
const LEVEL_TOOLS = Object.freeze({
  observe: ['list_files', 'read_file', 'search_files', 'list_windows', 'read_window', 'take_screenshot', 'web_search', 'web_fetch', 'agent_status', 'agent_report'],
  assist: ['draw', 'see_photo', 'workspace_map'],
  trusted: ['write_file', 'memory_save', 'memory_update', 'memory_delete', 'remember_commitment', 'update_commitment', 'forget_fact', 'skill_list', 'skill_run', 'agent_cancel'],
  sensitive: ['run_command', 'run_diagnostic', 'act_in_app', 'open', 'linux_type_text', 'linux_click_element', 'agent_start'],
});

export const DEFAULT_AGENT_TIMEOUT_MS = 120_000;
export const MAX_AGENT_TIMEOUT_MS = 30 * 60_000;
const MIN_AGENT_TIMEOUT_MS = 1;

/** Every tool a task at this level may use (its own level plus the lower ones). */
export function toolsForLevel(permissionLevel = 'observe') {
  const level = normalizeLevel(permissionLevel);
  if (!level) return new Set();
  const out = new Set();
  for (const name of AGENT_PERMISSION_LEVELS) {
    if (LEVEL_RANK[name] > LEVEL_RANK[level]) break;
    for (const tool of LEVEL_TOOLS[name]) out.add(tool);
  }
  return out;
}

/** Whether a task at `permissionLevel` is allowed to call `toolName`. */
export function canUseTool(permissionLevel, toolName) {
  return toolsForLevel(permissionLevel).has(String(toolName ?? ''));
}

function normalizeLevel(level) {
  const value = String(level ?? '').trim().toLowerCase();
  return Object.hasOwn(LEVEL_RANK, value) ? value : null;
}

// Absolute paths a background task must never treat as its folder: system, boot and credential trees.
const SYSTEM_DIRS = [
  '/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys', '/root', '/lib', '/lib64', '/lib32',
  '/opt', '/run', '/var', '/System', '/Library', '/private/etc', '/private/var', '/private/tmp',
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData',
];

function isSystemPath(resolved) {
  const p = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return SYSTEM_DIRS.some((dir) => {
    const d = process.platform === 'win32' ? dir.toLowerCase() : dir;
    return p === d || p.startsWith(d.endsWith(path.sep) ? d : `${d}${path.sep}`);
  });
}

const hasTraversal = (raw) => String(raw).split(/[\\/]+/).some((part) => part === '..');
const expandPath = (p) => path.resolve(String(p).replace(/^~(?=$|[\\/])/, os.homedir()));

function defaultAgentRoot() {
  const data = process.env.JARVIS_AGENTS_DIR || process.env.ROAMIES_DATA_DIR || path.join(os.homedir(), '.gg');
  return path.join(data, 'agents');
}

const messageOf = (error) => String(error?.message ?? error ?? 'unknown_error');

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_AGENT_TIMEOUT_MS;
  return Math.max(MIN_AGENT_TIMEOUT_MS, Math.min(MAX_AGENT_TIMEOUT_MS, Math.floor(n)));
}

/** The brief a cloud agent gets: it sees none of the conversation, only this and its folder. */
function agentBrief(record) {
  const tools = record.allowedTools.length ? record.allowedTools.join(', ') : 'none';
  const model = camelRunModel();
  return `You are an autonomous background agent for JARVIS V2 (model: ${model}). Work alone, without asking questions.

Your folder (the only place you may create or change files): ${record.workdir}
Permission level: ${record.permissionLevel}. Tools you may use: ${tools}.
Never use a tool outside that list, never leave your folder, and never touch system folders (/etc, /usr, /var, C:\\Windows, …).
A time limit applies; aim to finish with a usable result even if it is partial.

Task:
${record.task}

When you are done, reply with a short summary of what you did (two or three sentences) and list every file you created, one absolute path per line.`;
}

export class AutonomousAgentManager {
  constructor(opts = {}) {
    this.rootDir = path.resolve(opts.rootDir || defaultAgentRoot());
    this.allowedRoots = (Array.isArray(opts.allowedRoots) && opts.allowedRoots.length ? opts.allowedRoots : [this.rootDir, os.homedir()])
      .map((p) => path.resolve(p));
    this.localRunner = typeof opts.localRunner === 'function' ? opts.localRunner : null;
    // A client injected by a test (or a host that brings its own): never written to, never logged.
    this.camelClient = opts.camelClient ?? null;
    this.toolRunner = typeof opts.toolRunner === 'function' ? opts.toolRunner : null;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.tasks = new Map();
  }

  /**
   * Starts a background task. Returns at once with `{ ok: true, id, provider, status: 'running', workdir, timeoutMs }`
   * or a refusal with a stable `error` code. Completion arrives through `onComplete(report)` exactly once.
   */
  async start({ task, workdir = null, timeoutMs = DEFAULT_AGENT_TIMEOUT_MS, provider = 'auto', permissionLevel = 'observe', allowedTools = null, onComplete = null } = {}) {
    const text = String(task ?? '').trim();
    if (!text) return { ok: false, error: 'task_required' };
    const level = normalizeLevel(permissionLevel);
    if (!level) return { ok: false, error: 'invalid_permission_level', permissionLevel };
    const mode = normalizeProvider(provider);
    if (!mode) return { ok: false, error: 'invalid_provider', provider };
    const timeout = clampTimeout(timeoutMs);
    const id = `ag${this.now().toString(36)}${randomBytes(3).toString('hex')}`;

    const dir = await this.resolveWorkdir(workdir, id);
    if (!dir.ok) return dir;

    const key = camelRunKey();
    const selected = mode === 'auto' ? (this.camelClient || key ? 'camelrun' : this.localRunner ? 'local' : null) : mode;
    if (!selected) return { ok: false, error: 'autonomous_agent_unconfigured' };
    if (selected === 'camelrun' && !this.camelClient && !key) return { ok: false, error: 'camelrun_api_key_missing' };
    if (selected === 'local' && !this.localRunner) return { ok: false, error: 'autonomous_agent_unconfigured' };

    const tools = this.resolveTools(level, allowedTools);
    const record = {
      id, task: text, provider: selected, permissionLevel: level, workdir: dir.path,
      timeoutMs: timeout, allowedTools: tools.allowed, droppedTools: tools.dropped,
      status: 'running', summary: null, filesCreated: [], error: null,
      startedAt: this.now(), finishedAt: null, sessionId: null,
      onComplete: typeof onComplete === 'function' ? onComplete : null,
      controller: new AbortController(), finished: false, timer: null,
    };
    this.tasks.set(id, record);
    // No unref: the ceiling must fire even when the process has nothing else pending; it is cleared on finish.
    record.timer = setTimeout(() => this.timeOut(record), timeout);
    this.run(record).catch(() => {});
    return {
      ok: true, id, provider: selected, status: 'running', workdir: dir.path, timeoutMs: timeout, permissionLevel: level,
      allowedTools: record.allowedTools.slice(), droppedTools: record.droppedTools.slice(),
    };
  }

  /** Live state for one task, or every task when `id` is omitted. */
  status(id = null) {
    if (id == null || id === '') {
      return { ok: true, agents: [...this.tasks.values()].map((t) => this.snapshot(t)) };
    }
    const record = this.tasks.get(String(id));
    if (!record) return { ok: false, error: 'unknown_agent', id: String(id) };
    return { ok: true, ...this.snapshot(record) };
  }

  /** Every task, newest first. */
  list() {
    return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt).map((t) => this.snapshot(t));
  }

  /** Aborts the task now and delivers its cancellation report once. A finished task is left as it is. */
  cancel(id) {
    const record = this.tasks.get(String(id ?? ''));
    if (!record) return { ok: false, error: 'unknown_agent', id: String(id ?? '') };
    if (record.finished) return { ok: true, id: record.id, status: record.status, cancelled: false };
    record.cancelled = true;
    try { record.controller.abort(new Error('cancelled')); } catch {}
    this.finish(record, 'cancelled', { error: 'cancelled' });
    return { ok: true, id: record.id, status: 'cancelled', cancelled: true };
  }

  // ---------- internals ----------

  resolveTools(level, allowedTools) {
    const permitted = toolsForLevel(level);
    if (allowedTools == null) return { allowed: [...permitted], dropped: [] };
    const requested = (Array.isArray(allowedTools) ? allowedTools : [allowedTools]).map((t) => String(t ?? '').trim()).filter(Boolean);
    const allowed = [...new Set(requested.filter((t) => permitted.has(t)))];
    const dropped = [...new Set(requested.filter((t) => !permitted.has(t)))];
    return { allowed: allowed.length ? allowed : [...permitted], dropped };
  }

  /** Where the task may write: its own new folder, or a caller-chosen folder inside an allowed root. */
  async resolveWorkdir(workdir, id) {
    if (workdir == null || String(workdir).trim() === '') {
      const own = path.join(this.rootDir, id);
      try {
        await fs.mkdir(own, { recursive: true, mode: 0o700 });
      } catch (error) {
        return { ok: false, error: 'workdir_unavailable', message: messageOf(error) };
      }
      return { ok: true, path: own };
    }
    const raw = String(workdir).trim();
    if (hasTraversal(raw)) return { ok: false, error: 'workdir_traversal', message: 'Workdir may not contain ".." segments.' };
    const resolved = expandPath(raw);
    const inside = (p) => this.allowedRoots.some((root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`));
    if (isSystemPath(resolved)) return { ok: false, error: 'workdir_not_allowed', message: `${resolved} is a system folder.` };
    if (!inside(resolved)) return { ok: false, error: 'workdir_outside_allowed_roots', message: `${resolved} is outside the agent workspace.` };
    // Follow an existing folder's real path too, so a symlink cannot smuggle the task out of the workspace.
    let real = resolved;
    try { real = await fs.realpath(resolved); } catch {}
    if (real !== resolved && (isSystemPath(real) || !inside(real))) {
      return { ok: false, error: 'workdir_outside_allowed_roots', message: `${resolved} links outside the agent workspace.` };
    }
    try { await fs.mkdir(real, { recursive: true, mode: 0o700 }); } catch {}
    return { ok: true, path: real };
  }

  async run(record) {
    try {
      if (record.provider === 'camelrun') await this.runCamelRun(record);
      else await this.runLocal(record);
    } catch (error) {
      if (record.finished) return; // cancelled or timed out: that report already went out
      const text = messageOf(error);
      if (/camelrun_turn_timeout/.test(text)) return this.finish(record, 'timed_out', { error: `timeout after ${record.timeoutMs}ms` });
      this.finish(record, 'failed', { error: text });
    }
  }

  async runCamelRun(record) {
    // camelRunClient() throws camelrun_api_key_missing without a key and never touches the network.
    const client = this.camelClient ?? camelRunClient();
    const created = await createCamelRunSession(client, {
      name: `JARVIS agent ${record.id}`,
      metadata: { agentId: record.id, permissionLevel: record.permissionLevel, workdir: record.workdir },
    });
    const session = created?.session ?? created;
    record.sessionId = session?.id ?? null;
    if (record.finished) return;
    if (!record.sessionId) throw new Error('camelrun_session_missing');

    const events = await client.beta.sessions.events.stream(record.sessionId);
    const abort = () => { try { events?.controller?.abort?.(); } catch {} };
    record.controller.signal.addEventListener('abort', abort, { once: true });
    try {
      await client.beta.sessions.events.send(record.sessionId, {
        events: [{ type: 'user.message', content: [{ type: 'text', text: agentBrief(record) }] }],
      });
      if (record.finished) return;
      const turn = await readCamelRunTurn(events, { timeoutMs: record.timeoutMs });
      if (record.finished) return;
      this.finish(record, 'completed', { summary: String(turn?.reply ?? '').trim() || null });
    } finally {
      record.controller.signal.removeEventListener('abort', abort);
    }
  }

  async runLocal(record) {
    const runTool = async (name, args = {}, extra = {}) => {
      if (!canUseTool(record.permissionLevel, name) || !record.allowedTools.includes(String(name))) {
        throw new Error(`tool_not_permitted:${String(name)}`);
      }
      if (!this.toolRunner) throw new Error('tool_runner_unavailable');
      return this.toolRunner(String(name), args, { ...extra, agentId: record.id, workdir: record.workdir, signal: record.controller.signal });
    };
    const result = await this.localRunner({
      id: record.id,
      task: record.task,
      workdir: record.workdir,
      timeoutMs: record.timeoutMs,
      permissionLevel: record.permissionLevel,
      allowedTools: record.allowedTools.slice(),
      canUseTool: (name) => record.allowedTools.includes(String(name)) && canUseTool(record.permissionLevel, name),
      runTool,
      signal: record.controller.signal,
    });
    if (record.finished) return; // cancelled or timed out while it ran
    if (result?.ok === false) {
      return this.finish(record, 'failed', { error: result.error || 'local_agent_failed', summary: result.summary ?? null });
    }
    this.finish(record, 'completed', {
      summary: result?.summary != null ? String(result.summary) : '',
      filesCreated: Array.isArray(result?.filesCreated) ? result.filesCreated.map(String) : [],
    });
  }

  timeOut(record) {
    if (record.finished) return;
    record.timedOut = true;
    try { record.controller.abort(new Error('timeout')); } catch {}
    this.finish(record, 'timed_out', { error: `timeout after ${record.timeoutMs}ms` });
  }

  /** Settles a task once: stores the outcome and delivers the single structured report. */
  finish(record, status, { summary = null, filesCreated = null, error = null } = {}) {
    if (record.finished) return null;
    record.finished = true;
    if (record.timer) { clearTimeout(record.timer); record.timer = null; }
    record.status = status;
    if (summary != null) record.summary = summary;
    if (filesCreated != null) record.filesCreated = filesCreated;
    record.error = error;
    record.finishedAt = this.now();
    const report = this.report(record);
    if (record.onComplete) {
      try { Promise.resolve(record.onComplete(report)).catch(() => {}); } catch {}
    }
    return report;
  }

  report(record) {
    return {
      id: record.id,
      ok: record.status === 'completed',
      status: record.status,
      summary: record.summary,
      filesCreated: record.filesCreated.slice(),
      error: record.error,
      provider: record.provider,
      workdir: record.workdir,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    };
  }

  snapshot(record) {
    const end = record.finishedAt ?? this.now();
    return {
      id: record.id,
      ok: record.status === 'completed',
      status: record.status,
      task: record.task,
      provider: record.provider,
      permissionLevel: record.permissionLevel,
      workdir: record.workdir,
      allowedTools: record.allowedTools.slice(),
      droppedTools: record.droppedTools.slice(),
      summary: record.summary,
      filesCreated: record.filesCreated.slice(),
      error: record.error,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      elapsedMs: Math.max(0, end - record.startedAt),
      timedOut: Boolean(record.timedOut),
      sessionId: record.sessionId,
    };
  }
}

function normalizeProvider(provider) {
  const value = String(provider ?? 'auto').trim().toLowerCase();
  return ['auto', 'camelrun', 'local'].includes(value) ? value : null;
}

let defaultManager = null;
export function getAutonomousAgentManager(opts) {
  if (opts instanceof AutonomousAgentManager) return opts;
  if (!defaultManager) defaultManager = new AutonomousAgentManager(opts || {});
  return defaultManager;
}

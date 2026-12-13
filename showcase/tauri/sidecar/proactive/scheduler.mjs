// Proactive Scheduler (V2.6): Cron, triggers, and idle-time task execution.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { getEpisodicMemory } from '../memory/episodic.mjs';

const DEFAULT_PROACTIVE_DIR = () => {
  const dataDir = process.env.JARVIS_DATA_DIR || process.env.ROAMIES_DATA_DIR;
  return dataDir
    ? path.join(dataDir, 'proactive')
    : path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'proactive');
};

export class ProactiveScheduler {
  constructor(opts = {}) {
    this.taskDir = opts.taskDir || DEFAULT_PROACTIVE_DIR();
    this.logger = typeof opts.logger === 'function' ? opts.logger : console.error;
    this.tasks = new Map(); // id -> task
    this.timers = new Map(); // id -> timeout handle for sub-minute / exact-delay tasks
    this.triggers = new Map(); // triggerId -> trigger
    this.running = new Set(); // taskIds currently running
    this.idleThreshold = opts.idleThreshold || 30000; // 30 seconds
    this.lastActivity = Date.now();
    this.checkInterval = opts.checkInterval || 60000; // 1 minute
    this.timer = null;
    this.activityTimer = null;
    this.executor = opts.executor; // Function to execute tasks
    this.persist = opts.persist !== false;
    // Suggestion acceptance/rejection tracking (mirrors the agent's backoff stats).
    this.suggestionFeedback = new Map(); // suggestionId -> { accepted: boolean, at: number }
  }

  async initialize() {
    if (this.loaded) return this;
    if (this.persist) {
      try {
        await fs.mkdir(this.taskDir, { recursive: true, mode: 0o700 });
        await this.loadTasks();
      } catch {
        // Read-only sandbox fallback: operate in memory
      }
    }
    this.loaded = true;
    this.start();
    return this;
  }

  async loadTasks() {
    try {
      const files = await fs.readdir(this.taskDir);
      for (const file of files) {
        if (file.endsWith('.json')) {
          try {
            const content = await fs.readFile(path.join(this.taskDir, file), 'utf8');
            const task = JSON.parse(content);
            this.tasks.set(task.id, task);
          } catch (error) {
            console.warn('Failed to load task:', file, error.message);
          }
        }
      }
    } catch {
      // Directory might not exist
    }
  }

  async saveTask(task) {
    if (!this.persist) return;
    // The directory may not exist when the first task is scheduled (initialize() is async and
    // may not have run yet); writing into a missing directory rejected and killed the process.
    try {
      await fs.mkdir(this.taskDir, { recursive: true, mode: 0o700 });
      const filePath = path.join(this.taskDir, `${task.id}.json`);
      const { action, ...rest } = task;
      const serializable = typeof action === 'function' ? rest : task;
      await fs.writeFile(filePath, JSON.stringify(serializable, null, 2), { mode: 0o600 });
    } catch {
      // Read-only sandbox fallback: keep task alive in memory without throwing
    }
  }

  async deleteTaskFile(taskId) {
    if (!this.persist) return;
    const filePath = path.join(this.taskDir, `${taskId}.json`);
    await fs.unlink(filePath).catch(() => {});
  }

  _armExactTimer(task) {
    const prev = this.timers.get(task.id);
    if (prev) {
      clearTimeout(prev);
      this.timers.delete(task.id);
    }
    if (!task.enabled || task.nextRun == null) return;
    const delay = Math.max(0, task.nextRun - Date.now());
    // Sub-minute schedules get an exact unref'd timer so short intervals and one-shots fire promptly.
    if (delay <= this.checkInterval) {
      const handle = setTimeout(() => {
        this.timers.delete(task.id);
        this.executeTask(task).catch((e) => this.logger(`[Scheduler] ${e?.message || e}`));
      }, delay);
      if (handle.unref) handle.unref();
      this.timers.set(task.id, handle);
    }
  }

  // Task management
  createTask(definition) {
    const id = definition.id || crypto.randomUUID();
    if (this.tasks.has(id)) {
      this.cancelTask(id);
    }
    const task = {
      id,
      name: definition.name,
      description: definition.description,
      schedule: definition.schedule, // cron expression or interval
      intervalSeconds: definition.intervalSeconds ?? null,
      trigger: definition.trigger, // event trigger
      action: definition.action, // { tool, args } or function
      args: definition.args || {},
      conditions: definition.conditions || [], // preconditions
      enabled: definition.enabled !== false,
      status: definition.enabled === false ? 'disabled' : 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastRun: null,
      nextRun: this.calculateNextRun(definition.schedule),
      runCount: 0,
      runsCount: 0,
      lastError: null,
      maxRuns: definition.maxRuns,
      timeout: definition.timeout || 300000, // 5 minutes
      retryPolicy: definition.retryPolicy || { maxRetries: 3, backoffMs: 5000 },
    };

    this.tasks.set(id, task);
    this._armExactTimer(task);
    // Best effort: a failed write must not be an unhandled rejection. The task still runs this session.
    this.saveTask(task).catch(() => {});
    return task;
  }

  /**
   * High-level schedule API compatible with `TaskScheduler` (`intervalSeconds` or `runOnceAt`).
   */
  scheduleTask({ id = null, description, intervalSeconds = null, runOnceAt = null, action, args = {} }) {
    if (!description) throw new Error('Task description is required.');
    if (!intervalSeconds && !runOnceAt) {
      throw new Error('Either intervalSeconds or runOnceAt must be specified.');
    }
    if (typeof action !== 'function' && (!action || typeof action !== 'object')) {
      throw new Error('Task action must be an executable function or action descriptor.');
    }
    const targetOnce = runOnceAt
      ? (typeof runOnceAt === 'number' ? runOnceAt : new Date(runOnceAt).getTime())
      : null;
    if (runOnceAt && Number.isNaN(targetOnce)) {
      throw new Error('Invalid runOnceAt timestamp.');
    }
    const schedule = intervalSeconds ? `@every ${intervalSeconds}s` : `@once ${targetOnce}`;
    const task = this.createTask({
      id: id || `task_${crypto.randomBytes(4).toString('hex')}`,
      description,
      schedule,
      intervalSeconds: intervalSeconds || null,
      action,
      args,
    });
    return {
      ok: true,
      taskId: task.id,
      nextRun: task.nextRun ? new Date(task.nextRun).toISOString() : null,
    };
  }

  async runTaskNow(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`No task found with id: ${taskId}`);
    return this.executeTask(task, { manual: true });
  }

  cancelTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return { ok: false, error: 'Task not found' };
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
    task.enabled = false;
    task.status = 'cancelled';
    this.tasks.delete(taskId);
    this.deleteTaskFile(taskId).catch(() => {});
    return { ok: true, taskId, cancelled: true };
  }

  clearAll() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.tasks.clear();
    this.stop();
  }

  getTask(id) {
    return this.tasks.get(id) || null;
  }

  listTasks() {
    return Array.from(this.tasks.values());
  }

  async updateTask(id, updates) {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task ${id} not found`);

    Object.assign(task, updates, { updatedAt: Date.now() });
    if (updates.schedule) {
      task.nextRun = this.calculateNextRun(updates.schedule);
    }
    await this.saveTask(task);
    return task;
  }

  async deleteTask(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    this.tasks.delete(id);
    await this.deleteTaskFile(id);
    return true;
  }

  async enableTask(id) {
    return this.updateTask(id, { enabled: true });
  }

  async disableTask(id) {
    return this.updateTask(id, { enabled: false });
  }

  // Trigger management
  createTrigger(definition) {
    const id = definition.id || crypto.randomUUID();
    const trigger = {
      id,
      name: definition.name,
      event: definition.event, // 'idle', 'memory', 'time', 'custom'
      conditions: definition.conditions || [],
      action: definition.action,
      enabled: definition.enabled !== false,
      createdAt: Date.now(),
    };
    this.triggers.set(id, trigger);
    return trigger;
  }

  getTrigger(id) {
    return this.triggers.get(id) || null;
  }

  listTriggers() {
    return Array.from(this.triggers.values());
  }

  async deleteTrigger(id) {
    return this.triggers.delete(id);
  }

  // Scheduling
  calculateNextRun(schedule) {
    if (!schedule) return null;
    // Simple cron-like parsing for common patterns
    // For full cron support, would use a library
    if (schedule.startsWith('@every ')) {
      // Was slice(8): '@every 1h' became 'h', parsed to 0 and the task ran on every check.
      const interval = this.parseInterval(schedule.slice('@every '.length).trim());
      return interval > 0 ? Date.now() + interval : null;
    }
    if (schedule.startsWith('@once ')) {
      const at = Number(schedule.slice('@once '.length).trim());
      return Number.isFinite(at) ? at : null;
    }
    if (schedule.startsWith('@daily')) {
      const now = new Date();
      const tomorrow = new Date(now);
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(0, 0, 0, 0);
      return tomorrow.getTime();
    }
    return null;
  }

  parseInterval(str) {
    const match = str.match(/^(\d+)([smhd])$/);
    if (!match) return 0;
    const value = parseInt(match[1]);
    const unit = match[2];
    const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    return value * (multipliers[unit] || 0);
  }

  // Main loop
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.checkTasks().catch(console.error), this.checkInterval);
    if (this.timer.unref) this.timer.unref();

    // Activity tracking for idle trigger
    this.activityTimer = setInterval(() => {
      const idleTime = Date.now() - this.lastActivity;
      if (idleTime >= this.idleThreshold) {
        this.fireIdleTriggers(idleTime).catch(console.error);
      }
    }, 10000);
    if (this.activityTimer.unref) this.activityTimer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = null;
    }
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
  }

  recordActivity() {
    this.lastActivity = Date.now();
  }

  async checkTasks() {
    const now = Date.now();
    for (const task of this.tasks.values()) {
      if (!task.enabled) continue;
      if (this.running.has(task.id)) continue;
      if (task.maxRuns && task.runCount >= task.maxRuns) continue;
      if (task.nextRun && now >= task.nextRun) {
        await this.executeTask(task);
      }
    }
  }

  async fireIdleTriggers(idleTime) {
    for (const trigger of this.triggers.values()) {
      if (!trigger.enabled) continue;
      if (trigger.event === 'idle') {
        const minIdle = trigger.conditions.find(c => c.type === 'min_idle');
        if (!minIdle || idleTime >= minIdle.value) {
          await this.executeTrigger(trigger);
        }
      }
    }
  }

  async executeTask(task, { manual = false } = {}) {
    if (this.running.has(task.id)) return { ok: false, taskId: task.id, error: 'Task already running' };
    this.running.add(task.id);
    const prevTimer = this.timers.get(task.id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.timers.delete(task.id);
    }

    try {
      // Check preconditions unless manually invoked
      if (!manual) {
        for (const condition of task.conditions || []) {
          const met = await this.checkCondition(condition);
          if (!met) {
            return { ok: false, taskId: task.id, skipped: true, reason: condition.type };
          }
        }
      }

      // Execute action. Tasks scheduled by the agent carry a function that JSON cannot persist;
      // call it directly instead of requiring a separately wired executor.
      let result = null;
      if (typeof task.action === 'function') {
        result = await task.action(task.args && Object.keys(task.args).length ? task.args : { taskId: task.id, scheduled: !manual });
      } else if (this.executor) {
        result = await this.executor(task.action, { taskId: task.id, scheduled: !manual });
      }

      // Update task
      task.lastRun = Date.now();
      task.runCount++;
      task.runsCount = task.runCount;
      task.lastError = null;
      if (!manual && String(task.schedule || '').startsWith('@once')) {
        task.enabled = false;
        task.status = 'completed';
        task.nextRun = null;
      } else if (!manual) {
        task.nextRun = this.calculateNextRun(task.schedule);
        this._armExactTimer(task);
      }
      await this.saveTask(task);
      return { ok: true, taskId: task.id, result };
    } catch (error) {
      task.lastError = error?.message || String(error);
      this.logger(`[Scheduler] Task ${task.id} failed: ${task.lastError}`);
      // Handle retry
      const retry = task.retryPolicy || { maxRetries: 0, backoffMs: 5000 };
      if (!manual && retry.maxRetries > 0) {
        retry.maxRetries--;
        task.retryPolicy = retry;
        task.nextRun = Date.now() + (retry.backoffMs || 5000);
        this._armExactTimer(task);
        await this.saveTask(task).catch(() => {});
      }
      return { ok: false, taskId: task.id, error: task.lastError };
    } finally {
      this.running.delete(task.id);
    }
  }

  async executeTrigger(trigger) {
    if (this.executor && trigger.action) {
      await this.executor(trigger.action, { triggerId: trigger.id, event: trigger.event });
    }
  }

  async checkCondition(condition) {
    switch (condition.type) {
      case 'time_range': {
        const now = new Date();
        const hour = now.getHours();
        return hour >= condition.start && hour <= condition.end;
      }
      case 'memory_available': {
        const mem = await getEpisodicMemory();
        const stats = await mem.stats();
        return stats.total < condition.maxEntries;
      }
      case 'idle_time': {
        return Date.now() - this.lastActivity >= condition.minMs;
      }
      case 'custom': {
        if (typeof condition.fn === 'function') {
          return condition.fn();
        }
        return false;
      }
      default:
        return true;
    }
  }

  // Get scheduler stats
  getStats() {
    return {
      tasks: this.tasks.size,
      enabledTasks: Array.from(this.tasks.values()).filter(t => t.enabled).length,
      runningTasks: this.running.size,
      triggers: this.triggers.size,
      idleTime: Date.now() - this.lastActivity,
    };
  }

  // Suggestion acceptance/rejection tracking (mirrors the agent's backoff stats).
  recordSuggestionFeedback(suggestionId, accepted) {
    if (!suggestionId) throw new Error('suggestionId is required');
    this.suggestionFeedback.set(String(suggestionId), { accepted: !!accepted, at: Date.now() });
    return { ok: true };
  }

  getFeedbackStats() {
    const entries = Array.from(this.suggestionFeedback.values());
    const accepted = entries.filter((e) => e.accepted).length;
    const rejected = entries.filter((e) => !e.accepted).length;
    const total = entries.length;
    const acceptanceRate = total ? accepted / total : 0;
    const backoffActive = total >= 4 && acceptanceRate < 0.35;
    const effectiveThreshold = backoffActive ? Math.min(0.95, 0.7 + 0.1) : 0.7;
    return { accepted, rejected, total, acceptanceRate, backoffActive, effectiveThreshold };
  }
}

// Backwards-compatible alias for `TaskScheduler` callers and tests.
export const TaskScheduler = ProactiveScheduler;

let defaultScheduler = null;
export function getProactiveScheduler(opts) {
  if (opts instanceof ProactiveScheduler) return opts;
  if (!defaultScheduler) defaultScheduler = new ProactiveScheduler(opts || {});
  return defaultScheduler;
}

export const getTaskScheduler = getProactiveScheduler;

export async function initializeProactiveScheduler(opts = {}) {
  const scheduler = getProactiveScheduler(opts);
  await scheduler.initialize();
  return scheduler;
}
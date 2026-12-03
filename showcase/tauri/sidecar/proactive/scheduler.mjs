// Proactive Scheduler (V2.6): Cron, triggers, and idle-time task execution.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { getEpisodicMemory } from '../memory/episodic.mjs';

export class ProactiveScheduler {
  constructor(opts = {}) {
    this.taskDir = opts.taskDir || path.join(os.homedir(), '.local', 'share', 'jarvis-v2', 'proactive');
    this.tasks = new Map(); // id -> task
    this.triggers = new Map(); // triggerId -> trigger
    this.running = new Set(); // taskIds currently running
    this.idleThreshold = opts.idleThreshold || 30000; // 30 seconds
    this.lastActivity = Date.now();
    this.checkInterval = opts.checkInterval || 60000; // 1 minute
    this.timer = null;
    this.activityTimer = null;
    this.executor = opts.executor; // Function to execute tasks
  }

  async initialize() {
    if (this.loaded) return this;
    await fs.mkdir(this.taskDir, { recursive: true });
    await this.loadTasks();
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
    // The directory may not exist when the first task is scheduled (initialize() is async and
    // may not have run yet); writing into a missing directory rejected and killed the process.
    await fs.mkdir(this.taskDir, { recursive: true });
    const filePath = path.join(this.taskDir, `${task.id}.json`);
    await fs.writeFile(filePath, JSON.stringify(task, null, 2));
  }

  async deleteTaskFile(taskId) {
    const filePath = path.join(this.taskDir, `${taskId}.json`);
    await fs.unlink(filePath).catch(() => {});
  }

  // Task management
  createTask(definition) {
    const id = definition.id || crypto.randomUUID();
    const task = {
      id,
      name: definition.name,
      description: definition.description,
      schedule: definition.schedule, // cron expression or interval
      trigger: definition.trigger, // event trigger
      action: definition.action, // { tool, args } or function
      conditions: definition.conditions || [], // preconditions
      enabled: definition.enabled !== false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastRun: null,
      nextRun: this.calculateNextRun(definition.schedule),
      runCount: 0,
      maxRuns: definition.maxRuns,
      timeout: definition.timeout || 300000, // 5 minutes
      retryPolicy: definition.retryPolicy || { maxRetries: 3, backoffMs: 5000 },
    };

    this.tasks.set(id, task);
    // Best effort: a failed write must not be an unhandled rejection. The task still runs this session.
    this.saveTask(task).catch((error) => console.error(`Task ${id} was not saved:`, error.message));
    return task;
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

  async executeTask(task) {
    if (this.running.has(task.id)) return;
    this.running.add(task.id);

    try {
      // Check preconditions
      for (const condition of task.conditions || []) {
        const met = await this.checkCondition(condition);
        if (!met) {
          console.log(`Task ${task.id} precondition not met: ${condition.type}`);
          return;
        }
      }

      // Execute action. Tasks scheduled by the agent carry a function that JSON cannot persist;
      // call it directly instead of requiring a separately wired executor.
      if (typeof task.action === 'function') {
        await task.action({ taskId: task.id, scheduled: true });
      } else if (this.executor) {
        await this.executor(task.action, { taskId: task.id, scheduled: true });
      }

      // Update task
      task.lastRun = Date.now();
      task.runCount++;
      if (String(task.schedule || '').startsWith('@once')) {
        task.enabled = false;
        task.nextRun = null;
      } else {
        task.nextRun = this.calculateNextRun(task.schedule);
      }
      await this.saveTask(task);
    } catch (error) {
      console.error(`Task ${task.id} failed:`, error.message);
      // Handle retry
      const retry = task.retryPolicy || { maxRetries: 0, backoffMs: 5000 };
      if (retry.maxRetries > 0) {
        retry.maxRetries--;
        task.retryPolicy = retry;
        task.nextRun = Date.now() + (retry.backoffMs || 5000);
        await this.saveTask(task).catch(() => {});
      }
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
}

let defaultScheduler = null;
export function getProactiveScheduler(opts = {}) {
  if (!defaultScheduler) defaultScheduler = new ProactiveScheduler(opts);
  return defaultScheduler;
}

export async function initializeProactiveScheduler(opts = {}) {
  const scheduler = getProactiveScheduler(opts);
  await scheduler.initialize();
  return scheduler;
}
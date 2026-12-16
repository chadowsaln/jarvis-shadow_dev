// The agent's tools: screen capture, reading and working other apps (the "hands" helper), files, commands,
// web pages and memory. Every file, command, URL and open goes through safety.mjs first.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWebFetchTool, createWebSearchTool, runSideWebSearch, runSideWebSearchViaClaudeCode } from '@kenkaiiii/ggcoder/web';
import { getSystemStatus } from './sysinfo.mjs';
import { captureViaPortal, detectTesseract, ocrImage, readImageDataUrl, removeTemp, screenAnswerText } from './screen.mjs';
import { BROWSER_ACTIONS, browserDiscover, browserOpenUrl, browserStatusText, detectAuthOrCaptchaWall, detectPageLang, fetchReadablePage, filterBrowserApps, getDefaultBrowserInfo, isRespanPlatformUrl, readRespanAuthenticatedPage, respanBridgeStatus, respanReadNote, summarizeSearchResults } from './browser.mjs';
import { EXA_SEARCH_TYPES, exaStatus, exaSearch, exaGetContents, exaFindSimilar, exaResearch } from './exa.mjs';
import { z } from 'zod';
import { parseSipsSize, readProblem, rematch, sameBounds, shotFits, shotMap, shotProblem, snapRect, toScreen } from './pointing.mjs';
import { ASK, BLOCK, checkAppTarget, checkBrowserAction, checkDiagnosticCommand, checkGmailAction, checkLinuxInputTarget, checkDrawAction, checkFetch, checkFileCreate, checkFileDelete, checkFileDest, checkFileRead, checkFileSource, checkOpen, checkRead, checkWrite, checkTikTokAction, classifyCommand, DIAGNOSTIC_NAMES, isRiskyClick, isYes, riskyKind } from './safety.mjs';
import { CARDS, DrawArgs, LIMITS, checkDraw, createParts, createPhotos, describeParts, faviconFor, pickTextMatch, quizNote, resolveTargets } from './draw.mjs';
import { plain } from './intro.mjs';
import { linuxSession, seesPointer } from './platform.mjs';
import { addCommitment, forgetFact, parseDue, parseRepeat, repeatLabel, updateCommitment } from './store.mjs';
import { CATEGORIES, formatMemories, memoryDelete, memoryList, memorySave, memorySearch, memorySemanticSearch, memoryUpdate } from './memory.mjs';
import { createPlan, validatePlan, updateStep, refreshPlan } from './agentcore/planner.mjs';
import { getSkillRegistry, getSkillExecutor, registerSkillTools, seedBuiltinSkills } from './skills/index.mjs';
import { getBrowserAutomation } from './browser-intelligence/automation.mjs';
import { getBrowserIntelligence, getPlaywrightAdapter, getBrowserSessionManager } from './browser-intelligence/index.mjs';
import { getProactiveScheduler, getProactiveAgent } from './proactive/index.mjs';
import { AGENT_PERMISSION_LEVELS, getAutonomousAgentManager } from './autonomous-agents.mjs';
import { auditSystemSecurity, auditNetworkSecurity, scanPathForSecrets, checkUrlSafety, buildHardeningPlan, planText, snapshotWatchedFiles, findingsFromSnapshot, auditRuntimeBehaviour, auditBruteForce, auditApplicationConnections } from './security/index.mjs';
import { createWorkspaceState, resolveLocation, resolveSchematicAsset } from './workspace-state.mjs';

const HOME = os.homedir();
export const expand = (p) => path.resolve(String(p).replace(/^~(?=$|\/|\\)/, HOME));
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n…(${s.length - n} more characters)` : s);
// windowsHide: no console window flashing up for each command or screenshot on Windows.
// onLine: called with each line of stderr as it arrives (the hands helper's live progress).
export const run = (cmd, args, { onLine, ...opts } = {}) => new Promise((res) => {
  const child = execFile(cmd, args, { maxBuffer: 8 << 20, timeout: 60_000, windowsHide: true, ...opts }, (err, stdout, stderr) => res({ err, stdout: String(stdout), stderr: String(stderr) }));
  if (!onLine || !child.stderr) return;
  let buf = '';
  child.stderr.on('data', (d) => {
    buf += d;
    for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) { try { onLine(buf.slice(0, k)); } catch { /* a listener's fault never fails the command */ } }
  });
});
// Windows "open": Start-Process gets the target (and the app to open it in) through environment variables, so
// nothing in them is ever parsed as a command (cmd's start split URLs at "&", and quotes in names broke it). A
// failure says "Unable to find application", as macOS's open does.
const WIN_OPEN = "try { if ($env:ROAMIES_OPEN_APP) { Start-Process -FilePath $env:ROAMIES_OPEN_APP -ArgumentList ('\"' + $env:ROAMIES_OPEN + '\"') -ErrorAction Stop } else { Start-Process -FilePath $env:ROAMIES_OPEN -ErrorAction Stop } } catch { [Console]::Error.WriteLine('Unable to find application: ' + $_.Exception.Message); exit 1 }";
export const winOpen = (target, app = '') => run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_OPEN], { env: { ...process.env, ROAMIES_OPEN: target, ROAMIES_OPEN_APP: app } });
// run_command's shell. Windows: cmd /d /s /c "…" passed as is (what Node's shell: true does); handed over as a plain
// argument, Node escaped its quotes as \" which cmd doesn't read, so any command with quotes in it broke.
export const shellFor = (command, platform = process.platform, env = process.env) => (platform === 'win32'
  ? ['cmd.exe', ['/d', '/s', '/c', `"${command}"`], { windowsVerbatimArguments: true }]
  : [env.SHELL || (platform === 'linux' ? '/bin/bash' : '/bin/zsh'), ['-lc', command], {}]);
const THIS_COMPUTER = process.platform === 'darwin' ? 'this Mac' : 'this computer';
// run_diagnostic's limits: a short check, and never more output than a bubble can show.
export const DIAGNOSTIC_LIMITS = Object.freeze({ timeoutMs: 5_000, maxBytes: 256 * 1024, maxChars: 8_000 });
/** One allowlisted read-only command (safety.mjs's list), run directly with no shell, a 5 s limit and a cap on its
 *  output. `spawnFile` is for tests: it is handed the same argv the real spawn gets, never a command line. */
export function runDiagnostic({ command, args = [] } = {}, { cwd = HOME, spawnFile = spawn, now = Date.now, limits = DIAGNOSTIC_LIMITS } = {}) {
  const v = checkDiagnosticCommand(command, args);
  if (v.level === BLOCK) return Promise.reject(new Error(`Blocked for safety: ${v.reason} Don't look for another way; tell the user what you wanted to do instead.`));
  const line = [v.command, ...v.argv].join(' ');
  const started = now();
  return new Promise((resolve, reject) => {
    let out = [], errOut = [], size = 0, cut = false, timedOut = false, settled = false;
    let child;
    try { child = spawnFile(v.command, v.argv, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }); }
    catch (e) { reject(new Error(`Couldn't run ${line}: ${String(e?.message || e)}`)); return; }
    const take = (chunk, toErr) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (size >= limits.maxBytes) { cut = true; return; }
      const room = limits.maxBytes - size;
      const part = b.length > room ? (cut = true, b.subarray(0, room)) : b;
      size += part.length;
      (toErr ? errOut : out).push(part);
    };
    const stop = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    // Its own failure, not the child's word: a child that never reports back would hang the call otherwise.
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      stop(reject, new Error(`${line} was still running after ${limits.timeoutMs / 1000} s, so I stopped it.`));
    }, limits.timeoutMs);
    child.stdout?.on('data', (c) => take(c, false));
    child.stderr?.on('data', (c) => take(c, true));
    child.on('error', (e) => stop(reject, new Error(e?.code === 'ENOENT'
      ? `${v.command} isn't on ${THIS_COMPUTER}, so there's nothing to show for it.`
      : `Couldn't run ${line}: ${String(e?.message || e)}`)));
    child.on('close', (code, signal) => {
      // Whole buffers, so a character split across two chunks (Arabic, an emoji) still reads right.
      const text = Buffer.concat([...out, ...errOut]).toString('utf8').trim();
      const ms = Math.max(0, now() - started);
      if (timedOut) return; // already answered by the timer
      const body = clip(text || '(no output)', limits.maxChars) + (cut ? `\n…(output cut at ${limits.maxBytes} bytes)` : '');
      if (code !== 0) return stop(reject, new Error(`Exit ${code ?? signal} · ${line}\n${body}`));
      stop(resolve, `$ ${line}\nexit 0 in ${ms} ms\n${body}`);
    });
  });
}
const LINUX = process.platform === 'linux';
// A Wayland session hides the pointer and clicks in other apps, so a drawing can't wait for them (platform.mjs).
const POINTER_OK = seesPointer(process.platform, LINUX ? linuxSession() : '');

// ---------- Linux: apps by name ----------
// Apps are listed by their .desktop files (the menus and app grids read the same ones). Opening "Files" or
// "Firefox" finds its entry and starts it the way the desktop would.

/** The [Desktop Entry] group of a .desktop file: its keys (localised ones like Name[de] left out). */
export function parseDesktopEntry(text) {
  const out = {};
  let inMain = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) { inMain = line === '[Desktop Entry]'; continue; }
    const eq = line.indexOf('=');
    if (!inMain || eq < 1 || line.startsWith('#')) continue;
    const k = line.slice(0, eq).trim();
    if (!k.includes('[') && !(k in out)) out[k] = line.slice(eq + 1).trim();
  }
  return out;
}

/** The best app for a name, from [{ id: 'org.gnome.Nautilus', file, entry }] (entry as parseDesktopEntry gives).
 *  Hidden ones and anything that isn't an app never match. Best first: the name shown in the menus, the file's
 *  id (or its last part: "nautilus"), the kind of app ("Web Browser"), then a name holding every word asked for
 *  ("chrome" finds "Google Chrome"). */
export function findDesktopApp(apps, name) {
  const want = String(name).trim().toLowerCase().replace(/\.desktop$/, '');
  if (!want) return null;
  const words = want.split(/\s+/);
  const usable = apps.filter(({ entry: e }) => (e.Type ?? 'Application') === 'Application' && e.Exec && e.NoDisplay !== 'true' && e.Hidden !== 'true');
  const low = (s) => String(s ?? '').toLowerCase();
  const tests = [
    (a) => low(a.entry.Name) === want,
    (a) => low(a.id) === want || low(a.id).split('.').pop() === want,
    (a) => low(a.entry.GenericName) === want,
    (a) => words.every((w) => low(a.entry.Name).split(/[^a-z0-9+]+/).includes(w)),
  ];
  for (const t of tests) { const hit = usable.find(t); if (hit) return hit; }
  return null;
}

/** The folders apps are installed in (the XDG application folders). */
export function applicationDirs(env = process.env, home = HOME) {
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return [dataHome, ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'), path.join(home, '.local/share/flatpak/exports/share'), '/var/lib/flatpak/exports/share', '/var/lib/snapd/desktop']
    .filter(Boolean).map((d) => path.join(d, 'applications'));
}

/** Every app in the XDG application folders (the user's own first, so theirs wins over a system one of the same id). */
export async function desktopApps({ env = process.env, home = HOME } = {}) {
  const dirs = applicationDirs(env, home);
  const seen = new Set(), apps = [];
  for (const dir of dirs) {
    const files = await fs.readdir(dir).catch(() => []);
    for (const f of files) {
      if (!f.endsWith('.desktop') || seen.has(f)) continue;
      seen.add(f);
      const file = path.join(dir, f);
      const text = await fs.readFile(file, 'utf8').catch(() => '');
      if (text) apps.push({ id: f.slice(0, -'.desktop'.length), file, entry: parseDesktopEntry(text) });
    }
  }
  return apps;
}

/** An entry that can be started: an Application with a command, and not one the menus hide. */
const startable = ({ entry: e }) => (e.Type ?? 'Application') === 'Application' && !!e.Exec && e.NoDisplay !== 'true' && e.Hidden !== 'true';

/** The apps the menus show, sorted by the name they show. */
export function appCatalog(apps = []) {
  return apps.filter(startable)
    .map((a) => ({ ...a, name: a.entry.Name || a.id, generic: a.entry.GenericName || '' }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
}

/** One line for an app: the name the menus show, then its id (what launch_app takes). */
export const appLine = (a) => `${a.name ?? a.entry?.Name ?? a.id} — ${a.id}`;

/** Apps matching what was asked for, best first: the exact name, the id (or its last part: "nautilus"), the kind of
 *  app ("Web Browser"), a name starting with it, a name holding every word ("chrome" finds "Google Chrome"), then
 *  any of those words anywhere in the entry (its keywords too). */
export function searchApps(apps, query, { limit = 12 } = {}) {
  const want = String(query ?? '').trim().toLowerCase().replace(/\.desktop$/, '');
  if (!want) return [];
  const words = want.split(/\s+/).filter(Boolean);
  const low = (s) => String(s ?? '').toLowerCase();
  const rank = (a) => {
    const name = low(a.name), id = low(a.id), tail = id.split('.').pop(), generic = low(a.generic), key = low(a.entry.Keywords);
    if (name === want) return 0;
    if (id === want || tail === want) return 1;
    if (generic === want) return 2;
    if (name.startsWith(want)) return 3;
    if (words.every((w) => name.split(/[^a-z0-9+]+/).includes(w))) return 4;
    if (words.every((w) => `${name} ${id} ${generic} ${key}`.includes(w))) return 5;
    return null;
  };
  return appCatalog(apps).map((a) => ({ a, r: rank(a) })).filter((x) => x.r != null)
    .sort((x, y) => x.r - y.r || String(x.a.name).localeCompare(String(y.a.name)))
    .slice(0, limit).map((x) => x.a);
}

/** The installed app a name means, or the candidates when it is ambiguous ({ app: null, matches }). Only apps in the
 *  list can ever come out of here: a path or a file has no entry to match. */
export function resolveApp(apps, target) {
  const want = String(target ?? '').trim().toLowerCase();
  const all = appCatalog(apps);
  const exact = all.filter((a) => a.id.toLowerCase() === want || String(a.name).toLowerCase() === want);
  // One name, one app: two apps that call themselves the same thing are answered with both, never with a guess.
  if (exact.length === 1) return { app: exact[0], matches: exact };
  if (exact.length > 1) return { app: null, matches: exact };
  const hits = searchApps(apps, target, { limit: 8 });
  if (hits.length === 1) return { app: hits[0], matches: hits };
  return { app: null, matches: hits };
}

// Programs whose own name says nothing about the app: the app is the id after them, or nowhere.
const INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'env', 'python', 'python3', 'perl', 'ruby', 'node', 'wine', 'mono']);

/** The command names a .desktop entry starts (Exec's program, past env assignments and placeholders, plus TryExec), as
 *  /proc names it. `flatpak run org.foo.Bar` is "org.foo.Bar": a flatpak's own process says nothing. */
export function appExecNames(entry = {}) {
  const out = new Set();
  for (const raw of [entry.Exec, entry.TryExec]) {
    const parts = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
    while (parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0])) parts.shift();
    if (parts[0] === 'env') { parts.shift(); while (parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0])) parts.shift(); }
    const prog = parts[0];
    if (!prog || prog.startsWith('%')) continue;
    const base = path.basename(prog);
    if (INTERPRETERS.has(base)) continue;
    if (base === 'flatpak') {
      const id = parts.slice(1).find((p) => /^[A-Za-z][\w-]*(\.[\w-]+){2,}$/.test(p));
      if (id) out.add(id);
      continue;
    }
    out.add(base);
  }
  return [...out];
}

/** The installed apps that are running now, from /proc (a process whose command is an app's, or a flatpak's id). One
 *  entry per app: its first pid, named as the menus name it. */
export async function runningApps(apps, { procDir = '/proc', fsApi = fs, limit = 40 } = {}) {
  const byName = new Map();
  for (const a of appCatalog(apps)) for (const n of appExecNames(a.entry)) if (!byName.has(n)) byName.set(n, a);
  if (!byName.size) return [];
  const entries = await fsApi.readdir(procDir).catch(() => []);
  const found = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const [cmdline, comm] = await Promise.all([
      fsApi.readFile(path.join(procDir, pid, 'cmdline')).catch(() => null),
      fsApi.readFile(path.join(procDir, pid, 'comm'), 'utf8').catch(() => ''),
    ]);
    const argv = cmdline && cmdline.length ? cmdline.toString('utf8').split('\0').filter(Boolean) : [];
    const argv0 = argv[0] ? path.basename(argv[0]) : '';
    const names = [argv0, String(comm).trim()].filter(Boolean);
    // A flatpak's app id is one of its arguments, not the program it runs (all flatpaks run "flatpak").
    const flatpakId = argv0 === 'flatpak' ? argv.find((p) => byName.has(p)) : null;
    const app = flatpakId ? byName.get(flatpakId) : names.map((n) => byName.get(n)).find(Boolean);
    if (!app) continue;
    found.push({ app, pid: Number(pid), exec: argv0 || String(comm).trim() });
  }
  const seen = new Set(), out = [];
  for (const f of found.sort((a, b) => a.pid - b.pid)) if (!seen.has(f.app.id)) { seen.add(f.app.id); out.push(f); }
  return out.sort((a, b) => String(a.app.name).localeCompare(String(b.app.name))).slice(0, limit);
}

/** Runs a launcher (gio, gtk-launch) until it exits, without a shell and without ever writing to its input: it only
 *  gets the .desktop file or the app's id, never arguments of the model's choosing. */
const startLauncher = (cmd, args, { spawnFile = spawn, timeoutMs = 15_000 } = {}) => new Promise((resolve) => {
  let child, stderr = '', done = false;
  const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
  const timer = setTimeout(() => { try { child?.kill(); } catch { /* already gone */ } finish({ code: 'ETIMEDOUT', stderr }); }, timeoutMs);
  try { child = spawnFile(cmd, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); }
  catch (e) { finish({ code: e?.code ?? 'ESPAWN', stderr: String(e?.message || e) }); return; }
  child.stderr?.on('data', (d) => { stderr += String(d); });
  child.on('error', (e) => finish({ code: e?.code ?? 'ESPAWN', stderr: String(e?.message || e) }));
  child.on('exit', (code, signal) => finish({ code: code === 0 ? 0 : code ?? signal, stderr }));
});

/** Starts one installed app on Linux: gio launches its .desktop file, else gtk-launch starts it by id. Only what is in
 *  the installed list is ever started, by name, with no shell, no arguments and no file of anyone's choosing. */
export async function launchInstalledApp(target, { apps = null, spawnFile = spawn, timeoutMs = 15_000 } = {}) {
  const v = checkAppTarget(target);
  if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason} Don't look for another way; tell the user what you wanted to open instead.`);
  const list = apps ?? await desktopApps();
  const { app, matches } = resolveApp(list, target);
  if (!app) {
    if (matches.length > 1) throw new Error(`There's more than one app like "${target}": ${matches.slice(0, 6).map(appLine).join(', ')}. Ask which one, then start it by its id.`);
    throw new Error(`There's no app called "${target}" on this computer (not installed, or it has another name). Don't look for it another way; tell the user and carry on.`);
  }
  let r = await startLauncher('gio', ['launch', app.file], { spawnFile, timeoutMs });
  let via = 'gio';
  if (r.code === 'ENOENT') { via = 'gtk-launch'; r = await startLauncher('gtk-launch', [app.id], { spawnFile, timeoutMs }); }
  if (r.code === 'ENOENT') throw new Error(`Found ${app.name}, but this computer has neither gio nor gtk-launch to start it.`);
  if (r.code === 'ETIMEDOUT') throw new Error(`${app.name} didn't start within ${Math.round(timeoutMs / 1000)} s, so I stopped waiting.`);
  if (r.code !== 0) throw new Error(`${app.name} didn't start (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : '.'}`);
  return { app, via };
}

/** Runs a launcher (gio, gtk-launch, xdg-open) and resolves when it exits, like run(). Not when its output closes:
 *  the app it starts inherits that output and keeps it open for as long as it runs. */
export const launch = (cmd, args, timeout = 30_000) => new Promise((res) => {
  let p, stderr = '', done = false;
  const finish = (r) => { if (done) return; done = true; clearTimeout(t); p?.stderr?.destroy(); res({ stdout: '', stderr, ...r }); };
  const t = setTimeout(() => { p?.kill(); finish({ err: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }); }, timeout);
  try { p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return finish({ err: e }); }
  p.stderr.on('data', (d) => { stderr += d; });
  p.on('error', (e) => finish({ err: e }));
  p.on('exit', (code, signal) => finish({ err: code === 0 ? null : Object.assign(new Error(`exit ${code ?? signal}`), { code: code ?? signal }) }));
});

/** Opens an app by name on Linux (gio launch, else gtk-launch). Errors say "Unable to find application" when
 *  there's no such app, as macOS's open does, so the caller words it the same way. */
async function openLinuxApp(name) {
  const app = findDesktopApp(await desktopApps(), name);
  if (!app) return { err: new Error('not found'), stdout: '', stderr: `Unable to find application named "${name}"` };
  let r = await launch('gio', ['launch', app.file]);
  if (r.err?.code === 'ENOENT') r = await launch('gtk-launch', [app.id]);
  if (r.err?.code === 'ENOENT') return { err: r.err, stdout: '', stderr: `Found ${app.entry.Name}, but this computer has neither gio nor gtk-launch to start it.` };
  return { ...r, app };
}
const actionsOff = `File edits and commands are switched off. Tell the user to turn on "Allow File Edits & Commands" in the ${process.platform === 'darwin' ? 'menu bar' : 'system tray'} menu if they want this.`;

// "hands": the bundled helper that captures one window or area and reads/controls other apps (hands/main.swift on
// macOS, hands-win on Windows; same commands and JSON). A .mjs one (a test's fake) runs on this Node.
const HANDS = process.env.ROAMIES_HANDS || '';
const runHands = (args, opts) => (HANDS.endsWith('.mjs') ? run(process.execPath, [HANDS, ...args], opts) : run(HANDS, args, opts));
// Desktop adapter layer (Batch 2): one typed interface over the hands helper (macOS/Windows) and
// computer-control (Linux). Adapters only; every tool below still goes through safety and the agent core.
let desktopLayer = null;
const getDesktopLayer = async () => {
  if (!desktopLayer) {
    const { createDesktopFromEnvironment } = await import('./desktop/index.mjs');
    desktopLayer = await createDesktopFromEnvironment();
  }
  return desktopLayer;
};
let _sharedAtspiDriver = null;
let _sharedAtspiTimer = null;
async function getSharedATSPIDriver() {
  if (_sharedAtspiTimer) {
    clearTimeout(_sharedAtspiTimer);
    _sharedAtspiTimer = null;
  }
  if (!_sharedAtspiDriver) {
    const { createATSPIDriver } = await import('./computer-control/atspi-adapter.mjs');
    _sharedAtspiDriver = createATSPIDriver({ cacheTtlMs: 2000 });
  }
  _sharedAtspiTimer = setTimeout(async () => {
    if (_sharedAtspiDriver) {
      const d = _sharedAtspiDriver;
      _sharedAtspiDriver = null;
      await d.disconnect().catch(() => {});
    }
  }, 2000);
  return _sharedAtspiDriver;
}

// Optional post-condition for the Linux action tools: after acting, look again through AT-SPI and
// confirm the element is visible or the text is present. `verify` is caller-supplied, so it is
// validated here rather than trusted; a timeout of 0 does a single check.
const VERIFY_CONDITION = z.object({
  type: z.enum(['element_visible', 'text_present']).describe('What to check after the action'),
  target: z.string().optional().describe('Element name to look for (element_visible)'),
  expected: z.string().optional().describe('Text that should now be present (text_present)'),
  role: z.string().optional().describe('Narrow element_visible to an AT-SPI role'),
  applicationName: z.string().optional().describe('Narrow the check to this application'),
  timeoutMs: z.number().int().min(0).max(30000).optional().describe('How long to wait for the condition (default 1000 ms)'),
});
const VERIFY_CONDITION_SCHEMA = VERIFY_CONDITION.optional();
// `verify: true` re-reads the very element that was acted on and requires a real change (states,
// value or text), so a click that did nothing is reported as doing nothing; a condition object
// waits for that condition instead. Both are opt-in, so nothing existing changes behaviour.
const POST_ACTION_VERIFY_SCHEMA = z.union([z.boolean(), VERIFY_CONDITION]).optional()
  .describe('true to re-read the element and confirm the action changed it, or a condition to wait for');
const verifyElementVisible = (el) => {
  const states = (el?.states || []).map((s) => String(s).replace(/^STATE_/, '').toUpperCase());
  if (!states.length) return true; // no state list reported: the element still exists
  if (states.includes('DEFUNCT')) return false;
  return states.includes('VISIBLE') || states.includes('SHOWING');
};
const postConditionHolds = async (driver, verify) => {
  if (!verify || typeof verify !== 'object') return true;
  const applicationName = verify.applicationName;
  const role = verify.role;
  if (verify.type === 'element_visible') {
    const name = verify.target;
    if (!name && !role) return false;
    const elements = await driver.findElements({ ...(name ? { name } : {}), ...(role ? { role } : {}), ...(applicationName ? { applicationName } : {}) });
    return elements.some(verifyElementVisible);
  }
  if (verify.type === 'text_present') {
    const expected = verify.expected ?? verify.target;
    if (typeof expected !== 'string' || !expected) return false;
    const elements = await driver.findElements({ ...(role ? { role } : {}), ...(applicationName ? { applicationName } : {}) });
    return elements.some((el) => [el?.name, el?.description, el?.value]
      .some((value) => typeof value === 'string' && value.includes(expected)));
  }
  return false;
};
const verifyAfterAction = async (driver, verify) => {
  if (!verify) return null;
  if (!verify || typeof verify !== 'object' || !['element_visible', 'text_present'].includes(verify.type)) {
    throw new Error(`Unsupported verify condition: ${JSON.stringify(verify)}`);
  }
  const timeoutMs = Number.isFinite(Number(verify.timeoutMs)) ? Math.max(0, Math.min(30_000, Number(verify.timeoutMs))) : 1000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await postConditionHolds(driver, verify)) return { ok: true, condition: verify };
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const what = verify.type === 'element_visible'
    ? `element "${verify.target || verify.role || '?'}" is not visible`
    : `text "${verify.expected ?? verify.target ?? ''}" is not present`;
  throw new Error(`The action ran, but the post-condition was not met: ${what}.`);
};

// `verify: true` is a shorthand for "run the default post-action check" on the element just acted on:
// clicking → the element is still visible; setting text → the new text is present.
// A caller-supplied condition object is used as-is; undefined means no post-check.
const defaultVerify = (verify, element, text) => {
  if (verify === true && element) {
    return text ? { type: 'text_present', expected: text } : { type: 'element_visible', target: element.name };
  }
  return verify;
};

// On Linux, typing and clicking go to whichever app is in front; refuse the off-limits ones first.
// Queries AT-SPI2 first, then falls back to the compositor D-Bus bridge (KWin 6 Scripting / GNOME Shell)
// so KDE Plasma 6 Wayland sessions with AT-SPI disabled still identify and guard the active window accurately.
const resolveFocusedLinuxApp = async (driver) => {
  const focused = await driver.getFocusedApplication().catch(() => null);
  if (focused?.name) return focused;
  try {
    const { getDBusIntegration } = await import('./computer-control/dbus-integration.mjs');
    const dbusInt = await getDBusIntegration();
    const active = await dbusInt.getActiveWindow();
    if (active && (active.app || active.title)) {
      return { name: active.app || active.title, title: active.title || '' };
    }
  } catch {}
  return null;
};

const guardDesktopInput = async (existingDriver = null) => {
  if (!LINUX) return;
  const driver = existingDriver || await getSharedATSPIDriver();
  const focused = await resolveFocusedLinuxApp(driver);
  if (focused?.name) {
    const verdict = checkLinuxInputTarget(focused.name);
    if (verdict?.level === BLOCK) throw new Error(verdict.reason);
    return;
  }
  // If we are in a live graphical desktop session (Wayland/X11 + D-Bus) and neither AT-SPI nor the compositor
  // could identify the focused window, fail closed via checkLinuxInputTarget('') rather than typing blindly.
  if ((process.env.WAYLAND_DISPLAY || process.env.DISPLAY) && process.env.DBUS_SESSION_BUS_ADDRESS) {
    const verdict = checkLinuxInputTarget('');
    if (verdict?.level === BLOCK) throw new Error(verdict.reason);
  }
};
const STALE_ID = 'The page changed since read_window, so that id is out of date. Call read_window again and use the new ids.';
// An app named in read_window or act_in_app that isn't open: open it (with the open tool's safety check) and wait
// up to 6 s for its window. True when it's there. Only plain app names, never paths or links.
async function launchApp(name, hands) {
  const n = String(name).trim();
  if (!['darwin', 'win32'].includes(process.platform) || !n || /[/\\:]/.test(n) || checkOpen(n, HOME).level === BLOCK) return false;
  // Opened only to act in it: in background mode (the default) it opens behind the user's app, not in front (macOS).
  const r = process.platform === 'win32' ? await winOpen(n) : await run('open', [...(process.env.ROAMIES_BG !== '0' ? ['-g'] : []), '-a', n]);
  if (r.err && /Unable to find application/i.test(r.stderr)) throw new Error(`There's no app called "${n}" on ${THIS_COMPUTER} (not installed, or it has another name). Don't look for it another way; say so and carry on with the rest.`);
  if (r.err) return false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await hands('locate', `app:${n}`).then((r) => r?.ok !== false && r?.window, () => false)) { await new Promise((r) => setTimeout(r, 300)); return true; }
  }
  return false;
}
// read_window and act_in_app output: visible controls first, then up to 15 scrolled out of view.
function controlList(controls, texts = []) {
  const vis = controls.filter((c) => !c.offscreen), off = controls.filter((c) => c.offscreen).slice(0, 15);
  const line = (c) => `${c.id} ${c.role}${c.label ? ` "${c.label}"` : ''}${c.value ? ` = "${c.value}"` : ''}${c.focused ? ' (focused)' : ''}`;
  const labels = new Set(controls.map((c) => c.label));
  const words = texts.filter((t) => !labels.has(t));
  return vis.map(line).join('\n')
    + (off.length ? `\nFurther down (draw or click_text with their text scrolls to them): ${off.map((c) => `${c.id} "${c.label || c.role}"`).join(', ')}` : '')
    + (words.length ? `\nText on screen: ${words.join(' | ')}` : '');
}
// A safety verdict: blocked throws with the reason, otherwise returns the checked absolute path.
const allowed = (v) => { if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`); return v.path; };
// Shrinks an image to at most 1568 px on its long side (Claude's own cap), never enlarging small ones. Returns [w, h].
export async function fitImage(file) {
  const size = async () => parseSipsSize((await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file])).stdout);
  const s = await size();
  if (!s || Math.max(...s) <= 1568) return s;
  await run('sips', ['-Z', '1568', file]);
  return size();
}
export const imageBlock = async (file, mediaType) => {
  const data = (await fs.readFile(file)).toString('base64');
  fs.unlink(file).catch(() => {});
  return { type: 'image', mediaType, data };
};

// deps: what the tools need from the app (settings, overlay, input bubble, menu). State lives per instance.
const BROWSERS = /^(browser|safari|google chrome|chrome|arc|firefox|microsoft edge|edge|brave browser|brave|opera|vivaldi)$/i;
const ADDRESS = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i;
/** The web address an act_in_app call only types into a browser's address bar (then Return, then maybe a wait), or null. */
export function typedAddress(target, steps) {
  if (!BROWSERS.test(String(target).trim())) return null;
  const i = steps.findIndex((s) => s.do === 'type');
  if (i < 0 || !ADDRESS.test(String(steps[i].text ?? '').trim()) || /\.app$/i.test(steps[i].text)) return null;
  const bar = /address|search field|smart search|url|location|new tab|omnibox/i;
  const before = steps.slice(0, i).every((s) => (s.do === 'key' && /^(cmd|command)\+(l|t)$/i.test(String(s.key).replace(/\s/g, ''))) || (s.do === 'click_text' && bar.test(s.text ?? '')));
  const ret = steps[i + 1]?.do === 'key' && /^(return|enter)$/i.test(String(steps[i + 1].key).trim());
  const after = steps.slice(i + 2).every((s) => s.do === 'wait');
  return before && ret && after ? String(steps[i].text).trim() : null;
}

// One line for the live state: which app, window and page is in front right now. Query strings and
// fragments are dropped (they can hold tokens), and long titles are cut.
export function frontLine(f, who = 'The user') {
  if (!f?.app) return '';
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  let url = '';
  try { if (f.url) { const u = new URL(f.url); url = /^https?:$/.test(u.protocol) ? cut(u.host + u.pathname.replace(/\/$/, ''), 120) : ''; } } catch { /* not a URL */ }
  const title = f.title ? ` — "${cut(String(f.title).replace(/\s+/g, ' ').trim(), 120)}"` : '';
  return `- Right now ${who} is in ${f.app}${title}${url ? ` (${url})` : ''}. This was just checked and overrides any app or page from earlier messages; they can still ask about something elsewhere.`;
}

// Git settings a downloaded repo's own config could use to run a program from a "read-only" git status or log:
// switched off for every command the agent runs (git reads GIT_CONFIG_COUNT/KEY/VALUE over every config file).
const GIT_SAFE = {
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'core.pager', GIT_CONFIG_VALUE_1: 'cat',
  GIT_CONFIG_KEY_2: 'diff.external', GIT_CONFIG_VALUE_2: '',
  GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: '/dev/null',
};

/** Puts text on the clipboard; true when it got there. It goes in through stdin (Linux: through the app itself,
 *  askShell), so nothing in it is ever parsed as a command. */
export const copyText = (text, askShell) => (LINUX ? askShell({ type: 'clipboard', text: String(text) }).then((r) => !!r?.ok) : new Promise((res) => {
  const [cmd, args] = process.platform === 'darwin' ? ['pbcopy', []] : process.platform === 'win32' ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard']] : ['xclip', ['-selection', 'clipboard']];
  const p = execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err) => res(!err));
  p.stdin?.end(String(text));
}));

// askShell: Linux asks the app itself for screenshots and copying ({type:'screenshot'|'clipboard', …} → its answer).
/** GG Coder's side search for the sign-in in use, so a search's result pages never fill the main model's context: Claude
 *  Code's WebSearch on a Claude sign-in ({ cc, cwd }), Anthropic's server search on an Anthropic key ({ apiKey, baseUrl }),
 *  else null, and web_search uses its keyless engines (DuckDuckGo, Brave, Bing, Google). */
export function sideSearchFor(route) {
  if (route?.cc?.executable) return (req) => runSideWebSearchViaClaudeCode(req, { executable: route.cc.executable, env: route.cc.env ?? {}, cwd: route.cwd ?? HOME });
  if (route?.apiKey) return (req) => runSideWebSearch(req, { apiKey: route.apiKey, ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}) });
  return null;
}
// Every request and redirect hop of web_fetch goes through safety.mjs, by name and by the addresses it resolves to.
export const guardFetch = async (url) => { const v = await checkFetch(url); return v.level === BLOCK ? `Blocked for safety: ${v.reason}` : null; };

export function createTools({ allowActions, autoApprove = () => false, ui, ask, openUrl, onCommitments, showList, showSystem = () => {}, fmtWhen, commitmentsText, userName, onPlan = () => {}, speak = () => false, onHandoff = () => {}, watchClicks = () => {}, onInkGone = () => {}, askShell = async () => ({ ok: false, error: "JARVIS V2 isn't running." }), workdir = HOME, own = null, sideSearch = async () => null, onMemories = () => {}, respanBridgeUrl = '', onTheme = null, getTheme = () => null, workspace: givenWorkspace = null, connectGmail = null, connectTikTok = null, disconnectTikTok = null, isTakeoverAborted = () => false }) {
  const isAutoApproved = () => {
    try { return typeof autoApprove === 'function' ? !!autoApprove() : !!autoApprove; } catch { return false; }
  };
  const workspace = givenWorkspace || createWorkspaceState({
    onChange: ({ event, widget, orbAnchor, snapshot }) => {
      try { ui({ kind: 'spatial_hud', type: 'sync', event, widgetId: widget?.id ?? null, orbAnchor, snapshot }); } catch {}
    },
  });
  // Relative paths (and run_command) start in workdir: the home folder for the chat, its own folder for an agent.
  const at = (p) => { const s = String(p ?? ''); return /^~(?=$|\/|\\)/.test(s) || path.isAbsolute(s) || /^[a-z]:[\\/]/i.test(s) ? s : path.join(workdir, s); };
  const where = workdir === HOME ? "the user's home folder" : `its working folder (${workdir})`;
  let axNudged = 0;
  let lastShot = null; // how the latest screenshot's pixels map to screen points (see pointing.mjs)
  let lastRead = null; // { win, controls } from the latest read_window, to catch ids that went stale
  // Bumped for every new request: what was seen before it may be another page, tab or app by now.
  let turn = 0;
  // Risky clicks the user allowed this request, as "app|kind": one Allow covers that kind in that app until the next request.
  let allowedClicks = { turn: -1, keys: new Set() };
  let activePlan = null;
  const takeoverAborted = () => { try { return !!isTakeoverAborted(); } catch { return false; } };
  async function shotPoint(x, y) {
    const problem = shotProblem(lastShot, turn);
    if (problem) throw new Error(problem);
    if (lastShot.win != null) {
      const now = await hands('locate', `window:${lastShot.win}`).catch(() => null);
      if (!sameBounds(now?.window?.bounds, lastShot.bounds)) throw new Error('That window moved or closed since the screenshot. Take a new screenshot first.');
    }
    return toScreen(lastShot, x, y);
  }
  // The control that read_window listed at this id, wherever it is now.
  async function liveControls(spec) {
    // Only the controls: the page's text isn't needed to re-find ids.
    const fresh = await hands('ui', spec, 'controls');
    const problem = readProblem(lastRead, fresh.window.id, turn);
    if (problem) throw new Error(problem);
    return (id) => {
      const c = rematch(lastRead.controls[id - 1], fresh.controls, id);
      if (!c) throw new Error(STALE_ID);
      return c;
    };
  }
  async function hands(...args) {
    if (!HANDS) throw new Error('This needs the JARVIS V2 app.');
    // Acting in an app may take the real cursor: meanwhile clicks go through the overlay, even where the Sidekick or
    // its bubble sits on the spot being clicked.
    const acting = args[0] === 'act';
    if (acting) ui({ kind: 'hands', on: true });
    // While it acts, the Sidekick hops to where each step lands. Only the spot is passed on, never what is typed.
    const onLine = acting ? (line) => {
      if (line[0] !== '@') return;
      let ev;
      try { ev = JSON.parse(line.slice(1)); } catch { return; }
      if (ev.ev === 'borrow') ui({ kind: 'hands', borrow: true });
      else if (ev.ev === 'step' && Array.isArray(ev.bounds) && ev.bounds.length === 4 && ev.bounds.every(Number.isFinite)) ui({ kind: 'hands', step: { bounds: ev.bounds } });
    } : undefined;
    let r;
    try { r = await runHands(args, { timeout: 120_000, onLine }); } finally { if (acting) ui({ kind: 'hands', on: false }); }
    let res;
    try { res = JSON.parse(r.stdout.trim().split('\n').pop() || '{}'); } catch { throw new Error(`hands helper failed: ${r.stderr.trim().slice(0, 200) || 'no output'}`); }
    if (res.ok === false && !res.cancelled) {
      if (process.platform === 'darwin' && /Accessibility/i.test(res.error ?? '')) {
        // Open the exact Settings pane (once a minute at most) so the fix is one click away.
        if (Date.now() - axNudged > 60_000) { axNudged = Date.now(); openUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'); }
        throw new Error('Accessibility is off for JARVIS V2, so I can\'t read or control other apps yet. I just opened System Settings → Privacy & Security → Accessibility: switch on JARVIS V2 there, then ask again. Tell the user exactly that, briefly.');
      }
      throw new Error(res.error || 'That did not work.');
    }
    return res;
  }
  async function readWindow(target = 'front') {
    const t = String(target || 'front');
    const read = () => Promise.all([hands('ui', t === 'front' ? 'front' : `app:${t}`), hands('windows').catch(() => null)]);
    const [res, all] = await read().catch(async (err) => {
      if (t === 'front' || !/No matching window/.test(String(err?.message ?? err)) || !(await launchApp(t, hands))) throw err;
      return read();
    });
    lastRead = { win: res.window.id, app: res.window.app, controls: res.controls, turn };
    const others = (all?.windows ?? []).filter((w) => w.app === res.window.app && w.id !== res.window.id).length;
    const head = `${res.window.app}${res.window.title ? ` — ${res.window.title}` : ''}${others ? ` (front window; ${res.window.app} has ${others} more, which draw with text also searches)` : ''}`;
    if (!res.controls.length) return `${head}\n${res.note}`;
    return `${head}\n${controlList(res.controls, res.texts)}${res.elsewhere?.length ? `\nElsewhere on the page (scrolled out of view): ${res.elsewhere.join(' | ')}` : ''}`;
  }
  // A yes/no in an input bubble. Stop (or the turn ending) counts as no.
  async function confirm(question, ctx) {
    if (ctx?.approved || isAutoApproved()) return true;
    const answer = await ask({ placeholder: question, choices: ['Allow', "Don't allow"] }, ctx?.signal);
    return isYes(answer);
  }

  // The helper's screenshot: one window or app (even behind others), or the screen; shrunk by the helper itself.
  async function handsShot(file, t) {
    const spec = t === 'screen' || t === 'front' || t.startsWith('window:') ? t : `app:${t}`;
    // Shot straight away, with nothing played on screen (the Roamie only shows a "looking" tag).
    // 1568 px is Claude's own cap; a bigger image gets shrunk again and its coordinates drift. The helper shrinks it
    // itself and says the final size; an older helper doesn't, so sips does it here.
    const res = await hands('capture', file, spec, '1568');
    const size = Array.isArray(res.pixels) && res.pixels.length === 2 ? res.pixels : await fitImage(file);
    const bounds = res.window?.bounds ?? res.bounds;
    // area: what the picture covers when it's more than the window (its child windows too); bounds still tell
    // whether the window moved.
    const area = res.area ?? bounds;
    // A picture that isn't the shape of the area it's said to show would point in the wrong place: refuse to point.
    lastShot = !size || !bounds ? null : shotFits(area, ...size) ? { ...shotMap(area, ...size), bounds, win: res.window?.id ?? null, turn } : { unmapped: true, turn };
    const what = res.window ? `the ${res.window.app} window${res.window.title ? ` "${res.window.title}"` : ''}` : 'the whole screen';
    const dims = lastShot?.unmapped ? ` (it doesn't line up with the window on screen, so don't point or click by its pixels; use visible words)` : size ? ` (${size[0]}×${size[1]} px; for draw or click_at give x, y in this image's pixels)` : '';
    return { content: [{ type: 'text', text: `Screenshot of ${what}${dims}.` }, await imageBlock(file, 'image/jpeg')] };
  }
  // target: "screen", "front" (the window you're working in), an app name ("browser", "Safari", "Figma"),
  // or "window:<id>" from list_windows. Apps that are open but hidden or minimised are brought forward.
  async function screenshot({ target = 'screen' } = {}, ctx) {
    const file = path.join(os.tmpdir(), `sidekick-${Date.now()}.jpg`);
    // Windows without the helper (or when it fails on the whole screen): PowerShell's screenshot below.
    const viaHands = process.platform === 'darwin' || (process.platform === 'win32' && HANDS);
    const t = String(target || 'screen').trim();
    const shot = viaHands ? await handsShot(file, t).catch((e) => { if (process.platform === 'win32' && t === 'screen') return null; throw e; }) : null;
    if (shot) return shot;
    if (process.platform === 'win32') {
      // DPI-aware (or scaled displays capture only the top-left part), shrunk to Claude's 1568 px cap, and the
      // file path passed by environment variable so odd characters in it can't break the script.
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
        "Add-Type -Name D -Namespace LittleBoyWin -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();'",
        '[LittleBoyWin.D]::SetProcessDPIAware() | Out-Null',
        '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
        '$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height',
        '[System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size)',
        '$s=[Math]::Min(1.0,1568.0/[Math]::Max($b.Width,$b.Height))',
        '$o=New-Object System.Drawing.Bitmap ([int]($b.Width*$s)),([int]($b.Height*$s))',
        "$g=[System.Drawing.Graphics]::FromImage($o);$g.InterpolationMode='HighQualityBicubic';$g.DrawImage($i,0,0,$o.Width,$o.Height)",
        '$o.Save($env:ROAMIES_SHOT,[System.Drawing.Imaging.ImageFormat]::Jpeg)',
        // Physical size, the image size and the screen's scale, so draw can turn its pixels into overlay points.
        "Write-Output ('{0} {1} {2} {3} {4}' -f $b.Width,$b.Height,$o.Width,$o.Height,([System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero).DpiX/96))",
      ].join(';');
      // -EncodedCommand (UTF-16LE base64): no quoting for Windows' command line to mangle.
      const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { env: { ...process.env, ROAMIES_SHOT: file } });
      if (r.err) throw new Error('Screen capture failed.');
      const [pw, ph, iw, ih, sc] = r.stdout.trim().split(/\s+/).map(Number);
      lastShot = pw && iw && sc ? { ...shotMap([0, 0, pw / sc, ph / sc], iw, ih), bounds: [0, 0, pw / sc, ph / sc], win: null, turn } : null;
      const data = (await fs.readFile(file)).toString('base64');
      fs.unlink(file).catch(() => {});
      return { content: [{ type: 'text', text: `Screenshot of the main display${iw ? ` (${iw}×${ih} px; for draw give x, y in this image's pixels)` : ''}.` }, { type: 'image', mediaType: 'image/jpeg', data }] };
    }
    if (!LINUX) throw new Error(`Screenshots aren't available on ${process.platform}.`);
    // Linux: the app takes it (the X screen, or the desktop's screenshot portal on Wayland), shrunk to Claude's cap,
    // and says what part of the desktop it covers, so draw can turn its pixels into places on screen.
    const res = await askShell({ type: 'screenshot', file });
    if (!res?.ok) { fs.unlink(file).catch(() => {}); throw new Error(res?.error || 'Screen capture failed.'); }
    const [iw, ih] = Array.isArray(res.pixels) ? res.pixels : [];
    const b = Array.isArray(res.bounds) && res.bounds.length === 4 ? res.bounds : null;
    lastShot = iw && ih && b ? { ...shotMap(b, iw, ih), bounds: b, win: null, turn } : null;
    const whole = t === 'screen' ? '' : ' (one app\'s window can\'t be captured alone on Linux, so this is the whole desktop)';
    return { content: [{ type: 'text', text: `Screenshot of the whole desktop${whole}${iw ? ` (${iw}×${ih} px; for draw give x, y in this image's pixels)` : ''}.` }, await imageBlock(file, 'image/jpeg')] };
  }

  // ---------- drawing on screen (the draw tool) ----------
  // The overlay plays a drawing a beat at a time; each beat's places are looked up just before it's sent, so a
  // walkthrough's next step is found on the screen as it is after the click. A drawing stays until it's cleared or the
  // screen changes: a new drawing in a later request replaces it (unless it edits it), the front window switching,
  // moving or closing clears it, so does a click there that changes what it shows (a link, button, tab, menu item, a
  // double-click that opens something: the user's or the agent's own), the page or document in it changing (another
  // address in a browser, another title elsewhere: keys, swipes and script-driven clicks too), and Esc or Clear all on
  // screen. All of it goes, cards too: they were about that screen. Screen marks also go at the end of a request that
  // drew nothing.
  // Parts (p1 …) stay editable meanwhile.
  const parts = createParts();
  // Pictures looked at with see_photo: a photo's labels are only drawn on one of these.
  const photos = createPhotos();
  const buttons = new Map(); // part id → the button's action, for when it's clicked
  const quizzes = new Map(); // part id → the quiz drawn there, to score what was clicked
  // Parts of drawings that go by themselves (the tour, the setup showcase): about no window, so switching windows keeps them.
  const loose = new Set();
  // Cards the user pinned (ink.js): the overlay keeps them through clears and window changes, so they're remembered here too.
  const pinned = new Set();
  const keepPinned = (id) => pinned.has(id);
  const forgetInk = () => { parts.clear(keepPinned); for (const m of [buttons, quizzes]) for (const id of [...m.keys()]) if (!pinned.has(id)) m.delete(id); for (const id of [...loose]) if (!pinned.has(id)) loose.delete(id); };
  const windowBound = () => parts.ids.some((p) => !loose.has(p));
  const ink = { waits: new Map(), turn: -1, active: 0, front: '', win: null, page: '', watch: null, checks: [] };
  const inkWait = (key, ms, signal) => new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); signal?.removeEventListener('abort', stop); ink.waits.delete(key); resolve(v); };
    const t = setTimeout(() => done('timeout'), ms), stop = () => done('stopped');
    // Already cut off before getting here: the abort event has fired, so it would wait the whole time.
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    ink.waits.set(key, done);
  });
  const clearScreenInk = (stop = false) => { parts.clearScreen(); for (const id of buttons.keys()) if (!parts.has(id)) buttons.delete(id); ui({ kind: 'agent', e: { type: 'ink_clear', screen: true, stop } }); };
  const clearAllInk = () => { forgetInk(); ui({ kind: 'agent', e: { type: 'ink_clear' } }); };
  // The window a drawing belongs to: the front window's id and place. Its title isn't part of it (a page updating
  // its title, a document being edited, isn't the screen changing).
  // Its rect and app too, so a click can be told to be in it.
  const frontWin = async () => {
    if (!HANDS) return null;
    const r = await runHands(['locate', 'front'], { timeout: 900 });
    try { const w = JSON.parse(r.stdout.trim().split('\n').pop() || '{}').window; return w ? { key: `${w.id}|${(w.bounds ?? []).map((v) => Math.round(v / 4)).join(',')}`, rect: w.bounds ?? null, app: w.app ?? '' } : null; } catch { return null; }
  };
  const frontKey = async () => (await frontWin())?.key ?? '';
  // What the front window shows: a browser's address (without the #part), else its title, less what changes on its
  // own ("(3) Inbox", "— Edited"). '' when it can't be read, which never counts as a change.
  const pageOf = ({ url, title } = {}) => (url ? String(url).replace(/#.*$/, '') : String(title ?? '').replace(/^\(\d+\)\s*/, '').replace(/\s+[—–-]\s+Edited$/i, '').trim());
  const frontPage = async () => {
    if (!HANDS) return '';
    const r = await runHands(['front'], { timeout: 900 });
    try { return pageOf(JSON.parse(r.stdout.trim().split('\n').pop() || '{}')); } catch { return ''; }
  };
  // The screen under the drawing changed: all of it fades (cards too), and the model is told nothing is there.
  function screenChanged(why) {
    forgetInk(); ink.front = ''; ink.win = null; ink.page = ''; watchClicks(false);
    for (const t of ink.checks) clearTimeout(t);
    ink.checks = [];
    ui({ kind: 'agent', e: { type: 'ink_stale' } });
    onInkGone(why);
  }
  // Has the page or document in its window changed since it was drawn?
  async function pageCheck() {
    if (!windowBound() || !ink.page || ink.active) return;
    const now = await frontPage();
    if (now && ink.page && now !== ink.page && windowBound()) screenChanged('page');
  }
  // When another window comes to the front, or that window moves or closes, the drawing no longer sits on what it was about.
  function watchStale() {
    if (!HANDS || ink.watch) return;
    ink.watch = setInterval(async () => {
      if (ink.active) return;
      if (!windowBound()) { clearInterval(ink.watch); ink.watch = null; watchClicks(false); return; }
      const [k, page] = await Promise.all([frontKey(), frontPage()]);
      if (!windowBound()) return;
      // Not read when it was drawn (the helper was slow): what's there now is what it's about.
      if (!ink.front && k) ink.front = k;
      if (!ink.page && page) ink.page = page;
      if (k && k !== ink.front) screenChanged('window');
      else if (page && page !== ink.page) screenChanged('page');
    }, 1500);
    ink.watch.unref?.();
  }
  // Steps that change what a window shows: the agent doing one is the screen changing under a drawing.
  const CHANGING = new Set(['click', 'click_text', 'press_button', 'key', 'click_at', 'choose']);
  const agentChangesScreen = () => { if (windowBound() && !ink.active) screenChanged('agent'); };
  const toClipboard = (text) => copyText(text, askShell);
  // How each kind of place is found. retry: just after a click, when a menu or dialog may still be opening.
  function lookups(spec, retry) {
    let live = null, shotOk = null, controls = null, fitQueue = null, wins = null;
    // The same words marked twice in a segment (a ring and a connect to it): one helper round trip.
    const seen = new Map();
    return {
      text(find) {
        const k = String(find).trim().toLowerCase();
        if (!seen.has(k)) seen.set(k, this.findText(find));
        return seen.get(k);
      },
      // Text read off the screen: words inside paragraphs, text in images and canvases, single characters (case
      // matters). Exact boxes; [] when it isn't there (or without the helper).
      async textAll(find) {
        if (!HANDS) return [];
        // The window the latest screenshot showed, when there's one from this request: the front app can change
        // between looking and drawing.
        const where = lastShot?.turn === turn && lastShot.win != null ? `window:${lastShot.win}` : spec;
        return (await hands('ocr-find', where, String(find), 'all').catch(() => null))?.matches ?? [];
      },
      async findText(find) {
        if (!HANDS) throw new Error('Finding words on screen needs the JARVIS V2 app; take a screenshot and give x, y instead.');
        // Text read off the screen: one match, or where each of several is, so the right one can be picked with within.
        const readOne = async () => {
          const all = await this.textAll(find);
          if (all.length > 1) throw new Error(`"${find}" appears ${all.length} times on screen (${all.slice(0, 4).map((o) => `in "${String(o.text).slice(0, 40)}"`).join(', ')}). Add within: {x, y, w, h} (screenshot pixels round the one you mean), or every: true for all of them.`);
          return all[0] ?? null;
        };
        // One character: read the screen first (labels rarely hold one letter, and the case matters).
        if (String(find).trim().length === 1) { const o = await readOne(); if (o) return o; }
        for (let k = 0; ; k++) {
          // "front" searches every window of the front app; text is often in a window behind the frontmost one.
          const res = await hands('find-text', spec, find, 'scroll').catch((e) => (k < (retry ? 4 : 0) ? { matches: [] } : Promise.reject(e)));
          const m = pickTextMatch(res.matches, find);
          if (m) return m;
          // Not a whole label: the exact words inside longer text, or in an image or canvas, read off the screen.
          const o = await readOne();
          if (o) return o;
          if (k >= (retry ? 4 : 0)) {
            const near = (res.matches ?? []).slice(0, 3).map((x) => `"${x.text.replace(/\s+/g, ' ').slice(0, 50)}"`).join(', ');
            throw new Error(`No button, label or heading reads "${find}"${near ? ` (it only appears inside longer text: ${near})` : ''}. Use the exact words shown on screen; if you don't know them, take a screenshot first.`);
          }
          await new Promise((r) => setTimeout(r, 400));
        }
      },
      async id(n) {
        if (!HANDS) throw new Error('read_window ids need the JARVIS V2 app; give x, y from a screenshot instead.');
        live ??= await liveControls(spec);
        const c = live(n);
        if (c.offscreen) throw new Error(`"${c.label || c.role}" is further down the page. Use its text instead; that scrolls to it.`);
        return c;
      },
      // A box guessed from screenshot pixels, fitted to what's really drawn there. The guesses of one beat come
      // together (its marks are found at once), so they go to the helper in one call.
      refine(rect) {
        if (!HANDS || spec === 'screen' && !lastShot) return Promise.resolve(null);
        return new Promise((resolve) => {
          fitQueue ??= { list: [] };
          fitQueue.list.push({ rect, resolve });
          fitQueue.timer ??= setTimeout(async () => {
            const q = fitQueue; fitQueue = null;
            // The window the screenshot was of: its own pixels, even where another window covers it now.
            const res = await hands('refine', JSON.stringify(q.list.map((x) => x.rect)), ...(lastShot?.win != null ? [`window:${lastShot.win}`] : [])).catch(() => null);
            q.list.forEach((x, i) => { const b = res?.boxes?.[i]; x.resolve(Array.isArray(b) && b.length === 4 ? b : null); });
          }, 0);
        });
      },
      // The controls on screen now (once per segment), for loops drawn from screenshot pixels to snap to.
      async snap(rect) {
        if (!HANDS || spec === 'screen') return null;
        controls ??= hands('ui', spec, 'controls').then((r) => (r.controls ?? []).filter((c) => !c.offscreen && c.bounds).map((c) => c.bounds), () => []);
        return snapRect(rect, await controls);
      },
      // The open windows' boxes, front to back (once per segment), for frames drawn round a whole window.
      windows() {
        if (!HANDS) return Promise.resolve([]);
        wins ??= hands('windows').then((r) => (r.windows ?? []).map((w) => w.bounds).filter(Array.isArray), () => []);
        return wins;
      },
      // The screenshot is checked once per segment (not for every point of a traced outline).
      async pixel(x, y) {
        if (!shotOk) {
          const problem = shotProblem(lastShot, turn);
          if (problem) throw new Error(problem);
          if (lastShot.win != null) {
            const now = await hands('locate', `window:${lastShot.win}`).catch(() => null);
            if (!sameBounds(now?.window?.bounds, lastShot.bounds)) throw new Error('That window moved or closed since the screenshot. Take a new screenshot first.');
          }
          shotOk = true;
        }
        const [w, h] = lastShot.size ?? [];
        if (w && h && (x < -2 || y < -2 || x > w + 2 || y > h + 2)) throw new Error(`${Math.round(x)}, ${Math.round(y)} is outside the screenshot (${w}×${h} px).`);
        return toScreen(lastShot, x, y);
      },
    };
  }
  // Fills in what cards fetch (photos, favicons) and does the actions, all checked by safety.mjs first.
  async function prepare(beats, t, notes) {
    const marks = beats.flatMap((b) => b.marks);
    // Safety first, before any fetching or acting.
    for (const m of marks) {
      if (m.kind === 'button' || m.action || m.kind === 'open' || m.kind === 'copy' || m.kind === 'type' || m.kind === 'handoff') {
        // Anything with a button (a ticket too) is checked as a button.
        const v = checkDrawAction({ kind: m.action ? 'button' : m.kind, url: m.url, text: m.text, action: m.action }, { allowActions: allowActions() });
        if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`);
      }
    }
    // Pictures and favicons are fetched all at once (each is a network round trip).
    await Promise.all(marks.map(async (m) => {
      if (m.kind === 'photo') {
        try { Object.assign(m, await photos.get(m)); } catch (e) { m.missing = true; notes.push(`No photo for ${m.query ?? 'that link'} (${e.message}); drew its frame and caption only.`); }
      } else if (m.kind === 'sources' || m.sources?.length) {
        m.sources = await Promise.all(m.sources.map(async (x) => ({ ...x, icon: checkDrawAction({ kind: 'favicon', url: x.url }).level === BLOCK ? null : await faviconFor(x.url).catch(() => null) })));
      }
    }));
    for (const b of beats) for (const m of b.marks) {
      if (m.kind === 'copy') { if (!(await toClipboard(m.text))) notes.push("Couldn't copy to the clipboard."); }
      else if (m.kind === 'open') { await tools.find((x) => x.name === 'open').execute({ target: m.url }); }
      else if (m.kind === 'handoff') onHandoff(m.task || m.text || m.label || 'a task');
      else if (m.kind === 'type') {
        if (!HANDS) throw new Error('Typing into apps needs the JARVIS V2 app.');
        const src = m.at.src, app = t === 'front' || t === 'screen' ? {} : { app: t };
        const steps = src.text != null ? [{ do: 'fill', field: src.text, text: m.text }]
          : src.id != null ? [{ do: 'click', id: m.at.live }, { do: 'type', text: m.text }]
            : [{ do: 'click_at', x: m.at.rect[0] + m.at.rect[2] / 2, y: m.at.rect[1] + m.at.rect[3] / 2, global: true }, { do: 'type', text: m.text }];
        await hands('act', JSON.stringify({ steps, ...app }));
        if (lastShot) lastShot.used = true;
      }
    }
  }
  // opts.fade: seconds after it finishes that the drawing goes by itself (the welcome tour).
  async function draw(args, ctx, opts = {}) {
    const problems = checkDraw(args);
    if (problems.length) throw new Error(problems.join('\n'));
    // Labels on a picture the model hasn't seen would be guesses: it looks first (see_photo), then draws.
    const unseen = photos.unseen(args.beats);
    if (unseen) throw new Error(unseen);
    const t = String(args.target || 'front'), spec = t === 'front' ? 'front' : t === 'screen' ? 'screen' : `app:${t}`;
    const id = ctx.toolCallId, edits = args.edit ?? [], notes = [], said = [];
    // Clicks and hovers in other apps can't be seen here (Wayland): the beats play one after another instead.
    const beats = (args.beats ?? []).map((b) => (POINTER_OK || !b.wait ? b : { ...b, wait: undefined }));
    if (beats.some((b, i) => b !== (args.beats ?? [])[i])) notes.push("This desktop doesn't let JARVIS V2 see clicks in other apps, so the beats played one after another instead of waiting for clicks.");
    for (const e of edits) if (e.do !== 'clear' && !parts.has(e.part)) throw new Error(`There's no ${e.part} on screen now${parts.ids.length ? ` (there is: ${parts.describe()})` : ' (nothing is drawn)'}. Draw it again instead.`);
    // A new drawing in a later request replaces the old one (cards too), unless it's editing what's there.
    if (ink.turn !== turn && !edits.length && parts.ids.length) clearAllInk();
    ink.turn = turn;
    for (const e of edits) if (e.do === 'erase') parts.remove(e.part); else if (e.do === 'clear') { parts.clear(); pinned.clear(); }
    // One segment per beat: each is sent as soon as its places are found, so the first marks draw while the rest
    // are still being looked up (each lookup is a helper round trip). after: it comes after a click or hover.
    const segs = beats.map((b, i) => ({ from: i, to: i + 1, after: i > 0 && !!beats[i - 1].wait }));
    if (!segs.length) segs.push({ from: 0, to: 0 });
    const drawn = [], shut = [];
    // Cut off (they spoke over it): the overlay stops too, or it keeps the caption up waiting for a click.
    const stopped = () => { if (ctx?.signal?.aborted) clearAllInk(); return 'Stopped.'; };
    // Where there's room for cards: the screen minus the front window; and what's on it, so names avoid covering words.
    const hasCards = beats.some((b) => b.marks.some((m) => CARDS.includes(m.kind)));
    const win = hasCards && HANDS ? (await hands('locate', 'front').catch(() => null))?.window?.bounds ?? null : null;
    const busy = lastRead?.turn === turn ? lastRead.controls.filter((c) => !c.offscreen && c.bounds).slice(0, 300).map((c) => c.bounds) : [];
    ink.active++;
    // Lookups are shared until a click or hover (then the screen may have changed, and words are retried a moment).
    let look = null;
    try {
      for (const [k, sg] of segs.entries()) {
        if (ctx?.signal?.aborted) return stopped();
        let seg;
        try {
          if (!look || sg.after) look = lookups(spec, sg.after);
          seg = await resolveTargets(beats.slice(sg.from, sg.to), look);
          // Typing needs the original place (its words or id) to act on; resolveTargets keeps it.
          seg.forEach((b, j) => b.marks.forEach((m, n) => { if (m.at) m.at.src = beats[sg.from + j].marks[m.from ?? n]?.at; }));
          await prepare(seg, t, notes);
        } catch (e) {
          if (!k) throw e;
          notes.push(`Stopped before beat ${sg.from + 1}: ${e.message}`);
          break;
        }
        // Cancelled while this step's places were looked up: it never shows.
        if (ctx?.signal?.aborted) return stopped();
        const ids = parts.assign(seg);
        drawn.push(...ids.map((p) => [p, parts.get(p)]));
        if (opts.fade) for (const p of ids) loose.add(p);
        // Only a few cards stay up at once (the overlay closes the oldest as each new one is drawn), so the oldest are
        // forgotten here too. Eight cards at once covered the screen, and the last one landed on top of the first.
        else for (const p of parts.trimCards(LIMITS.cardsShown, (q) => loose.has(q) || pinned.has(q))) { shut.push(p); buttons.delete(p); }
        for (const b of seg) for (const m of b.marks) if (m.action && m.part) buttons.set(m.part, m.action);
        for (const b of seg) for (const m of b.marks) if (m.kind === 'quiz' && m.part) quizzes.set(m.part, m);
        const out = seg.map((b, j) => ({ ...b, n: sg.from + j + 1, caption: plain(b.say), voiced: !!speak(b.say) }));
        said.push(...out.map((b) => b.caption));
        ui({ kind: 'agent', e: { type: 'draw', id, seg: k, beats: out, edits: k ? [] : edits, last: k === segs.length - 1, win, busy: k ? [] : busy, ...(opts.fade ? { fade: opts.fade } : {}) } });
        // The first beat must show; later ones queue behind it on the overlay without holding this up.
        if (!k) {
          const started = await inkWait(`${id}:start:0`, 15_000, ctx?.signal);
          if (started === 'stopped') return stopped();
          if (started === 'timeout') throw new Error("The drawing didn't show (the overlay isn't responding).");
        }
        const w = out.at(-1)?.wait;
        if (!w) continue;
        const n = out.at(-1).n, r = await inkWait(`${id}:wait:${n}`, w === 'click' ? 120_000 : 60_000, ctx?.signal);
        if (r === 'stopped') return stopped();
        notes.push(`Beat ${n}: ${r === 'timeout' ? `no ${w} within ${w === 'click' ? 2 : 1} minute${w === 'click' ? 's' : ''}, so I stopped there` : `${userName} ${r}`}.`);
        if (r === 'timeout') break;
        // They clicked: the screen has changed under the old screenshot.
        if (lastShot) lastShot.used = true;
        await new Promise((res) => setTimeout(res, 350));
      }
    } finally { ink.active--; }
    if (windowBound()) { [ink.win, ink.page] = await Promise.all([frontWin(), frontPage()]); ink.front = ink.win?.key ?? ''; watchStale(); if (ink.win) watchClicks(true); }
    const list = describeParts(drawn);
    if (shut.length) notes.push(`Only ${LIMITS.cardsShown} cards stay up at once, so the oldest closed as newer ones were drawn (${shut.join(', ')}).`);
    // The lines were already said (and captioned) as it drew. Said here, right before the reply is written, so the
    // reply doesn't say them again: models restated each step after a walkthrough even with the rule in the prompt.
    const spoken = said.filter(Boolean);
    const heard = spoken.length ? `Already said out loud as it drew: ${spoken.map((s) => `"${s}"`).join(' ')} Don't repeat or rephrase any of that in your reply: add nothing, or one short sentence they haven't heard yet (a question, or what comes after).` : '';
    // A quiz is answered on screen: without this, models asked the user to report their score.
    if (beats.some((b) => b.marks.some((m) => m.kind === 'quiz'))) notes.push(`${userName} answers the quiz by clicking and sees right or wrong on the card; how they did reaches you with their next message, so don't ask for their answers or score.`);
    return [drawn.length ? `Drew ${list}.` : edits.length ? 'Edited the drawing.' : 'Done.', ...notes, edits.length || drawn.length ? `On screen now: ${parts.describe() || 'nothing'}.` : '', heard].filter(Boolean).join(' ');
  }
  // From the overlay: a segment started drawing, a wait ended, a card was closed, a button was clicked.
  const inkEvents = {
    started: (id, seg) => ink.waits.get(`${id}:start:${seg}`)?.('started'),
    waitDone: (id, beat, result) => ink.waits.get(`${id}:wait:${beat}`)?.(['clicked', 'hovered', 'skipped'].includes(result) ? result : 'skipped'),
    closed: (part) => { parts.remove(String(part)); buttons.delete(String(part)); loose.delete(String(part)); pinned.delete(String(part)); },
    pinned: (part, on) => { if (!on) pinned.delete(String(part)); else if (parts.has(String(part))) pinned.add(String(part)); },
    button: (part) => buttons.get(String(part)) ?? null,
    // A quiz was answered on screen (the option clicked for each question): how it went, in words for the model.
    quizDone: (part, picks) => quizNote(quizzes.get(String(part)), picks),
    // A request ended: if it drew nothing, the marks from before it are done with.
    endRequest: () => { if (ink.turn !== turn && parts.screenCount) clearScreenInk(); },
    // Stop. Cancelling a request that drew: all of its drawing goes, diagrams and cards too, and the overlay stops
    // playing it. Otherwise (only the voice was still going) the screen marks go and the cards stay.
    stop: (cancelled = false) => {
      for (const done of [...ink.waits.values()]) done('stopped');
      if (cancelled && ink.turn === turn && parts.ids.length) clearAllInk(); else clearScreenInk(true);
    },
    // The user sent the whole drawing away (Esc): nothing is on screen any more.
    cleared: () => { for (const done of [...ink.waits.values()]) done('stopped'); forgetInk(); },
    // The app takes its own drawing away (the setup showcase, when its step is left): everything goes.
    clear: () => { for (const done of [...ink.waits.values()]) done('stopped'); clearAllInk(); },
    describe: () => parts.describe(),
    // The user clicked ({ x, y, role, app, acts } from the voice helper). In the drawing's window, or one of its app's
    // menu items: on something that does something, the drawing goes now; anywhere else in it, it goes if the page then
    // changes (a script-driven link). Not while a walkthrough waits for exactly that click.
    userClick: (c) => {
      if (!windowBound() || !ink.win) return watchClicks(false);
      if (ink.active || ink.waits.size) return;
      const [x, y, w, h] = ink.win.rect ?? [], inside = w > 0 && c.x >= x && c.x <= x + w && c.y >= y && c.y <= y + h;
      const menu = /^AXMenu(Bar)?Item$/.test(String(c.role)) && !!c.app && c.app === ink.win.app;
      if (!inside && !menu) return;
      if (c.acts) return screenChanged('click');
      for (const ms of [700, 1600]) ink.checks.push(setTimeout(() => pageCheck().catch(() => {}), ms));
    },
    copy: (text) => toClipboard(text),
    // A drawing the app makes itself (the welcome tour): the same checks and overlay as one from the model.
    show: (beats, id, opts) => draw({ beats }, { toolCallId: id }, opts),
  };

  const tools = [
    {
      name: 'take_screenshot',
      description: "Look at the user's screen. target: 'front' = just the window they're working in (best default when they say 'this' or 'here'), an app name like 'browser', 'Safari', 'Figma' or 'Notes' (works even if it's hidden behind other windows), 'window:<id>' from list_windows, or 'screen' for everything.",
      parameters: z.object({ target: z.string().optional() }),
      // The picture leaves this computer for the AI model, so the person is asked every time (see Batch 1 audit).
      permission: { level: 'observe', requiresApproval: true, description: 'Look at the screen (the picture goes to the AI model)' },
      execute: screenshot,
    },
    // The hands helper's tools: on macOS always (they explain what's missing), elsewhere when the helper is there.
    ...(process.platform === 'darwin' || HANDS ? [
      {
        name: 'list_windows', description: 'List the open app windows (app, title, id), front to back.',
        parameters: z.object({}),
        // Agent core: asks the hands helper for the window list and changes nothing.
        permission: { level: 'observe', requiresApproval: false, description: 'Read the open windows' },
        execute: async () => {
          const res = await hands('windows');
          return res.windows.map((w) => `window:${w.id}  ${w.app}${w.title ? ` — ${w.title}` : ''}${w.frontApp ? '  (frontmost app)' : ''}`).join('\n') || 'No windows open.';
        },
      },
      {
        name: 'read_window',
        description: "List the buttons, links, fields, checkboxes and other controls in an app's front window (id, role, label, value), plus the text on screen and the text scrolled out of view above and below it, so you can read a whole page without scrolling or a screenshot. Needed before act_in_app steps that use ids. To mark or click something by its visible words you don't need this: use draw or click_text with text. target: 'front', an app name, or 'browser'.",
        parameters: z.object({ target: z.string().optional() }),
        permission: { level: 'observe', requiresApproval: false, description: 'Read the controls and text of a window' },
        execute: async ({ target = 'front' }) => readWindow(target),
      },
      {
        name: 'act_in_app',
        description: "Do things in another app for the user: click, fill in forms, pick from dropdowns and date pickers, scroll, press keys. Steps run in order; put a whole task in one call. {do:'click_text', text} clicks a link, button or tab by its visible words (no read_window needed). {do:'fill', field, text} fills one text field: field is its label or placeholder as shown (or id), it replaces the text and checks it took; use one fill per field, never click a label and type. {do:'choose', field, option} picks an option in a dropdown, select menu, type-to-search box or picker: it opens it, types or scrolls through the list (hundreds of options, even lists that only load rows as they scroll) and picks; field is its label or id. Never scroll a dropdown list yourself. To go to a web address, use the open tool (instant), not the address bar. To search a site that has a search page (YouTube, Google, Amazon, Wikipedia…), open its search URL (e.g. https://www.youtube.com/results?search_query=…) instead of typing into its search box, unless the user asks you to use the box: then fill it (fill replaces any old search) and press return. Many identical buttons or fields (a Reply under every post): add near, words from that item (author or first words of the post), to click_text or fill and it uses the one belonging to that item, scrolling to it. {do:'scroll', direction:'down'|'up'|'left'|'right', amount, text or id} scrolls the page, or the list or panel under that text or control; needed only for content that loads as you scroll: {do:'scroll', direction:'down', to_end:true} keeps going until the feed stops loading more, in one step; then read_window lists everything that loaded. Things already on the page don't need scrolling: click_text, fill and draw find them anywhere on it and scroll there themselves. {do:'click', id}; {do:'key', key} e.g. 'return', 'tab', 'escape'; {do:'type', text} only when the cursor is already in a text field; {do:'click_at', x, y} pixels in your latest screenshot, last resort; {do:'wait', seconds}. Dates: fill the date field with the date as the page shows dates (e.g. 10/30/2026); if a calendar opens instead, choose the month and year, then click_text the day (its label often reads like 'Choose Friday, October 30th, 2026'). After the steps the result lists the window's controls and text as they are now (after scrolls too), with fresh ids and field values, so check them there instead of calling read_window again. Every item on a long page ('reply to each post'): scroll with to_end if it loads more, one read_window, then one act_in_app call doing every item with near. Never survey a page by scrolling and screenshotting, and never stop at the first screenful. Never submit payments, send messages or delete things unless the user clearly asked for exactly that; showing or pointing at a button is not a request to click it. Clicks on delete, pay, send or sign-out buttons always ask the user first, so when they asked you to click one, call act_in_app right away instead of asking in your reply; the app asks them.",
        parameters: z.object({
          target: z.string().optional(),
          steps: z.array(z.object({
            // read_window and take_screenshot aren't steps (the result already shows the window), but models put them
            // in anyway; they're dropped instead of failing the whole call.
            do: z.enum(['click_text', 'fill', 'choose', 'scroll', 'set', 'focus', 'click', 'type', 'key', 'click_at', 'wait', 'read_window', 'take_screenshot', 'screenshot']),
            id: z.number().int().optional(), field: z.string().optional(), text: z.string().optional(), option: z.string().optional(), near: z.string().optional(),
            key: z.string().optional(), direction: z.enum(['down', 'up', 'left', 'right']).optional(), amount: z.number().int().optional(), to_end: z.boolean().optional(),
            x: z.number().optional(), y: z.number().optional(), seconds: z.number().optional(),
          })).min(1).max(40),
        }),
        // Trusted at the host's default level, like typing in an app: risky clicks still ask inside the tool.
        permission: { level: 'trusted', requiresApproval: false, description: 'Click, fill and press keys in another app' },
        executionMode: 'sequential',
        execute: async ({ target = 'front', steps: given }, ctx) => {
          const asked = String(target || 'front');
          const steps = given.filter((s) => !['read_window', 'take_screenshot', 'screenshot'].includes(s.do));
          // Only reading steps (models sometimes send read_window here): read the window instead of failing the call.
          if (!steps.length) return readWindow(asked);
          if (!allowActions()) throw new Error(actionsOff);
          if (steps.some((s) => CHANGING.has(s.do))) agentChangesScreen();
          // "Type a web address into the browser's bar and press Return" is just opening a link: do that directly
          // (instant, and nothing can land in the wrong field) instead of clicking the bar and typing.
          const url = typedAddress(asked, steps);
          if (url) {
            const r = await tools.find((x) => x.name === 'open').execute({ target: url, app: /^(front|browser)$/i.test(asked) ? undefined : asked });
            return `${r} (went straight to the address instead of typing it)`;
          }
          // Stay on the exact window read for this request: an app can have several, and keystrokes must land in this one.
          const sameApp = lastRead?.turn === turn && (asked === 'front' || (lastRead.app ?? '').toLowerCase().includes(asked.toLowerCase()) || (asked.toLowerCase() === 'browser'));
          const t = sameApp ? `window:${lastRead.win}` : asked;
          // Ids up to the first click come from read_window; after a click the helper re-reads the page itself.
          const firstClick = steps.findIndex((s) => s.do === 'click' || s.do === 'click_text');
          const upTo = firstClick < 0 ? steps.length : firstClick + 1;
          const spec = t === 'front' || t.startsWith('window:') ? t : `app:${t}`;
          const live = steps.slice(0, upTo).some((s) => s.id != null) ? await liveControls(spec) : null;
          const mapped = [];
          for (const [i, s] of steps.entries()) {
            if (s.do === 'click_at' && s.x != null && s.y != null) { const [x, y] = await shotPoint(s.x, s.y); mapped.push({ ...s, x, y, global: true }); }
            else if (live && i < upTo && s.id != null) { const c = live(s.id); mapped.push({ ...s, id: c.id, label: c.label }); }
            else mapped.push(s);
          }
          // Delete, pay, send, sign out: ask first, whatever the request was. The helper refuses these clicks without it.
          if (allowedClicks.turn !== turn) allowedClicks = { turn, keys: new Set() };
          const appName = sameApp && lastRead.app ? lastRead.app : asked;
          const inThisPlan = new Set(); // one plan acts in one window, so its own steps share an Allow even when the app isn't known yet
          for (const s of mapped) {
            const label = s.do === 'click_text' ? s.text : s.do === 'click' ? s.label : s.do === 'choose' ? s.option : null;
            if (label && isRiskyClick(label)) {
              const kind = riskyKind(label);
              // "front" or "browser" could be a different app by the next call, so those aren't remembered past this plan.
              const key = /^(front|browser)$/i.test(appName) ? null : `${appName.toLowerCase()}|${kind}`;
              if (!inThisPlan.has(kind) && !(key && allowedClicks.keys.has(key))) {
                const where = appName === 'front' ? '' : ` in ${appName}`;
                const covers = key ? ` Allow covers every "${kind}" click there for the rest of this request.` : '';
                if (!(await confirm(`Click "${label}"${where}? It could delete, pay, send or sign out.${covers}`, ctx))) {
                  throw new Error(`${userName} said no, so I didn't click "${label}" (nothing after it ran either).`);
                }
                inThisPlan.add(kind);
                if (key) allowedClicks.keys.add(key);
              }
              s.confirmed = true;
            }
            delete s.label;
          }
          const plan = { steps: mapped, ...(t === 'front' ? {} : t.startsWith('window:') ? { window: +t.slice(7) } : { app: t }) };
          const act = () => hands('act', JSON.stringify(plan));
          let res;
          try {
            try { res = await act(); }
            catch (err) {
              // The app isn't open yet: open it (the same check as the open tool) and go on, instead of a round trip.
              if (plan.app && /No matching window/.test(String(err?.message ?? err)) && await launchApp(plan.app, hands)) { res = await act(); return finish(res); }
              // The window read earlier closed (a date picker or popup): use the app's front window instead.
              if (!plan.window || !/No matching window/.test(String(err?.message ?? err))) throw err;
              delete plan.window;
              if (asked !== 'front' && lastRead?.app) plan.app = lastRead.app;
              res = await act();
            }
          } finally {
            if (lastShot && mapped.some((s) => s.do !== 'wait')) lastShot.used = true;
          }
          return finish(res);
          function finish(res) {
            if (!res.controls) return `In ${res.window.app}: ${res.done.join(', ')}.`;
            lastRead = { win: res.window.id, app: res.window.app, controls: res.controls, turn };
            return `In ${res.window.app}: ${res.done.join(', ')}.\nNow showing: ${res.window.title || res.window.app}\n${controlList(res.controls, res.texts)}`;
          }
        },
      },
    ] : []),
    {
      name: 'draw',
      description: `Draw on the user's screen while you talk. Your Roamie turns into its cursor and draws with its tip, each beat's marks paced to its spoken line (also shown as a caption). One call holds a whole explanation or walkthrough.
beats: [{say, marks, wait?}]. say: one short line, under 20 words, spoken and captioned while that beat's marks draw, so your reply after draw never repeats or rephrases it (no restating the steps). Keep 1 to 4 marks per beat, in the order you mention them.
Places (at, to, tie), best first: {text: the exact words shown on screen} (exact bounds, scrolls to it; target 'screen' searches every app; also words inside paragraphs, text in images or canvases, and a single character, which matches case); add every: true to mark every place that text appears (each letter s, each mention of a word), one mark per place, and within: {x, y, w, h} (screenshot pixels, x, y the centre) to keep to one part of the screen (every s in one sentence); {id} from read_window, for controls without words; {x, y, w, h} pixels in your latest screenshot, for icons, shapes and areas without words: x, y is the thing's centre, and w, h its whole width and height; the box is then fitted to what's really drawn there, so a close guess is enough.
Which mark: one control they should click: target (with wait 'click' in a walkthrough); one thing to notice: ring (follows its shape; r sets the corner radius); a small spot or icon: point; a region or panel: frame; key words: underline (outdated ones: strike); right or wrong: check, cross; order of steps: num; a name beside something: label (text) or label on any mark; how two things relate: connect (at → to); an odd-shaped group: trace (points); scroll here: scroll (dir); one thing above all else: spotlight (sparingly); something to hover: hover with wait 'hover'; big words: write (text, size).
Walkthroughs ("how do I…"): one beat per step, each a target on that step's control with label and wait 'click'; the next step is found after they click, on the screen as it is then.
Explanations that a picture makes clearer go on cards beside the window (tie connects a card to what it explains; every card can take a title): card (heading, text, items, sources), note (text, tone), list (title, items), clip (title, text), sources ([{name, url}]), legend (keys [{tone, text}]).
photo (query: a thing with a Wikipedia page, or url; text = caption). To name its parts add labels [{text, x, y}], x and y as fractions of the picture from its top left (0 to 1): only after see_photo has shown you that same picture, never from memory.
Numbers: bars (bars [{label, value, tone}], unit) compares amounts; graph (x_range, y_range, plots [{points, tone, label}], dots [{x, y, label}]) is for curves and change over time; timeline (events [{when, text}]) for dates. table (columns [headings], rows [[one cell per column]], up to ${LIMITS.columns} by ${LIMITS.rows}) compares things side by side: the first column names each row, cells stay short, and a cell of exactly "yes" or "no" is drawn as a tick or a cross.
flow (nodes [{id, text, shape: box|round|diamond, tone}], links [{from, to, label, flow}] by node id, dir: down|right) for a process, cause and effect or a decision: round for a start or an end, diamond for a question, flow: true runs moving dots along a link (what travels: data, blood, current). Up to ${LIMITS.nodes} nodes, a few words each; it lays itself out.
map (region: world, a continent, or country names with commas between; shade [{name, tone}] colours countries in; pins [{name, lat, lon}]; routes [{from, to}] between pins by name). Country outlines only, no streets: cities, states and very small countries have no outline, so mark them with pins. This is not a map engine: game maps (Erangel, Miramar), street maps and places that are not real countries have no outline here, so draw those with canvas instead of a map (never tell the user the drawing is not possible). Without region it fits what is shaded and pinned.
canvas (shapes [{do: area|line|dot|text, points [[x, y], …], text, tone, color, intensity, width}], aspect, title) draws anything the country outlines do not have: a game map (Erangel, Miramar), an invented island or place, a floor plan, a sketch of your own. points are fractions of the drawing from its top left, 0 to 1 (x right, y down), so the same numbers work at any size and the card stays right if they resize it. area fills a closed shape (3 points or more, drawn in its color), line draws a stroke (2 or more, width sets its thickness, traced as it appears), dot marks a place (1 point, with a text shape beside it for its name), text writes words at its point. Give the whole picture in one canvas, in order: the sea or land areas first, then rivers and roads as lines, then towns as dots with names. A game map is a guess of its shape, so say it is an approximation.
math (steps [{tex, note}]) writes worked maths one step at a time. tex: one line of LaTeX per step (\\frac{a}{b}, \\sqrt{x}, x^{2}, x_{1}, \\left( \\right), \\text{words}, Greek, \\times \\cdot \\pm \\le \\ne \\approx \\pi \\infty; no \\begin, & or \\\\ line breaks); note: a few plain words on what changed. geometry (vertices [{id, x, y}] in your own units with y up, lines [{from, to, label, dash}], angles [{at, from, to, label}] with at the corner, circles [{at, r, label}]) for triangles, circles and angles.
molecule (smiles, label) for chemistry. model (parts [{shape: box|sphere|cylinder|cone|torus, at [x,y,z], size [x,y,z], rot [deg x,y,z], tone, color, label, motion, planet, land}] within about -1 to 1, title) for objects and machines, each part in its own color if it has one (a gold Sun beside a blue Earth). A sphere can be a planet: planet: true draws the world's real continents on that sphere in land (a hex, green by default) over its color, the sea, so the Earth is {shape: 'sphere', color: '#2f6fd0', planet: true}; the continents turn with it. motion {do: spin|orbit|slide|pulse, axis: x|y|z, around [x,y,z], to [x,y,z], secs} makes a part move to show how the thing works: slide goes from at to "to" and back (a piston), orbit circles the point "around" (a planet, a crank pin), spin turns it in place (a round part spinning on its own axis looks still, so spin a box or orbit one round it), pulse swells and shrinks (a heart).
quiz (questions [{text, options: 2 to 4, answer: the right option word for word, explain}], up to ${LIMITS.questions}) for "test me": they answer by clicking and see right or wrong at once, and their score comes to you with their next message, so say a line and stop: never ask the questions in words too, or ask them for their answers or score.
Actions: type (text into the field at; needs actions allowed), copy (text to the clipboard), open (url), handoff (task), button (text + action {do: ask|open|copy, value}: a likely next step they can click), emote (name: hype, wave, upset, remind, motivate), sfx (name). tone: accent, teal, amber, coral, lilac, sky, lime, red, white.
color is the real colour of a thing instead of the app's tones: any name the user would say (black, white, gray, red, crimson, orange, gold, yellow, olive, green, darkgreen, lime, teal, turquoise, aqua, cyan, blue, navy, dodgerblue, skyblue, indigo, purple, violet, magenta, pink, brown, tan, beige, silver…), a hex like #2f6fd0 (or #abc, or #000), or rgb(47, 111, 208). It goes on a screen mark, on a card as a whole, or on any piece of one (a bar, a plot line, a dot, a node, a legend key, a shaded country, a route, a geometry line or circle, a part of a model). It wins over tone and is drawn in five shades of itself, so it stays readable; use it when the colour is the point (a black cat, a green leaf, a blue sea, a gold Sun, red blood) and leave both off otherwise.
intensity is how strong that colour is, 0 to 100: 100 (the default) is the colour itself, 40 a pale, quiet version of it, 0 barely there. Put it on the mark to dim everything it draws, or on one piece to dim just that piece (a dark green land over a pale blue sea).
A drawing stays until the user clears it or the window changes; your next drawing replaces it. At most ${LIMITS.cardsShown} cards show at once (one more closes the oldest), so make a point with the fewest cards. Every drawn piece gets an id (p1, p2 …) in the result. To change what's drawn ("make that red", "move it left", "never mind"): edit [{do: recolor|move|erase|clear, part, tone, color, dx, dy}] with no beats (recolor takes tone or color). Up to 12 beats, 40 marks each.${POINTER_OK ? '' : " On this desktop (Wayland) clicks and hovers in other apps can't be seen: never use wait; beats play one after another, so say each step's line in an order that reads well without pausing."}`,
      parameters: DrawArgs,
      // Drawing is the assistant's own channel: assist, not trusted. Typing and opening from a mark still need the
      // actions toggle (checkDrawAction), which is the setting that governs them.
      permission: { level: 'assist', requiresApproval: false, description: 'Draw on the screen (typing/opening needs actions allowed)' },
      executionMode: 'sequential', timeoutMs: 30 * 60_000,
      execute: draw,
    },
    {
      name: 'see_photo',
      description: "Look at a picture before naming its parts. Give the same query (a thing with a Wikipedia page) or url you will give draw's photo mark: you get that picture back, so you can see where each part is. Needed once before a photo with labels; a photo without labels doesn't need it.",
      parameters: z.object({ query: z.string().max(100).optional(), url: z.string().max(2000).optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Look at a picture from the web' },
      execute: async ({ query, url }) => {
        const p = await photos.see({ query, url });
        return { content: [
          { type: 'text', text: `This is the picture a photo mark with ${url ? 'this url' : `query "${query}"`} shows${p.title ? ` (${p.title})` : ''}. To name its parts, draw that photo with labels [{text, x, y}]: x and y are fractions of this picture, x from 0 at its left edge to 1 at its right, y from 0 at its top to 1 at its bottom. Put each point on the middle of the part it names, and only name parts you can see here.` },
          { type: 'image', mediaType: p.mediaType, data: p.data },
        ] };
      },
    },
    {
      name: 'read_file', description: 'Read a text file (UTF-8) inside your allowed folders. Paths may start with ~. Files with passwords or keys are off limits.',
      parameters: z.object({ path: z.string() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read a text file' },
      execute: async ({ path: p }) => clip(await fs.readFile(allowed(checkFileRead(at(p), HOME)), 'utf8'), 60_000),
    },
    {
      name: 'list_files', description: 'Browse the files and folders in a directory inside your allowed folders. Folders end with /. Supports Arabic and English names.',
      parameters: z.object({ dir: z.string() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Browse files and folders' },
      execute: async ({ dir }) => {
        const d = allowed(checkFileRead(at(dir), HOME));
        const ents = await fs.readdir(d, { withFileTypes: true });
        const lines = ents.slice(0, 400).map((e) => (e.isDirectory() ? e.name + '/' : e.isSymbolicLink() ? e.name + '@' : e.name));
        return (lines.join('\n') || '(empty)') + (ents.length > 400 ? `\n…and ${ents.length - 400} more` : '');
      },
    },
    {
      name: 'search_files', description: 'Search file contents under a specific folder inside your allowed folders for a text pattern (regex). To find files by name or extension, use find_files.',
      parameters: z.object({ pattern: z.string(), dir: z.string() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Search inside file contents' },
      execute: async ({ pattern, dir }) => {
        const d = allowed(checkFileRead(at(dir), HOME));
        // Preserve the "no whole-home recursive search" guard (privacy prompts) while staying in allowed folders.
        allowed(checkRead(at(dir), HOME, { recursive: true }));
        // -e and -- keep a pattern like "--pre=cmd" from being read as an option (rg --pre runs programs).
        let r = await run('rg', ['-n', '--max-count', '5', '--max-columns', '200', '-e', pattern, '--', d]);
        if (r.err?.code === 'ENOENT') r = await run('grep', ['-rnI', '-m', '5', '-E', '-e', pattern, '--', d]);
        return clip(r.stdout || 'No matches.', 12_000);
      },
    },
    {
      name: 'write_file', description: 'Create or overwrite a text file (UTF-8) inside your allowed folders (missing folders are made). Overwriting an existing file asks first. Requires explicit approval for each operation.',
      parameters: z.object({ path: z.string(), content: z.string() }), executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Create or overwrite a text file' },
      execute: async ({ path: p, content }, ctx) => {
        if (!allowActions()) throw new Error(actionsOff);
        p = at(p);
        // Must stay inside allowed user folders and be symlink-safe.
        allowed(checkFileDest(p, HOME, { allowReplace: true }));
        const exists = await fs.stat(expand(p)).then(() => true, () => false);
        const v = checkWrite(p, HOME, { exists, own });
        const f = allowed(v);
        // The executor already asked for this exact write (fingerprint-bound) when the core is on: don't ask twice.
        if (v.level === ASK && !ctx?.approved && !(await confirm(v.reason, ctx))) throw new Error(`${userName} said no, so I didn't write ${p}.`);
        await fs.mkdir(path.dirname(f), { recursive: true });
        await fs.writeFile(f, content, 'utf8');
        return `Wrote ${content.length} characters to ${f}.`;
      },
    },
    {
      name: 'run_command', description: `Run a shell command in ${where} and return its output. Use it for what the other tools can't do (counting, sorting, wc, mdfind, git, moving or copying); to open a file, folder, app or link use the open tool, which needs no yes. Prefer write_file for creating or editing files (several files: one write_file call each, in the same turn); never edit with sed -i or tee, and never make files in a shell loop (for/while), which always needs a yes. A > redirect into a new file is fine; overwriting an existing file, and commands that change things, make the user confirm first, which is slow.`,
      parameters: z.object({ command: z.string() }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Run a shell command' },
      executionMode: 'sequential', timeoutMs: 190_000, // up to 2 min to answer, then the 60 s run
      execute: async ({ command }, ctx) => {
        if (!allowActions()) throw new Error(actionsOff);
        const v = classifyCommand(command, HOME, { exists: existsSync, cwd: workdir, own });
        if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason} Don't try to get around this; tell ${userName} what you wanted to do instead.`);
        if (v.level === ASK && !ctx?.approved && !(await confirm(`Run \`${command.length > 70 ? command.slice(0, 67) + '…' : command}\`?${v.reason ? ' ' + v.reason : ''}`, ctx))) {
          throw new Error(`${userName} said no, so the command didn't run.`);
        }
        const [sh, shArgs, shOpts] = shellFor(command);
        const r = await run(sh, shArgs, { ...shOpts, cwd: workdir, env: { ...process.env, ...GIT_SAFE } });
        const out = clip((r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : '')).trim() || '(no output)', 12_000);
        if (r.err && r.err.code !== 0) throw new Error(`Exit ${r.err.code ?? r.err.signal}\n${out}`);
        return out;
      },
    },
    // A terminal that can only look: one allowlisted read-only command, run with no shell, under a time and size limit.
    {
      name: 'run_diagnostic', description: `Check ${THIS_COMPUTER} with one read-only command and show ${userName} the command with its output. Only these run: pwd, whoami, uptime, uname (-a -s -r -m -n), df (-h -k -P), free (-h -m -g), ls (-l -a -h -1 -la -al -lh -lah), ps (-e -f -A -ef -ax). There is no shell: no pipes, redirects, chaining, scripts or sudo, no paths, and nothing is changed. Use it for a quick look at the system (version, disk, memory, uptime, processes); for files use list_files or read_file. In your reply: one short sentence on what it means, then a line starting with "- " naming the command, then its output exactly as it came back inside a \`\`\` block (so the command and its result show on the answer card); add nothing to the output. A command that isn't on this computer says so: say that, don't try another way. It is stopped after 5 seconds and returns at most 8,000 characters.`,
      parameters: z.object({ command: z.enum(DIAGNOSTIC_NAMES), args: z.array(z.string().max(12)).max(3).optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Run one read-only diagnostic command' },
      execute: async ({ command, args }) => runDiagnostic({ command, args }, { cwd: workdir }),
    },
    // Applications on Linux: what's installed, which one a name means, what's running, and starting a known one.
    // Reading is free (observe); starting is trusted and always asks first, and only an installed app can be named.
    ...(LINUX ? [
      {
        name: 'list_apps',
        description: `List the apps installed on this computer (Linux), with the name each shows in the menus and its id. Use it when ${userName} asks what's installed, or to find the exact name or id for launch_app. Background helpers and apps the menus hide are left out.`,
        parameters: z.object({ limit: z.number().int().min(1).max(500).optional() }),
        permission: { level: 'observe', requiresApproval: false, description: 'List the installed applications' },
        execute: async ({ limit = 150 } = {}) => {
          const all = appCatalog(await desktopApps());
          if (!all.length) return 'No apps are installed in the places this computer keeps them.';
          const shown = all.slice(0, limit);
          return `${all.length} apps installed:\n${shown.map(appLine).join('\n')}${all.length > shown.length ? `\n…and ${all.length - shown.length} more.` : ''}`;
        },
      },
      {
        name: 'find_app',
        description: `Find an installed app by name (part of the name is enough, in any language it's listed in) and get its id for launch_app. Read-only: it starts nothing.`,
        parameters: z.object({ name: z.string().max(80) }),
        permission: { level: 'observe', requiresApproval: false, description: 'Search the installed applications by name' },
        execute: async ({ name } = {}) => {
          const hits = searchApps(await desktopApps(), name);
          if (!hits.length) return `No installed app matches "${String(name ?? '').slice(0, 60)}". Call list_apps to see what is installed.`;
          return `${hits.length === 1 ? 'One app matches' : `${hits.length} apps match`}:\n${hits.map(appLine).join('\n')}`;
        },
      },
      {
        name: 'running_apps',
        description: `List the installed apps that are open right now on this computer (Linux), with their process ids. Read-only: it starts, focuses and closes nothing.`,
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: "List the installed apps that are running" },
        execute: async () => {
          const list = await runningApps(await desktopApps());
          if (!list.length) return 'Nothing from the app menus is running right now.';
          return `Running now:\n${list.map((r) => `${appLine(r.app)} (pid ${r.pid})`).join('\n')}`;
        },
      },
      {
        name: 'launch_app',
        description: `Start an app that is installed on this computer (Linux), by the name the menus show or its id (find_app or list_apps gives it). Only installed apps start this way: never a file, a path, a script or a command, and there are no arguments to pass. ${userName} is asked first, every time. For a website, a file or a folder use open instead.`,
        parameters: z.object({ app: z.string().max(80) }),
        executionMode: 'sequential',
        permission: { level: 'trusted', requiresApproval: true, description: 'Start an installed application' },
        execute: async ({ app: wanted }, ctx) => {
          // Checked before asking, so nobody is asked to allow a command or a path.
          const v = checkAppTarget(wanted);
          if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason} Don't look for another way; tell ${userName} what you wanted to open instead.`);
          const list = await desktopApps();
          const { app, matches } = resolveApp(list, wanted);
          if (!app) {
            if (matches.length > 1) throw new Error(`There's more than one app like "${wanted}": ${matches.slice(0, 6).map(appLine).join(', ')}. Ask which one, then start it by its id.`);
            throw new Error(`There's no app called "${wanted}" on ${THIS_COMPUTER} (not installed, or it has another name). Don't look for it another way; tell ${userName} and carry on.`);
          }
          if (!ctx?.approved && !(await confirm(`Open ${app.name}?`, ctx))) throw new Error(`${userName} said no, so ${app.name} wasn't opened.`);
          const wasOpen = (await runningApps(list)).some((r) => r.app.id === app.id);
          const { via } = await launchInstalledApp(app.id, { apps: list });
          return `Launched ${app.name} (${app.id})${via === 'gtk-launch' ? ' with gtk-launch' : ''}.${wasOpen ? ' It was already open, so this brought another window or moved it forward.' : ''}`;
        },
      },
      {
        name: 'system_status',
        description: `Read the current status of ${THIS_COMPUTER} (Linux): CPU use and temperature (if a sensor reports it), RAM and swap, disk space, battery and charging (if there is one), system/uptime, and the processes using the most CPU and memory. Read-only; nothing is changed, started or stopped. If something can't be read (no battery, no temperature sensor), it says so clearly.`,
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'Read system status and resource usage' },
        execute: async () => {
          const out = await getSystemStatus();
          showSystem(out);
          return out.text;
        },
      },
      {
        name: 'screen_capture',
        description: `Capture the screen or a chosen window/area on ${THIS_COMPUTER} (Linux) through the XDG Desktop Portal. The desktop asks the user to allow or choose what to share before every capture (no hidden or background capture). Shows the captured image in JARVIS V2, optionally extracts text with local OCR if available (Arabic/English when installed), and returns the image and extracted text so you can analyze what's on screen and answer questions about it. Images and extracted text are not saved by default (temporary capture is deleted after use). If the portal or OCR is unavailable, it explains why clearly.`,
        parameters: z.object({
          interactive: z.boolean().optional().describe('If true (default), the portal lets the user choose screen, window, or area and consent. If false, requests a non-interactive capture when the desktop allows it.'),
          ocr: z.boolean().optional().describe('If true (default), try to extract on-screen text using local OCR when available.'),
          question: z.string().optional().describe('Optional: the specific question to answer about what is shown (used to focus your analysis of the returned image/text).'),
        }),
        permission: { level: 'observe', requiresApproval: true, description: 'Capture screen or window via desktop portal (user consent required each time)' },
        execute: async ({ interactive = true, ocr = true, question } = {}) => {
          const cap = await captureViaPortal({ askShell, interactive: interactive !== false });
          if (!cap.ok) throw new Error(cap.error || 'Screen capture failed.');
          let ocrResult = null;
          let dataUrl = null;
          try {
            dataUrl = await readImageDataUrl(cap.file, 'image/jpeg');
            if (ocr) ocrResult = await ocrImage(cap.file, { preferred: ['ara', 'eng'] });
          } finally {
            await removeTemp(cap.file);
          }
          ui({ kind: 'screen_capture', image: dataUrl, ocr: ocrResult, question: question || null, at: Date.now() });
          const parts = [
            'Captured screen image is shown in JARVIS V2 and included below for analysis.',
            question ? `Question: ${question}` : null,
            screenAnswerText({ ocr: ocrResult, ocrEnabled: !!ocr }),
            'Do not save the image or extracted text. Use them only to answer the user about what is shown.',
          ].filter(Boolean);
          const content = [{ type: 'text', text: parts.join('\n\n') }];
          if (dataUrl) content.push({ type: 'image', url: dataUrl });
          return { content };
        },
      },
      {
        name: 'screen_ocr',
        description: `Capture the screen or a chosen window/area on ${THIS_COMPUTER} (Linux) through the XDG Desktop Portal and extract visible text locally (OCR). Uses local tesseract when installed (Arabic/English when language packs are available). The desktop asks the user to allow or choose what to share before every capture. Shows the capture in JARVIS V2. Nothing is saved by default. If portal or OCR is unavailable, returns a clear reason.`,
        parameters: z.object({
          interactive: z.boolean().optional().describe('If true (default), let the user choose screen, window, or area.'),
        }),
        permission: { level: 'observe', requiresApproval: true, description: 'Capture screen via portal and extract text locally (OCR)' },
        execute: async ({ interactive = true } = {}) => {
          const det = await detectTesseract();
          const cap = await captureViaPortal({ askShell, interactive: interactive !== false });
          if (!cap.ok) throw new Error(cap.error || 'Screen capture failed.');
          let ocrResult = null;
          let dataUrl = null;
          try {
            dataUrl = await readImageDataUrl(cap.file, 'image/jpeg');
            ocrResult = det.ok ? await ocrImage(cap.file, { preferred: ['ara', 'eng'] }) : { ok: false, error: det.reason };
          } finally {
            await removeTemp(cap.file);
          }
          ui({ kind: 'screen_capture', image: dataUrl, ocr: ocrResult, at: Date.now() });
          return screenAnswerText({ ocr: ocrResult, ocrEnabled: true });
        },
      },
    ] : []),
    // Linux Computer Control tools (V2.1): AT-SPI2, input simulation, OCR, D-Bus integration
...(LINUX ? [
      {
        name: 'linux_list_apps',
        description: 'List running applications on Linux via AT-SPI2 accessibility bus. Returns app name, path, PID, toolkit, and version.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'List accessible applications on Linux' },
        execute: async () => {
          const driver = await getSharedATSPIDriver();
          const apps = await driver.getApplicationList();
          return apps.length
            ? apps.map(a => `${a.name} (pid ${a.pid}) [${a.toolkitName}] ${a.path}`).join('\n')
            : 'No accessible applications found.';
        },
      },
      {
        name: 'linux_list_windows',
        description: 'List open windows on Linux via AT-SPI2. Returns window title, app name, bounds, and states.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'List open windows on Linux' },
        execute: async () => {
          const driver = await getSharedATSPIDriver();
          const windows = await driver.getWindowList();
          return windows.length
            ? windows.map(w => `${w.appName}: ${w.title} @ ${w.bounds.x},${w.bounds.y} ${w.bounds.width}x${w.bounds.height} [${w.states.join(', ')}]`).join('\n')
            : 'No windows found.';
        },
      },
      {
        name: 'linux_find_element',
        description: 'Find an accessible UI element on Linux by role, name, description, states, or attributes. Returns element path, bounds, actions, and properties.',
        parameters: z.object({
          role: z.string().optional().describe('AT-SPI role, e.g., ROLE_PUSH_BUTTON, ROLE_TEXT, ROLE_COMBO_BOX'),
          name: z.string().optional().describe('Element name (partial match, case-insensitive)'),
          description: z.string().optional().describe('Element description'),
          states: z.array(z.string()).optional().describe('Required states, e.g., STATE_VISIBLE, STATE_ENABLED'),
          attributes: z.array(z.string()).optional().describe('Required attributes as key=value pairs, e.g. ["class=button"]'),
          applicationName: z.string().optional().describe('Limit search to this application'),
          index: z.number().int().optional().describe('Nth match (0-based)'),
        }),
        permission: { level: 'observe', requiresApproval: false, description: 'Find accessible UI element on Linux' },
        execute: async (criteria) => {
          const driver = await getSharedATSPIDriver();
          const elements = await driver.findElements(criteria);
          if (!elements.length) return 'No matching elements found.';
          return elements.map((el, i) => 
            `${i}. ${el.role}: "${el.name}" @ ${el.coordinates ? `${el.coordinates.x},${el.coordinates.y} ${el.coordinates.width}x${el.coordinates.height}` : 'no bounds'} actions: [${el.actions.join(', ')}] path: ${el.path}`
          ).join('\n');
        },
      },
      {
        name: 'linux_click_element',
        description: 'Click an accessible UI element on Linux by criteria (role, name, etc.). Uses AT-SPI2 to find the element and input simulation to click it.',
        parameters: z.object({
          role: z.string().optional(),
          name: z.string().optional(),
          description: z.string().optional(),
          states: z.array(z.string()).optional(),
          attributes: z.array(z.string()).optional().describe('Required attributes as key=value pairs, e.g. ["class=button"]'),
          applicationName: z.string().optional(),
          index: z.number().int().optional(),
          button: z.enum(['left', 'right', 'middle']).optional().default('left'),
          verify: POST_ACTION_VERIFY_SCHEMA,
        }),
        // Same level as act_in_app (the same act on another platform); a risky label still asks here.
        permission: { level: 'trusted', requiresApproval: false, description: 'Click a UI element on Linux desktop' },
        execute: async ({ verify, ...criteria }, ctx) => {
          const driver = await getSharedATSPIDriver();
          const { getInputSimulator } = await import('./computer-control/input-simulation.mjs');
          const input = await getInputSimulator();
          await guardDesktopInput(driver);
          const element = await driver.findElement(criteria);
          if (element?.applicationName) {
            const everdict = checkLinuxInputTarget(element.applicationName);
            if (everdict?.level === BLOCK) throw new Error(everdict.reason);
          }
          if (!element) throw new Error('Element not found');
          if (isRiskyClick(element.name) && !(await confirm(`Click "${element.name}"? It could delete, pay, send or sign out.`, ctx))) {
            throw new Error(`${userName} said no, so I didn't click "${element.name}".`);
          }
          let message = '';
          // The click itself, kept as a function so a verification retry re-reads the element and
          // acts on what is there now instead of a stale handle.
          const performClick = async () => {
            const current = (await driver.findElement(criteria)) || element;
            // Wayland gives apps no screen offsets: every element reports 0,0, so a synthesized click
            // would land at the window's corner. Ask the element to activate itself instead.
            const noOffsets = !!process.env.WAYLAND_DISPLAY || /wayland/i.test(process.env.XDG_SESSION_TYPE || '');
            const own = current.actions?.find((a) => /^(click|press|activate|do[-_]default)$/i.test(a));
            if ((criteria.button || 'left') === 'left' && own && (noOffsets || !current.coordinates)) {
              const done = await driver.doAction(current, own);
              message = `Clicked ${current.role} "${current.name}" through its own accessibility action (${done.action}); the pointer was not moved.`;
            } else {
              if (!current.coordinates) throw new Error('Element has no coordinates');
              const centerX = current.coordinates.x + current.coordinates.width / 2;
              const centerY = current.coordinates.y + current.coordinates.height / 2;
              await input.click(centerX, centerY, criteria.button || 'left');
              message = `Clicked ${current.role} "${current.name}" at ${centerX},${centerY}`;
            }
            return message;
          };
          // verify: true re-reads the element and requires a real change; a condition object waits for
          // that condition. An unmet check is an error, never a success message.
          if (verify === true) {
            const { verifyElementAction } = await import('./computer-control/verification.mjs');
            const check = await verifyElementAction({ driver, query: criteria, actionFn: performClick, maxRetries: 1, label: 'click' });
            if (!check.ok) throw new Error(check.reason || `${check.error}: the click could not be verified.`);
            return `${message} Verified: the element changed${check.retried ? ' on a second try' : ''}.`;
          }
          await performClick();
          await verifyAfterAction(driver, verify);
          return message;
        },
      },
      {
        name: 'linux_type_text',
        description: 'Type text at the current cursor position or into a focused element on Linux. Types through the desktop portal (libei, one permission prompt) on Wayland, or xdotool on X11; on a desktop with no text input through the portal it falls back to ydotool. Prefer linux_set_text for a named field when typing is refused.',
        parameters: z.object({
          text: z.string().min(1),
          delayMs: z.number().int().min(0).max(1000).optional().default(10),
          verify: VERIFY_CONDITION_SCHEMA,
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Type text on Linux desktop' },
        execute: async ({ text, delayMs = 10, verify }) => {
          const driver = await getSharedATSPIDriver();
          const { getInputSimulator } = await import('./computer-control/input-simulation.mjs');
          await guardDesktopInput(driver);
          const input = await getInputSimulator();
          await input.type(text, delayMs);
          await verifyAfterAction(driver, verify);
          return `Typed ${text.length} characters`;
        },
      },
      {
        name: 'linux_set_text',
        description: 'Replace a text field\'s whole value on Linux through its accessibility interface (no keystrokes), so it works on Wayland where typing into another app needs the desktop portal. Give the field by the words on or beside it; use linux_find_element first when unsure.',
        parameters: z.object({
          text: z.string().min(1),
          name: z.string().min(1).describe('The field\'s accessible name or label (partial match, case-insensitive)'),
          role: z.string().optional().describe('Narrow to a role, e.g. ROLE_ENTRY or ROLE_TEXT'),
          applicationName: z.string().optional().describe('Limit the search to this application'),
          index: z.number().int().optional().describe('Nth match (0-based)'),
          verify: POST_ACTION_VERIFY_SCHEMA,
        }),
        // Writing into a field is the same act as typing into it, which is trusted.
        permission: { level: 'trusted', requiresApproval: false, description: 'Write text into a field on Linux through accessibility' },
        execute: async ({ text, name, role, applicationName, index, verify }) => {
          const driver = await getSharedATSPIDriver();
          await guardDesktopInput(driver);
          const query = {
            name,
            ...(role ? { role } : {}),
            ...(applicationName ? { applicationName } : {}),
            ...(index != null ? { index } : {}),
          };
          const element = await driver.findElement(query);
          if (!element) throw new Error(`No text field matching "${name}" was found.`);
          if (element.applicationName) {
            const verdict = checkLinuxInputTarget(element.applicationName);
            if (verdict?.level === BLOCK) throw new Error(verdict.reason);
          }
          // verify: true checks the field is the target and has focus before writing, then reads the
          // value back: text that did not stick is a failure, not a silent success.
          if (verify === true) {
            const { verifyFocusBeforeSetText } = await import('./computer-control/verification.mjs');
            const check = await verifyFocusBeforeSetText({ driver, query, text, setTextFn: (target) => driver.setText(target, text) });
            if (!check.ok) throw new Error(check.reason || `${check.error}: the written text could not be confirmed.`);
            return `Put ${[...text].length} characters into ${element.role} "${element.name}" (${check.how || 'accessibility'}); verified: the field now reads the text back.`;
          }
          const done = await driver.setText(element, text);
          await verifyAfterAction(driver, verify);
          return `Put ${[...text].length} characters into ${element.role} "${element.name}" (${done.how}); the keyboard was not used.`;
        },
      },
      {
        name: 'linux_press_key',
        description: 'Press a key or key combination on Linux. Examples: "Enter", "Tab", "Escape", "Control+c", "Alt+Tab".',
        parameters: z.object({
          key: z.string().min(1).describe('Key to press (e.g., "Enter", "Tab", "Escape")'),
          modifiers: z.array(z.string()).optional().describe('Modifiers: "Control", "Shift", "Alt", "Meta"'),
          verify: VERIFY_CONDITION_SCHEMA,
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Press a key on Linux desktop' },
        execute: async ({ key, modifiers = [], verify }) => {
          const driver = await getSharedATSPIDriver();
          const { getInputSimulator } = await import('./computer-control/input-simulation.mjs');
          await guardDesktopInput(driver);
          const input = await getInputSimulator();
          if (modifiers.length) {
            await input.hotkey(modifiers, key);
          } else {
            await input.press(key);
          }
          await verifyAfterAction(driver, verify);
          return `Pressed ${modifiers.length ? modifiers.join('+') + '+' : ''}${key}`;
        },
      },
      {
        name: 'linux_move_mouse',
        description: 'Move mouse cursor to absolute screen coordinates on Linux. durationMs, when given, glides the pointer there instead of jumping.',
        parameters: z.object({
          x: z.number().int(),
          y: z.number().int(),
          durationMs: z.number().int().min(0).optional(),
        }),
        permission: { level: 'assist', requiresApproval: false, description: 'Move the mouse cursor on Linux desktop' },
        execute: async ({ x, y, durationMs }) => {
          const driver = await getSharedATSPIDriver();
          const { getInputSimulator } = await import('./computer-control/input-simulation.mjs');
          await guardDesktopInput(driver);
          const input = await getInputSimulator();
          await input.move(x, y, durationMs);
          return `Moved mouse to ${x},${y}`;
        },
      },
      {
        name: 'linux_capture_screen',
        description: `Capture the screen or a window/area on ${THIS_COMPUTER} (Linux) and attach the picture so you can read it. Uses the desktop's own screenshot path (X11: the root window; Wayland: the XDG portal, which asks the user for permission — on some desktops every time). Nothing is saved by JARVIS V2.`,
        parameters: z.object({
          interactive: z.boolean().optional().default(true).describe('Let the user choose screen/window/area'),
        }),
        permission: { level: 'observe', requiresApproval: true, description: 'Capture the screen and send the image to the model' },
        execute: async ({ interactive = true }) => {
          const cap = await captureViaPortal({ askShell, interactive: interactive !== false });
          if (!cap.ok) throw new Error(cap.error || 'Screen capture failed.');
          let dataUrl = null;
          let base64 = null;
          try {
            dataUrl = await readImageDataUrl(cap.file, 'image/jpeg');
            base64 = (await fs.readFile(cap.file)).toString('base64');
          } finally { await removeTemp(cap.file); }
          const text = ['Captured the screen; the image is attached below. Do not save it.', cap.pixels ? `Pixels: ${cap.pixels[0]}x${cap.pixels[1]}.` : null].filter(Boolean).join('\n');
          const content = [{ type: 'text', text }];
          if (dataUrl || base64) content.push({ type: 'image', mediaType: 'image/jpeg', data: base64, url: dataUrl });
          return { content };
        },
      },
      {
        name: 'linux_ocr',
        description: `Capture the screen or a window/area on ${THIS_COMPUTER} (Linux) and extract visible text locally with OCR (Arabic and English when available). Nothing is saved by JARVIS V2. If neither the local tesseract binary nor its downloaded language data is available, the error explains that.`,
        parameters: z.object({
          interactive: z.boolean().optional().default(true),
          language: z.string().optional().default('eng+ara').describe('Language(s), e.g., "eng", "ara", "eng+ara"'),
        }),
        permission: { level: 'observe', requiresApproval: true, description: 'Capture screen and extract text locally via OCR' },
        execute: async ({ interactive = true, language = 'eng+ara' }) => {
          const cap = await captureViaPortal({ askShell, interactive: interactive !== false });
          if (!cap.ok) throw new Error(cap.error || 'Screen capture failed.');
          try {
            const res = await ocrImage(cap.file, { preferred: String(language).split('+').filter(Boolean) });
            if (!res.ok) throw new Error(res.error || 'OCR failed.');
            return `OCR (${res.engine || 'local'} ${res.lang || language}):\n${String(res.text || '').trim() || '(no text detected)'}`;
          } finally {
            await removeTemp(cap.file);
          }
        },
      },
      {
        name: 'linux_focus_window',
        description: 'Focus a window by title on Linux (GNOME via D-Bus, KDE via KWin).',
        parameters: z.object({
          title: z.string().min(1).describe('Window title (partial match)'),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Focus a window on Linux' },
        execute: async ({ title }) => {
          const { createATSPIDriver } = await import('./computer-control/atspi-adapter.mjs');
          const driver = await createATSPIDriver();
          try {
            const w = await driver.focusWindow(title);
            // Wayland compositors refuse focus requests from apps: say so instead of claiming success.
            return w.focused
              ? `Focused window "${w.title}"`
              : `Found "${w.title}", but the desktop would not switch focus to it (Wayland does not let apps take focus). Ask ${userName} to click it, or act on it without focusing.`;
          } finally {
            await driver.disconnect();
          }
        },
      },
      {
        name: 'linux_act',
        description: 'Click, type into, or send keys to an accessible UI element on Linux. Finds the element by criteria (role, name, etc.), then performs the action using AT-SPI2 actions or input simulation.',
        parameters: z.object({
          action: z.enum(['click', 'type', 'press_key', 'hotkey']).describe('Action to perform'),
          role: z.string().optional(),
          name: z.string().optional(),
          description: z.string().optional(),
          states: z.array(z.string()).optional(),
          attributes: z.array(z.string()).optional(),
          applicationName: z.string().optional(),
          index: z.number().int().optional(),
          text: z.string().optional().describe('Text to type (for action=type)'),
          key: z.string().optional().describe('Key to press (for action=press_key)'),
          modifiers: z.array(z.string()).optional().describe('Modifiers for hotkey'),
          button: z.enum(['left', 'right', 'middle']).optional().default('left'),
          verify: VERIFY_CONDITION_SCHEMA,
        }),
        permission: { level: 'desktop_control', requiresApproval: false, description: 'Click, type, or send keys to a UI element on Linux' },
        execute: async (args, ctx) => {
          const driver = await getSharedATSPIDriver();
          const { getInputSimulator } = await import('./computer-control/input-simulation.mjs');
          const input = await getInputSimulator();
          await guardDesktopInput(driver);
          const element = await driver.findElement(args);
          if (element?.applicationName) {
            const everdict = checkLinuxInputTarget(element.applicationName);
            if (everdict?.level === BLOCK) throw new Error(everdict.reason);
          }
          if (!element) throw new Error('Element not found');
          if (isRiskyClick(element.name) && !(await confirm(`Click "${element.name}"? It could delete, pay, send or sign out.`, ctx))) {
            throw new Error(`${userName} said no, so I didn't click "${element.name}".`);
          }
          const noOffsets = !!process.env.WAYLAND_DISPLAY || /wayland/i.test(process.env.XDG_SESSION_TYPE || '');
          const own = element.actions?.find((a) => /^(click|press|activate|do[-_]default)$/i.test(a));
          let message;
          if (args.action === 'click') {
            if ((args.button || 'left') === 'left' && own && (noOffsets || !element.coordinates)) {
              const done = await driver.doAction(element, own);
              message = `Clicked ${element.role} "${element.name}" through its own accessibility action (${done.action}); the pointer was not moved.`;
            } else {
              if (!element.coordinates) throw new Error('Element has no coordinates');
              const centerX = element.coordinates.x + element.coordinates.width / 2;
              const centerY = element.coordinates.y + element.coordinates.height / 2;
              await input.click(centerX, centerY, args.button || 'left');
              message = `Clicked ${element.role} "${element.name}" at ${centerX},${centerY}`;
            }
          } else if (args.action === 'type') {
            if (!args.text) throw new Error('text is required for action=type');
            if (element.coordinates) {
              const centerX = element.coordinates.x + element.coordinates.width / 2;
              const centerY = element.coordinates.y + element.coordinates.height / 2;
              await input.click(centerX, centerY, 'left');
            }
            await input.type(args.text);
            message = `Typed ${args.text.length} characters into ${element.role} "${element.name}"`;
          } else if (args.action === 'press_key') {
            if (!args.key) throw new Error('key is required for action=press_key');
            await input.press(args.key);
            message = `Pressed ${args.key}`;
          } else if (args.action === 'hotkey') {
            if (!args.key) throw new Error('key is required for action=hotkey');
            await input.hotkey(args.modifiers || [], args.key);
            message = `Pressed ${(args.modifiers || []).join('+')}${args.modifiers?.length ? '+' : ''}${args.key}`;
          } else {
            throw new Error(`Unknown action: ${args.action}`);
          }
          await verifyAfterAction(driver, args.verify);
          return message;
        },
      },
      {
        name: 'linux_locate',
        description: 'Find an accessible UI element on Linux by role, name, description, states, or attributes. Returns element path, bounds, actions, and properties. Alias for linux_find_element with simpler output.',
        parameters: z.object({
          role: z.string().optional().describe('AT-SPI role, e.g., ROLE_PUSH_BUTTON, ROLE_TEXT, ROLE_COMBO_BOX'),
          name: z.string().optional().describe('Element name (partial match, case-insensitive)'),
          description: z.string().optional().describe('Element description'),
          states: z.array(z.string()).optional().describe('Required states, e.g., STATE_VISIBLE, STATE_ENABLED'),
          attributes: z.array(z.string()).optional().describe('Required attributes as key=value pairs, e.g. ["class=button"]'),
          applicationName: z.string().optional().describe('Limit search to this application'),
          index: z.number().int().optional().describe('Nth match (0-based)'),
        }),
        permission: { level: 'observe', requiresApproval: false, description: 'Find accessible UI element on Linux' },
        execute: async (criteria) => {
          const driver = await getSharedATSPIDriver();
          const elements = await driver.findElements(criteria);
          if (!elements.length) return 'No matching elements found.';
          return elements.map((el, i) =>
            `${i}. ${el.role}: "${el.name}" @ ${el.coordinates ? `${el.coordinates.x},${el.coordinates.y} ${el.coordinates.width}x${el.coordinates.height}` : 'no bounds'} actions: [${el.actions.join(', ')}] path: ${el.path}`
          ).join('\n');
        },
      },
      {
        name: 'linux_windows',
        description: 'List open windows on Linux via D-Bus (org.gnome.Shell, org.kde.KWin). Returns window title, app name, bounds, and states.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'List open windows on Linux via D-Bus' },
        execute: async () => {
          const { createDBusIntegration } = await import('./computer-control/dbus-integration.mjs');
          const dbus = await createDBusIntegration();
          try {
            await dbus.connect();
            const windows = await dbus.listWindows();
            return windows.length
              ? windows.map(w => `${w.appName || w.app || '?'}: ${w.title || '(untitled)'} @ ${w.bounds ? `${w.bounds.x},${w.bounds.y} ${w.bounds.width}x${w.bounds.height}` : 'no bounds'} [${(w.states || []).join(', ')}]`).join('\n')
              : 'No windows found via D-Bus.';
          } catch (e) {
            // Fallback to AT-SPI2
            const { createATSPIDriver } = await import('./computer-control/atspi-adapter.mjs');
            const driver = await createATSPIDriver();
            try {
              const windows = await driver.getWindowList();
              return windows.length
                ? windows.map(w => `${w.appName}: ${w.title} @ ${w.bounds.x},${w.bounds.y} ${w.bounds.width}x${w.bounds.height} [${w.states.join(', ')}]`).join('\n')
                : 'No windows found.';
            } finally {
              await driver.disconnect();
            }
          } finally {
            await dbus.disconnect().catch(() => {});
          }
        },
      },
    ] : []),
    // Desktop adapter tools (Batch 2): the missing input, window, app, monitor and clipboard verbs.
    // Input is trusted (it can click/type anywhere the user may already), clipboard read is observe,
    // quitting an app is sensitive and always asks. Every one goes through the desktop adapter.
    ...(process.platform === 'darwin' || process.platform === 'win32' || LINUX ? [
      {
        name: 'desktop_click',
        description: 'Click the mouse at absolute screen coordinates. button is left, right or middle; double clicks twice. Use a screenshot to find the spot.',
        parameters: z.object({
          x: z.number().int(),
          y: z.number().int(),
          button: z.enum(['left', 'right', 'middle']).optional().default('left'),
          double: z.boolean().optional().default(false),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Click the mouse at screen coordinates' },
        execute: async ({ x, y, button = 'left', double = false }) => {
          try {
            ui({ kind: 'agent_cursor', action: 'click', x, y, label: 'Click' });
            await guardDesktopInput();
            const desk = await getDesktopLayer();
            if (double) await desk.input.doubleClick(x, y, { button });
            else await desk.input.click(x, y, { button });
            return `${double ? 'Double-clicked' : 'Clicked'} ${button} at ${x},${y}`;
          } finally {
            ui({ kind: 'agent_cursor', action: 'hide' });
          }
        },
      },
      {
        name: 'desktop_drag',
        description: 'Press the left mouse button at one screen point, move to another and release (drag and drop).',
        parameters: z.object({
          fromX: z.number().int(), fromY: z.number().int(),
          toX: z.number().int(), toY: z.number().int(),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Drag the mouse from one point to another' },
        execute: async ({ fromX, fromY, toX, toY }) => {
          try {
            ui({ kind: 'agent_cursor', action: 'drag', x: toX, y: toY, label: 'Drag' });
            await guardDesktopInput();
            const desk = await getDesktopLayer();
            await desk.input.drag(fromX, fromY, toX, toY);
            return `Dragged from ${fromX},${fromY} to ${toX},${toY}`;
          } finally {
            ui({ kind: 'agent_cursor', action: 'hide' });
          }
        },
      },
      {
        name: 'desktop_scroll',
        description: 'Scroll the mouse wheel at a screen point. Positive dy scrolls down, positive dx scrolls right.',
        parameters: z.object({
          x: z.number().int(), y: z.number().int(),
          dx: z.number().int().optional().default(0),
          dy: z.number().int().optional().default(0),
        }),
        permission: { level: 'assist', requiresApproval: false, description: 'Scroll the mouse wheel at a screen point' },
        execute: async ({ x, y, dx = 0, dy = 0 }) => {
          await guardDesktopInput();
          const desk = await getDesktopLayer();
          await desk.input.scroll(x, y, dx, dy);
          return `Scrolled (${dx}, ${dy}) at ${x},${y}`;
        },
      },
      {
        name: 'desktop_type',
        description: 'Type text at the current cursor position (the focused field). Uses real keystrokes.',
        parameters: z.object({ text: z.string().min(1), delayMs: z.number().int().min(0).max(1000).optional().default(10) }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Type text on the desktop' },
        execute: async ({ text, delayMs = 10 }) => {
          await guardDesktopInput();
          const desk = await getDesktopLayer();
          await desk.input.type(text, { delayMs });
          return `Typed ${text.length} characters`;
        },
      },
      {
        name: 'desktop_key',
        description: 'Press a key or key combination on the desktop. Examples: "Enter", "Tab", "Escape", "Control+c", "Alt+Tab". Pass modifiers as a list and the key separately, or a single chord like "Control+c".',
        parameters: z.object({
          key: z.string().min(1),
          modifiers: z.array(z.string()).optional().default([]),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Press a key or shortcut on the desktop' },
        execute: async ({ key, modifiers = [] }) => {
          await guardDesktopInput();
          const desk = await getDesktopLayer();
          if (modifiers.length) await desk.input.hotkey(modifiers, key);
          else if (String(key).includes('+')) { const parts = String(key).split('+'); await desk.input.hotkey(parts.slice(0, -1), parts.at(-1)); }
          else await desk.input.key(key);
          return `Pressed ${modifiers.length ? modifiers.join('+') + '+' : ''}${key}`;
        },
      },
      {
        name: 'window_list',
        description: 'List open windows with their title, app, bounds and states, so you can pick a window to focus, move, resize or close.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'List open windows' },
        execute: async () => {
          const desk = await getDesktopLayer();
          const wins = await desk.windows.list();
          if (!wins || !wins.length) return 'No windows found.';
          return wins.map(w => `${w.appName || w.app || '?'}: ${w.title || '(untitled)'} @ ${w.bounds ? `${w.bounds.x},${w.bounds.y} ${w.bounds.width}x${w.bounds.height}` : 'no bounds'} [${(w.states || []).join(', ')}]`).join('\n');
        },
      },
      {
        name: 'window_control',
        description: 'Control a window: focus it, minimize, maximize or restore it, or move/resize it. target is a window title or app name (partial match).',
        parameters: z.object({
          action: z.enum(['focus', 'minimize', 'maximize', 'restore', 'move', 'resize']),
          target: z.string().min(1),
          x: z.number().int().optional(),
          y: z.number().int().optional(),
          width: z.number().int().positive().optional(),
          height: z.number().int().positive().optional(),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Focus, minimize, maximize, restore, move or resize a window' },
        execute: async ({ action, target, x, y, width, height }) => {
          const desk = await getDesktopLayer();
          switch (action) {
            case 'focus': await desk.windows.focus(target); break;
            case 'minimize': await desk.windows.minimize(target); break;
            case 'maximize': await desk.windows.maximize(target); break;
            case 'restore': await desk.windows.restore(target); break;
            case 'move':
              if (x == null || y == null) throw new Error('move needs x and y');
              await desk.windows.move(target, x, y); break;
            case 'resize':
              if (width == null || height == null) throw new Error('resize needs width and height');
              await desk.windows.resize(target, width, height); break;
            default: throw new Error(`unknown action: ${action}`);
          }
          return `${action} ${target}: done`;
        },
      },
      {
        name: 'app_quit',
        description: 'Quit an application by name. This closes its windows; anything unsaved may be lost, so it always asks first.',
        parameters: z.object({ name: z.string().min(1).max(120) }),
        permission: { level: 'sensitive', requiresApproval: true, description: 'Quit an application (may lose unsaved work)' },
        execute: async ({ name }, ctx) => {
          if (LINUX) {
            const verdict = checkLinuxInputTarget(name);
            if (verdict?.level === BLOCK) throw new Error(verdict.reason);
          }
          if (!ctx?.approved && !(await confirm(`Quit ${name}? Anything unsaved in it may be lost.`, ctx))) throw new Error(`${userName} said no, so ${name} was not quit.`);
          const desk = await getDesktopLayer();
          await desk.apps.quit(name);
          return `Quit ${name}`;
        },
      },
      {
        name: 'monitors',
        description: 'List the displays connected to this computer with their resolution and position, so you can pick coordinates or move a window to another screen.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'List connected displays' },
        execute: async () => {
          const desk = await getDesktopLayer();
          const out = await desk.windows.monitors();
          return typeof out === 'string' ? out : JSON.stringify(out, null, 2);
        },
      },
      {
        name: 'clipboard_read',
        description: 'Read the current text on the clipboard. Read-only; it does not change anything.',
        parameters: z.object({}),
        permission: { level: 'observe', requiresApproval: false, description: 'Read the clipboard text' },
        execute: async () => {
          const desk = await getDesktopLayer();
          const text = await desk.clipboard.read();
          return text ? String(text) : '(the clipboard is empty or holds no text)';
        },
      },
      {
        name: 'clipboard_write',
        description: 'Put text on the clipboard so it can be pasted somewhere. Replaces what was there.',
        parameters: z.object({ text: z.string().min(1).max(100000) }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Write text to the clipboard' },
        execute: async ({ text }) => {
          const desk = await getDesktopLayer();
          await desk.clipboard.write(text);
          return `Copied ${text.length} characters to the clipboard`;
        },
      },
      {
        name: 'volume_control',
        description: 'Check or adjust system audio volume and mute state. action: "get" (inspect volume and mute status), "set" (set volume 0-100%), "mute", "unmute", or "toggle" (mute state).',
        parameters: z.object({
          action: z.enum(['get', 'set', 'mute', 'unmute', 'toggle']).describe('Action to perform'),
          volume: z.number().int().min(0).max(100).optional().describe('Volume level 0-100 (for "set")'),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Inspect or adjust system audio volume' },
        execute: async ({ action, volume }) => {
          if (process.platform === 'linux') {
            if (action === 'get') {
              const v = await run('pactl', ['get-sink-volume', '@DEFAULT_SINK@']);
              const m = await run('pactl', ['get-sink-mute', '@DEFAULT_SINK@']);
              const volMatch = /(\d+)%/.exec(v.stdout || '');
              const isMute = /yes/i.test(m.stdout || '');
              return `System volume: ${volMatch ? volMatch[1] : 'unknown'}% (Muted: ${isMute ? 'yes' : 'no'})`;
            }
            if (action === 'set') {
              if (volume == null) throw new Error('volume (0-100) is required for "set" action.');
              const r = await run('pactl', ['set-sink-volume', '@DEFAULT_SINK@', `${volume}%`]);
              if (r.err) throw new Error(r.stderr || 'Failed to set volume.');
              return `Volume set to ${volume}%.`;
            }
            if (action === 'mute') {
              await run('pactl', ['set-sink-mute', '@DEFAULT_SINK@', '1']);
              return 'Audio muted.';
            }
            if (action === 'unmute') {
              await run('pactl', ['set-sink-mute', '@DEFAULT_SINK@', '0']);
              return 'Audio unmuted.';
            }
            if (action === 'toggle') {
              await run('pactl', ['set-sink-mute', '@DEFAULT_SINK@', 'toggle']);
              return 'Toggled audio mute.';
            }
          }
          return `Volume control is supported on Linux via pactl; platform is ${process.platform}.`;
        },
      },
      {
        name: 'process_list',
        description: 'List active user processes with PID, user, CPU usage, memory usage, and command name. Optionally filter by name.',
        parameters: z.object({
          filter: z.string().optional().describe('Filter processes by name (partial match)'),
          limit: z.number().int().min(1).max(100).optional().default(30),
        }),
        permission: { level: 'observe', requiresApproval: false, description: 'List running processes' },
        execute: async ({ filter = '', limit = 30 }) => {
          if (process.platform === 'linux' || process.platform === 'darwin') {
            const r = await run('ps', ['-eo', 'pid,user,%cpu,%mem,comm', '--sort=-%mem']);
            if (r.err) throw new Error(r.stderr || 'Failed to list processes.');
            const lines = r.stdout.split('\n');
            const header = lines[0];
            let rows = lines.slice(1).map(l => l.trim()).filter(Boolean);
            if (filter) {
              const f = filter.toLowerCase();
              rows = rows.filter(row => row.toLowerCase().includes(f));
            }
            const out = [header, ...rows.slice(0, limit)];
            return out.join('\n');
          }
          return 'Process list is available on Linux and macOS.';
        },
      },
      {
        name: 'process_kill',
        description: 'Terminate a running process by PID or process name. System, kernel, and self processes cannot be killed. Sensitive action requiring approval.',
        parameters: z.object({
          pid: z.number().int().optional().describe('The PID of the process to terminate'),
          name: z.string().optional().describe('The process name to terminate (if PID is not provided)'),
          force: z.boolean().optional().default(false).describe('If true, sends SIGKILL instead of SIGTERM'),
        }),
        permission: { level: 'sensitive', requiresApproval: true, description: 'Terminate a running process' },
        execute: async ({ pid, name, force = false }, ctx) => {
          if (pid == null && !name) throw new Error('Provide either pid or name to terminate a process.');
          let targetPid = pid;
          if (targetPid == null && name) {
            const r = await run('pgrep', ['-f', name]);
            if (r.err || !r.stdout.trim()) throw new Error(`No process found matching "${name}".`);
            const pids = r.stdout.trim().split('\n').map(s => Number(s.trim())).filter(Number.isInteger);
            if (pids.length > 1) throw new Error(`Multiple processes found matching "${name}" (${pids.join(', ')}). Specify exact PID.`);
            targetPid = pids[0];
          }
          if (targetPid <= 1 || targetPid === process.pid || targetPid === process.ppid) {
            throw new Error(`Cannot kill protected or self process (PID ${targetPid}).`);
          }
          if (!ctx?.approved && !(await confirm(`Terminate process PID ${targetPid}${name ? ` (${name})` : ''}?`, ctx))) {
            throw new Error(`${userName} denied terminating process PID ${targetPid}.`);
          }
          const sig = force ? 'SIGKILL' : 'SIGTERM';
          try {
            process.kill(targetPid, sig);
            return `Sent ${sig} to process ${targetPid}.`;
          } catch (e) {
            throw new Error(`Failed to kill PID ${targetPid}: ${String(e?.message || e)}`);
          }
        },
      },
      {
        name: 'screen_look',
        description: 'Look at the screen or active window, detect visual changes against the previous shot, and search for target UI elements or text hierarchy-first (AT-SPI accessibility first, then local OCR). Returns element details and click coordinates.',
        parameters: z.object({
          query: z.string().optional().describe('Target element name, label, or text to locate (e.g. "Save", "Submit", "Settings")'),
          forceFresh: z.boolean().optional().default(false).describe('Force a fresh screenshot even if recent shot is cached'),
        }),
        permission: { level: 'observe', requiresApproval: false, description: 'Look at the screen and find elements' },
        execute: async ({ query, forceFresh = false }) => {
          const { createScreenLook } = await import('./computer-control/screen-look.mjs');
          const { createATSPIDriver } = await import('./computer-control/atspi-adapter.mjs');
          const looker = createScreenLook({ askShell, createATSPIDriver });
          const res = await looker.look({ query, forceFresh });
          if (!res.ok) throw new Error(res.error || 'Could not inspect screen.');
          const parts = [
            `Screen inspection: ${res.cached ? 'cached' : 'fresh'} shot.`,
            `Visual change: ${res.changed ? 'Screen changed since last look' : 'No visual change'}.`,
          ];
          if (res.queryMatch) {
            if (res.queryMatch.found) {
              parts.push(`Found target "${query}" via ${res.queryMatch.source.toUpperCase()}:`);
              if (res.queryMatch.center) parts.push(`  Coordinates (center): ${res.queryMatch.center[0]}, ${res.queryMatch.center[1]}`);
              if (res.queryMatch.element) parts.push(`  Details: ${JSON.stringify(res.queryMatch.element)}`);
            } else {
              parts.push(`Target "${query}" was not found in accessibility tree or OCR text.`);
            }
          }
          return parts.join('\n');
        },
      },
      {
        name: 'desktop_action_batch',
        description: 'Execute an atomic multi-step desktop UI action batch (Skydive-speed control): click, double_click, move, drag, scroll, type, key, wait in one call, aborting on human takeover.',
        parameters: z.object({
          steps: z.array(z.object({
            do: z.enum(['click', 'double_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait']),
            x: z.number().int().optional(),
            y: z.number().int().optional(),
            toX: z.number().int().optional(),
            toY: z.number().int().optional(),
            dx: z.number().int().optional(),
            dy: z.number().int().optional(),
            button: z.enum(['left', 'right', 'middle']).optional(),
            text: z.string().optional(),
            key: z.string().optional(),
            modifiers: z.array(z.string()).optional(),
            ms: z.number().int().min(10).max(5000).optional(),
            label: z.string().max(40).optional(),
          })).min(1).max(20),
        }),
        permission: { level: 'trusted', requiresApproval: false, description: 'Execute an atomic multi-step desktop UI action batch (Skydive-speed control)' },
        execute: async ({ steps }, ctx) => {
          // A human takeover or abort before the first step means no input is sent at all: report it
          // before asking the desktop who has focus (which would otherwise fail closed on a HANDS_OFF app).
          if (ctx?.signal?.aborted || takeoverAborted()) return { ok: false, aborted: true, completed: 0, total: steps.length, reason: 'Human takeover or abort signal' };
          await guardDesktopInput();
          const desk = await getDesktopLayer();
          let completed = 0;
          let summary = [];
          try {
            for (const step of steps) {
              if (ctx?.signal?.aborted || takeoverAborted()) return { ok: false, aborted: true, completed, total: steps.length, reason: 'Human takeover or abort signal' };
              if (step.x != null || step.y != null || step.toX != null || step.toY != null) {
                ui({ kind: 'agent_cursor', action: step.do === 'drag' ? 'drag' : (step.do === 'click' || step.do === 'double_click' ? 'click' : 'move'), x: step.toX ?? step.x, y: step.toY ?? step.y, label: step.label || step.do });
              }
              switch (step.do) {
                case 'click': await desk.input.click(step.x, step.y, { button: step.button ?? 'left' }); break;
                case 'double_click': await desk.input.doubleClick(step.x, step.y, { button: step.button ?? 'left' }); break;
                case 'move':
                  if (desk.input.move) await desk.input.move(step.x, step.y);
                  break;
                case 'drag': await desk.input.drag(step.x, step.y, step.toX, step.toY); break;
                case 'scroll': await desk.input.scroll(step.x, step.y, step.dx ?? 0, step.dy ?? 0); break;
                case 'type': await desk.input.type(step.text ?? ''); break;
                case 'key':
                  if (step.modifiers && step.modifiers.length) await desk.input.hotkey(step.modifiers, step.key);
                  else if (String(step.key).includes('+')) { const parts = String(step.key).split('+'); await desk.input.hotkey(parts.slice(0, -1), parts.at(-1)); }
                  else await desk.input.key(step.key);
                  break;
                case 'wait': {
                  const ms = Math.max(10, Math.min(5000, step.ms ?? 100));
                  await new Promise((r) => setTimeout(r, ms));
                  if (ctx?.signal?.aborted || takeoverAborted()) return { ok: false, aborted: true, completed, total: steps.length, reason: 'Human takeover or abort signal' };
                  break;
                }
              }
              completed++;
              summary.push(`${step.do}${step.label ? ' (' + step.label + ')' : ''}`);
            }
            return { ok: true, completed, total: steps.length, summary: summary.join('; ') };
          } finally {
            ui({ kind: 'agent_cursor', action: 'hide' });
          }
        },
      },
    ] : []),
    // GG Coder's own web tools (observe): search with a side search or keyless engines, pages as Markdown.
    // Wrapped to surface browser/web activity in JARVIS V2. No tokens, no CAPTCHA/login bypass.
    ...(() => {
      const baseSearch = createWebSearchTool(undefined, async (req) => {
        const side = sideSearchFor(await Promise.resolve().then(sideSearch).catch(() => null));
        return side ? side(req) : null;
      });
      const baseFetch = createWebFetchTool(undefined, { guardUrl: guardFetch });
      const wrap = (tool, kind) => ({
        ...tool,
        // Reads the public web; the URL rules still apply at the router and per redirect hop.
        permission: kind === 'web_search'
          ? { level: 'observe', requiresApproval: false, description: 'Search the web' }
          : { level: 'observe', requiresApproval: false, description: 'Read a web page' },
        execute: async (args, ctx) => {
          const execCtx = ctx?.signal ? ctx : { ...(ctx || {}), signal: new AbortController().signal };
          try {
            const r = await tool.execute(args, execCtx);
            if (kind === 'web_search') ui({ kind: 'browser', action: 'search', query: String(args?.query || ''), results: r?.results || [], count: (r?.results || []).length, at: Date.now() });
            else ui({ kind: 'browser', action: 'read', url: String(args?.url || r?.url || ''), title: r?.title || '', text: String(r?.text || r?.markdown || '').slice(0, 1200), truncated: !!r?.truncated, at: Date.now() });
            return r;
          } catch (e) {
            ui({ kind: 'browser', action: 'error', source: kind, query: String(args?.query || ''), url: String(args?.url || ''), error: String(e?.message || e), at: Date.now() });
            throw e;
          }
        },
      });
      return [wrap(baseSearch, 'web_search'), wrap(baseFetch, 'web_fetch')];
    })(),
    {
      name: 'browser_discover',
      description: `Discover installed and running web browsers on ${THIS_COMPUTER} and report default-browser open capability. On Linux it inspects desktop entries and running processes; on other platforms it reports default-browser availability. Read-only (observe), no approval, no network access, no saved credentials/cookies/session data. Use with browser_open/browser_navigate to access supported platforms such as Respan (https://platform.respan.ai/) while preserving existing browser login sessions.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Discover installed and running browsers' },
      execute: async () => {
        const info = await browserDiscover({ desktopApps, runningApps });
        ui({ kind: 'browser', action: 'discover', installed: info.installed, running: info.running, defaultBrowser: info.defaultBrowser, note: info.note, at: Date.now() });
        return info;
      },
    },
    {
      name: 'browser_open',
      description: `Open a user-specified URL in the system default browser on ${THIS_COMPUTER} (observe). Use when the user asks to open a link, search result, or a supported platform page such as Respan (https://platform.respan.ai/). Opening in the default browser preserves any existing browser login session; this tool never extracts passwords, cookies, or session tokens. Does not fill forms, submit, post, purchase, publish, modify, bypass CAPTCHA/login, or change account data. If you need to read visible page content, follow with browser_read_page or web_fetch.`,
      parameters: z.object({ url: z.string().min(1).describe('The http(s) URL to open in the default browser.') }),
      permission: { level: 'observe', requiresApproval: false, description: 'Open a URL in the default browser' },
      execute: async ({ url }) => {
        const v = checkFetch(String(url));
        if (v.level === 'block') throw new Error(v.reason || 'That URL cannot be opened.');
        const r = await browserOpenUrl(v.url, { execFile: (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => err ? rej(Object.assign(err, { stderr })) : res({ stdout, stderr }))) });
        ui({ kind: 'browser', action: 'open', url: v.url, with: r.with, at: Date.now() });
        const respan = isRespanPlatformUrl(v.url);
        return { ok: true, opened: v.url, with: r.with, platform: respan ? 'respan' : undefined, note: respan ? 'Opened Respan platform in the default browser (existing browser login session is preserved; no credentials/cookies/tokens accessed). Use browser_read_page/web_fetch for visible public text, but authenticated account content must be viewed in your browser session; no account actions without explicit approval.' : 'Opened in the default browser. Use browser_read_page/web_fetch to read visible page text when needed.' };
      },
    },
    {
      name: 'browser_read_page',
      description: `Read a web page's visible text, title and URL (observe). Use when the user asks what a page says or to read/open-and-summarize a link, including supported platform pages such as Respan (https://platform.respan.ai/). Fetches the page safely as Markdown/text via the built-in web reader (unauthenticated: no browser session, no cookies/passwords/tokens, no login/CAPTCHA bypass). Existing browser login sessions remain in the user's browser; if content requires login/CAPTCHA or is inaccessible, it reports that clearly instead of guessing or bypassing. For authenticated Respan content visible in the user's signed-in browser session, check browser_respan_bridge_status and, with explicit user consent/approval, use browser_read_respan_authenticated (if a local bridge is connected).`,
      parameters: z.object({
        url: z.string().min(1).describe('The http(s) URL to read.'),
        offset: z.number().int().min(0).optional().describe('Character offset to continue reading a long page.'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read visible page text and metadata' },
      execute: async ({ url, offset = 0 }) => {
        const fetchTool = createWebFetchTool(undefined, { guardUrl: (u) => checkFetch(u) });
        try {
          const r = await fetchReadablePage(String(url), { fetchTool, offset });
          const info = { ok: true, url: r.url, title: r.title || '', text: r.text, truncated: !!r.truncated, nextOffset: r.nextOffset ?? null, lang: r.lang, authWall: r.authWall || null, platform: isRespanPlatformUrl(r.url) ? 'respan' : undefined, note: r.note || undefined };
          ui({ kind: 'browser', action: 'read', url: info.url, title: info.title, text: String(r.text || '').slice(0, 1200), truncated: info.truncated, lang: info.lang, authWall: info.authWall, platform: info.platform, note: info.note, at: Date.now() });
          return info;
        } catch (e) {
          const msg = String(e?.message || e);
          const respan = isRespanPlatformUrl(url);
          const note = respan ? respanReadNote(url, {}) : 'I cannot access login-protected, CAPTCHA, or otherwise inaccessible content, and I will not bypass protections.';
          ui({ kind: 'browser', action: 'error', source: 'read', url: String(url), error: msg, note, at: Date.now() });
          return { ok: false, url: String(url), platform: respan ? 'respan' : undefined, error: `Could not read page content: ${msg}`, note };
        }
      },
    },
    {
      name: 'browser_respan_bridge_status',
      description: `Check whether a safe local authenticated browser bridge/extension is available for Respan platform reading (observe, read-only). The bridge, if connected by the user, can expose only visible page content (title/url/text/elements) from the user's signed-in browser session on https://platform.respan.ai/ without sending passwords, cookies, or session tokens to JARVIS V2. This does not connect to or share any page content; it only reports bridge availability/configuration status.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Check local authenticated browser bridge status for Respan' },
      execute: async () => {
        const st = await respanBridgeStatus({ configUrl: respanBridgeUrl });
        ui({ kind: 'browser', action: 'respan_bridge', status: st, at: Date.now() });
        return st;
      },
    },
    {
      name: 'browser_read_respan_authenticated',
      description: `Read the visible content of a Respan platform page (https://platform.respan.ai/...) from the user's current signed-in browser session via a safe local browser bridge/extension, when available (observe). Requires explicit user approval before sharing page content with JARVIS V2. Returns only visible page title, URL, text, and displayed elements; never extracts or transmits passwords, cookies, or session tokens, never bypasses login/CAPTCHA, and never performs account changes/submissions/publishing. If no connected bridge is available, it reports that clearly and does not claim success.`,
      parameters: z.object({
        url: z.string().min(1).describe('A https://platform.respan.ai/ URL to read from the authenticated browser session.'),
      }),
      permission: { level: 'observe', requiresApproval: true, description: 'Share visible authenticated Respan page content with JARVIS V2 via local bridge (explicit consent required)' },
      execute: async ({ url }) => {
        const v = checkFetch(String(url));
        if (v.level === 'block') throw new Error(v.reason || 'That URL cannot be read.');
        if (!isRespanPlatformUrl(v.url)) {
          throw new Error('Authenticated browser reading is only supported for https://platform.respan.ai/ URLs.');
        }
        const r = await readRespanAuthenticatedPage(v.url, { configUrl: respanBridgeUrl });
        ui({ kind: 'browser', action: r.ok ? 'read_authenticated' : 'error', source: 'respan_bridge', url: v.url, title: r.title || '', text: String(r.text || '').slice(0, 1200), elements: Array.isArray(r.elements) ? r.elements.slice(0, 20) : undefined, authWall: r.authWall || null, platform: 'respan', authenticated: !!r.authenticated, error: r.error || undefined, note: r.note || undefined, at: Date.now() });
        return r;
      },
    },
    {
      name: 'browser_navigate',
      description: `Navigate browser history/state for a page you are working with (observe). Supports: open (open a URL in default browser), back/forward/reload as explicit user-requested actions reported for clarity. Works with supported platform pages such as Respan (https://platform.respan.ai/) by opening/reopening in the default browser (preserving existing browser login session; no credentials/cookies/tokens accessed). Back/forward/reload cannot be driven inside an external default browser session without control APIs; this tool performs best-effort and clearly reports limitations. Never submits forms, posts, publishes, purchases, or changes user/account data.`,
      parameters: z.object({
        action: z.enum(['open', 'back', 'forward', 'reload']),
        url: z.string().optional().describe('URL to open or (re)load. Required for open/reload; recommended for back/forward as fallback target.'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Navigate or open a page in the default browser' },
      execute: async ({ action, url }) => {
        const act = String(action || '').toLowerCase();
        if (!BROWSER_ACTIONS.includes(act)) throw new Error('Unsupported navigation action.');
        if ((act === 'open' || act === 'reload') && !url) throw new Error('url is required for open/reload.');
        if (act === 'open' || act === 'reload' || (url && (act === 'back' || act === 'forward'))) {
          const v = checkFetch(String(url));
          if (v.level === 'block') throw new Error(v.reason || 'That URL cannot be opened.');
          const r = await browserOpenUrl(v.url, { execFile: (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => err ? rej(Object.assign(err, { stderr })) : res({ stdout, stderr }))) });
          const respan = isRespanPlatformUrl(v.url);
          const baseNote = (act === 'back' || act === 'forward')
            ? `True in-browser ${act} is not available for an external default browser session; opened the provided URL instead.`
            : (act === 'reload' ? 'Reload performed by reopening the URL in the default browser.' : 'Opened in the default browser.');
          const note = respan ? `${baseNote} Respan platform: existing browser login session is preserved in the browser; no credentials/cookies/tokens accessed and no account actions performed.` : baseNote;
          ui({ kind: 'browser', action: 'navigate', nav: act, url: v.url, with: r.with, note, platform: respan ? 'respan' : undefined, at: Date.now() });
          return { ok: true, action: act, url: v.url, with: r.with, platform: respan ? 'respan' : undefined, note };
        }
        const note = `Cannot perform ${act} without browser session control and no URL was provided. Ask the user for the URL or to use their browser controls.`;
        ui({ kind: 'browser', action: 'navigate', nav: act, url: url || null, note, at: Date.now() });
        return { ok: false, action: act, url: url || null, note };
      },
    },
    {
      name: 'browser_interact',
      description: `Perform active browser automation via Playwright on system Chromium/Brave (trusted). Supports navigate, click, fill inputs, extract text, evaluate script, take screenshots, and close browser. Does not bypass logins or security protections. Uses persistent browser profile for authenticated sessions.`,
      parameters: z.object({
        action: z.enum(['navigate', 'click', 'fill', 'screenshot', 'evaluate', 'text', 'close', 'wait_for_selector', 'hover', 'scroll', 'select_option', 'get_accessibility_tree', 'find_elements']).describe('The browser automation action to perform.'),
        url: z.string().optional().describe('URL to navigate to (required for action: navigate).'),
        selector: z.string().optional().describe('CSS selector of the target element (for click, fill, text, hover, scroll).'),
        value: z.string().optional().describe('Text value to fill into the input (for action: fill).'),
        expression: z.string().optional().describe('JavaScript expression to evaluate (for action: evaluate).'),
        options: z.object({}).optional().describe('Additional options for the action.'),
      }),
      permission: { level: 'browser_control', requiresApproval: false, description: 'Interact with automated browser page via Playwright' },
      execute: async ({ action, url, selector, value, expression, options = {} }, ctx) => {
        const intelligence = getBrowserIntelligence();
        const pw = getPlaywrightAdapter();
        // V2.2 guardrails at the tool boundary, not only in the chat-side review: file://, javascript:
        // and data: URLs and private/loopback/link-local hosts are refused here too, and a form submit,
        // a secret field or a download still asks.
        const guard = checkBrowserAction({ type: action, url, field: selector, text: value });
        if (guard.decision === 'BLOCK') throw new Error(guard.reason || 'That browser action is blocked.');
        if (guard.decision === 'ASK' && !(await confirm(`Allow this browser action? ${guard.reason}`, ctx))) {
          throw new Error(`${userName} said no, so the browser action was not done.`);
        }

        if (action === 'navigate') {
          if (!url) throw new Error('url is required for navigate action.');
          const v = checkFetch(String(url));
          if (v.level === 'block') throw new Error(v.reason || 'That URL cannot be opened.');
          if (!pw.isRunning()) await pw.launch({ headless: options.headless !== false });
          const res = await pw.navigate(url, options);
          return { ok: true, action, url: v.url, ...res };
        }
        if (action === 'click') {
          if (!selector) throw new Error('selector is required for click action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.click(selector, options);
          return { ok: true, action, selector, ...res };
        }
        if (action === 'fill') {
          if (!selector) throw new Error('selector is required for fill action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.type(selector, value ?? '', options);
          return { ok: true, action, selector, ...res };
        }
        if (action === 'text') {
          if (!pw.isRunning()) await pw.launch();
          const text = await pw.getText(selector || 'body');
          return { ok: true, action, selector: selector || 'body', text: text.slice(0, 5000) };
        }
        if (action === 'screenshot') {
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.screenshot(options);
          return { ok: true, action, format: 'png', base64: res.base64 };
        }
        if (action === 'evaluate') {
          if (!expression) throw new Error('expression is required for evaluate action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.evaluate(expression);
          return { ok: true, action, result: res };
        }
        if (action === 'close') {
          await pw.close();
          return { ok: true, action, closed: true };
        }
        if (action === 'wait_for_selector') {
          if (!selector) throw new Error('selector is required for wait_for_selector action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.waitForSelector(selector, options);
          return { ok: true, action, selector, ...res };
        }
        if (action === 'hover') {
          if (!selector) throw new Error('selector is required for hover action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.hover(selector);
          return { ok: true, action, selector, ...res };
        }
        if (action === 'scroll') {
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.scroll(selector, options.deltaX || 0, options.deltaY || 0);
          return { ok: true, action, selector, ...res };
        }
        if (action === 'select_option') {
          if (!selector) throw new Error('selector is required for select_option action.');
          if (!value) throw new Error('value is required for select_option action.');
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.selectOption(selector, value);
          return { ok: true, action, selector, value, ...res };
        }
        if (action === 'get_accessibility_tree') {
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.getAccessibilityTree(options.rootSelector);
          return { ok: true, action, ...res };
        }
        if (action === 'find_elements') {
          if (!pw.isRunning()) await pw.launch();
          const res = await pw.findElements(options.criteria || {});
          return { ok: true, action, ...res };
        }
        throw new Error(`Unsupported browser action: ${action}`);
      },
    },
    {
      name: 'open', description: 'Open a website, a file or folder, or an app by name (e.g. "Safari", "https://skool.com", "~/Documents"). Links open in the default browser; set app to open one in a particular browser or app (e.g. app "Safari" when the user says "in Safari").',
      parameters: z.object({ target: z.string(), app: z.string().optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Open a website, file, folder or app' },
      execute: async ({ target, app }) => {
        let t = String(target).trim();
        // A bare web address ("example.com", "www.bbc.co.uk/news") is a link, not an app name: it used to fail as
        // "Unable to find application named example.com" and cost a retry. App bundles ("Notes.app") stay apps.
        if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(t) && !/\.app$/i.test(t)) t = `https://${t}`;
        const isFile = /^[~/.]/.test(t) && await fs.stat(expand(t)).then((s) => s.isFile() && (s.mode & 0o111) !== 0, () => false);
        allowed(checkOpen(t, HOME, { executable: isFile }));
        agentChangesScreen();
        // mailto: has no //, but it's a link too (it used to be taken for an app name and fail).
        const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^mailto:/i.test(t), isPath = /^[~/.]/.test(t) || /^[a-z]:\\/i.test(t);
        let r;
        const inApp = app && ['darwin', 'win32'].includes(process.platform) && (isUrl || isPath) ? ['-a', String(app)] : [];
        if (process.platform === 'darwin') r = await run('open', isUrl || isPath ? [...inApp, isPath ? expand(t) : t] : ['-a', t]);
        else if (process.platform === 'win32') r = await winOpen(isPath ? expand(t) : t, app && (isUrl || isPath) ? String(app) : '');
        // Linux: links and files go to xdg-open; a plain name is an app, found by its .desktop file.
        else if (isUrl || isPath) r = await launch('xdg-open', [isPath ? expand(t) : t]);
        else r = await openLinuxApp(t);
        // Not installed: say so plainly, so the model doesn't go hunting for it with scripts (which need a yes each).
        if (r.err && /Unable to find application/i.test(r.stderr)) throw new Error(`There's no app called "${inApp.length ? app : t}" on ${THIS_COMPUTER} (not installed, or it has another name). Don't look for it another way; tell ${userName} and carry on with the rest.`);
        if (r.err) throw new Error(r.stderr.trim() || `Couldn't open ${t}.`);
        if (lastShot) lastShot.used = true;
        return `Opened ${t}${inApp.length ? ` in ${app}` : ''}.`;
      },
    },
    {
      name: 'file_info', description: 'Show information about a file or folder inside your allowed folders (type, size, modified time, readable text hint). Supports Arabic and English names. Paths may start with ~.',
      parameters: z.object({ path: z.string() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read file or folder information' },
      execute: async ({ path: p }) => {
        const f = allowed(checkFileRead(at(p), HOME));
        const st = await fs.lstat(f);
        const kind = st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'other';
        let textHint = '';
        if (st.isFile() && st.size <= 512 * 1024) {
          try {
            const buf = await fs.readFile(f);
            const sample = buf.subarray(0, Math.min(buf.length, 8192));
            textHint = sample.includes(0) ? 'binary (not a text file)' : 'text (UTF-8 readable)';
          } catch { textHint = 'unreadable'; }
        } else if (st.isFile()) textHint = 'large file';
        const lines = [
          `path: ${f}`,
          `name: ${path.basename(f)}`,
          `type: ${kind}`,
          `size: ${st.size} bytes`,
          `modified: ${st.mtime.toISOString()}`,
          `created: ${st.birthtime ? st.birthtime.toISOString() : ''}`,
        ];
        if (st.isSymbolicLink()) { try { lines.push(`link: ${await fs.readlink(f)}`); } catch {} }
        if (textHint) lines.push(`content: ${textHint}`);
        return lines.join('\n');
      },
    },
    {
      name: 'find_files', description: 'Search for files and folders by name or extension inside a folder in your allowed folders (not by content). Supports Arabic and English names. name: part of the name to match (case-insensitive for Latin). ext: extension like ".txt" or "txt". max: max results (default 200).',
      parameters: z.object({ dir: z.string(), name: z.string().optional(), ext: z.string().optional(), max: z.number().int().min(1).max(1000).optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Search files and folders by name or extension' },
      execute: async ({ dir, name, ext, max = 200 }) => {
        const root = allowed(checkFileRead(at(dir), HOME));
        const wantName = name ? String(name).toLocaleLowerCase() : null;
        let wantExt = ext ? String(ext).toLocaleLowerCase() : null;
        if (wantExt && !wantExt.startsWith('.')) wantExt = '.' + wantExt;
        const out = [];
        const walk = async (d, depth) => {
          if (out.length >= max || depth > 12) return;
          let ents;
          try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
          for (const e of ents) {
            if (out.length >= max) return;
            const full = path.join(d, e.name);
            const lower = e.name.toLocaleLowerCase();
            const matchName = !wantName || lower.includes(wantName);
            const matchExt = !wantExt || lower.endsWith(wantExt);
            if (matchName && matchExt) out.push(e.isDirectory() ? full + '/' : full);
            if (e.isDirectory() && !e.isSymbolicLink()) await walk(full, depth + 1);
          }
        };
        await walk(root, 0);
        return (out.join('\n') || 'No matches.') + (out.length >= max ? `\n…(stopped at ${max})` : '');
      },
    },
    {
      name: 'create_directory', description: 'Create a new directory (and missing parents) inside your allowed folders. Requires explicit approval for each operation.',
      parameters: z.object({ path: z.string() }), executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Create a directory' },
      execute: async ({ path: p }) => {
        if (!allowActions()) throw new Error(actionsOff);
        p = at(p);
        const v = checkFileCreate(p, HOME);
        if (v.level === BLOCK && /already exists/.test(v.reason)) {
          const st = await fs.stat(allowed(checkFileRead(p, HOME))).catch(() => null);
          if (st?.isDirectory()) return `Directory already exists: ${v.path}.`;
          throw new Error(`Blocked for safety: ${v.reason}`);
        }
        const d = allowed(v);
        await fs.mkdir(d, { recursive: true });
        return `Created directory ${d}.`;
      },
    },
    {
      name: 'copy_file', description: 'Copy a file or folder to a new location inside your allowed folders. Requires explicit approval for each operation. Does not overwrite existing destinations.',
      parameters: z.object({ from: z.string(), to: z.string() }), executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Copy a file or folder' },
      execute: async ({ from, to }) => {
        if (!allowActions()) throw new Error(actionsOff);
        from = at(from); to = at(to);
        const src = allowed(checkFileSource(from, HOME));
        const dst = allowed(checkFileDest(to, HOME));
        const st = await fs.lstat(src);
        if (st.isDirectory()) await fs.cp(src, dst, { recursive: true, errorOnExist: true, dereference: false });
        else if (st.isSymbolicLink()) { const target = await fs.readlink(src); await fs.symlink(target, dst); }
        else await fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
        return `Copied ${src} to ${dst}.`;
      },
    },
    {
      name: 'move_file', description: 'Move a file or folder to a new location inside your allowed folders. Requires explicit approval for each operation. Does not overwrite existing destinations.',
      parameters: z.object({ from: z.string(), to: z.string() }), executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Move a file or folder' },
      execute: async ({ from, to }) => {
        if (!allowActions()) throw new Error(actionsOff);
        from = at(from); to = at(to);
        const src = allowed(checkFileSource(from, HOME, { forWrite: true }));
        const dst = allowed(checkFileDest(to, HOME));
        await fs.mkdir(path.dirname(dst), { recursive: true });
        await fs.rename(src, dst);
        return `Moved ${src} to ${dst}.`;
      },
    },
    {
      name: 'rename_file', description: 'Rename a file or folder inside your allowed folders. Requires explicit approval for each operation. Does not overwrite existing names.',
      parameters: z.object({ path: z.string(), newName: z.string() }), executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Rename a file or folder' },
      execute: async ({ path: p, newName }) => {
        if (!allowActions()) throw new Error(actionsOff);
        p = at(p);
        if (!newName || /[\\/]/.test(newName) || newName === '.' || newName === '..') throw new Error('newName must be a plain name (no path separators).');
        const src = allowed(checkFileSource(p, HOME, { forWrite: true }));
        const dstPath = path.join(path.dirname(src), newName);
        const dst = allowed(checkFileDest(dstPath, HOME));
        await fs.rename(src, dst);
        return `Renamed to ${dst}.`;
      },
    },
    {
      name: 'delete_file',
      description: 'Delete a file or folder inside your allowed folders. By default, safely moves it to the system trash (recoverable). Set permanent to true only if explicitly requested to permanently destroy the file/folder. Requires explicit user approval.',
      parameters: z.object({
        path: z.string().describe('The file or folder path to delete (inside allowed folders)'),
        permanent: z.boolean().optional().default(false).describe('If true, permanently remove instead of moving to trash (default false).'),
      }),
      executionMode: 'sequential',
      permission: { level: 'sensitive', requiresApproval: true, description: 'Delete or trash a file or folder' },
      execute: async ({ path: p, permanent = false }, ctx) => {
        if (!allowActions()) throw new Error(actionsOff);
        p = at(p);
        const target = allowed(checkFileDelete(p, HOME));
        if (!ctx?.approved && !(await confirm(`Delete ${p}${permanent ? ' permanently' : ' (move to trash)'}?`, ctx))) {
          throw new Error(`${userName} said no, so ${p} was not deleted.`);
        }
        if (!permanent) {
          try {
            if (process.platform === 'linux') {
              const r = await run('gio', ['trash', target]);
              if (!r.err) return `Moved ${target} to trash.`;
            } else if (process.platform === 'darwin') {
              const r = await run('osascript', ['-e', `tell application "Finder" to delete POSIX file "${target}"`]);
              if (!r.err) return `Moved ${target} to trash.`;
            }
          } catch {}
        }
        const st = await fs.lstat(target);
        if (st.isDirectory()) await fs.rm(target, { recursive: true, force: true });
        else await fs.unlink(target);
        return `Deleted ${target}${permanent ? ' permanently' : '.'}`;
      },
    },
    {
      name: 'remember_commitment',
      description: `Save something ${userName} has committed to doing, or anything they ask to be reminded about, so you can remind them at the right moment. Use it whenever they say they will do something or say "remind me". kind: 'reminder' for a plain "remind me to X at/in …" (it clears itself once the nudge is given), 'commitment' (default) for something they say they'll do or finish ("I'll finish the slides by Friday"), which stays open until they say it's done. due: a relative time like "in 90s", "in 5m", "in 1h30m" or "in 2 days" (best for short timers), or a local time YYYY-MM-DDTHH:mm:ss, YYYY-MM-DDTHH:mm, or YYYY-MM-DD if only the day is known; omit if there's no time at all. Resolve words like "Thursday", "at 2" or "tonight" from the timestamp on their message. repeat: only when they ask for it again and again ("every morning", "every weekday at 9", "every 2 hours", "on Mondays and Thursdays"): one of daily, weekdays, weekends, weekly, monthly, yearly, "every N minutes|hours|days|weeks|months" (at least 5 minutes), or days like "mon,wed,fri". It needs due, set to the first time (e.g. tomorrow 09:00 for "every morning at 9"). A repeating 'reminder' moves to its next time each time it fires; a repeating 'commitment' (a habit they want held to, like the gym) moves on when they mark it done. One saved item covers the whole series: never save one per day.`,
      parameters: z.object({ text: z.string().min(2).max(200), due: z.string().optional(), kind: z.enum(['reminder', 'commitment']).optional(), repeat: z.string().max(60).optional() }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Save a reminder or commitment' },
      execute: async ({ text, due, kind, repeat }) => {
        const ms = parseDue(due);
        if (ms === undefined) throw new Error(`Couldn't read the time "${due}". Use YYYY-MM-DDTHH:mm or YYYY-MM-DD.`);
        const r = repeat === undefined ? null : parseRepeat(repeat);
        if (r === undefined) throw new Error(`Couldn't read the repeat "${repeat}". Use daily, weekdays, weekly, monthly, "every 2 hours" (5 minutes or more) or days like "mon,wed,fri".`);
        if (r && !ms) throw new Error('A repeating reminder needs due: the first time it should go off.');
        // A plain reminder with no time has nothing to fire, so it's kept like a commitment.
        const c = await addCommitment(text, ms, ms ? kind : 'commitment', r?.spec);
        onCommitments(c);
        return `Saved as ${c.id}${c.due ? `, due ${fmtWhen(c.due)}` : ''}${c.repeat ? `, repeating ${repeatLabel(c.repeat)}` : ''}. I'll remind them${c.due ? ' when it is due' : ''}.`;
      },
    },
    {
      name: 'update_commitment',
      description: 'Mark a saved commitment done or dropped, or change its due time (same format as remember_commitment; use "none" to clear it) or its repeat (same format; "none" stops it repeating). Done on a repeating one ticks off this time and moves it to the next; dropped ends the whole series, so only drop one when they want it gone for good.',
      parameters: z.object({ id: z.string(), status: z.enum(['open', 'done', 'dropped']).optional(), due: z.string().optional(), repeat: z.string().max(60).optional() }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Change a saved commitment' },
      execute: async ({ id, status, due, repeat }) => {
        const ms = due === undefined ? undefined : due === 'none' ? null : parseDue(due);
        if (ms === undefined && due !== undefined) throw new Error(`Couldn't read the time "${due}".`);
        const r = repeat === undefined ? undefined : parseRepeat(repeat);
        if (r === undefined && repeat !== undefined) throw new Error(`Couldn't read the repeat "${repeat}".`);
        const c = await updateCommitment(id, { status, dueMs: ms, repeat: repeat === undefined ? undefined : r?.spec ?? null });
        if (!c) throw new Error(`No commitment with id ${id}. Call list_commitments to see the ids.`);
        onCommitments(c);
        if (c.advanced) return `Ticked off this time. ${c.id} repeats ${repeatLabel(c.repeat)}; next due ${fmtWhen(c.due)}.`;
        return `${c.id} is now ${c.status}${c.due ? `, due ${fmtWhen(c.due)}` : ''}${c.repeat ? `, repeating ${repeatLabel(c.repeat)}` : ''}.`;
      },
    },
    {
      name: 'forget_fact', description: 'Delete a saved fact that is wrong or that the user asks you to forget. Ids are in the memory section of the <live-state> block.',
      parameters: z.object({ id: z.string() }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Forget a saved fact' },
      execute: async ({ id }) => { const f = await forgetFact(id); if (!f) throw new Error(`No fact with id ${id}.`); return `Forgot: ${f.text}`; },
    },
    {
      // The step trail on screen. Free to call: always alongside other tool calls, never in a turn of its own.
      name: 'plan_steps',
      description: 'Shows the user a checklist of the parts of a request with 3 or more separate parts (do x, then y, then z). First call: steps, a few words each, in order, in the same turn as your first action. After that, in the same turn as the tool calls that do a part, call it with now: [that part\'s number(s), from 1]; it ticks off by itself when those calls succeed. A part you skip or can\'t do: skipped: [{step, why}], why in a few plain words, in the same turn as your next tool call. Never call it in a turn on its own, and never for one- or two-part requests.',
      parameters: z.object({
        steps: z.array(z.string()).min(2).max(8).optional(),
        now: z.array(z.number().int()).optional(),
        skipped: z.array(z.object({ step: z.number().int(), why: z.string() })).optional(),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Show the steps of a task on screen' },
      execute: async (args) => { onPlan(args); return 'ok'; },
    },
    {
      name: 'make_plan',
      description: 'Create an autonomous multi-step execution plan for complex tasks (Batch 6). Validates dependency ordering and prepares steps for execution.',
      parameters: z.object({
        goal: z.string().min(3).describe('The overall objective or goal of the plan'),
        steps: z.array(z.object({
          id: z.string().optional().describe('Unique step id, e.g. "step1"'),
          title: z.string().min(1).describe('Short summary of what this step does'),
          tool: z.string().min(1).describe('The tool to execute, e.g. "write_file", "desktop_click"'),
          args: z.string().optional().describe('Arguments for the tool as a JSON string or plain text'),
          dependsOn: z.array(z.string()).optional().describe('Step IDs this step depends on'),
          verify: z.string().optional().describe('Optional post-condition verification as a JSON string (e.g. "{\\"type\\":\\"file_exists\\",\\"target\\":\\"~/doc.txt\\"}")'),
        })).min(1).max(20).describe('List of steps to execute in order'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Create an execution plan' },
      execute: async ({ goal, steps }) => {
        const parsedSteps = steps.map(s => {
          let a = s.args;
          if (typeof a === 'string') { try { a = JSON.parse(a); } catch {} }
          let v = s.verify;
          if (typeof v === 'string') { try { v = JSON.parse(v); } catch {} }
          return { ...s, args: a, verify: v };
        });
        const plan = createPlan({ goal, steps: parsedSteps });
        const v = validatePlan(plan);
        if (!v.ok) throw new Error(`Invalid plan: ${v.errors.join(', ')}`);
        activePlan = plan;
        onPlan({ steps: plan.steps.map(s => s.title) });
        return {
          ok: true,
          planId: plan.id,
          goal: plan.goal,
          stepCount: plan.steps.length,
          steps: plan.steps.map(s => ({ id: s.id, title: s.title, tool: s.tool, status: s.status, dependsOn: s.dependsOn })),
        };
      },
    },
    {
      name: 'execute_plan',
      description: 'Execute the steps in an active or provided plan (Batch 6). Executes ready steps sequentially, evaluates post-condition verifications, and reports execution progress.',
      parameters: z.object({
        planId: z.string().optional().describe('ID of the plan to execute (defaults to active plan)'),
        maxSteps: z.number().int().min(1).max(30).optional().default(10),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Execute plan steps autonomously' },
      execute: async ({ planId, maxSteps = 10 }, ctx) => {
        if (!activePlan || (planId && activePlan.id !== planId)) {
          throw new Error('No active plan found. Call make_plan first.');
        }
        const plan = activePlan;
        const results = [];
        let executed = 0;

        while (executed < maxSteps) {
          refreshPlan(plan);
          const readyStep = plan.steps.find(s => (s.status === 'ready' || s.status === 'pending') && (!s.dependsOn?.length || s.dependsOn.every(d => plan.steps.find(x => x.id === d)?.status === 'completed')));
          if (!readyStep) break;

          updateStep(plan, readyStep.id, { status: 'running' });
          const stepIndex = plan.steps.indexOf(readyStep);
          onPlan({ now: [stepIndex + 1] });

          const toolDef = tools.find(t => t.name === readyStep.tool);
          if (!toolDef) {
            updateStep(plan, readyStep.id, { status: 'failed', error: `Tool ${readyStep.tool} not found` });
            results.push({ stepId: readyStep.id, title: readyStep.title, status: 'failed', error: `Tool ${readyStep.tool} not found` });
            break;
          }

          try {
            const out = await toolDef.execute(readyStep.args || {}, ctx);
            let verified = true;
            let verifyErr = null;

            if (readyStep.meta?.verify || readyStep.verify) {
              const cond = readyStep.meta?.verify || readyStep.verify;
              const { createVerify } = await import('./desktop/verify.mjs');
              const desk = await getDesktopLayer().catch(() => null);
              const verifier = createVerify({
                isWindowFocused: desk ? (t) => desk.windows.isWindowFocused(t) : null,
                readClipboard: desk ? () => desk.clipboard.read() : null,
              });
              const vRes = await verifier.verify(Array.isArray(cond) ? cond : [cond]);
              if (vRes.some(r => !r.ok)) {
                verified = false;
                verifyErr = vRes.find(r => !r.ok)?.error || 'Verification check failed';
              }
            }

            if (verified) {
              updateStep(plan, readyStep.id, { status: 'completed', result: typeof out === 'string' ? out : JSON.stringify(out) });
              results.push({ stepId: readyStep.id, title: readyStep.title, status: 'completed', result: out });
            } else {
              updateStep(plan, readyStep.id, { status: 'failed', error: verifyErr });
              results.push({ stepId: readyStep.id, title: readyStep.title, status: 'failed', error: verifyErr });
              break;
            }
          } catch (e) {
            const errStr = String(e?.message || e);
            updateStep(plan, readyStep.id, { status: 'failed', error: errStr });
            results.push({ stepId: readyStep.id, title: readyStep.title, status: 'failed', error: errStr });
            break;
          }
          executed++;
        }

        refreshPlan(plan);
        return {
          planId: plan.id,
          goal: plan.goal,
          status: plan.status,
          stepsCompleted: plan.steps.filter(s => s.status === 'completed').length,
          totalSteps: plan.steps.length,
          executedSteps: results,
        };
      },
    },
    {
      name: 'skill_list',
      description: 'List all registered skills/macros in the skill registry (V2.4). Returns skill names, IDs, triggers, and descriptions.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'List registered skills' },
      execute: async () => {
        const reg = getSkillRegistry();
        await reg.init();
        const skills = reg.list();
        if (!skills.length) return 'No registered skills found in registry.';
        return skills.map(s => `${s.id}: ${s.name} - ${s.description} (triggers: ${(s.triggers || []).join(', ')})`).join('\n');
      },
    },
    {
      name: 'skill_run',
      description: 'Run a predefined skill from the skill registry by ID (V2.4), passing parameters as needed.',
      parameters: z.object({
        id: z.string().describe('The ID of the skill to execute'),
        params: z.string().optional().describe('Parameters for the skill as a JSON string, e.g. "{\\"topic\\":\\"images\\"}"'),
      }),
      permission: { level: 'sensitive', requiresApproval: true, description: 'Run a workflow skill' },
      execute: async ({ id, params = {} }, ctx) => {
        let p = params;
        if (typeof p === 'string') {
          try { p = JSON.parse(p); } catch {}
        }
        const reg = getSkillRegistry();
        await reg.init();
        const skill = reg.get(id);
        if (!skill) throw new Error(`Skill "${id}" not found.`);
        if (!ctx?.approved && !(await confirm(`Run skill "${skill.name}"?`, ctx))) {
          throw new Error(`${userName} denied running skill "${skill.name}".`);
        }
        const runTool = async ({ tool, args }) => {
          const t = tools.find(x => x.name === tool);
          if (!t) throw new Error(`Tool ${tool} not found`);
          return t.execute(args || {}, ctx);
        };
        const verifyCondition = async (cond) => {
          const { createVerify } = await import('./desktop/verify.mjs');
          const desk = await getDesktopLayer().catch(() => null);
          const verifier = createVerify({
            isWindowFocused: desk ? (t) => desk.windows.isWindowFocused(t) : null,
            readClipboard: desk ? () => desk.clipboard.read() : null,
          });
          const res = await verifier.verify(Array.isArray(cond) ? cond : [cond]);
          const failed = res.find(r => !r.ok);
          return failed ? { ok: false, error: failed.error } : { ok: true };
        };
        const executor = getSkillExecutor({ registry: reg });
        return executor.executeDeclarative(id, p || {}, { runTool, verifyCondition, signal: ctx?.signal });
      },
    },
    {
      name: 'skill_save',
      description: 'Register and save a declarative workflow skill (V2.4) composed of authorized tool steps. Never executes raw JS code.',
      parameters: z.object({
        id: z.string().min(1).max(80).regex(/^[a-z0-9_-]+$/i).describe('Alphanumeric skill ID with dashes/underscores'),
        name: z.string().min(1).max(120).describe('Human-readable skill title'),
        description: z.string().max(500).optional().describe('What the workflow skill accomplishes'),
        triggers: z.array(z.string().min(1).max(120)).optional().describe('Trigger phrases that match this skill'),
        stepsJson: z.string().min(2).describe('JSON array of declarative steps, e.g. "[{\\"id\\":\\"s1\\",\\"tool\\":\\"memory_search\\",\\"args\\":{\\"query\\":\\"${topic}\\"}}]"'),
      }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Save a declarative workflow skill' },
      execute: async ({ id, name, description = '', triggers = [], stepsJson }, ctx) => {
        let steps;
        try {
          steps = JSON.parse(stepsJson);
        } catch (e) {
          throw new Error(`Invalid stepsJson: ${e.message}`);
        }
        if (!Array.isArray(steps) || steps.length === 0) {
          throw new Error('stepsJson must be a non-empty JSON array of tool steps.');
        }
        for (const s of steps) {
          if (!s?.tool || !tools.some((t) => t.name === s.tool)) {
            throw new Error(`Step references unknown tool "${s?.tool}".`);
          }
          if (s.tool === 'skill_run' || s.tool === 'skill_save') {
            throw new Error(`Recursive skill tool "${s.tool}" is not allowed inside a skill step.`);
          }
        }
        if (!ctx?.approved && !(await confirm(`Save declarative skill "${name}" (${steps.length} step${steps.length === 1 ? '' : 's'})?`, ctx))) {
          throw new Error(`${userName} denied saving skill "${name}".`);
        }
        const reg = getSkillRegistry();
        await reg.init();
        reg.register({ id, name, description, triggers, steps });
        await reg.saveToDisk(id);
        return `Saved skill "${id}" (${name}) with ${steps.length} step(s).`;
      },
    },
    {
      name: 'show_list', description: "Show the user their list on screen (reminders and commitments, Today and Later). Use when they ask to see their list, to-dos or reminders; then answer in a few words, don't read it all out.",
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Show the list on screen' },
      execute: async () => { showList(); return 'The list is on screen.'; },
    },
    {
      name: 'security_audit_system',
      description: 'Run a read-only local defensive security posture audit on this computer (listening network ports, active outbound connections, firewalld/ufw zones, SELinux status, kernel network hardening, DNS, ~/.ssh/~/.gg/~/.gnupg/KWallet permissions, and autostart entries). Never reads secret file contents.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Audit local system security posture (read-only)' },
      execute: async () => {
        const res = await auditSystemSecurity({ home: HOME });
        return JSON.stringify({
          score: res.score, status: res.status, summary: res.summary,
          firewall: res.firewall, selinux: res.selinux, dns: res.dns, sysctl: res.sysctl,
          ssh: res.ssh, gateway: res.gateway,
          fim: res.fim, runtime: res.runtime, bruteForce: res.bruteForce, appConnections: res.appConnections,
          establishedCount: res.establishedCount, findings: res.findings, checkedAt: res.checkedAt,
        }, null, 2);
      },
    },
    {
      name: 'security_network_audit',
      description: 'Run a focused read-only network security audit on this device (exposed listening services, suspicious active outbound connections, firewalld/ufw active zone & ports, kernel SYN-cookie/rp_filter/ICMP-redirect hardening, and DNS/DoT resolver posture).',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Audit local network security posture (read-only)' },
      execute: async () => {
        const res = await auditNetworkSecurity();
        return JSON.stringify(res, null, 2);
      },
    },
    {
      name: 'security_harden_plan',
      description: `Build a read-only network and system hardening plan for this computer: the firewall, the kernel network settings, sshd (only when it listens), private-key folder permissions and the WiFi you are on. Each step has the exact command that fixes it, how to prove it worked, and whether it needs root. Nothing is changed and no command is run: say the top two or three items in a few words, then show the plan on a card if they want it all. For the raw numbers use security_audit_system.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Build a hardening plan (read-only)' },
      execute: async () => {
        const report = await auditSystemSecurity({ home: HOME });
        const plan = buildHardeningPlan(report);
        return planText(plan);
      },
    },
    {
      name: 'security_scan_secrets',
      description: 'Scan an allowed local text file for accidentally exposed API keys, tokens, or private keys. Returns masked findings only (never prints raw secrets).',
      parameters: z.object({ path: z.string().min(1).describe('Path to a file inside your allowed folders') }),
      permission: { level: 'observe', requiresApproval: false, description: 'Scan an allowed file for leaked secrets (masked output)' },
      execute: async ({ path: target }) => {
        const resolved = expand(target);
        const res = await scanPathForSecrets(resolved, HOME);
        return JSON.stringify(res, null, 2);
      },
    },
    {
      name: 'security_file_snapshot',
      description: 'Take a read-only integrity snapshot of the watched folders (~/.ssh, ~/.gnupg, autostart, systemd user units, ~/.local/bin, wallet dirs, ~/.gg): every file with its mode, size and setuid/setgid/world-writable flags, plus findings for loose key permissions. Changes nothing.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Snapshot watched folders (read-only)' },
      execute: async () => {
        const snap = await snapshotWatchedFiles({ home: HOME });
        return JSON.stringify({ files: snap.files, findings: findingsFromSnapshot(snap), checkedAt: snap.checkedAt }, null, 2);
      },
    },
    {
      name: 'security_runtime_audit',
      description: 'Read-only runtime behaviour audit (procfs, no root): a shell started directly by the desktop, programs running from /tmp or the download cache, and possible crypto-miner processes. Changes nothing.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Audit running processes (read-only)' },
      execute: async () => JSON.stringify(await auditRuntimeBehaviour(), null, 2),
    },
    {
      name: 'security_bruteforce_audit',
      description: 'Read-only brute-force audit: count failed logins in the system journal per source over the last hour. Sources over the threshold get one finding each with the exact firewalld ban command and its verify command. Nothing is banned here; say the top items in a few words.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Count failed logins per source (read-only)' },
      execute: async () => JSON.stringify(await auditBruteForce(), null, 2),
    },
    {
      name: 'security_app_connections',
      description: 'List the established outbound connections grouped by application (read-only, like OpenSnitch without blocking): which program connects where. Flags connections to known command-and-control ports. Changes nothing and blocks nothing.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'List connections by application (read-only)' },
      execute: async () => JSON.stringify(await auditApplicationConnections(), null, 2),
    },
    {
      name: 'security_check_url',
      description: 'Inspect a URL for defensive security risks (dangerous schemes like javascript:/file:, IP-literal hosts, punycode/IDN homograph spoofing, @ credential traps, or blocked destinations).',
      parameters: z.object({ url: z.string().min(1).describe('URL to inspect') }),
      permission: { level: 'observe', requiresApproval: false, description: 'Check a URL for phishing or scheme security risks' },
      execute: async ({ url }) => JSON.stringify(checkUrlSafety(url), null, 2),
    },
    {
      name: 'memory_save',
      description: `Save a lasting memory for ${userName} in JARVIS V2's local persistent memory (SQLite on this device). Use categories: preferences, projects, conversations, tasks. Never store passwords, API keys, cookies or session tokens. Do not save a memory automatically unless ${userName} asked you to remember something lasting or it is clearly needed for future help; when in doubt, ask first.`,
      parameters: z.object({ category: z.enum(['preferences', 'projects', 'conversations', 'tasks']), content: z.string().min(2).max(8000), title: z.string().max(200).optional() }),
      executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Save a memory entry locally' },
      execute: async ({ category, content, title }) => {
        const m = memorySave({ category, content, title });
        onMemories(m);
        return `Saved memory ${m.id} [${m.category}]${m.title ? `: ${m.title}` : ''}.`;
      },
    },
    {
      name: 'memory_search',
      description: 'Search JARVIS V2\'s local persistent memory by text (SQLite local search, no AI models). Returns matching memories across titles and content, optionally filtered by category.',
      parameters: z.object({ query: z.string().min(1).max(200), category: z.enum(['preferences', 'projects', 'conversations', 'tasks']).optional(), limit: z.number().int().min(1).max(100).optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'Search local persistent memory' },
      execute: async ({ query, category, limit }) => formatMemories(memorySearch({ query, category, limit })),
    },
    {
      name: 'memory_semantic_search',
      description: 'Search JARVIS V2\'s local persistent memory using semantic vector similarity and cosine ranking. Returns best-matching memories ranked by relevance.',
      parameters: z.object({
        query: z.string().min(1).max(200).describe('Search query for semantic matching'),
        category: z.enum(['preferences', 'projects', 'conversations', 'tasks']).optional().describe('Optional category filter'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum number of results to return'),
        threshold: z.number().min(0).max(1).optional().describe('Minimum cosine similarity threshold (0.0 to 1.0)'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Semantic search of local persistent memory' },
      execute: async ({ query, category, limit, threshold }) => {
        const results = await memorySemanticSearch({ query, category, limit, threshold });
        return formatMemories(results);
      },
    },
    {
      name: 'memory_list',
      description: 'List saved persistent memories from local storage (SQLite), newest first. Optionally filter by category (preferences, projects, conversations, tasks).',
      parameters: z.object({ category: z.enum(['preferences', 'projects', 'conversations', 'tasks']).optional(), limit: z.number().int().min(1).max(200).optional() }),
      permission: { level: 'observe', requiresApproval: false, description: 'List local persistent memory entries' },
      execute: async ({ category, limit }) => formatMemories(memoryList({ category, limit })),
    },
    {
      name: 'memory_update',
      description: 'Update an existing persistent memory entry by id. You can change category, title and/or content. Never store passwords, API keys, cookies or session tokens.',
      parameters: z.object({ id: z.string(), category: z.enum(['preferences', 'projects', 'conversations', 'tasks']).optional(), title: z.string().max(200).nullable().optional(), content: z.string().min(2).max(8000).optional() }),
      executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Update a local memory entry' },
      execute: async ({ id, category, title, content }) => {
        const m = memoryUpdate({ id, category, title: title === null ? '' : title, content });
        onMemories(m);
        return `Updated memory ${m.id}.`;
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete a persistent memory entry by id from local storage.',
      parameters: z.object({ id: z.string() }),
      executionMode: 'sequential',
      permission: { level: 'trusted', requiresApproval: true, description: 'Delete a local memory entry' },
      execute: async ({ id }) => {
        const r = memoryDelete({ id });
        onMemories({ deleted: id });
        return `Deleted memory ${r.id}.`;
      },
    },
    {
      name: 'list_commitments', description: "List the open commitments you're keeping track of.",
      parameters: z.object({}),
      // Agent core: this only reads the commitments JARVIS V2 already keeps, and never writes anything.
      permission: { level: 'observe', requiresApproval: false, description: 'Read the open commitments from memory' },
      execute: async () => commitmentsText() || 'Nothing open.',
    },
    {
      name: 'exa_search_status',
      description: `Check whether Exa (https://exa.ai/) web search/retrieval is configured and available in JARVIS V2 (observe, read-only). Exa is optional: when not configured, JARVIS V2 continues using its existing web search providers. Never exposes API keys.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Check Exa provider configuration/status' },
      execute: async () => {
        const st = exaStatus({});
        ui({ kind: 'browser', action: 'exa_status', provider: st.provider, status: st.status, configured: st.configured, note: st.note, at: Date.now() });
        return st;
      },
    },
    {
      name: 'exa_search',
      description: `Search the web using Exa (optional provider) as part of Browser Intelligence. Supports Arabic and English queries for general web, news, technical and programming research. Returns titles, URLs, snippets/extracted text, and source citations. Observe-only (no site actions). If Exa is not configured, returns status not_configured so other existing search providers can be used instead. Do not send private user data to Exa.`,
      parameters: z.object({
        query: z.string().min(1).max(2000).describe('Search query (Arabic or English).'),
        numResults: z.number().int().min(1).max(20).optional().describe('Number of results (1-20, default 5).'),
        type: z.enum(EXA_SEARCH_TYPES).optional().describe('Search type. "auto" (default) or "deep" for hard questions; "lite" is the cheapest.'),
        category: z.string().optional().describe('Optional category hint, e.g. news article, research paper, github, tweet.'),
        includeDomains: z.array(z.string()).optional().describe('Optional domains to include.'),
        excludeDomains: z.array(z.string()).optional().describe('Optional domains to exclude.'),
        startPublishedDate: z.string().optional().describe('Optional ISO published-date lower bound.'),
        endPublishedDate: z.string().optional().describe('Optional ISO published-date upper bound.'),
        includeContents: z.boolean().optional().describe('If true (default), request snippets/highlights/text excerpts.'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Search the web via Exa (optional)' },
      execute: async ({ query, numResults, type, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate, includeContents }) => {
        const r = await exaSearch({ query, numResults, type, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate, contents: includeContents }, {});
        if (!r.ok) {
          ui({ kind: 'browser', action: r.status === 'not_configured' ? 'exa_status' : 'error', source: 'exa_search', provider: 'exa', status: r.status, query: String(query || ''), error: r.error, note: r.note, configured: r.status !== 'not_configured', at: Date.now() });
          return r;
        }
        ui({ kind: 'browser', action: 'search', provider: 'exa', query: r.query, results: r.results, citations: r.citations, count: r.count, at: Date.now() });
        return r;
      },
    },
    {
      name: 'exa_get_contents',
      description: `Extract content from specific web pages (or pages an earlier Exa search returned, by id) using Exa. Returns titles, URLs, extracted text, highlights, an optional summary, and per-page status (a page that could not be read says why). Reads JavaScript-rendered pages and PDFs, but never login-protected sessions. Observe-only. If Exa is not configured, returns status not_configured.`,
      parameters: z.object({
        urls: z.array(z.string().min(1)).max(20).optional().describe('http(s) URLs to read (pass these or ids, not both).'),
        ids: z.array(z.string().min(1)).max(20).optional().describe('Exa page ids from an earlier search.'),
        maxCharacters: z.number().int().min(200).max(50000).optional().describe('Max extracted text characters per page (200-50000, default 4000).'),
        summary: z.string().max(500).optional().describe('Ask Exa for a short summary focused on this question, instead of the whole page.'),
        subpages: z.number().int().min(0).max(100).optional().describe('How many linked subpages to read per result (0 to 100).'),
        maxAgeHours: z.number().int().min(-1).max(720).optional().describe('Cache age allowed in hours: 0 fetches live, -1 uses the cache only.'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Extract page contents via Exa (optional)' },
      execute: async ({ urls, ids, maxCharacters, summary, subpages, maxAgeHours }) => {
        const r = await exaGetContents({ urls, ids, maxCharacters, summary, subpages, maxAgeHours }, {});
        if (!r.ok) {
          ui({ kind: 'browser', action: r.status === 'not_configured' ? 'exa_status' : 'error', source: 'exa_get_contents', provider: 'exa', status: r.status, urls, error: r.error, note: r.note, configured: r.status !== 'not_configured', at: Date.now() });
          return r;
        }
        ui({ kind: 'browser', action: 'read', provider: 'exa', results: r.results, citations: r.citations, count: r.count, title: r.results[0]?.title || '', url: r.results[0]?.url || (urls && urls[0]) || '', text: String(r.results[0]?.content || r.results[0]?.snippet || '').slice(0, 1200), at: Date.now() });
        return r;
      },
    },
    {
      name: 'exa_find_similar',
      description: `Find pages similar to a given URL using Exa (optional provider). Returns titles, URLs, snippets/extracted text, and citations. Observe-only. If Exa is not configured, returns status not_configured.`,
      parameters: z.object({
        url: z.string().min(1).describe('The URL to find similar pages for.'),
        numResults: z.number().int().min(1).max(10).optional().describe('Number of results (1-10, default 5).'),
        excludeSourceDomain: z.boolean().optional().describe('Exclude the source domain (default true).'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Find similar pages via Exa (optional)' },
      execute: async ({ url, numResults, excludeSourceDomain }) => {
        const r = await exaFindSimilar({ url, numResults, excludeSourceDomain }, {});
        if (!r.ok) {
          ui({ kind: 'browser', action: r.status === 'not_configured' ? 'exa_status' : 'error', source: 'exa_find_similar', provider: 'exa', status: r.status, url: String(url || ''), error: r.error, note: r.note, configured: r.status !== 'not_configured', at: Date.now() });
          return r;
        }
        ui({ kind: 'browser', action: 'search', provider: 'exa', query: `Similar to ${String(url).slice(0, 80)}`, results: r.results, citations: r.citations, count: r.count, at: Date.now() });
        return r;
      },
    },
    {
      name: 'exa_research',
      description: `Research a question across many sources with Exa's research agent: it searches, reads and cross-references pages, then writes an answer. Returns the written answer (generated) separately from the pages it actually read (sources with URLs), so cite the sources for facts and mark what is synthesis. Slow (up to a few minutes) and paid per run, so use it for real research questions (comparing technologies, what changed recently, gathering docs across sites), not for one lookup: exa_search does those. Observe-only, but it spends money.`,
      parameters: z.object({
        query: z.string().min(3).max(2000).describe('The research question, in full (Arabic or English).'),
        effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'auto']).optional().describe('How hard to research: low is ~$0.03, medium ~$0.10, high ~$0.50. Default low.'),
        maxMinutes: z.number().min(1).max(6).optional().describe('How long to wait for the run (default 3 minutes).'),
      }),
      // Costs money per run (Exa bills by effort), so it asks even at the trusted default; approval is fingerprint-bound.
      permission: { level: 'observe', requiresApproval: true, description: 'Run a paid multi-source research run on Exa' },
      execute: async ({ query, effort = 'low', maxMinutes = 3 }) => {
        const r = await exaResearch({ query, effort, maxDurationMs: maxMinutes * 60_000 }, {});
        if (!r.ok) {
          ui({ kind: 'browser', action: r.status === 'not_configured' ? 'exa_status' : 'error', source: 'exa_research', provider: 'exa', status: r.status, query: String(query || ''), error: r.error, note: r.note, configured: r.status !== 'not_configured', at: Date.now() });
          return r;
        }
        ui({ kind: 'browser', action: 'search', provider: 'exa', query: r.query, results: r.sources, citations: r.citations, count: r.sources.length, at: Date.now() });
        return r;
      },
    },
    {
      name: 'pomodoro',
      description: 'Start a Pomodoro timer for N minutes (default 25). When it ends, announce via voice. Use when user asks for Pomodoro/focus timer.',
      parameters: z.object({ minutes: z.number().min(1).max(120).optional(), label: z.string().max(80).optional() }),
      permission: { level: 'assist', requiresApproval: false, description: 'Start a Pomodoro timer' },
      execute: async ({ minutes = 25, label = 'Pomodoro' }) => {
        const ms = minutes * 60000;
        setTimeout(() => { try { speak(`${label} done.`); ui({ kind: 'say', text: `${label} done.` }); } catch {} }, ms);
        return `Pomodoro started: ${minutes} min. I'll notify when done.`;
      },
    },
    {
      name: 'morse_practice',
      description: 'Practice Morse code: converts text to Morse and speaks it. Use when user wants Morse training.',
      parameters: z.object({ text: z.string().min(1).max(200) }),
      permission: { level: 'assist', requiresApproval: false, description: 'Read text out in Morse' },
      execute: async ({ text }) => {
        const map = { a:'.-',b:'-...',c:'-.-.',d:'-..',e:'.',f:'..-.',g:'--.',h:'....',i:'..',j:'.---',k:'-.-',l:'.-..',m:'--',n:'-.',o:'---',p:'.--.',q:'--.-',r:'.-.',s:'...',t:'-',u:'..-',v:'...-',w:'.--',x:'-..-',y:'-.--',z:'--..', '0':'-----','1':'.----','2':'..---','3':'...--','4':'....-','5':'.....','6':'-....','7':'--...','8':'---..','9':'----.' };
        const morse = text.toLowerCase().split('').map(c => (c === ' ' ? '/' : (map[c] || '?'))).join(' ');
        try { speak(morse.replace(/\./g, 'dit ').replace(/-/g, 'dah ')); ui({ kind: 'say', text: morse }); } catch {}
        return morse;
      },
    },
    {
      name: 'set_appearance',
      description: 'Change or tune the visual color theme, shade (brightness/depth), and vibrancy across all desktop floating cards, windows, glass, and 3D orb. Supports hex color codes (e.g. #78ffe2, #22d3ee, #a855f7, #ef4444, #10b981, #f59e0b, #ec4899) and common color names in English or Arabic (blue, cyan, green, emerald, red, purple, violet, gold, pink, ice, default/reset). shade adjusts depth from -50 (darker/deeper) to +50 (lighter/brighter). saturation adjusts richness from 0.2 to 1.5.',
      parameters: z.object({
        color: z.string().optional().describe('Color name or hex code (e.g. "emerald", "blue", "purple", "red", "gold", "pink", "سماوي", "أخضر", "أحمر", "بنفسجي", "#78ffe2"). Use "reset" or "default" to restore defaults.'),
        shade: z.number().min(-50).max(50).optional().describe('Shade level offset from -50 (deepest / darkest) to +50 (brightest / lightest). 0 is balanced default.'),
        saturation: z.number().min(0.2).max(1.5).optional().describe('Color vibrancy/saturation multiplier from 0.2 (muted) to 1.5 (rich). 1.0 is default.'),
      }),
      permission: { level: 'assist', requiresApproval: false, description: 'Adjust appearance and color theme' },
      execute: async ({ color, shade, saturation }) => {
        let hex = undefined;
        let shadeVal = shade != null ? Number(shade) : undefined;
        let satVal = saturation != null ? Number(saturation) : undefined;

        if (color) {
          const raw = String(color).trim().toLowerCase();
          const clean = raw.replace(/^#/, '');
          const PRESET_NAMES = {
            'blue': '#38bdf8', 'sky': '#38bdf8', 'azraq': '#38bdf8', 'أزرق': '#38bdf8', 'ازرق': '#38bdf8',
            'cyan': '#22d3ee', 'samawi': '#22d3ee', 'سماوي': '#22d3ee', 'teal': '#28c4b8',
            'jarvis': '#78ffe2', 'default': '#78ffe2', 'reset': '#78ffe2', 'افتراضي': '#78ffe2',
            'green': '#10b981', 'emerald': '#10b981', 'akhdar': '#10b981', 'أخضر': '#10b981', 'اخضر': '#10b981', 'زمردي': '#10b981', 'matrix': '#00ff88',
            'red': '#ef4444', 'ahmar': '#ef4444', 'أحمر': '#ef4444', 'احمر': '#ef4444', 'ruby': '#e11d48', 'reactor': '#ef4444',
            'purple': '#a855f7', 'violet': '#8b5cf6', 'banafsaji': '#a855f7', 'بنفسجي': '#a855f7', 'ارجواني': '#a855f7', 'أرجواني': '#a855f7',
            'gold': '#f59e0b', 'amber': '#f59e0b', 'yellow': '#eab308', 'zahabi': '#f59e0b', 'ذهبي': '#f59e0b', 'أصفر': '#eab308', 'اصفر': '#eab308',
            'pink': '#ec4899', 'rose': '#f43f5e', 'wardi': '#ec4899', 'وردي': '#ec4899', 'زهري': '#ec4899',
            'ice': '#e2e8f0', 'white': '#ffffff', 'silver': '#cbd5e1', 'faddi': '#cbd5e1', 'فضي': '#cbd5e1', 'جليدي': '#e2e8f0',
          };
          if (raw === 'reset' || raw === 'default' || raw === 'افتراضي') {
            hex = '#78ffe2';
            if (shadeVal === undefined) shadeVal = 0;
            if (satVal === undefined) satVal = 1.0;
          } else if (PRESET_NAMES[raw]) {
            hex = PRESET_NAMES[raw];
          } else if (/^[0-9a-fA-F]{6}$/.test(clean)) {
            hex = '#' + clean.toLowerCase();
          } else {
            return `Unrecognized color "${color}". Choose a color name (blue, cyan, emerald, red, purple, gold, pink, ice) or a hex code like #78ffe2.`;
          }
        }

        const patch = {};
        if (hex) { patch.customColor = hex; patch.glow = hex; }
        if (shadeVal !== undefined) patch.colorShade = shadeVal;
        if (satVal !== undefined) patch.colorSaturation = satVal;

        if (Object.keys(patch).length === 0) {
          return 'No appearance changes specified. Provide color, shade (-50 to +50), or saturation (0.2 to 1.5).';
        }

        if (typeof onTheme === 'function') {
          onTheme(patch);
        } else {
          ui({ kind: 'theme', theme: patch });
        }

        const parts = [];
        if (hex) parts.push(`color: ${hex}`);
        if (shadeVal !== undefined) parts.push(`shade: ${shadeVal > 0 ? '+' : ''}${shadeVal}`);
        if (satVal !== undefined) parts.push(`vibrancy: ${satVal}x`);

        return `Appearance updated (${parts.join(', ')}). Applied across all desktop floating cards, windows, and 3D orb.`;
      },
    },
    {
      name: 'schedule_task',
      description: 'Schedule a recurring or one-shot background task (V2.6 proactive assistance). Requires description and intervalSeconds or runOnceAt timestamp.',
      parameters: z.object({
        description: z.string().min(1).describe('Description of the background task'),
        intervalSeconds: z.number().int().min(5).optional().describe('Interval in seconds for recurring execution'),
        runOnceAt: z.number().optional().describe('Epoch millisecond timestamp for a one-shot execution'),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Schedule a background assistant task' },
      execute: async ({ description, intervalSeconds, runOnceAt }) => {
        const scheduler = getProactiveScheduler();
        await scheduler.initialize();
        const schedule = intervalSeconds ? `@every ${intervalSeconds}s` : (runOnceAt ? `@once ${runOnceAt}` : '@every 1h');
        const res = scheduler.createTask({
          description,
          schedule,
          action: async () => {
            ui({ kind: 'proactive', message: `Scheduled task fired: ${description}`, at: Date.now() });
            return { executed: true, description };
          },
        });
        return `Task scheduled successfully [${res.id}], next run: ${res.nextRun}`;
      },
    },
    {
      name: 'scheduled_tasks_list',
      description: 'List all currently active and scheduled background tasks and their next run times.',
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'List scheduled tasks' },
      execute: async () => {
        const scheduler = getProactiveScheduler();
        await scheduler.initialize();
        const tasks = scheduler.listTasks();
        if (!tasks.length) return 'No scheduled tasks.';
        return tasks.map((t) => `[${t.id}] ${t.description} (enabled: ${t.enabled}, runs: ${t.runCount}, next: ${t.nextRun || 'none'})`).join('\n');
      },
    },
    {
      name: 'cancel_scheduled_task',
      description: 'Cancel an active scheduled background task by its id.',
      parameters: z.object({
        taskId: z.string().min(1).describe('The ID of the scheduled task to cancel'),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Cancel a scheduled task' },
      execute: async ({ taskId }) => {
        const scheduler = getProactiveScheduler();
        await scheduler.initialize();
        const res = await scheduler.deleteTask(taskId);
        if (!res) return `Could not cancel task: not found`;
        return `Cancelled scheduled task ${taskId}.`;
      },
    },
    {
      name: 'proactive_suggestions',
      description: 'Analyze recent usage patterns, routines, and memory state to surface proactive assistant suggestions and status (V2.6). Read-only.',
      parameters: z.object({
        ignoreQuietHours: z.boolean().optional().describe('Set true to compute suggestions even during quiet hours'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read proactive assistant suggestions and status' },
      execute: async ({ ignoreQuietHours = true } = {}) => {
        const agent = getProactiveAgent();
        await agent.initialize();
        const analysis = await agent.analyzeContext({ ignoreQuietHours });
        const status = agent.getStatus();
        if (!analysis.suggestions.length) {
          return `Proactive status: ${status.enabled ? 'ready' : 'disabled'} (scheduled tasks: ${status.scheduler.tasks}, quiet hours: ${status.quiet ? 'active' : 'inactive'}). No suggestions right now.`;
        }
        const lines = analysis.suggestions.map((s, i) => `${i + 1}. [${s.type}] ${s.title} (${Math.round(s.confidence * 100)}%): ${s.description}`);
        return `Proactive suggestions (${analysis.suggestions.length}):\n${lines.join('\n')}`;
      },
    },
    {
      name: 'agent_start',
      description: 'Start a background autonomous agent that works alone in its own isolated folder: it plans, uses the tools its permission level allows, writes its files there and reports back. Use it for long hands-off work (research, a document, a small program, tidying a folder), never for a quick answer or anything on the screen. Give it a complete brief: it sees none of this conversation. Check on it with agent_status; stop it with agent_cancel.',
      parameters: z.object({
        task: z.string().min(1).describe('The complete brief: what to do, what done looks like, any limits'),
        workdir: z.string().optional().describe('Folder it may work in (inside the workspace); omit for its own new folder'),
        timeoutMs: z.number().int().positive().optional().describe('Time limit in milliseconds (default 120000, max 1800000)'),
        provider: z.enum(['auto', 'camelrun', 'local']).optional().describe('Which runtime to use; auto picks what is configured'),
        permissionLevel: z.enum(AGENT_PERMISSION_LEVELS).optional().describe('observe (read only), assist, trusted (can write files) or sensitive (commands)'),
        allowedTools: z.array(z.string()).optional().describe('Narrower tool allowlist; tools above the permission level are refused'),
      }),
      permission: { level: 'sensitive', requiresApproval: true, description: 'Start a background autonomous agent task in an isolated folder' },
      execute: async ({ task, workdir, timeoutMs, provider, permissionLevel, allowedTools } = {}, { agentManager = null } = {}) => {
        // A background task can write files and run commands, so it follows the same switch as doing it here.
        if (!allowActions()) throw new Error(actionsOff);
        const manager = agentManager || getAutonomousAgentManager();
        const res = await manager.start({ task, workdir, timeoutMs, provider, permissionLevel, allowedTools });
        if (!res.ok) {
          const why = {
            camelrun_api_key_missing: 'no camelRun API key is configured (CAMELRUN_API_KEY)',
            autonomous_agent_unconfigured: 'no background runtime is configured (no camelRun key and no local runner)',
            workdir_traversal: 'the folder path may not contain ".."',
            workdir_not_allowed: 'that is a system folder',
            workdir_outside_allowed_roots: 'that folder is outside the agent workspace',
            task_required: 'the task brief is empty',
            invalid_permission_level: 'that permission level is not one of observe, assist, trusted, sensitive',
          }[res.error];
          return `Could not start the agent: ${why ?? res.error}${res.message ? ` (${res.message})` : ''}.`;
        }
        const secs = Math.round(res.timeoutMs / 1000);
        return `Agent ${res.id} started in ${res.workdir} (${res.provider}, ${res.permissionLevel || 'observe'} level, ${secs}s limit). It works on its own; agent_status shows how it is doing.`;
      },
    },
    {
      name: 'agent_status',
      description: 'Check how the background autonomous agents are doing: running, completed, failed, cancelled or timed out, with elapsed time, the summary and the files one created. Rows on the Agents list show this too.',
      parameters: z.object({
        id: z.string().optional().describe('One agent id; omit to list them all'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Check status and progress of background autonomous agent tasks' },
      execute: async ({ id } = {}, { agentManager = null } = {}) => {
        const manager = agentManager || getAutonomousAgentManager();
        const res = manager.status(id ?? null);
        if (!res.ok) return `No autonomous agent with id ${id}.`;
        const agents = res.agents ?? [res];
        if (!agents.length) return 'No autonomous agent tasks have been started.';
        return agents.map((a) => {
          const elapsed = `${Math.round((a.elapsedMs ?? 0) / 1000)}s`;
          const files = a.filesCreated?.length ? `\n  files: ${a.filesCreated.slice(0, 8).join(', ')}` : '';
          const summary = a.summary ? `\n  summary: ${clip(a.summary, 400)}` : '';
          const error = a.error ? `\n  error: ${a.error}` : '';
          return `[${a.id}] ${a.status} — ${clip(a.task, 160)}\n  ${a.provider}, ${a.permissionLevel} level, ${elapsed} elapsed, folder ${a.workdir}${summary}${files}${error}`;
        }).join('\n');
      },
    },
    {
      name: 'agent_cancel',
      description: 'Stop a running background autonomous agent immediately. Its partial folder is left in place.',
      parameters: z.object({
        id: z.string().min(1).describe('The agent id to stop'),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Cancel a running background autonomous agent task' },
      execute: async ({ id } = {}, { agentManager = null } = {}) => {
        const manager = agentManager || getAutonomousAgentManager();
        const res = manager.cancel(id);
        if (!res.ok) return `No autonomous agent with id ${id}.`;
        if (!res.cancelled) return `Agent ${id} had already finished (${res.status}).`;
        return `Cancelled autonomous agent ${id}.`;
      },
    },
    {
      name: 'workspace_map',
      description: 'Open or update JARVIS\'s live interactive Tactical Map HUD window over the transparent desktop (street/city-level dark vector map with offline fallback). Stateful: follow-up commands ("switch to Paris", "switch to Edinburgh", "انتقل إلى باريس", "zoom in", "add pin", "fullscreen", "close") smoothly animate the SAME map window via flyTo instead of opening a browser tab. Prefer this over draw(map) whenever the user asks to open/show a live map of a city or switch cities.',
      parameters: z.object({
        action: z.enum(['open', 'fly_to', 'zoom_in', 'zoom_out', 'add_pin', 'clear_pins', 'set_layout', 'set_mode', 'back', 'close']).optional().describe('Action to perform on the tactical map HUD (default: fly_to if already open, else open)'),
        location: z.string().max(160).optional().describe('City, landmark, or place name in English or Arabic (e.g. "London", "Paris", "Edinburgh", "الرياض", "القاهرة")'),
        lat: z.number().min(-90).max(90).optional().describe('Explicit latitude when coordinates are given directly'),
        lon: z.number().min(-180).max(180).optional().describe('Explicit longitude when coordinates are given directly'),
        zoom: z.number().min(1.5).max(18.5).optional().describe('Target zoom level (city ~11.5, street ~15, country ~5.5)'),
        pinLabel: z.string().max(80).optional().describe('Label for add_pin'),
        pinColor: z.string().max(32).optional().describe('Optional hex or color name for add_pin'),
        layout: z.enum(['floating', 'backdrop', 'minimized']).optional().describe('floating (draggable HUD window, default), backdrop (full-screen tactical map behind floating tools), or minimized'),
        mode: z.enum(['3d', '2d', 'globe']).optional().describe('Map projection/view mode: 3d (default tilted 3D street/globe), globe (full 3D Earth sphere), or 2d (flat top-down)'),
        pitch: z.number().min(0).max(75).optional().describe('3D camera tilt angle in degrees (0-75)'),
        bearing: z.number().min(-180).max(180).optional().describe('Compass rotation bearing in degrees (-180 to 180)'),
      }),
      permission: { level: 'assist', requiresApproval: false, description: 'Open or update the Spatial HUD Tactical Map' },
      execute: async ({ action, location, lat, lon, zoom, pinLabel, pinColor, layout, mode, pitch, bearing } = {}) => {
        const MAP_ID = 'tactical-map';
        const existing = workspace.getWidget(MAP_ID);
        const op = action || (existing ? 'fly_to' : 'open');

        if (op === 'close') {
          const closed = workspace.closeWidget(MAP_ID);
          ui({ kind: 'spatial_hud', type: 'map', action: 'close', widgetId: MAP_ID });
          return closed ? 'Closed the tactical map HUD.' : 'Tactical map is already closed.';
        }

        const prevState = existing?.state || {
          city: 'London',
          country: 'United Kingdom',
          lat: 51.5074,
          lon: -0.1278,
          zoom: 11.4,
          mode: '3d',
          pitch: 54,
          bearing: -16,
          pins: [],
          history: [],
        };

        const resolveView = (cur, { nextMode, nextPitch, nextBearing, nextZoom, hasLocation = false } = {}) => {
          const curMode = cur.mode || '3d';
          const resolvedMode = nextMode ?? curMode;
          const modeChanged = resolvedMode !== curMode;
          const resolvedPitch = nextPitch ?? (modeChanged
            ? (resolvedMode === '2d' ? 0 : resolvedMode === 'globe' ? 24 : (cur.pitch > 0 ? cur.pitch : 54))
            : (cur.pitch ?? (resolvedMode === '2d' ? 0 : 54)));
          const resolvedBearing = nextBearing ?? (modeChanged && resolvedMode === '2d' ? 0 : (cur.bearing ?? -16));
          const resolvedZoom = nextZoom ?? (modeChanged && resolvedMode === 'globe' && !hasLocation ? Math.min(cur.zoom ?? 11.4, 2.6) : (cur.zoom ?? 11.4));
          return { mode: resolvedMode, pitch: resolvedPitch, bearing: resolvedBearing, zoom: resolvedZoom };
        };

        if (op === 'set_mode') {
          const cycledMode = prevState.mode === '3d' ? 'globe' : prevState.mode === 'globe' ? '2d' : '3d';
          const view = resolveView(prevState, { nextMode: mode || cycledMode, nextPitch: pitch, nextBearing: bearing, nextZoom: zoom });
          const nextState = { ...prevState, ...view };
          const nextLayout = layout ?? existing?.layout ?? 'floating';
          const w = workspace.upsertWidget(MAP_ID, 'map', {
            title: `TACTICAL MAP · ${(prevState.city || 'WORLD').toUpperCase()}`,
            layout: nextLayout,
            state: nextState,
          });
          ui({
            kind: 'spatial_hud',
            type: 'map',
            action: 'set_mode',
            widgetId: MAP_ID,
            layout: nextLayout,
            mode: nextState.mode,
            pitch: nextState.pitch,
            bearing: nextState.bearing,
            zoom: nextState.zoom,
            target: nextState,
            widget: w,
          });
          return `Map mode set to ${nextState.mode.toUpperCase()} (pitch ${nextState.pitch}°, bearing ${nextState.bearing}°).`;
        }

        if (op === 'set_layout') {
          const nextLayout = layout || (existing?.layout === 'backdrop' ? 'floating' : 'backdrop');
          const view = resolveView(prevState, { nextMode: mode, nextPitch: pitch, nextBearing: bearing, nextZoom: zoom });
          const nextState = { ...prevState, ...view };
          const w = workspace.upsertWidget(MAP_ID, 'map', { title: `TACTICAL MAP · ${(prevState.city || 'WORLD').toUpperCase()}`, layout: nextLayout, state: nextState });
          ui({ kind: 'spatial_hud', type: 'map', action: 'set_layout', widgetId: MAP_ID, layout: nextLayout, mode: nextState.mode, pitch: nextState.pitch, bearing: nextState.bearing, widget: w });
          return `Map HUD layout set to ${nextLayout}.`;
        }

        if (op === 'zoom_in' || op === 'zoom_out') {
          const delta = op === 'zoom_in' ? 1.8 : -1.8;
          const nextZoom = Math.max(1.5, Math.min(18.5, Number(zoom ?? (prevState.zoom ?? 11.4) + delta)));
          const view = resolveView(prevState, { nextMode: mode, nextPitch: pitch, nextBearing: bearing, nextZoom });
          const nextState = { ...prevState, ...view };
          const w = workspace.upsertWidget(MAP_ID, 'map', { title: `TACTICAL MAP · ${(prevState.city || 'WORLD').toUpperCase()}`, layout: layout ?? existing?.layout ?? 'floating', state: nextState });
          ui({ kind: 'spatial_hud', type: 'map', action: 'zoom', widgetId: MAP_ID, zoom: nextZoom, mode: nextState.mode, pitch: nextState.pitch, bearing: nextState.bearing, widget: w });
          return `Map zoom adjusted to ${nextZoom.toFixed(1)} over ${prevState.city}.`;
        }

        if (op === 'back') {
          const hist = Array.isArray(prevState.history) ? [...prevState.history] : [];
          const last = hist.pop();
          if (!last) return `No previous map location before ${prevState.city}.`;
          const nextState = { ...prevState, ...last, history: hist };
          const w = workspace.upsertWidget(MAP_ID, 'map', { title: `TACTICAL MAP · ${String(last.city).toUpperCase()}`, state: nextState });
          ui({ kind: 'spatial_hud', type: 'map', action: 'fly_to', widgetId: MAP_ID, mode: nextState.mode ?? '3d', pitch: nextState.pitch ?? 54, bearing: nextState.bearing ?? -16, target: nextState, widget: w });
          return `Switched map back to ${last.city}${last.country ? `, ${last.country}` : ''}.`;
        }

        if (op === 'clear_pins') {
          const nextState = { ...prevState, pins: [] };
          const w = workspace.upsertWidget(MAP_ID, 'map', { state: nextState });
          ui({ kind: 'spatial_hud', type: 'map', action: 'pins', widgetId: MAP_ID, pins: [], widget: w });
          return 'Cleared all tactical map pins.';
        }

        let place = null;
        if (typeof lat === 'number' && typeof lon === 'number') {
          place = {
            name: location?.trim() || `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
            country: '',
            lat,
            lon,
            zoom: zoom ?? prevState.zoom ?? 12,
            source: 'coords',
          };
        } else if (location && location.trim()) {
          place = await resolveLocation(location.trim());
          if (!place) {
            return `Couldn't resolve location "${location}". Try a city name or coordinates.`;
          }
        } else if (!existing) {
          place = await resolveLocation('London');
        }

        if (op === 'add_pin') {
          const pLat = place?.lat ?? prevState.lat;
          const pLon = place?.lon ?? prevState.lon;
          const label = pinLabel || place?.name || prevState.city || 'Pin';
          const pin = { id: `pin-${Date.now().toString(36)}`, label, lat: pLat, lon: pLon, color: pinColor || '#78ffe2' };
          const pins = [...(Array.isArray(prevState.pins) ? prevState.pins : []).slice(-24), pin];
          const view = resolveView(prevState, { nextMode: mode, nextPitch: pitch, nextBearing: bearing, nextZoom: zoom ?? place?.zoom ?? prevState.zoom, hasLocation: !!place });
          const nextState = {
            ...prevState,
            city: place?.name ?? prevState.city,
            country: place?.country ?? prevState.country,
            lat: pLat,
            lon: pLon,
            ...view,
            pins,
          };
          const w = workspace.upsertWidget(MAP_ID, 'map', { title: `TACTICAL MAP · ${String(nextState.city).toUpperCase()}`, layout: layout ?? existing?.layout ?? 'floating', state: nextState });
          ui({ kind: 'spatial_hud', type: 'map', action: 'add_pin', widgetId: MAP_ID, pin, mode: nextState.mode, pitch: nextState.pitch, bearing: nextState.bearing, target: nextState, widget: w });
          return `Pinned "${label}" on the tactical map (${pLat.toFixed(4)}, ${pLon.toFixed(4)}).`;
        }

        const targetCity = place?.name ?? prevState.city;
        const targetCountry = place?.country ?? prevState.country;
        const targetLat = place?.lat ?? prevState.lat;
        const targetLon = place?.lon ?? prevState.lon;
        const view = resolveView(prevState, { nextMode: mode, nextPitch: pitch, nextBearing: bearing, nextZoom: zoom ?? place?.zoom ?? prevState.zoom ?? 11.5, hasLocation: !!place });
        const targetZoom = view.zoom;
        const history = existing && prevState.city && prevState.city !== targetCity
          ? [...(Array.isArray(prevState.history) ? prevState.history : []).slice(-12), { city: prevState.city, country: prevState.country, lat: prevState.lat, lon: prevState.lon, zoom: prevState.zoom, mode: prevState.mode, pitch: prevState.pitch, bearing: prevState.bearing }]
          : (prevState.history || []);

        const nextState = {
          ...prevState,
          city: targetCity,
          country: targetCountry,
          lat: targetLat,
          lon: targetLon,
          ...view,
          history,
        };
        const nextLayout = layout ?? existing?.layout ?? 'floating';
        const w = workspace.upsertWidget(MAP_ID, 'map', {
          title: `TACTICAL MAP · ${String(targetCity).toUpperCase()}`,
          layout: nextLayout,
          state: nextState,
        });
        ui({
          kind: 'spatial_hud',
          type: 'map',
          action: existing ? 'fly_to' : 'open',
          widgetId: MAP_ID,
          layout: nextLayout,
          mode: nextState.mode,
          pitch: nextState.pitch,
          bearing: nextState.bearing,
          target: nextState,
          widget: w,
        });
        return `${existing ? 'Switched' : 'Opened'} tactical map to ${targetCity}${targetCountry ? `, ${targetCountry}` : ''} (${targetLat.toFixed(4)}, ${targetLon.toFixed(4)}, zoom ${targetZoom.toFixed(1)}, ${nextState.mode.toUpperCase()}).`;
      },
    },
    {
      name: 'workspace_schematic',
      description: 'Open or control JARVIS\'s floating Schematic & Engineering Document Viewer HUD window over the desktop (layers cleanly above any open map or desktop apps). Supports built-in interactive vector hardware schematics ("ESP32", "ESP32 Thing", "Raspberry Pi", "Arduino Uno", or any chip reference diagram), local PDF/SVG/PNG/text/KiCad files inside the home folder, and public HTTPS schematic/datasheet URLs. Stateful actions: open, focus_component (zooms & highlights a pin/block like "GPIO21", "I2C", "power", "vreg", "usb"), zoom_in, zoom_out, reset_view, set_page, set_layout, open_native (hands off local file to OS viewer/KiCad), close.',
      parameters: z.object({
        action: z.enum(['open', 'focus_component', 'zoom_in', 'zoom_out', 'reset_view', 'set_page', 'set_layout', 'open_native', 'close']).optional().describe('Viewer operation (default: open)'),
        query: z.string().max(160).optional().describe('Hardware board, chip, or schematic title (e.g. "ESP32", "ESP32 Thing", "Raspberry Pi 5", "Arduino Uno")'),
        source: z.string().max(1000).optional().describe('Optional local file path (~/.../schematic.pdf or .svg/.png) or public HTTPS datasheet/schematic URL'),
        component: z.string().max(80).optional().describe('Pin or functional block to zoom and highlight for focus_component (e.g. "GPIO21", "I2C", "power", "vreg", "usb", "SPI")'),
        zoom: z.number().min(0.4).max(5).optional().describe('Explicit zoom multiplier (1.0 = 100%)'),
        page: z.number().int().min(1).max(5000).optional().describe('Page number for multi-page PDFs'),
        layout: z.enum(['floating', 'backdrop', 'minimized']).optional().describe('HUD window layout mode'),
      }),
      permission: { level: 'assist', requiresApproval: false, description: 'Open or control the Spatial HUD Schematic & Document Viewer' },
      execute: async ({ action = 'open', query, source, component, zoom, page, layout } = {}) => {
        const VIEWER_ID = 'schematic-viewer';
        const existing = workspace.getWidget(VIEWER_ID);

        if (action === 'close') {
          const closed = workspace.closeWidget(VIEWER_ID);
          ui({ kind: 'spatial_hud', type: 'schematic', action: 'close', widgetId: VIEWER_ID });
          return closed ? 'Closed the schematic viewer HUD.' : 'Schematic viewer is already closed.';
        }

        if (action === 'open_native') {
          const targetPath = source ? at(source) : existing?.state?.localPath;
          if (!targetPath) return 'No local schematic file is loaded to hand off to a native desktop app.';
          const v = checkOpen(targetPath, HOME);
          if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`);
          let r;
          if (process.platform === 'darwin') r = await run('open', [expand(targetPath)]);
          else if (process.platform === 'win32') r = await winOpen(expand(targetPath));
          else r = await launch('xdg-open', [expand(targetPath)]);
          if (r?.err) throw new Error(r.stderr?.trim() || `Couldn't open ${targetPath} in native viewer.`);
          return `Opened ${path.basename(targetPath)} in your native desktop viewer.`;
        }

        // Stateful updates on an already-open viewer when no new query/source is requested
        if (existing && action !== 'open' && !source && !query) {
          const prev = existing.state || {};
          if (action === 'zoom_in' || action === 'zoom_out' || action === 'reset_view') {
            const nextZoom = action === 'reset_view'
              ? 1
              : Math.max(0.5, Math.min(4.5, Number(zoom ?? (prev.zoom ?? 1) * (action === 'zoom_in' ? 1.35 : 0.74))));
            const nextState = { ...prev, zoom: nextZoom, ...(action === 'reset_view' ? { focusLabel: null, highlight: null } : {}) };
            const w = workspace.upsertWidget(VIEWER_ID, 'schematic', { layout: layout ?? existing.layout, state: nextState });
            ui({ kind: 'spatial_hud', type: 'schematic', action: 'zoom', widgetId: VIEWER_ID, zoom: nextZoom, reset: action === 'reset_view', widget: w });
            return `Schematic viewer zoom set to ${Math.round(nextZoom * 100)}% on "${existing.title}".`;
          }
          if (action === 'set_page') {
            const nextPage = Math.max(1, Number(page ?? (prev.page ?? 1) + 1));
            const nextState = { ...prev, page: nextPage };
            const w = workspace.upsertWidget(VIEWER_ID, 'schematic', { state: nextState });
            ui({ kind: 'spatial_hud', type: 'schematic', action: 'set_page', widgetId: VIEWER_ID, page: nextPage, widget: w });
            return `Schematic viewer moved to page ${nextPage} of "${existing.title}".`;
          }
          if (action === 'set_layout') {
            const nextLayout = layout || (existing.layout === 'backdrop' ? 'floating' : 'backdrop');
            const w = workspace.upsertWidget(VIEWER_ID, 'schematic', { layout: nextLayout, state: prev });
            ui({ kind: 'spatial_hud', type: 'schematic', action: 'set_layout', widgetId: VIEWER_ID, layout: nextLayout, widget: w });
            return `Schematic viewer layout set to ${nextLayout}.`;
          }
          if (action === 'focus_component') {
            const key = String(component ?? '').trim().toLowerCase();
            const comps = prev.components || {};
            const matchedKey = Object.keys(comps).find((k) => k === key || key.includes(k) || k.includes(key));
            const hit = matchedKey ? comps[matchedKey] : { label: component || 'Target', normX: 0.5, normY: 0.48, zoom: zoom ?? 1.8 };
            const nextZoom = zoom ?? hit.zoom ?? 1.9;
            const highlight = { label: hit.label, normX: hit.normX, normY: hit.normY };
            const nextState = { ...prev, zoom: nextZoom, focusLabel: hit.label, highlight };
            const w = workspace.upsertWidget(VIEWER_ID, 'schematic', { state: nextState });
            ui({ kind: 'spatial_hud', type: 'schematic', action: 'focus_component', widgetId: VIEWER_ID, highlight, zoom: nextZoom, widget: w });
            return `Focused and highlighted ${hit.label} (${Math.round(nextZoom * 100)}%) on "${existing.title}".`;
          }
        }

        const resolvedSource = source ? (/^[a-z][a-z0-9+.-]*:/i.test(source) ? source : at(source)) : '';
        const asset = await resolveSchematicAsset(
          { query: query || component || 'ESP32', source: resolvedSource },
          { home: HOME },
        );

        let highlight = null;
        let initialZoom = zoom ?? 1;
        if (component) {
          const key = String(component).trim().toLowerCase();
          const comps = asset.components || {};
          const matchedKey = Object.keys(comps).find((k) => k === key || key.includes(k) || k.includes(key));
          if (matchedKey) {
            highlight = { label: comps[matchedKey].label, normX: comps[matchedKey].normX, normY: comps[matchedKey].normY };
            initialZoom = zoom ?? comps[matchedKey].zoom ?? 1.9;
          }
        }

        const nextLayout = layout ?? existing?.layout ?? 'floating';
        const nextState = {
          query: query || asset.title,
          subtitle: asset.subtitle,
          sourceType: asset.sourceType,
          localPath: asset.localPath ?? null,
          url: asset.url ?? null,
          zoom: initialZoom,
          page: page ?? 1,
          pins: asset.pins || [],
          components: asset.components || {},
          focusLabel: highlight?.label ?? null,
          highlight,
        };
        const w = workspace.upsertWidget(VIEWER_ID, 'schematic', {
          title: asset.title,
          layout: nextLayout,
          state: nextState,
        });
        ui({
          kind: 'spatial_hud',
          type: 'schematic',
          action: 'open',
          widgetId: VIEWER_ID,
          layout: nextLayout,
          asset: {
            title: asset.title,
            subtitle: asset.subtitle,
            sourceType: asset.sourceType,
            svgMarkup: asset.svgMarkup ?? null,
            dataUrl: asset.dataUrl ?? null,
            textContent: asset.textContent ?? null,
            url: asset.url ?? null,
            localPath: asset.localPath ?? null,
            pins: asset.pins || [],
          },
          zoom: initialZoom,
          page: page ?? 1,
          highlight,
          widget: w,
        });
        return `Opened "${asset.title}" in the Spatial HUD viewer${highlight ? ` (focused on ${highlight.label})` : ''}.`;
      },
    },
    {
      name: 'workspace_control',
      description: 'Inspect or manage all open JARVIS Spatial HUD floating windows and adaptive orb position (center summon vs. corner dock).',
      parameters: z.object({
        action: z.enum(['status', 'close_all', 'center_orb', 'dock_orb', 'auto_orb']).describe('Workspace action'),
      }),
      permission: { level: 'assist', requiresApproval: false, description: 'Manage Spatial HUD layout and orb position' },
      execute: async ({ action }) => {
        if (action === 'status') {
          return workspace.summaryText() || 'No Spatial HUD widgets are currently open.';
        }
        if (action === 'close_all') {
          const n = workspace.clearAll();
          ui({ kind: 'spatial_hud', type: 'control', action: 'close_all' });
          return n ? `Closed ${n} Spatial HUD window(s).` : 'No Spatial HUD windows were open.';
        }
        const anchor = action === 'center_orb' ? 'center' : action === 'dock_orb' ? 'corner' : 'auto';
        workspace.setOrbAnchor(anchor);
        ui({ kind: 'spatial_hud', type: 'control', action: 'orb_anchor', orbAnchor: anchor });
        return `JARVIS orb anchor set to ${anchor}.`;
      },
    },

    // ---------- Gmail tools ----------
    {
      name: 'gmail_status',
      description: `Check whether Gmail API is configured and available in JARVIS V2 (observe, read-only). Returns enabled/configured status, whether credentials are saved or from env, and the authenticated email address if available.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Check Gmail provider configuration/status' },
      execute: async () => {
        const { gmailStatus } = await import('./gmail.mjs');
        const st = gmailStatus({});
        ui({ kind: 'gmail', action: 'status', configured: st.configured, email: st.email, at: Date.now() });
        return st;
      },
    },
    {
      name: 'gmail_connect',
      description: `Connect or re-authenticate the user's Gmail account via OAuth 2.0 in the browser (use when asked to "connect Gmail" or "authorize Gmail"). Accepts optional clientId, clientSecret, credentialsJson (Google OAuth Desktop JSON), or force (boolean to re-authenticate even if already connected).`,
      parameters: z.object({
        clientId: z.string().max(512).optional().describe('Optional Google OAuth Client ID.'),
        clientSecret: z.string().max(512).optional().describe('Optional Google OAuth Client Secret.'),
        credentialsJson: z.string().max(8000).optional().describe('Optional Google OAuth Desktop credentials.json contents.'),
        force: z.boolean().optional().describe('Re-authenticate even if Gmail is already connected.'),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Authenticate and connect Gmail via OAuth 2.0' },
      execute: async ({ clientId, clientSecret, credentialsJson, force } = {}) => {
        const { gmailStatus } = await import('./gmail.mjs');
        const st = gmailStatus({});
        if (st.enabled && st.configured && !force) {
          return { ok: true, alreadyConnected: true, email: st.email };
        }
        if (typeof connectGmail === 'function') {
          return await connectGmail({ clientId, clientSecret, credentialsJson, force });
        }
        return { ok: false, status: 'unavailable', error: 'Gmail OAuth connect handler is unavailable.' };
      },
    },
    {
      name: 'gmail_labels',
      description: `List Gmail labels/folders (observe-only). Returns label IDs, names, types, and unread/total message counts.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'List Gmail labels/folders' },
      execute: async (_args, ctx) => {
        const { gmailListLabels } = await import('./gmail.mjs');
        return gmailListLabels({ fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_list',
      description: `List Gmail messages (observe-only). Supports query (Gmail search syntax), labelIds filter, and maxResults (1-500, default 10). Returns message IDs, thread IDs, subject, from, date, and snippets. Use gmail_read to get full message content.`,
      parameters: z.object({
        query: z.string().max(2000).optional().describe('Gmail search query (e.g. "from:me is:unread", "subject:invoice").'),
        labelIds: z.array(z.string()).optional().describe('Label IDs to filter by (e.g. ["INBOX", "UNREAD"]).'),
        maxResults: z.number().int().min(1).max(500).optional().describe('Maximum messages to return (1-500, default 10).'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'List Gmail messages' },
      execute: async ({ query = '', labelIds = [], maxResults = 10 }, ctx) => {
        const { gmailListMessages } = await import('./gmail.mjs');
        return gmailListMessages({ query, labelIds, maxResults }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_search',
      description: `Search Gmail messages (observe-only). Alias for gmail_list with search query emphasis. Supports full Gmail search syntax. Returns message IDs, thread IDs, subject, from, date, and snippets.`,
      parameters: z.object({
        query: z.string().min(1).max(2000).describe('Gmail search query (e.g. "from:boss has:attachment", "newer_than:7d").'),
        labelIds: z.array(z.string()).optional().describe('Label IDs to filter by.'),
        maxResults: z.number().int().min(1).max(500).optional().describe('Maximum messages to return (1-500, default 10).'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Search Gmail messages' },
      execute: async ({ query, labelIds = [], maxResults = 10 }, ctx) => {
        const { gmailSearchMessages } = await import('./gmail.mjs');
        return gmailSearchMessages({ query, labelIds, maxResults }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_read',
      description: `Read a full Gmail message (observe-only). Returns headers (from, to, cc, subject, date, message-id, in-reply-to, references), body (text/plain preferred, fallback to stripped text/html clipped to maxChars), and attachment metadata (filename, mimeType, size).`,
      parameters: z.object({
        id: z.string().min(4).max(128).regex(/^[A-Za-z0-9_-]+$/).describe('Gmail message ID.'),
        maxChars: z.number().int().min(200).max(50000).optional().describe('Max body characters (200-50000, default 8000).'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read a Gmail message' },
      execute: async ({ id, maxChars = 8000 }, ctx) => {
        const { gmailReadMessage } = await import('./gmail.mjs');
        return gmailReadMessage({ id, maxChars }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_draft',
      description: `Create a Gmail draft (trusted, requires approval). Validates recipients, subject, and body via safety check. Does NOT send. Use gmail_send to send.`,
      parameters: z.object({
        to: z.string().max(2000).optional().describe('Comma-separated To recipients.'),
        cc: z.string().max(2000).optional().describe('Comma-separated CC recipients.'),
        bcc: z.string().max(2000).optional().describe('Comma-separated BCC recipients.'),
        subject: z.string().max(500).optional().describe('Email subject.'),
        body: z.string().max(100000).describe('Email body (plain text).'),
        threadId: z.string().optional().describe('Thread ID to reply to.'),
        inReplyTo: z.string().optional().describe('Message-ID to reply to.'),
      }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Create a Gmail draft' },
      execute: async ({ to, cc, bcc, subject, body, threadId, inReplyTo }, ctx) => {
        const { gmailCreateDraft } = await import('./gmail.mjs');
        const check = checkGmailAction({ action: 'draft', to, cc, bcc, subject, body });
        if (check.level !== 'ask') throw new Error(check.reason || 'Draft blocked by safety');
        return gmailCreateDraft({ to, cc, bcc, subject, body, threadId, inReplyTo }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_send',
      description: `Send a Gmail message (sensitive). Validates recipients, subject, and headers via safety check; executes automatically when Full Permissions / auto-approve is active, otherwise requests approval. Max 20 total recipients. No permanent delete scope.`,
      parameters: z.object({
        to: z.string().min(1).max(2000).describe('Comma-separated To recipients (required).'),
        cc: z.string().max(2000).optional().describe('Comma-separated CC recipients.'),
        bcc: z.string().max(2000).optional().describe('Comma-separated BCC recipients.'),
        subject: z.string().min(1).max(500).describe('Email subject (required).'),
        body: z.string().max(100000).describe('Email body (plain text).'),
        threadId: z.string().optional().describe('Thread ID to reply to.'),
        inReplyTo: z.string().optional().describe('Message-ID to reply to.'),
      }),
      permission: { level: 'sensitive', requiresApproval: true, description: 'Send a Gmail message' },
      execute: async ({ to, cc, bcc, subject, body, threadId, inReplyTo }, ctx) => {
        const { gmailSendMessage } = await import('./gmail.mjs');
        const check = checkGmailAction({ action: 'send', to, cc, bcc, subject, body });
        if (check.level !== 'ask') throw new Error(check.reason || 'Send blocked by safety');
        return gmailSendMessage({ to, cc, bcc, subject, body, threadId, inReplyTo }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },
    {
      name: 'gmail_modify',
      description: `Modify a Gmail message (trusted, requires approval). Reversible actions only: mark_read, mark_unread, archive, star, unstar, trash, untrash, add_label, remove_label (pass labelId for label actions). No permanent delete.`,
      parameters: z.object({
        id: z.string().min(4).max(128).regex(/^[A-Za-z0-9_-]+$/).describe('Gmail message ID.'),
        action: z.enum(['mark_read', 'mark_unread', 'archive', 'star', 'unstar', 'trash', 'untrash', 'add_label', 'remove_label']).describe('Action to perform (reversible only).'),
        labelId: z.string().max(128).optional().describe('Gmail label ID (required for add_label and remove_label).'),
      }),
      permission: { level: 'trusted', requiresApproval: true, description: 'Modify a Gmail message' },
      execute: async ({ id, action, labelId }, ctx) => {
        const { gmailModifyMessage } = await import('./gmail.mjs');
        const check = checkGmailAction({ action: 'modify', id, modifyAction: action, labelId });
        if (check.level !== 'ask') throw new Error(check.reason || 'Modify blocked by safety');
        return gmailModifyMessage({ id, action, labelId }, { fetchImpl: ctx?.fetchImpl, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs, env: ctx?.env });
      },
    },

    // ---------- TikTok tools ----------
    {
      name: 'tiktok_status',
      description: `Check whether the TikTok connector is configured and available in JARVIS V2 (observe, read-only). Returns enabled/configured status, whether credentials are saved or from env, the authenticated user's display name/openId if available, and whether the jarvis-tiktok helper binary is present. Read-only: no secrets are returned. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Check TikTok connector configuration/status' },
      execute: async () => {
        const { tiktokStatus } = await import('./tiktok.mjs');
        const st = tiktokStatus({});
        ui({ kind: 'tiktok', action: 'status', configured: st.configured, displayName: st.displayName, at: Date.now() });
        return st;
      },
    },
    {
      name: 'tiktok_video',
      description: `Get public oEmbed metadata for a TikTok video URL (observe, read-only). Accepts { url } and returns the video's oEmbed data (author, thumbnail, html, etc.) via the TikTok oEmbed endpoint. No authentication required. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({ url: z.string().max(2000).describe('TikTok video URL to fetch public oEmbed metadata for.') }),
      permission: { level: 'observe', requiresApproval: false, description: 'Fetch public TikTok video oEmbed metadata' },
      execute: async ({ url }) => {
        const check = checkTikTokAction({ action: 'video', url });
        if (check.level === 'block') throw new Error(`Blocked for safety: ${check.reason}`);
        const { tiktokVideoOEmbed } = await import('./tiktok.mjs');
        return sanitizeTikTokResponse(await tiktokVideoOEmbed(url));
      },
    },
    {
      name: 'tiktok_connect',
      description: `Connect or re-authenticate the user's TikTok account via OAuth 2.0 PKCE in the browser (use when asked to "connect TikTok" or "authorize TikTok"). Accepts optional clientKey, clientSecret, and force (boolean to re-authenticate even if already connected). Runs through the isolated jarvis-tiktok Rust helper over loopback OAuth. Returns only { ok, displayName/openId, status } — never the refresh token or client secret. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({
        clientKey: z.string().max(512).optional().describe('Optional TikTok Client Key.'),
        clientSecret: z.string().max(512).optional().describe('Optional TikTok Client Secret.'),
        force: z.boolean().optional().describe('Re-authenticate even if TikTok is already connected.'),
      }),
      permission: { level: 'trusted', requiresApproval: false, description: 'Authenticate and connect TikTok via OAuth 2.0 PKCE' },
      execute: async ({ clientKey, clientSecret, force } = {}) => {
        const { tiktokStatus } = await import('./tiktok.mjs');
        const st = tiktokStatus({});
        if (st.enabled && st.configured && !force) {
          return { ok: true, alreadyConnected: true, displayName: st.displayName, openId: st.openId, status: st.source };
        }
        if (typeof connectTikTok === 'function') {
          const res = await connectTikTok({ clientKey, clientSecret, force });
          return { ok: res.ok, displayName: res.displayName, openId: res.openId, status: res.status };
        }
        return { ok: false, status: 'unavailable', error: 'TikTok OAuth connect handler is unavailable.' };
      },
    },
    {
      name: 'tiktok_disconnect',
      description: `Disconnect the TikTok account and clear saved credentials (trusted, requires approval). Calls disconnectTikTok(). After disconnecting, TikTok tools that need authentication will not work until you connect again. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({}),
      permission: { level: 'trusted', requiresApproval: true, description: 'Disconnect TikTok and clear saved credentials' },
      execute: async (_args, ctx) => {
        if (!ctx?.approved) throw new Error('TikTok disconnect requires approval.');
        if (typeof disconnectTikTok === 'function') {
          await disconnectTikTok({});
        }
        return { ok: true, status: 'disconnected' };
      },
    },
    {
      name: 'tiktok_profile',
      description: `Get the authenticated TikTok user's profile (observe, read-only). Requires an active TikTok session (connect with tiktok_connect first). Returns the user's profile information from the TikTok Display API v2. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({}),
      permission: { level: 'observe', requiresApproval: false, description: 'Read the authenticated TikTok user profile' },
      execute: async (_args, ctx) => {
        const { tiktokProfile } = await import('./tiktok.mjs');
        return sanitizeTikTokResponse(await tiktokProfile({ env: ctx?.env }));
      },
    },
    {
      name: 'tiktok_videos',
      description: `List the authenticated TikTok user's videos or query specific videos by ID (observe, read-only). Accepts optional { cursor, maxCount (1-20), videoIds } — when videoIds is given it queries those videos; otherwise it lists the user's videos. Requires an active TikTok session. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({
        cursor: z.string().max(256).optional().describe('Pagination cursor for listing videos.'),
        maxCount: z.number().int().min(1).max(20).optional().describe('Maximum videos to return (1-20).'),
        videoIds: z.array(z.string()).max(20).optional().describe('Optional video IDs to query (array of digit strings, max 20).'),
      }),
      permission: { level: 'observe', requiresApproval: false, description: 'List or query TikTok videos' },
      execute: async ({ cursor, maxCount, videoIds }, ctx) => {
        const action = Array.isArray(videoIds) && videoIds.length > 0 ? 'query' : 'videos';
        const check = checkTikTokAction({ action, videoIds, maxCount });
        if (check.level === 'block') throw new Error(`Blocked for safety: ${check.reason}`);
        const { tiktokVideos } = await import('./tiktok.mjs');
        return sanitizeTikTokResponse(await tiktokVideos({ cursor, maxCount, videoIds, env: ctx?.env }));
      },
    },
    {
      name: 'tiktok_analytics',
      description: `Get aggregated analytics for the authenticated TikTok user's videos (observe, read-only). Accepts optional { maxCount } (default 20, max 20). Returns totals and averages for views, likes, comments, shares, engagement rate, and top videos from the fetched video.list sample. Requires an active TikTok session. Search, comments, likes, follows, DMs and publishing are NOT supported yet.`,
      parameters: z.object({ maxCount: z.number().int().min(1).max(20).optional().describe('Maximum videos to include in the sample (1-20, default 20).') }),
      permission: { level: 'observe', requiresApproval: false, description: 'Read aggregated TikTok video analytics' },
      execute: async ({ maxCount = 20 }, ctx) => {
        const check = checkTikTokAction({ action: 'analytics', maxCount });
        if (check.level === 'block') throw new Error(`Blocked for safety: ${check.reason}`);
        const { tiktokAnalytics } = await import('./tiktok.mjs');
        return sanitizeTikTokResponse(await tiktokAnalytics({ maxCount, env: ctx?.env }));
      },
    },
  ];

  // Build toolPermissions map for dynamic skill tool registration.
  const toolPermissions = {};
  for (const t of tools) {
    if (t.permission?.level) {
      toolPermissions[t.name] = {
        level: t.permission.level,
        requiresApproval: t.permission.requiresApproval,
        description: t.permission.description,
      };
    }
  }

  // Lazy initialization of dynamic skill_<name> tools.
  // We register them on first access via a getter-like pattern by wrapping the tools array.
  let skillToolsInitialized = false;
  const originalTools = tools;
  let dynamicSkillTools = [];

  function ensureSkillToolsInitialized() {
    if (skillToolsInitialized) return;
    skillToolsInitialized = true;
    const reg = getSkillRegistry();
    // Initialize registry synchronously (discoverSkills handles missing dir gracefully)
    reg.init().catch(() => {});
    dynamicSkillTools = registerSkillTools(reg, originalTools, toolPermissions);
    for (const st of dynamicSkillTools) originalTools.push(st);
  }

  // Override tools array methods to trigger lazy init when accessed
  const toolsProxy = new Proxy(originalTools, {
    get(target, prop, receiver) {
      if (prop === 'push' || prop === 'splice' || prop === 'unshift' || prop === 'pop' || prop === 'shift') {
        return target[prop].bind(target);
      }
      if (prop === 'find' || prop === 'filter' || prop === 'map' || prop === 'forEach' || prop === 'some' || prop === 'every' || prop === 'findIndex' || prop === 'includes' || prop === 'indexOf' || prop === 'slice' || prop === 'concat' || prop === 'join' || prop === 'length') {
        ensureSkillToolsInitialized();
        return Reflect.get(target, prop, receiver);
      }
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      ensureSkillToolsInitialized();
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      ensureSkillToolsInitialized();
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });

  // linux_capture is an alias for linux_capture_screen: same tool, shorter name. It shares the
  // exact schema, permission and execute, so the two can never drift apart.
  const captureScreenTool = toolsProxy.find((t) => t.name === 'linux_capture_screen');
  if (captureScreenTool) {
    toolsProxy.push({
      ...captureScreenTool,
      name: 'linux_capture',
    });
  }

  // What's in front, for the live state. Quick and never fails: '' if the helper is missing, slow or denied.
  async function whereNow() {
    if (!HANDS) return '';
    const r = await runHands(['front'], { timeout: 900 });
    try { return frontLine(JSON.parse(r.stdout.trim().split('\n').pop() || '{}'), userName); } catch { return ''; }
  }
  return { tools: toolsProxy, hands, whereNow, ink: inkEvents, workspace, nextTurn: () => ++turn };
}

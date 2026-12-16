// Environment compatibility shim for the ROAMIES → JARVIS rebrand.
// Reads `JARVIS_*` names first and falls back to the legacy `ROAMIES_*` names, so
// existing paths, flags and sessions keep working while the new `JARVIS_*` env vars
// take precedence. Pure: takes an explicit `env` object (defaults to process.env)
// so tests can isolate without mutating real state.
import os from 'node:os';
import path from 'node:path';

/** Read `JARVIS_<name>` then `ROAMIES_<name>` from `env`. Returns undefined when neither is set. */
export function envValue(name, env = process.env) {
  const jarvis = env[`JARVIS_${name}`];
  if (jarvis !== undefined && jarvis !== '') return jarvis;
  const legacy = env[`ROAMIES_${name}`];
  if (legacy !== undefined && legacy !== '') return legacy;
  return undefined;
}

/** Generic alias helper: `JARVIS_X → ROAMIES_X`. Same precedence as envValue. */
export function alias(name, env = process.env) {
  return envValue(name, env);
}

/** Base data directory: `JARVIS_DATA_DIR → ROAMIES_DATA_DIR → ~/.gg`. No `sidekick`/`sidecar` suffix. */
export function baseDir(env = process.env) {
  const d = envValue('DATA_DIR', env);
  return d ? d : path.join(os.homedir(), '.gg');
}

/** Sidekick data directory: `<baseDir>/sidekick` (was ROAMIES_DATA_DIR/sidekick or ~/.gg/sidekick). */
export function dataDir(env = process.env) {
  return path.join(baseDir(env), 'sidekick');
}

/** Boolean flag: `JARVIS_<name> → ROAMIES_<name>`. Empty/"false"/"0" → false; anything set → true. */
export function envFlag(name, env = process.env) {
  const v = envValue(name, env);
  if (v === undefined) return false;
  return String(v).toLowerCase() !== 'false' && String(v) !== '0' && String(v) !== '';
}

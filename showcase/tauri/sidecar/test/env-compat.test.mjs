// env-compat: JARVIS_* names take precedence over legacy ROAMIES_* names, with
// identical fallback behaviour (paths, flags, sessions).
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

const {
  envValue,
  alias,
  baseDir,
  dataDir,
  envFlag,
} = await import('../env-compat.mjs');

const env = (overrides = {}) => ({
  ...process.env,
  ...overrides,
});

try {
  // ---- JARVIS_* takes precedence over ROAMIES_* ----
  assert.equal(envValue('DATA_DIR', env({ JARVIS_DATA_DIR: '/jarvis', ROAMIES_DATA_DIR: '/roamies' })), '/jarvis');
  assert.equal(alias('DATA_DIR', env({ JARVIS_DATA_DIR: '/jarvis', ROAMIES_DATA_DIR: '/roamies' })), '/jarvis');
  assert.equal(envValue('SESSION', env({ JARVIS_SESSION: 'x11', ROAMIES_SESSION: 'wayland' })), 'x11');
  assert.equal(envValue('HANDS', env({ JARVIS_HANDS: '/bin/hands', ROAMIES_HANDS: '/bin/roamies-hands' })), '/bin/hands');

  // ---- ROAMIES_* fallback when JARVIS_* is absent ----
  assert.equal(envValue('DATA_DIR', env({ ROAMIES_DATA_DIR: '/roamies' })), '/roamies');
  assert.equal(envValue('SESSION', env({ ROAMIES_SESSION: 'wayland' })), 'wayland');
  assert.equal(envValue('HANDS', env({ ROAMIES_HANDS: '/bin/roamies-hands' })), '/bin/roamies-hands');
  assert.equal(envValue('COMPACT_AT', env({ ROAMIES_COMPACT_AT: '42' })), '42');

  // ---- undefined when neither is set ----
  assert.equal(envValue('DATA_DIR', env({})), undefined);
  assert.equal(envValue('SESSION', env({})), undefined);
  assert.equal(envValue('NOPE', env({})), undefined);

  // ---- empty string is treated as unset (falls through to legacy/default) ----
  assert.equal(envValue('DATA_DIR', env({ JARVIS_DATA_DIR: '', ROAMIES_DATA_DIR: '/roamies' })), '/roamies');
  assert.equal(envValue('DATA_DIR', env({ JARVIS_DATA_DIR: '', ROAMIES_DATA_DIR: '' })), undefined);

  // ---- baseDir: JARVIS_DATA_DIR → ROAMIES_DATA_DIR → ~/.gg ----
  const home = os.homedir();
  assert.equal(baseDir(env({ JARVIS_DATA_DIR: '/jarvis' })), '/jarvis');
  assert.equal(baseDir(env({ ROAMIES_DATA_DIR: '/roamies' })), '/roamies');
  assert.equal(baseDir(env({})), path.join(home, '.gg'));

  // ---- dataDir: <baseDir>/sidekick ----
  assert.equal(dataDir(env({ JARVIS_DATA_DIR: '/jarvis' })), path.join('/jarvis', 'sidekick'));
  assert.equal(dataDir(env({ ROAMIES_DATA_DIR: '/roamies' })), path.join('/roamies', 'sidekick'));
  assert.equal(dataDir(env({})), path.join(home, '.gg', 'sidekick'));

  // ---- envFlag: set→true, "false"/"0"/""→false, unset→false ----
  assert.equal(envFlag('VERBOSE', env({ JARVIS_VERBOSE: '1' })), true);
  assert.equal(envFlag('VERBOSE', env({ ROAMIES_VERBOSE: 'true' })), true);
  assert.equal(envFlag('VERBOSE', env({ JARVIS_VERBOSE: 'false' })), false);
  assert.equal(envFlag('VERBOSE', env({ ROAMIES_VERBOSE: '0' })), false);
  assert.equal(envFlag('VERBOSE', env({ JARVIS_VERBOSE: '' })), false);
  assert.equal(envFlag('VERBOSE', env({})), false);

  // ---- default process.env path (no vars) resolves to ~/.gg/sidekick ----
  assert.equal(dataDir(), path.join(home, '.gg', 'sidekick'));

  console.log('env-compat tests: passed');
} finally {
  // Restore any process.env we may have touched (none via explicit env objects,
  // but be safe in case a helper defaulted to process.env with a set var).
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('JARVIS_') || k.startsWith('ROAMIES_')) delete process.env[k];
  }
}

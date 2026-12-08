import { checkLiveScreenApp } from '../safety.mjs';

export function createPrivacyGuard({
  getActiveWindow,
  screenStream,
  liveSession,
  pollMs = 600,
  resumeDebounceMs = 800,
  extraBlockedApps = [],
  onPrivacyChange = () => {},
  log = () => {},
  strictPrivacyMode = false,
  userPausedRef = null,
} = {}) {
  let userPaused = false;
  let privacyPaused = false;
  let currentReason = null;
  let timer = null;
  let resumeTimer = null;
  let running = false;
  let generation = 0;
  let inFlight = false;

  const isUserPaused = () => (userPausedRef ? !!userPausedRef() : userPaused);

  const safePause = () => Promise.resolve(screenStream?.pause?.()).catch((e) => log('pause error', e?.message));
  const safeResume = () => Promise.resolve(screenStream?.resume?.()).catch((e) => log('resume error', e?.message));

  const apply = () => {
    const paused = isUserPaused() || privacyPaused;
    if (paused) safePause();
    else safeResume();
    liveSession?.setPrivacyPaused?.(privacyPaused, currentReason);
    onPrivacyChange({ paused: privacyPaused, reason: currentReason, userPaused: isUserPaused() });
  };

  const setUserPaused = (v) => { userPaused = !!v; apply(); };

  const tick = async () => {
    if (!running) return;
    if (inFlight) return;
    inFlight = true;
    const gen = ++generation;
    try {
      const w = await getActiveWindow?.();
      if (!running || gen !== generation) return;
      const app = w?.app ?? '';
      const title = w?.title ?? '';
      const res = checkLiveScreenApp(app, title, { extraBlockedApps, strictPrivacyMode });
      if (!running || gen !== generation) return;
      const blocked = res.level === 'block';
      if (blocked) {
        if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
        if (!privacyPaused) {
          privacyPaused = true;
          currentReason = res.reason;
          apply();
        }
      } else {
        if (privacyPaused) {
          if (isUserPaused()) {
            if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
            privacyPaused = false;
            currentReason = null;
            apply();
          } else if (!resumeTimer) {
            resumeTimer = setTimeout(() => {
              if (!running) return;
              resumeTimer = null;
              privacyPaused = false;
              currentReason = null;
              apply();
              if (!isUserPaused()) screenStream?.forceFrame?.();
            }, resumeDebounceMs);
          }
        }
      }
    } catch (e) {
      log('privacy tick error', e?.message);
      if (strictPrivacyMode && running && gen === generation) {
        if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
        privacyPaused = true;
        currentReason = 'active_window_error';
        safePause();
        liveSession?.setPrivacyPaused?.(true, 'active_window_error');
        onPrivacyChange({ paused: true, reason: 'active_window_error', userPaused: isUserPaused() });
      }
    } finally {
      inFlight = false;
    }
  };

  const start = () => {
    if (running) return;
    running = true;
    timer = setInterval(tick, pollMs);
    tick();
  };
  const stop = () => {
    running = false;
    generation++;
    if (timer) clearInterval(timer);
    timer = null;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = null;
  };

  return { start, stop, setUserPaused, isUserPaused, get privacyPaused() { return privacyPaused; } };
}

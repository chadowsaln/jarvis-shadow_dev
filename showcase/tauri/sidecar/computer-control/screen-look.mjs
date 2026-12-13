// Screen awareness & visual targeting (Batch 4).
// Combines AT-SPI accessibility search with OCR fallback and screen diffing.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { captureViaPortal, ocrImage, removeTemp } from '../screen.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Computes a quick sha256 hash of a file or buffer to detect changes. */
export async function computeScreenHash(fileOrBuffer) {
  const buf = Buffer.isBuffer(fileOrBuffer) ? fileOrBuffer : await fs.readFile(fileOrBuffer);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Compare two screen hashes or buffers. Returns { changed: boolean, similarity: number }. */
export function screenDiff(hashA, hashB) {
  if (!hashA || !hashB) return { changed: true, similarity: 0 };
  const same = String(hashA) === String(hashB);
  return {
    changed: !same,
    similarity: same ? 1.0 : 0.0,
  };
}

/**
 * Grid-based region diff between two raw pixel buffers.
 * Splits each buffer into a grid x grid set of cells and compares cell-by-cell.
 * Returns { changed, changedCells, similarity, grid }.
 */
export function computeRegionDiff(bufA, bufB, grid = 4) {
  const n = Number.isFinite(Number(grid)) && Number(grid) >= 1 ? Math.floor(Number(grid)) : 4;
  const a = Buffer.isBuffer(bufA) ? bufA : Buffer.from(bufA || []);
  const b = Buffer.isBuffer(bufB) ? bufB : Buffer.from(bufB || []);
  const total = n * n;
  const changedCells = [];
  let changed = 0;
  const lenA = a.length;
  const lenB = b.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const k = i * n + j;
      const startA = Math.floor((k * lenA) / total);
      const endA = Math.floor(((k + 1) * lenA) / total);
      const startB = Math.floor((k * lenB) / total);
      const endB = Math.floor(((k + 1) * lenB) / total);
      const ca = a.subarray(startA, endA);
      const cb = b.subarray(startB, endB);
      const same = ca.length === cb.length && (ca.length === 0 || Buffer.compare(ca, cb) === 0);
      if (!same) {
        changed++;
        changedCells.push([i, j]);
      }
    }
  }
  const similarity = total ? Number((1 - changed / total).toFixed(4)) : 1;
  return { changed: changed > 0, changedCells, similarity, grid: n };
}

/**
 * Center of the OCR word box(es) matching a query, computed from
 * ocrRes.words entries of { text, x, y, width, height }.
 * Returns [cx, cy] or null when no box can be resolved.
 */
export function ocrWordCenter(words, query) {
  const q = String(query || '').trim();
  if (!q || !Array.isArray(words) || !words.length) return null;
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = words.filter((w) => {
    const t = String(w.text || '').toLowerCase();
    return tokens.some((tok) => t.includes(tok));
  });
  if (!matched.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const w of matched) {
    const x = Number(w.x ?? w.left ?? 0);
    const y = Number(w.y ?? w.top ?? 0);
    const wd = Number(w.width ?? 0);
    const hg = Number(w.height ?? 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + wd);
    maxY = Math.max(maxY, y + hg);
  }
  if (!Number.isFinite(minX)) return null;
  return [Math.round((minX + maxX) / 2), Math.round((minY + maxY) / 2)];
}

/**
 * Redact secrets (API keys/tokens/passwords) from text before it reaches a model.
 * Patterns: sk-* (OpenAI), AIza* (Google), ghp_* (GitHub), password= (URL/query).
 */
export function maskSensitiveText(text) {
  if (typeof text !== 'string') return text;
  return String(text)
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '***REDACTED***')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '***REDACTED***')
    .replace(/ghp_[A-Za-z0-9_-]{16,}/g, '***REDACTED***')
    .replace(/password=[^& ]+/gi, 'password=***REDACTED***');
}

/**
 * Hierarchical element search:
 *  1. AT-SPI Accessibility (free, fast, exact bounds).
 *  2. Local OCR on the screenshot (when accessibility gives nothing, e.g. canvas/web).
 * Returns { found: boolean, source: 'atspi' | 'ocr' | 'none', element: object | null, center: [x, y] | null }.
 */
export async function findElementHierarchy(query, { atspiDriver = null, screenshotFile = null, preferredLangs = ['ara', 'eng'], ocrFn = null } = {}) {
  const q = String(query || '').trim();
  if (!q) return { found: false, source: 'none', element: null, center: null };

  // Strategy 1: AT-SPI Accessibility
  if (atspiDriver) {
    try {
      const candidates = await atspiDriver.findElements({ name: q });
      if (candidates && candidates.length > 0) {
        const best = candidates[0];
        const c = best.coordinates;
        const center = c && c.width > 0 && c.height > 0 ? [c.x + Math.round(c.width / 2), c.y + Math.round(c.height / 2)] : null;
        return {
          found: true,
          source: 'atspi',
          element: {
            name: best.name,
            role: best.role,
            description: best.description,
            states: best.states,
            bounds: c || null,
          },
          center,
        };
      }
    } catch {
      // Fall through to OCR
    }
  }

  // Strategy 2: Local OCR on screenshot
  if (screenshotFile) {
    try {
      const ocr = ocrFn || ocrImage;
      const ocrRes = await ocr(screenshotFile, { preferred: preferredLangs });
      if (ocrRes.ok && ocrRes.text) {
        const lowerText = ocrRes.text.toLowerCase();
        const lowerQ = q.toLowerCase();
        if (lowerText.includes(lowerQ)) {
          // Found matching text in the OCR extraction; report the real word-box center when boxes exist.
          return {
            found: true,
            source: 'ocr',
            element: {
              textMatch: q,
              engine: ocrRes.engine || 'tesseract',
              snippet: ocrRes.text.slice(0, 300),
            },
            center: ocrRes.words ? ocrWordCenter(ocrRes.words, q) : null,
          };
        }
      }
    } catch {
      // OCR error/unavailable
    }
  }

  return { found: false, source: 'none', element: null, center: null };
}

/**
 * Wait until the screen stops changing: repeatedly calls captureFn and region-diffs
 * consecutive captures. Resolves when similarity stays above 0.99 or timeoutMs elapses.
 * Returns { ok, stable, diff, elapsed, timeoutMs, pollMs }.
 */
export async function waitForStability({ captureFn, timeoutMs = 2000, pollMs = 150 } = {}) {
  if (typeof captureFn !== 'function') throw new Error('captureFn is required');
  const timeout = Math.max(0, Number(timeoutMs) || 2000);
  const poll = Math.max(10, Number(pollMs) || 150);
  const start = Date.now();
  let prev = null;
  let lastDiff = null;
  let stable = false;
  while (Date.now() - start < timeout) {
    const shot = await captureFn();
    const buf = shot && Buffer.isBuffer(shot) ? shot : shot && shot.buffer ? shot.buffer : shot && shot.pixels ? Buffer.from(shot.pixels) : null;
    if (prev && buf) {
      lastDiff = computeRegionDiff(prev, buf, 4);
      if (lastDiff.similarity >= 0.99) {
        stable = true;
        break;
      }
    }
    if (buf) prev = buf;
    await sleep(poll);
  }
  return { ok: true, stable, diff: lastDiff, elapsed: Date.now() - start, timeoutMs: timeout, pollMs: poll };
}

/**
 * ScreenLook controller with caching: captures screen/window, diffs with previous capture,
 * and searches for targets hierarchy-first.
 */
export function createScreenLook({ askShell, createATSPIDriver } = {}) {
  let lastShot = null; // { file, hash, at, pixels, bounds }

  return {
    getLastShot() {
      return lastShot;
    },
    invalidateCache() {
      lastShot = null;
    },
    async look({ target = 'screen', query = null, forceFresh = false, runOcr = true } = {}) {
      const now = Date.now();
      // Reuse cache if fresh (<2.5s) and not forced
      if (!forceFresh && lastShot && (now - lastShot.at < 2500) && !query) {
        return {
          ok: true,
          cached: true,
          changed: false,
          file: lastShot.file,
          bounds: lastShot.bounds,
          pixels: lastShot.pixels,
        };
      }

      // Capture fresh screenshot
      const cap = await captureViaPortal({ askShell, interactive: false });
      if (!cap.ok) {
        return { ok: false, error: cap.error };
      }

      const hash = await computeScreenHash(cap.file).catch(() => null);
      const diff = lastShot ? screenDiff(lastShot.hash, hash) : { changed: true, similarity: 0 };

      // Invalidate old temp file
      if (lastShot?.file && lastShot.file !== cap.file) {
        await removeTemp(lastShot.file);
      }

      lastShot = {
        file: cap.file,
        hash,
        at: now,
        pixels: cap.pixels,
        bounds: cap.bounds,
      };

      let searchResult = null;
      if (query) {
        let driver = null;
        if (typeof createATSPIDriver === 'function') {
          try { driver = await createATSPIDriver(); } catch {}
        }
        try {
          searchResult = await findElementHierarchy(query, {
            atspiDriver: driver,
            screenshotFile: cap.file,
          });
        } finally {
          if (driver) await driver.disconnect().catch(() => {});
        }
      }

      return {
        ok: true,
        cached: false,
        changed: diff.changed,
        similarity: diff.similarity,
        file: cap.file,
        pixels: cap.pixels,
        bounds: cap.bounds,
        target,
        queryMatch: searchResult,
      };
    },
  };
}

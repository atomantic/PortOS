/**
 * MortalLoom iCloud materialization, eviction pinning, safe reads, and
 * external-change watcher.
 *
 * Storage: `file-primary` — syncs through iCloud with the MortalLoom app,
 * never through PortOS federation.
 */

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { dashboardEvents } from '../dashboardEvents.js';
import { invalidateMeatspace, invalidateMortalLoomChanges, meatspaceEvents } from '../meatspace/meatspaceEvents.js';
import { safeJSONParse, sleep } from '../../lib/fileUtils.js';
import { ICLOUD_NOT_MATERIALIZED, isEvictedStats, isMaterializationBackedOff, materializeAndWait, readIfMaterialized, requestMaterialization } from '../../lib/icloudFile.js';
import { isPlainObject } from '../../lib/objects.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { storeFailure } from '../mortalLoomCommit.js';
import { getSettings, settingsEvents } from '../settings.js';
import { isVitestRunner } from '../../lib/runtimeEnv.js';
import { canonicalizePath, isPathAtOrInsideDir } from '../../lib/pathContainment.js';
import { resolveInstanceFeature } from '../../lib/instanceFeatureRegistry.js';

export const DEFAULT_ICLOUD_PATH = join(
  homedir(),
  'Library/Mobile Documents/iCloud~net~shadowpuppet~MeatSpaceTracker/Documents/MortalLoom.json'
);

// settings.json is shallow-merged and not schema-validated, so the path field
// can land here as any JSON shape. Centralize the string guard at every read.
export function normalizePath(rawPath) {
  const configured = typeof rawPath === 'string' ? rawPath.trim() : '';
  // An isolated PortOS data root does not isolate this external shared file.
  // Unit/integration tests must explicitly use a scratch file and never reach
  // a real iCloud store through defaults, custom paths, or symlinks.
  if (isVitestRunner()) {
    if (!configured) return null;
    const target = canonicalizePath(configured);
    return isPathAtOrInsideDir(canonicalizePath(tmpdir()), target) ? configured : null;
  }
  return configured || DEFAULT_ICLOUD_PATH;
}

// === Transient-error retry ===

// iCloud's `bird` daemon takes brief exclusive coordination locks during sync
// windows and on-demand materialization, surfacing EAGAIN/EDEADLK/EBUSY/EIO.
// Exposed (not const) so tests can set `[0, 0]` without paying backoff sleep.
export let TRANSIENT_RETRY_DELAYS_MS = [50, 100];
export function _setRetryDelaysForTest(delays) { TRANSIENT_RETRY_DELAYS_MS = delays; }

function isTransientFsError(err) {
  if (!err) return false;
  const { code, errno } = err;
  return code === 'EAGAIN' || code === 'EDEADLK' || code === 'EBUSY' || code === 'EIO' || errno === -11;
}

/**
 * Run `fn()` with retry on transient iCloud errors. ENOENT and other
 * non-transient errors bypass retry and throw the original error.
 */
export async function withTransientRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    let caught = null;
    const result = await fn().catch((err) => { caught = err; });
    if (!caught) return result;
    if (!isTransientFsError(caught) || attempt >= TRANSIENT_RETRY_DELAYS_MS.length) {
      throw caught;
    }
    await sleep(TRANSIENT_RETRY_DELAYS_MS[attempt]);
  }
}

// === Eviction pinning & blocking materialization ===

let lastPinnedPath = null;
// Monotonic pin-attempt counter so a superseded pin's late failure cannot
// clear the current pin's sticky state during A -> B -> A settings churn.
let pinGeneration = 0;

function pinAgainstEviction(path) {
  if (process.platform !== 'darwin') return;
  if (!path || lastPinnedPath === path) return;
  // A recent non-zero brctl exit is backing off: unrelated settings events must not re-spawn it.
  if (isMaterializationBackedOff(path)) return;
  lastPinnedPath = path;
  const myGeneration = ++pinGeneration;
  const stillCurrent = () => pinGeneration === myGeneration;
  const spawned = requestMaterialization(path, {
    label: 'MortalLoom store',
    retryAfterExit: false,
    onFailure: () => { if (stillCurrent()) lastPinnedPath = null; },
  });
  if (!spawned && stillCurrent()) lastPinnedPath = null;
}

// Exposed (not const) so tests can drop the timeout without waiting on it.
export let MATERIALIZE_TIMEOUT_MS = 20000;
export function _setMaterializeTimeoutForTest(ms) { MATERIALIZE_TIMEOUT_MS = ms; }

/**
 * Blocking bounded materialization for the write path (`brctl download`).
 * Resolves `true` only on clean exit-0; every failure mode resolves `false`
 * and falls through to the caller's refuse-to-overwrite guard.
 */
export async function materializeNow(path) {
  return materializeAndWait(path, {
    label: 'MortalLoom store',
    timeoutMs: MATERIALIZE_TIMEOUT_MS,
  });
}

// === Safe read-side helpers ===

// Reads of an evicted store arrive several times a second; one warning per window.
const EVICTED_WARN_INTERVAL_MS = 60_000;
let lastEvictedWarnAt = 0;
export function warnEvictedOnce(detail) {
  const now = Date.now();
  if (now - lastEvictedWarnAt < EVICTED_WARN_INTERVAL_MS) return;
  lastEvictedWarnAt = now;
  console.log(`☁️ MortalLoom store evicted from local storage; ${detail}`);
}

/**
 * Read + parse the store at `path`, distinguishing absent from unreadable so
 * strict readers (#2742) can tell a trustworthy empty from a failure:
 *  - `{ present: false, ok: true,  store: null }` — genuinely absent (ENOENT)
 *  - `{ present: true,  ok: false, store: null }` — unreadable or corrupt, with `evicted: true` only for a dataless file
 *  - `{ present: true,  ok: true,  store: {...} }` — read + parsed successfully
 */
export async function readStoreAtPathResult(path) {
  if (!path) return { present: false, ok: true, store: null };
  let raw;
  try {
    raw = await withTransientRetry(() => readIfMaterialized(path, { label: 'MortalLoom store' }));
  } catch (err) {
    if (err.code === ICLOUD_NOT_MATERIALIZED) {
      warnEvictedOnce('waiting for iCloud to download it');
      return { present: true, ok: false, store: null, evicted: true };
    }
    if (err.code === 'ENOENT') return { present: false, ok: true, store: null };
    console.warn(`⚠️ MortalLoom store unavailable (${err.code || err.errno || 'unknown'})`);
    return { present: true, ok: false, store: null };
  }
  const parsed = safeJSONParse(raw, null, { context: 'MortalLoom store' });
  if (!isPlainObject(parsed)) return { present: true, ok: false, store: null };
  return { present: true, ok: true, store: parsed };
}

export async function readStoreAtPath(path) {
  return (await readStoreAtPathResult(path)).store;
}

export async function resolvePath() {
  const s = await getSettings();
  return normalizePath(s?.mortalloom?.path);
}

export async function isMortalLoomEnabled() {
  const s = await getSettings();
  return Boolean(s?.mortalloom?.enabled && (!isVitestRunner() || normalizePath(s.mortalloom.path)));
}

// A successful brctl exit only queues the download. Share a short wait for
// local blocks, never a blocking read or a mutable parsed store.
const downloadWait = createSingleFlight();
async function waitForLocalBytes(path) {
  for (const delay of [100, 200, 400, 800]) {
    if (isMaterializationBackedOff(path)) break;
    await sleep(delay);
    const st = await stat(path).catch(() => null);
    if (st && !isEvictedStats(path, st)) return true;
  }
  return false;
}

/** Resolve sync and path from one settings snapshot. Only strict reads wait for iCloud. */
export async function readEnabledStore({ strict = false } = {}) {
  const s = await getSettings();
  if (!s?.mortalloom?.enabled) return { enabled: false, ok: true, store: null };
  const path = normalizePath(s.mortalloom.path);
  if (!path) return { enabled: false, ok: true, store: null };
  let result = await readStoreAtPathResult(path);
  if (strict && result.evicted) {
    if (await downloadWait.run(path, () => waitForLocalBytes(path))) {
      result = await readStoreAtPathResult(path);
    }
    // A known file disappearing mid-download is not a trustworthy empty.
    if (result.evicted || !result.present) {
      if (watchedPath === path) refreshAfterEviction = true;
      throw storeFailure('notCurrent');
    }
  }
  return { enabled: true, ok: result.ok, store: result.store };
}

// === Background watcher & boot initialization ===

// Split flags so a transient settings read failure during the initial pin can
// be retried on a subsequent initMortalLoomStore() without duplicating the listener.
let listenerAttached = false;
let didInitialPin = false;
// One server watcher for external iCloud changes, including atomic replacement
// and recovery after transient unreadability; never one poll per browser.
let watchedPath = null;
let refreshAfterEviction = false;
let storeWatchTimer = null;
let watchGeneration = 0;

function invalidateStore() {
  invalidateMeatspace(['overview', 'alcohol', 'nicotine', 'body', 'blood', 'epigenetic', 'eyes', 'calendar', 'bloodPressure']);
  meatspaceEvents.emit('death-clock:changed', {});
  dashboardEvents.emit('goals:changed');
}

// Background watching and eviction pinning belong to the `health` instance feature.
function isMortalLoomBackgroundActive(settings) {
  return Boolean(settings?.mortalloom?.enabled) && resolveInstanceFeature('health', settings).enabled;
}

function configureStoreWatcher(settings) {
  const path = isMortalLoomBackgroundActive(settings) ? normalizePath(settings.mortalloom.path) : null;
  if (path === watchedPath) return;
  if (storeWatchTimer) clearInterval(storeWatchTimer);
  storeWatchTimer = null;
  watchedPath = path;
  refreshAfterEviction = false;
  const generation = ++watchGeneration;
  if (!path) return;
  let previous = null;
  // Eviction can drop the local blocks without changing the inode, size or mtime.
  let lastFileStamp = null;
  let pending = false;
  let dirty = false;
  const refresh = async () => {
    if (pending) { dirty = true; return; }
    pending = true;
    try {
      do {
        dirty = false;
        let st = null;
        try { st = await stat(path); } catch { /* classified by the full read below */ }
        const stamp = st && !isEvictedStats(path, st) ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
        if (generation !== watchGeneration) return;
        if (!refreshAfterEviction && previous !== null && stamp !== null && stamp === lastFileStamp) continue;
        const result = await readStoreAtPathResult(path);
        if (generation !== watchGeneration) return;
        // Retain the last good snapshot through eviction/read failures.
        if (!result.ok) continue;
        lastFileStamp = result.present ? stamp : null;
        // A request can fail and recover between ticks without any data or stamp change.
        if (refreshAfterEviction && result.present) {
          refreshAfterEviction = false;
          invalidateStore();
        } else {
          invalidateMortalLoomChanges(previous, result.store);
          // The synced birth date also changes goal horizons.
          if (JSON.stringify(previous?.goals) !== JSON.stringify(result.store?.goals)
            || previous?.profile?.birthDate !== result.store?.profile?.birthDate) {
            dashboardEvents.emit('goals:changed');
          }
        }
        previous = structuredClone(result.store);
      } while (dirty);
    } finally {
      pending = false;
    }
  };
  const changed = () => refresh().catch(err => console.error(`❌ MortalLoom change watcher failed (${err?.code || err?.errno || 'unknown'})`));
  storeWatchTimer = setInterval(changed, 10_000);
  storeWatchTimer.unref?.();
  changed();
}

export function _resetMortalLoomInitForTest() {
  if (storeWatchTimer) clearInterval(storeWatchTimer);
  storeWatchTimer = null;
  watchedPath = null;
  refreshAfterEviction = false;
  watchGeneration += 1;
  listenerAttached = false;
  didInitialPin = false;
  lastPinnedPath = null;
  pinGeneration = 0;
}

/**
 * Boot hook: pin the configured MortalLoom store against iCloud eviction when
 * sync is enabled, and re-pin if the user later toggles sync on or changes the
 * path. Safe to call multiple times.
 */
export async function initMortalLoomStore() {
  if (!listenerAttached) {
    settingsEvents.on('settings:updated', (settings) => {
      const active = isMortalLoomBackgroundActive(settings);
      const nextPath = active ? normalizePath(settings.mortalloom.path) : null;
      if (nextPath !== watchedPath) {
        configureStoreWatcher(settings);
        invalidateStore();
      }
      if (!active) {
        // Clear dedup cache so a future off -> on toggle re-triggers materialization.
        lastPinnedPath = null;
        return;
      }
      pinAgainstEviction(nextPath);
    });
    listenerAttached = true;
  }

  if (didInitialPin) return;

  const s = await getSettings();
  configureStoreWatcher(s);
  if (isMortalLoomBackgroundActive(s)) {
    pinAgainstEviction(normalizePath(s.mortalloom.path));
  } else {
    lastPinnedPath = null;
  }
  didInitialPin = true;
}

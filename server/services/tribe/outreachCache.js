/**
 * The cached unanswered-thread detection pass of Tribe outreach, a leaf (its only import is the leaf `dbRestoreCacheResets.js`) so a write path can drop it without loading the detector.
 *
 * The scan (`tribeOutreach.js`) reads up to MAX_EVENT_PAGES pages of EVENT_PAGE_SIZE
 * rows per scope and direction across the timeline's largest table, and its verdict changes only when new
 * messages land — but the dashboard alert widget polls every 120s and the Tribe
 * page hits the same detection on mount, so back-to-back callers used to each pay
 * for a full re-scan (#6025). One entry (keyed by detection window, holding the
 * UNSLICED thread list so any `limit` is served from it) is enough: the callers
 * differ only in `limit`. Caching the promise also collapses concurrent callers
 * onto one pass.
 *
 * Timeline (`humanActivity.js`) and Tribe (`tribe.js`, `tribeContacts.js`, the
 * Tribe routes) writes call `invalidateUnansweredThreadsCache`. They import this
 * module rather than `tribeOutreach.js`, whose detector reaches the messages,
 * accounts and provider modules (#23059).
 */

import { registerDbRestoreCacheReset } from '../backup/dbRestoreCacheResets.js';

export const DETECTION_CACHE_TTL_MS = 120000;
let detectionCache = null; // { key, expiresAt, promise }

/** Drop the cached detection pass (tests, and any caller that must see fresh state). */
export function invalidateUnansweredThreadsCache() {
  detectionCache = null;
}
registerDbRestoreCacheReset(invalidateUnansweredThreadsCache);

/**
 * The live cache entry for `key`, starting `detect()` as a new entry when there
 * is none, it is for another window or it expired. A rejected pass drops its
 * own entry (never a newer one) and rethrows.
 */
export function cachedDetection(key, detect, now = Date.now()) {
  if (!detectionCache || detectionCache.key !== key || detectionCache.expiresAt <= now) {
    const entry = { key, expiresAt: now + DETECTION_CACHE_TTL_MS, promise: null };
    entry.promise = detect().catch((err) => {
      dropCachedDetection(entry);
      throw err;
    });
    detectionCache = entry;
  }
  return detectionCache;
}

/** Drop `entry` if it is still the cached one (a pass with a failed read must not be served again). */
export function dropCachedDetection(entry) {
  if (detectionCache === entry) detectionCache = null;
}

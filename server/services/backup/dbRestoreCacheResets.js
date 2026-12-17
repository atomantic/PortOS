/**
 * Resets for in-memory copies of DB-backed state, run after a live PostgreSQL
 * restore (#23951). Each cache module registers its own reset at load, so the
 * restore path never imports them: an `import()` of the DB stats or media-usage
 * modules would pull their whole service graph into every suite that reaches
 * `backupRestoreRecovery.js`. A module that never loaded has no stale cache.
 *
 * This leaf must import nothing.
 */

const resets = new Set();

/** @param {() => void} reset - drops the module's cache and orphans any in-flight build */
export function registerDbRestoreCacheReset(reset) {
  resets.add(reset);
}

export function resetDbBackedCaches() {
  for (const reset of resets) reset();
}

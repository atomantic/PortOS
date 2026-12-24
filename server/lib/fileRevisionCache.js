/**
 * Bounded LRU of per-file parse results keyed by path and guarded by a file
 * revision string, so a periodic scan re-parses only files that changed.
 */

import { stat } from 'node:fs/promises';

/** `dev:ino:size:mtimeMs` from a `stat` result the caller already holds, or null for none. */
export function revisionFromStat(info) {
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : null;
}

/** `dev:ino:size:mtimeMs` for a file, or null when it is gone. */
export async function fileRevision(path) {
  return revisionFromStat(await stat(path).catch(() => null));
}

/**
 * Latest mtime and cache revision of a SQLite DB plus its `-wal` (a missing WAL
 * is part of the revision), from one `stat` each. Null when the DB is gone.
 */
export async function sqliteStatAndRevision(path) {
  const [main, wal] = await Promise.all([path, `${path}-wal`].map((file) => stat(file).catch(() => null)));
  if (!main) return null;
  return {
    mtimeMs: Math.max(main.mtimeMs, wal?.mtimeMs ?? main.mtimeMs),
    revision: `${revisionFromStat(main)}|${wal ? `${wal.size}:${wal.mtimeMs}` : 'nowal'}`,
  };
}

export function createRevisionCache(maxEntries = 2000) {
  const entries = new Map();
  return {
    /** The cached value when `revision` still matches, else undefined. */
    get(path, revision) {
      const hit = entries.get(path);
      if (!hit || hit.revision !== revision) return undefined;
      entries.delete(path);
      entries.set(path, hit);
      return hit.value;
    },
    set(path, revision, value) {
      entries.delete(path);
      entries.set(path, { revision, value });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    get size() { return entries.size; },
  };
}

/**
 * Snapshot a project-owned workspace tree for a native bundle. This deliberately
 * refuses entries it cannot represent instead of quietly exporting a partial tree.
 * The callback is the bounded, no-follow staged bundle snapshotter.
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { ServerError } from '../../lib/errorHandler.js';
import { PRODUCTION_FILM_MAX_ITEMS } from '../../lib/projectBundles/productionFilmBundleLimits.js';

const MAX_DEPTH = 16;
const SNAPSHOT_CONCURRENCY = 16;
const MAX_PATH_BYTES = 1024;
export function isPortableFilmWorkspacePath(path) {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > MAX_PATH_BYTES) return false;
  const parts = path.split('/');
  return parts.length <= MAX_DEPTH + 1 && parts.every(name => name && name !== '.' && name !== '..'
    && !/[\\/<>:"|?*\x00-\x1f\x7f]/.test(name) && !/[. ]$/.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) && Buffer.byteLength(name) <= 255);
}

const fail = (message, status = 409) => new ServerError(message, { status, code: 'FILM_WORKSPACE_BUNDLE_EXPORT' });
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const sameDirectory = (a, b) => a.isDirectory() && b.isDirectory() && sameEntry(a, b);

/** Return relative file paths and staged content, including explicit empty directories. */
export async function snapshotFilmWorkspace(root, snapshot, { signal, maxEntries = 4095 } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > PRODUCTION_FILM_MAX_ITEMS) throw fail('Invalid Film workspace entry limit', 413);
  const files = [], directories = [], names = new Set(), observed = [];
  let count = 0;
  async function visit(directory, relative, depth) {
    signal?.throwIfAborted();
    const before = await lstat(directory).catch(error => {
      if (error.code === 'ENOENT') throw fail('A Film workspace directory is missing');
      throw error;
    });
    if (!before.isDirectory() || before.isSymbolicLink()) throw fail('A Film workspace directory is unsafe');
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    // Validate names and counts in sorted order first, so a refusal does not depend on I/O timing.
    const planned = entries.map(entry => {
      signal?.throwIfAborted();
      const name = entry.name;
      const path = relative ? `${relative}/${name}` : name;
      if (!isPortableFilmWorkspacePath(path)) throw fail('A Film workspace path cannot be represented');
      // Case-folding and Unicode normalization prevent distinct source names
      // from clobbering each other on common destination filesystems.
      const key = path.normalize('NFC').toLowerCase();
      if (names.has(key)) throw fail('Film workspace paths collide on a destination filesystem');
      names.add(key);
      if (++count > maxEntries) throw fail('Film workspace has too many entries', 413);
      if (!entry.isDirectory() && !entry.isFile()) throw fail('Film workspace contains a symbolic link or unsupported filesystem entry');
      return { entry, path, absolute: join(directory, name) };
    });
    // Independent file snapshots run with bounded concurrency; results keep sorted order.
    const staged = await mapWithConcurrency(planned.filter(item => item.entry.isFile()), SNAPSHOT_CONCURRENCY, async ({ absolute, path }) => {
      signal?.throwIfAborted();
      const beforeFile = await lstat(absolute);
      if (!beforeFile.isFile()) throw fail('Film workspace changed during export');
      const copy = await snapshot(absolute);
      const afterFile = await lstat(absolute);
      if (!afterFile.isFile() || !sameEntry(beforeFile, afterFile)) throw fail('Film workspace changed during export');
      return { absolute, info: afterFile, file: { path, stagedPath: copy.path, size: copy.size, sha256: copy.sha256 } };
    });
    let nextFile = 0;
    for (const { entry, path, absolute } of planned) {
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH) throw fail('Film workspace nesting exceeds the bundle limit', 413);
        directories.push(path);
        await visit(absolute, path, depth + 1);
      } else {
        const { file, absolute: filePath, info } = staged[nextFile++];
        observed.push({ absolute: filePath, info });
        files.push(file);
      }
    }
    const after = await lstat(directory);
    if (!sameDirectory(before, after)) throw fail('Film workspace changed during export');
  }
  await visit(root, '', 0);
  for (const { absolute, info } of observed) {
    signal?.throwIfAborted();
    const current = await lstat(absolute).catch(error => { if (error.code === 'ENOENT') throw fail('Film workspace changed during export'); throw error; });
    if (!current.isFile() || !sameEntry(info, current)) throw fail('Film workspace changed during export');
  }
  return { files, directories };
}

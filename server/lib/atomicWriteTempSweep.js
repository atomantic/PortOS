/** Remove stale atomicWrite temporary files while protecting active writes and code trees. */
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const ATOMIC_WRITE_TEMP = /\.(\d+)\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
const EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.conda',
  '.python',
  '.pyenv',
  '.tox',
  '.venv',
  'env',
  'node_modules',
  'python-env',
  'pyenv',
  'repos',
  'venv',
  'virtualenv',
  'worktrees',
]);

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

/** Remove abandoned atomicWrite temps without following links or entering code trees. */
export async function sweepAtomicWriteTemps(dataRoot, {
  now = Date.now(),
  pid = process.pid,
  minAgeMs = MIN_AGE_MS,
  recursive = true,
  namePattern = null,
  readDirectory = readdir,
} = {}) {
  let removed = 0;
  const visit = async directory => {
    let entries;
    try {
      entries = await readDirectory(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!recursive || EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
        // A clone may live outside data/repos; its .git file or directory marks
        // the checkout root without opening any of the repository contents.
        const gitMarker = await lstat(join(path, '.git')).then(() => true, () => false);
        if (gitMarker) continue;
        await visit(path);
        await nextTurn();
        continue;
      }
      if (!entry.isFile() || !ATOMIC_WRITE_TEMP.test(entry.name) || (namePattern && !namePattern.test(entry.name))) continue;

      const match = entry.name.match(ATOMIC_WRITE_TEMP);
      if (!match || Number(match[1]) === pid) continue;
      try {
        const info = await lstat(path);
        if (!info.isFile() || now - info.mtimeMs < minAgeMs) continue;
        await rm(path);
        removed += 1;
      } catch {
        // A file can disappear or become inaccessible between readdir and lstat/rm.
      }
    }
  };

  const rootInfo = await lstat(dataRoot).catch(() => null);
  if (!rootInfo?.isDirectory()) return 0;
  await visit(dataRoot);
  return removed;
}

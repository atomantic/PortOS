/** Deletes only files matching the retired loop output writer's naming convention. */

import { lstat, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { unlinkGuarded } from '../fileCore.js';

const LEGACY_LOOP_OUTPUT = /^([0-9a-f]{8})-[1-9]\d*\.txt$/;

function missing(error, fallback) {
  if (error.code === 'ENOENT') return fallback;
  throw error;
}

// Only the migration requests a sweep for every loop, including deleted loops.
export async function removeLegacyLoopOutput(dataDir, { loopId, pruneAll = false }) {
  const dir = join(dataDir, 'loops');
  const stat = await lstat(dir).catch(error => missing(error, null));
  if (!stat?.isDirectory()) return { removed: 0 };

  let removed = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => missing(error, []));
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = LEGACY_LOOP_OUTPUT.exec(entry.name);
    if (!match || (!pruneAll && match[1] !== loopId)) continue;
    const deleted = await unlinkGuarded(join(dir, entry.name)).then(() => true, error => missing(error, false));
    if (deleted) removed++;
  }

  if (pruneAll) {
    // A non-empty directory may contain files that the legacy writer did not own.
    await rmdir(dir).catch(error => {
      if (error.code !== 'ENOTEMPTY') missing(error);
    });
  }
  return { removed };
}

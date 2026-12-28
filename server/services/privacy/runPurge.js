/**
 * Targeted run-directory purge by `metadata.json` `source`.
 *
 * Uses the initialized AI Toolkit runner when present (so active runs are
 * stopped and the in-memory run record cache is evicted), and falls back to
 * scanning the runs directory directly when no toolkit is loaded (e.g. unit
 * tests or standalone scripts).
 */

import { getAIToolkitInstance } from '../../lib/aiToolkitState.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { purgeRunsDirectoryBySource } from '../../lib/aiToolkit/internal/runStore.js';
import { PATHS } from '../../lib/fileUtils.js';

export async function purgeStoredRunsBySource(sourceMatcher, options = {}) {
  const toolkitRunner = getAIToolkitInstance()?.services?.runner;
  if (typeof toolkitRunner?.deleteRunsBySource === 'function') {
    return toolkitRunner.deleteRunsBySource(sourceMatcher);
  }
  const runsPath = 'runsPath' in options ? options.runsPath : PATHS.runs;
  return purgeRunsDirectoryBySource(runsPath, sourceMatcher, {
    withAssetPublication: withBackupAssetPublication,
  });
}

/**
 * Purge the runs made from data whose delete has already committed. A failure is logged by error code only (a
 * message can quote a path or record text) and never fails the delete.
 */
export async function purgeRunsAfterDelete(sourceMatcher, label) {
  await purgeStoredRunsBySource(sourceMatcher)
    .catch((err) => console.error(`❌ Run purge failed after a ${label} delete: ${err.code || err.name}`));
}

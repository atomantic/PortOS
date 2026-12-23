import { execGitSafe } from '../../lib/execGit.js';
import { clearStaleGitLock } from '../../lib/gitStaleLock.js';
import { gitResultOutput, gitResultError } from './checkoutMutation.js';

const SUBMODULE_UPDATE_TIMEOUT_MS = 60000;

/**
 * Run a pinned-submodule command, retrying once when Git names an abandoned
 * lock. `git submodule update` is safe to retry after that specific rescue:
 * unlike a pull/rebase, it has no partially-applied history operation to stack
 * on top of.
 */
async function runPinnedSubmoduleCommand(args, dir) {
  let result = await execGitSafe(args, dir, { timeout: SUBMODULE_UPDATE_TIMEOUT_MS });
  if (result.exitCode === 0 || !clearStaleGitLock(result.stderr)) return result;
  result = await execGitSafe(args, dir, { timeout: SUBMODULE_UPDATE_TIMEOUT_MS });
  return result;
}

/**
 * Synchronize submodule URLs and check out the commits pinned by the parent.
 * The parent gitlink is the version contract; `--remote` is intentionally not
 * used because a managed-app update must not consume an unreviewed submodule
 * head. Only the parent update in `sync.js` calls it; `git.js` does not export it.
 */
export async function updatePinnedSubmodules(dir) {
  const sync = await runPinnedSubmoduleCommand(['submodule', 'sync', '--recursive'], dir);
  if (sync.exitCode !== 0) {
    return {
      success: false,
      output: gitResultOutput(sync),
      error: gitResultError(sync, 'could not synchronize submodule metadata')
    };
  }

  const update = await runPinnedSubmoduleCommand(['submodule', 'update', '--init', '--recursive'], dir);
  return {
    success: update.exitCode === 0,
    output: gitResultOutput(update),
    ...(update.exitCode === 0
      ? {}
      : { error: gitResultError(update, 'could not update pinned submodules') })
  };
}

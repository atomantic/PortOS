/** The recovery authorization names one exact checkout, not an arbitrary branch advance. */
import { ServerError } from '../../lib/errorHandler.js';
import { execGitSafe } from '../../lib/execGit.js';
import { isSafeGitRef } from '../../lib/gitArgs.js';
import { rebaseInProgress, withCheckoutMutation } from '../git/checkoutMutation.js';
import { getBranch } from '../git/status.js';

const checkoutChanged = () => new ServerError('The Eidoverse deployment branch moved or its checkout was changed.', {
  status: 409, code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
});

/** Advance a clean managed checkout to exactly the recovery's reviewed commit. */
export async function updatePinnedEidoverseCheckout(dir, { branch, commit }) {
  if (!isSafeGitRef(branch) || !/^[a-f0-9]{40}$/.test(commit)) throw checkoutChanged();
  return withCheckoutMutation(dir, async () => {
    const verify = async () => {
      const status = await execGitSafe(['status', '--porcelain', '--untracked-files=normal'], dir, { ignoreExitCode: true });
      if (status.exitCode !== 0 || status.terminated || status.stdout.trim()
        || await getBranch(dir) !== branch || await rebaseInProgress(dir)) throw checkoutChanged();
    };
    await verify();
    await execGitSafe(['fetch', '--no-tags', 'origin', `refs/heads/${branch}`], dir);
    await verify();
    const fetched = await execGitSafe(['rev-parse', 'FETCH_HEAD'], dir);
    if (fetched.stdout.trim() !== commit) throw checkoutChanged();
    const move = await execGitSafe(['merge', '--ff-only', commit], dir);
    const head = await execGitSafe(['rev-parse', 'HEAD'], dir);
    if (head.stdout.trim() !== commit) throw checkoutChanged();
    await verify();
    return { success: true, branch, output: move.stdout };
  });
}

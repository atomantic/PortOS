/**
 * Server-provisioned claim checkout for a pinned forge claim (#15517).
 *
 * A manual `/do:next` claim pinned to one GitHub/GitLab issue used to make the
 * agent run the whole checkout phase itself: fetch, bind, `git worktree add`,
 * link dependencies, set markers. That is mechanical work local models get
 * wrong, so PortOS does it at spawn and the prompt starts in the checkout.
 *
 * The checkout keeps the agent-cut shape exactly: a `claim-<app>-issue-<n>`
 * directory under the worktrees root on `claim/issue-<n>`. The run is
 * registered as a claim run that owns that branch (not as a CoS `agent-*`
 * worktree), so claim cleanup, continuation and branch-reconcile treat it the
 * same as a tree the agent cut. Binding needs the agent record, which only
 * exists after registration, so the dispatch binds once the run is registered;
 * until then git's branch uniqueness and the dispatching mark hold the tree.
 *
 * A person who claims an issue that an earlier run started and left has already
 * decided that the work should be finished. So a manual claim takes over the
 * leftover branch or checkout once nobody works on it, by the same test
 * branch-reconcile uses, instead of asking a person to delete it.
 */

import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { existsSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { execGit } from '../lib/execGit.js';
import { PATHS, ensureDir } from '../lib/fileUtils.js';
import { hasClaimFlowContract } from '../lib/claimFlowTaskTypes.js';
import { isClaimCheckoutPath } from '../lib/claimContinuation.js';
import { claimIssueNumber } from '../lib/issueClaimEvidence.js';
import { isTruthyMeta } from '../lib/metadataFlags.js';
import { isPathInsideDir } from '../lib/pathSafety.js';
import { appWorktreeSlug } from '../lib/worktreeOwnership.js';
import { queueWorktreeCreate } from './worktree/mutationQueue.js';
import { pathsEqual } from './worktree/paths.js';

/** The claim branch PortOS cuts for this task at spawn, or null when the agent cuts its own. */
export function serverClaimCheckoutBranch(task) {
  const meta = task?.metadata;
  if (!isTruthyMeta(meta?.claimServerCheckout) || !hasClaimFlowContract(task)) return null;
  const target = String(meta.claimTarget ?? '').trim();
  return /^\d+$/.test(target) ? `claim/issue-${target}` : null;
}

/** Where the claim prompt has always put this checkout, so both producers agree. */
function claimCheckoutPath(app, issueNumber, worktreesRoot = PATHS.worktrees) {
  return join(worktreesRoot, `claim-${appWorktreeSlug(app)}-issue-${issueNumber}`);
}

/**
 * Undo a failed add so the refusal's "nothing was claimed" holds. A killed or
 * failed `-b` add can leave the new branch, a partial directory and a
 * registration; the next attempt then refused on "already exists" and
 * branch-reconcile kept the empty branch, so the issue could not be claimed
 * here again. The directory was proven absent before the add, so whatever is
 * there now is this add's debris. A branch that predates the add holds an earlier
 * run's work and stays. Best-effort: each step swallows its error.
 */
async function rollBackClaimCheckout(sourceWorkspace, worktreePath, branch, addError, { createdBranch }) {
  const [{ listWorktrees, WORKTREE_ADD_TIMEOUT_MS }, { cleanupOrphanBranch }] = await Promise.all([
    import('./worktreeManager.js'), import('./worktree/create.js'),
  ]);
  // Forced twice: a killed add leaves its registration locked as "initializing".
  await execGit(['worktree', 'remove', '--force', '--force', worktreePath], sourceWorkspace,
    { ignoreExitCode: true, timeout: WORKTREE_ADD_TIMEOUT_MS }).catch(() => null);
  const registered = await listWorktrees(sourceWorkspace).then(
    entries => entries.some(wt => pathsEqual(wt.path, worktreePath)), () => null);
  // Git cannot remove a directory it no longer registers.
  if (registered === false && existsSync(worktreePath)) {
    await rm(worktreePath, { recursive: true, force: true })
      .catch(error => console.log(`⚠️ Removing partial claim checkout ${worktreePath} failed: ${error.message}`));
  }
  if (createdBranch) await cleanupOrphanBranch(sourceWorkspace, branch, addError);
}

// One line of git's error for the task reason, with any URL credentials removed.
const firstLine = (text) => String(text || '').trim().split('\n')[0]
  .replace(/\/\/[^/@\s]+@/g, '//').slice(0, 200) || 'no output';

const branchOf = wt => String(wt?.branch || '').replace(/^refs\/heads\//, '');

const HOLD_TEXT = {
  'claim-owner-active': 'another PortOS run is working on it',
  'claim-owner-ambiguous': 'a running PortOS claim may be working on it',
  'branch-active-agent': 'another PortOS run is working on it',
  'worktree-active-agent': 'another PortOS run is working on it',
  'worktree-locked': 'its checkout is locked',
  'checkout-process-active': 'a program is still open in its checkout',
  'checkout-recently-touched': 'its checkout changed within the last hour',
  'branch-recently-committed': 'it received a commit within the last hour',
};

const isAncestor = async (repo, older, newer) => (await execGit(['merge-base', '--is-ancestor', older, newer], repo,
  { ignoreExitCode: true })).exitCode === 0;

/** Whether the taken-over checkout still holds the claim branch, asked once the run owns it. */
export async function claimCheckoutIntact({ worktreePath, branchName }) {
  const current = await execGit(['branch', '--show-current'], worktreePath, { ignoreExitCode: true }).catch(() => null);
  return current?.exitCode === 0 && current.stdout.trim() === branchName;
}

/**
 * Why a leftover claim ref cannot be taken over yet, or null when nobody works
 * on it. Asks branch-reconcile's own ownership check. Its completion-policy hold
 * is left out: that one protects finished work from an unattended run, and here
 * a person asked for this issue by number.
 *
 * Commits on origin that the local branch lacks came from somewhere else, so
 * their age counts too: another machine may still be pushing them.
 */
async function readTakeoverHold({ sourceWorkspace, ref, deps }) {
  const [{ checkReconcileOwnership }, { readBranchHandoverHold }] = await Promise.all([
    import('./cos/cosClaimOwnership.js'), import('./branchReconcile/checkoutActivity.js'),
  ]);
  const remoteTip = `refs/remotes/origin/${ref.name}`;
  const readActivityHold = async input => {
    const local = ref.local ? await readBranchHandoverHold(input) : null;
    if (local || !ref.remote) return local;
    const contained = ref.local && await isAncestor(sourceWorkspace, remoteTip, `refs/heads/${ref.name}`);
    return contained ? null : readBranchHandoverHold({ ...input, checkoutPath: null, tipRef: remoteTip });
  };
  const verdict = await checkReconcileOwnership({ appId: null, branch: ref.name }, {
    getAppById: async () => ({ repoPath: sourceWorkspace }),
    readCompletionHold: async () => null,
    readActivityHold,
    ...deps,
  });
  return verdict.admitted ? null : { reason: HOLD_TEXT[verdict.reason] || verdict.reason, retryAt: verdict.retryAt };
}

/**
 * Decide how this claim continues the work `refs` hold. The claim branch itself
 * is resumed where it is; work under a sibling name (`next/issue-<n>`,
 * `cos/<task>/issue-<n>/<agent>`) is continued on a new claim branch cut from its
 * newest tip, and the sibling and its checkout stay as they are. Uncommitted files
 * are offered only from PortOS's own worktrees: elsewhere they may be personal.
 *
 * @returns {Promise<{ refused: string, transient?: boolean, retryAt?: string }|{ reuse: string, takeover: object }|{ addArgs: string[], createdBranch: boolean, takeover: object }>}
 */
async function planTakeover({ sourceWorkspace, branch, worktreePath, worktreesRoot, refs, deps }) {
  const [{ fetchOrigin }, { listWorktrees }] = await Promise.all([import('./git/fetch.js'), import('./worktreeManager.js')]);
  for (const ref of refs.filter(entry => entry.remote)) {
    const error = await fetchOrigin(sourceWorkspace, { branch: ref.name }).then(() => null, err => err);
    if (error) return { refused: `fetching origin/${ref.name} failed (${firstLine(error.message)})`, transient: true };
  }
  for (const ref of refs) {
    const hold = await readTakeoverHold({ sourceWorkspace, ref, deps });
    if (hold) return { refused: `${ref.name} already exists and ${hold.reason}`, transient: true, inUse: true, retryAt: hold.retryAt };
  }
  const worktrees = await listWorktrees(sourceWorkspace).catch(() => null);
  if (!worktrees) return { refused: 'the worktree list could not be read', transient: true };
  const rank = ref => (ref.name === branch ? 0 : 2) + (ref.local ? 0 : 1);
  const [source, ...others] = [...refs].sort((a, b) => rank(a) - rank(b));
  const checkoutOf = name => {
    const path = worktrees.find(wt => branchOf(wt) === name)?.path;
    return path && existsSync(path) ? path : null;
  };
  const held = source.local ? checkoutOf(source.name) : null;
  const takeover = { from: source.name, otherRefs: others.map(ref => ref.name) };
  if (source.name === branch && held) {
    if (!isClaimCheckoutPath(held, worktreesRoot)) return { refused: `${branch} is checked out in ${held}, which PortOS does not manage` };
    return { reuse: held, takeover };
  }
  if (source.name === branch && source.local) {
    // A registration whose directory is gone still blocks a second checkout.
    await execGit(['worktree', 'prune'], sourceWorkspace, { ignoreExitCode: true }).catch(() => null);
    return { addArgs: ['worktree', 'add', worktreePath, branch], createdBranch: false, takeover };
  }
  const [localTip, remoteTip] = [`refs/heads/${source.name}`, `refs/remotes/origin/${source.name}`];
  const useRemote = !source.local || (source.remote && await isAncestor(sourceWorkspace, localTip, remoteTip));
  return {
    addArgs: ['worktree', 'add', '--no-track', '-b', branch, worktreePath, useRemote ? remoteTip : localTip], createdBranch: true,
    takeover: { ...takeover, earlierCheckout: held && isPathInsideDir(worktreesRoot, held) ? held : null },
  };
}

/**
 * Fetch the default branch and cut `branch` from it into the claim directory.
 * An existing claim ref blocks provisioning unless `takeOver` continues it
 * (see `planTakeover`); an unrelated checkout at the claim path always does.
 * Unregistered removal residue (no `.git`, or a stale one) is cleared first.
 * `transient` marks a refusal where git or the forge could not be read: nothing
 * collided, so the caller may retry after a cooldown. `inUse` marks a leftover
 * somebody still works on, with the time to ask again in `retryAt` when known.
 * `claimCheckout.takeover` is set when it holds an earlier run's work, and
 * `takeover.reused` when its directory predates this launch.
 *
 * @returns {Promise<{ claimCheckout: { repoPath: string, worktreePath: string, branchName: string, baseBranch: string, takeover?: object } }|{ refused: string, transient?: boolean, inUse?: boolean, retryAt?: string }>}
 */
export async function provisionClaimCheckout({ app, sourceWorkspace, branch, takeOver = false, worktreesRoot = PATHS.worktrees, takeoverDeps = {}, contributionBase = null }) {
  const [{ getDefaultBranch }, { addWorktreeWithRetry, linkWorktreeDependencies }, { removeUnregisteredWorktreeResidue }] = await Promise.all([
    import('./git/status.js'), import('./worktreeManager.js'), import('./worktree/remove.js'),
  ]);
  const issueNumber = branch.replace(/^claim\/issue-/, '');
  let worktreePath = claimCheckoutPath(app, issueNumber, worktreesRoot);
  const baseBranch = contributionBase?.baseBranch || await getDefaultBranch(sourceWorkspace, { strict: true }).catch(() => null);
  if (!baseBranch) return { refused: 'the default branch could not be resolved' };
  // The shared fetch helper retries lock collisions and accepts a concurrent
  // fetch that already wrote this ref: claims for one repository often start
  // in the same second, and a bare fetch lost that race.
  const { fetchOrigin } = await import('./git/fetch.js');
  const fetchError = contributionBase ? null : await fetchOrigin(sourceWorkspace, { branch: baseBranch }).then(() => null, error => error);
  if (fetchError) return { refused: `fetching origin/${baseBranch} failed (${firstLine(fetchError.message)})`, transient: true };

  const targetNum = Number(issueNumber);
  // Check every documented claim ref pattern (claim/issue-<n>, next/issue-<n>,
  // cos/<task>/issue-<n>/<agent>) locally and on origin so the agent does not
  // have to repeat `git branch -a` / `git ls-remote` in Phase 1.
  const localRefs = await execGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], sourceWorkspace, { ignoreExitCode: true }).catch(() => null);
  if (localRefs?.exitCode !== 0) return { refused: `the local ${branch} ref could not be read`, transient: true };
  const isClaimRef = ref => ref === branch || claimIssueNumber(ref) === targetNum;
  const localClaims = String(localRefs.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).filter(isClaimRef);
  if (localClaims.length && !takeOver) return { refused: `${localClaims[0]} already exists locally` };

  const remoteRefs = await execGit(['ls-remote', '--heads', 'origin'], sourceWorkspace,
    { ignoreExitCode: true, env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' } }).catch(() => null);
  if (remoteRefs?.exitCode !== 0) return { refused: `origin's ${branch} ref could not be read`, transient: true };
  const remoteClaims = String(remoteRefs.stdout || '').split('\n')
    .map(line => line.split('\t')[1]?.trim().replace(/^refs\/heads\//, '') || '')
    .filter(Boolean).filter(isClaimRef);
  if (remoteClaims.length && !takeOver) return { refused: `${remoteClaims[0]} already exists on origin` };

  const refs = [...new Set([...localClaims, ...remoteClaims])]
    .map(name => ({ name, local: localClaims.includes(name), remote: remoteClaims.includes(name) }));
  const plan = refs.length
    ? await planTakeover({ sourceWorkspace, branch, worktreePath, worktreesRoot, refs, deps: takeoverDeps })
    : { addArgs: ['worktree', 'add', '--no-track', '-b', branch, worktreePath, contributionBase?.baseSha || `origin/${baseBranch}`], createdBranch: true };
  if (plan.refused) return plan;
  if (plan.reuse) worktreePath = plan.reuse;

  const refused = plan.reuse ? null : await queueWorktreeCreate(sourceWorkspace, async () => {
    const absent = await lstat(worktreePath).then(() => false, error => error.code === 'ENOENT');
    if (!absent && !await removeUnregisteredWorktreeResidue(sourceWorkspace, worktreePath, { worktreesRoot })) {
      return `${worktreePath} already exists or could not be cleared`;
    }
    await ensureDir(worktreesRoot);
    // The shared add carries the long worktree timeout and lock retry: a large
    // repository's checkout outlasts execGit's 30s default under load.
    const addError = await addWorktreeWithRetry(plan.addArgs, sourceWorkspace).then(() => null, error => error);
    if (!addError) return null;
    await rollBackClaimCheckout(sourceWorkspace, worktreePath, branch, addError, plan);
    return `git worktree add failed: ${String(addError.message || '').trim().split('\n')[0]}`;
  });
  if (refused) return { refused };

  const dependencies = await linkWorktreeDependencies(sourceWorkspace, worktreePath, {
    verifyRootLockfile: Boolean(app?.id) && app.id !== PORTOS_APP_ID && !pathsEqual(sourceWorkspace, PATHS.root),
  }).catch(error => {
    console.error(`❌ Provisioning dependencies into ${worktreePath} failed: ${error.message}`);
    return null;
  });
  return { claimCheckout: {
    repoPath: sourceWorkspace, worktreePath, branchName: branch, baseBranch, dependencies,
    ...(plan.takeover ? { takeover: { ...plan.takeover, reused: Boolean(plan.reuse) } } : {}),
  } };
}

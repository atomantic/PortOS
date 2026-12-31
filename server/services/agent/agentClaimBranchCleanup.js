/** Reconcile captured and uncaptured claim checkouts after agent completion. */

import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { emitLog } from '../cos/cosEvents.js';
import { getDefaultBranch } from '../git/status.js';
import { deleteRemoteBranchAtHead, readOriginBranchHead, REMOTE_STATE_UNAVAILABLE } from '../git/remoteBranch.js';
import { isAncestorOfOriginDefault } from '../git/branchEvidence.js';
import { decideCheckoutRemoval, decideWith } from '../branchRetirementDecision.js';
import { claimCheckoutOwnerReason } from '../../lib/claimContinuation.js';
import { canonicalizePath } from '../../lib/pathContainment.js';
import { execGit } from '../../lib/execGit.js';
import { doneSentinelCandidateNames } from '../../lib/agent/agentSentinel.js';
import { findValidCheckoutCaptures, readCompletedCheckoutIdentity } from '../completedCheckoutEvidence.js';
import { withClaimOwnershipLock, readClaimOwnershipAgents as readClaimOwnershipStateAgents } from '../cos/cosClaimOwnershipState.js';

function reconcileClaimRemoteBranch({ sourceWorkspace, branch, head, merged, ownerHold, remoteOpts }) {
  return merged
    ? deleteRemoteBranchAtHead(sourceWorkspace, branch, head, { hold: ownerHold, timeout: remoteOpts.timeout })
    : retainedClaimRemoteBranch(sourceWorkspace, branch, remoteOpts);
}

async function cleanupUncapturedClaimBranch({ sourceWorkspace, branch, remoteOpts, getSnapshot, listWorktrees, readLocalBranchPresence, held }) {
  // An observed holder or ref is enough to retain work without further
  // probes. Only a fresh targeted read can establish clean absence, including
  // malformed loose refs that Git omits from enumeration.
  const snapshot = await getSnapshot();
  const couldBeAbsent = snapshot && !snapshot.tips.has(branch)
    && !snapshot.worktrees.some(tree => tree.branch === `refs/heads/${branch}`);
  const [trees, refPresent] = couldBeAbsent ? await Promise.all([
    listWorktrees(sourceWorkspace).catch(() => null), readLocalBranchPresence(sourceWorkspace, branch),
  ]) : [null, null];
  if (!trees || refPresent !== false || trees.some(tree => tree.branch === `refs/heads/${branch}`)) {
    return held(branch, 'checkout identity unavailable');
  }
  const remote = await retainedClaimRemoteBranch(sourceWorkspace, branch, remoteOpts);
  return remote ? held(branch, remote) : null;
}

async function verifyClaimWorktreeRemoval({ agentId, sourceWorkspace, branch, capture, merged, owner, holder, trees }) {
  const changed = 'checkout-changed';
  const unmerged = 'unmerged work retained';
  return (await decideWith(facts => decideCheckoutRemoval({
    tree: { path: capture.path, branch: `refs/heads/${branch}`, head: capture.head }, holder, facts,
    expect: {
      head: true, ownerHold: true, receipt: true,
      // A forge-merged head leaves dirt to Git, which refuses a dirty checkout
      // without force even when its exact HEAD was merged.
      dirtPolicy: merged ? 'allow' : 'hold',
      reasons: { holderChanged: changed, receipt: changed, statusUnavailable: 'checkout state unavailable', dirty: unmerged, unmerged },
    },
  }), {
    ownerHold: async () => (await owner()) || false,
    receipt: async () => Boolean(await readCompletedCheckoutIdentity({
      repoPath: sourceWorkspace, branch, path: capture.path, head: capture.head, worktrees: trees,
    }).catch(() => null)),
    dirty: async () => {
      // Only the consumed, untracked sentinel belongs to completion cleanup.
      const sentinelNames = doneSentinelCandidateNames(agentId);
      const sentinels = await execGit(['ls-files', '--others', '--exclude-standard', '-z', '--', ...sentinelNames], capture.path)
        .catch(() => null);
      if (!sentinels) return null;
      const untracked = new Set(sentinels.stdout.split('\0'));
      await Promise.all(sentinelNames.filter(name => untracked.has(name))
        .map(name => rm(join(capture.path, name), { force: true }).catch(() => null)));
      if (merged) return false;
      const status = await execGit(['status', '--porcelain', '--untracked-files=all'], capture.path, { ignoreExitCode: true }).catch(() => null);
      return status?.exitCode === 0 ? Boolean(status.stdout.trim()) : null;
    },
    mergeEvidence: async () => merged || isAncestorOfOriginDefault(sourceWorkspace, capture.head,
      await getDefaultBranch(sourceWorkspace, { strict: true, allowRemote: false }).catch(() => null)),
  })).hold?.reason ?? null;
}

async function cleanupCapturedClaimBranch({ agentId, sourceWorkspace, branch, capture, merged, remoteOpts, deps, held }) {
  const { listWorktrees, readCheckoutPathPresence, readLocalBranchPresence, forceRemoveWorktreeDir, deleteCompletedLocalBranch } = deps;
  const owner = () => readClaimOwnershipStateAgents().then(agents => claimCheckoutOwnerReason({
    branchName: branch, holderPath: capture.path, sourceWorkspace, agents, ignoreIds: [agentId],
  }));
  const ownerHold = () => withClaimOwnershipLock(owner).catch(() => 'claim-ownership-unreadable');
  const initialHold = await ownerHold();
  if (initialHold) return held(branch, initialHold);

  // Each local mutation is one ownership section: a bind lands before its owner
  // read or after it settles. Remote calls stay outside, behind `ownerHold`.
  const deleteLocal = async () => {
    let reason;
    const deleted = await withClaimOwnershipLock(() => deleteCompletedLocalBranch(sourceWorkspace, branch, capture.head, {
      beforeMutation: async () => {
        reason = await owner().catch(() => 'claim-ownership-unreadable');
        if (reason) throw new Error(reason);
      },
    })).catch(() => false);
    return deleted ? null : reason || 'local branch deletion unverified';
  };

  try {
    const [trees, pathPresent, refPresent] = await Promise.all([
      listWorktrees(sourceWorkspace).catch(() => null), readCheckoutPathPresence(capture.path), readLocalBranchPresence(sourceWorkspace, branch),
    ]);
    if (!trees || pathPresent === null || refPresent === null) return held(branch, 'checkout state unavailable');
    const holder = trees.find(tree => canonicalizePath(tree.path) === canonicalizePath(capture.path));
    if (!holder) {
      if (pathPresent || trees.some(tree => tree.branch === `refs/heads/${branch}`)) return held(branch, 'checkout changed');
      if (refPresent) {
        const local = merged ? await deleteLocal() : 'unmerged work retained';
        if (local) return held(branch, local);
      }
      const remote = await reconcileClaimRemoteBranch({ sourceWorkspace, branch, head: capture.head, merged, ownerHold, remoteOpts });
      return remote ? held(branch, remote) : null;
    }

    const removal = await withClaimOwnershipLock(async () => {
      const reason = await owner();
      if (reason) return { removed: false, reason };
      return forceRemoveWorktreeDir(sourceWorkspace, capture.path, {
        verifyRemoval: (currentHolder, currentTrees) => verifyClaimWorktreeRemoval({
          agentId, sourceWorkspace, branch, capture, merged, owner, holder: currentHolder, trees: currentTrees,
        }),
        force: false,
      });
    }).catch(() => ({ removed: false, reason: 'claim-ownership-unreadable' }));
    if (!removal.removed) return held(branch, removal.reason || 'worktree removal unverified');
    const local = await deleteLocal();
    if (local) return held(branch, local);
    const remote = await reconcileClaimRemoteBranch({ sourceWorkspace, branch, head: capture.head, merged, ownerHold, remoteOpts });
    if (remote) return held(branch, remote);
    emitLog('info', `🌳 Cleaned up claim branch ${branch} for ${agentId} (${merged ? 'PR merged' : 'empty clean branch'})`, { agentId, branchName: branch });
    return null;
  } catch {
    return held(branch, 'cleanup failed or is unverified');
  }
}

export async function cleanupClaimBranchWorktrees(agentId, { sourceWorkspace, claimBranches, agentState, remoteTimeoutMs }) {
  if (!sourceWorkspace || !Array.isArray(claimBranches) || !claimBranches.length) return [];
  const remoteOpts = remoteTimeoutMs ? { timeout: remoteTimeoutMs } : {};
  const [
    { probePrForBranch, isExactMergedPrHead },
    { readCheckoutPathPresence, readLocalBranchPresence },
    { listWorktrees, forceRemoveWorktreeDir, deleteCompletedLocalBranch },
  ] = await Promise.all([
    import('../prProbe.js'), import('../repoCleanupObservation.js'), import('../worktreeManager.js'),
  ]);
  const deps = { listWorktrees, readCheckoutPathPresence, readLocalBranchPresence, forceRemoveWorktreeDir, deleteCompletedLocalBranch };
  const warnings = [];
  const held = (branch, reason) => `Claim cleanup ${branch} incomplete — ${reason}`;
  const repository = await realpath(sourceWorkspace).catch(() => null);
  if (!repository) return claimBranches.map(branch => held(branch, 'repository unavailable'));
  let uncapturedInventory;
  const getSnapshot = () => {
    uncapturedInventory ??= import('../repoBranchSnapshot.js')
      .then(({ readRepoBranchSnapshot }) => readRepoBranchSnapshot(sourceWorkspace))
      .catch(() => null);
    return uncapturedInventory;
  };
  for (const branch of claimBranches) {
    const captures = findValidCheckoutCaptures(agentState, { branch, repoPath: repository });
    const capture = captures.length === 1 ? captures[0] : null;
    if (!capture) {
      const warning = await cleanupUncapturedClaimBranch({ sourceWorkspace, branch, remoteOpts, getSnapshot, listWorktrees, readLocalBranchPresence, held });
      if (warning) warnings.push(warning);
      continue;
    }
    const probe = await probePrForBranch(sourceWorkspace, branch).catch(() => null);
    const merged = isExactMergedPrHead(probe, capture.head);
    // A finished PR at another head is an earlier delivery on a reused claim
    // branch (a re-claim provisioned from the default branch), not this
    // checkout's work: the stand-down path below removes it only when clean
    // and contained in the default branch. An open PR still holds.
    if (!merged && !(probe?.readable === true && probe.prState !== 'OPEN')) {
      warnings.push(held(branch, !probe?.readable ? 'its pull request could not be read' : probe.prState === 'OPEN'
        ? `pull request ${probe.prUrl} is still open` : 'merged head not verified'));
      continue;
    }
    const warning = await cleanupCapturedClaimBranch({ agentId, sourceWorkspace, branch, capture, merged, remoteOpts, deps, held });
    if (warning) warnings.push(warning);
  }
  return warnings;
}

// A stand-down or missing capture never authorizes remote deletion, but a
// surviving (or unreadable) remote must remain visible as unfinished cleanup.
async function retainedClaimRemoteBranch(repo, branch, opts = {}) {
  const remote = await readOriginBranchHead(repo, branch, opts);
  if (remote.state === 'absent') return null;
  return remote.state === 'present' ? 'remote branch retained' : REMOTE_STATE_UNAVAILABLE;
}

/** A verified OPEN upstream PR permits retiring only its exact clean claim
 * checkout, never merging, deleting its branch, or releasing remote markers. */
export async function cleanupPublishedContributionClaim({ agentId, sourceWorkspace, workspacePath, branch, head },
  { git = execGit, readOwners = readClaimOwnershipStateAgents, lock = withClaimOwnershipLock,
    readTrees = async cwd => (await import('../worktreeManager.js')).listWorktrees(cwd) } = {}) {
  if (!sourceWorkspace || !workspacePath || canonicalizePath(workspacePath) === canonicalizePath(sourceWorkspace)
    || !branch || !/^[a-f0-9]{40}$/i.test(head || '')) return false;
  return lock(async () => {
    const [agents, trees] = await Promise.all([readOwners(), readTrees(sourceWorkspace)]);
    if (!Array.isArray(trees)) return false;
    if (claimCheckoutOwnerReason({ branchName: branch, holderPath: workspacePath, sourceWorkspace, agents, ignoreIds: [agentId] })) return false;
    const holder = trees.find(tree => canonicalizePath(tree.path) === canonicalizePath(workspacePath));
    if (!holder || holder.locked || holder.prunable || holder.branch !== 'refs/heads/' + branch || holder.head !== head) return false;
    const checked = await Promise.all([git(['rev-parse', '--verify', 'HEAD^{commit}'], workspacePath),
      git(['status', '--porcelain=v1', '--untracked-files=all'], workspacePath)]);
    if (checked[0].stdout.trim() !== head || checked[1].stdout.trim()) return false;
    await git(['worktree', 'remove', workspacePath], sourceWorkspace);
    return true;
  }).catch(() => false);
}

/** Contribution reconciliation is local retirement only, never a delivery coordinator. */
import { join } from 'node:path';
import { execGit } from '../../lib/execGit.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { safeJSONParse, PATHS } from '../../lib/fileUtils.js';
import { runningCheckoutRefusal } from '../../lib/git/runningCheckoutGuard.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { probeProcessCwdInside } from '../../lib/processCwdProbe.js';
import { isPathAtOrInsideDir, canonicalizePath } from '../../lib/pathContainment.js';
import { PROTECTED_BRANCHES } from '../../lib/gitArgs.js';
import { readRepoBranchSnapshot, repoObservationEnv } from '../repoBranchSnapshot.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { resolveAppContributionTarget } from '../managedAppRepositories.js';
import { readContributionRuntimeBranches, isContributionFeatureBranch } from '../upstreamContributionFollowUp.js';
import { execGh } from '../github/ghCli.js';
import { getAppById } from '../apps.js';
import { readPendingMergeBranches } from '../reconcileOwnership.js';
import { ANCESTRY_RETIREMENT_IDLE_MS } from '../branchRetirementDecision.js';
import { checkoutIdleMs } from './checkoutIdle.js';
import { readClaimOwnershipAgents } from '../cos/cosClaimOwnership.js';
import { gatherDetachedWorktrees, gatherRecoveryWorktrees, reapDetachedWorktrees, cleanupMerged, externalDetachedHasWork, worktreeAgeMs } from './retireCheckouts.js';

const SHA = /^[a-f0-9]{40}$/i;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const empty = () => ({ cleaned: [], inFlight: [], merged: [], wip: [], skipped: [], detachedWorktrees: [], superseded: [],
  claimMarkersHeld: [], orphanRemotes: { reaped: [], reported: [] } });

/** The forge's exact head + numeric repository identities + merged state is
 * authoritative even for a squash whose original commit is not an ancestor.
 * Never equate a closed/rejected PR, an old merged revision, or another fork
 * with delivered work. An open PR on the branch anywhere in the upstream
 * repository wins over history. A truncated/unreadable response is unknown. */
export function contributionDisposition(rows, target, branch, tip) {
  if (!Array.isArray(rows) || rows.length >= 100 || !SHA.test(tip || '')) return { reason: 'upstream-pr-state-unavailable' };
  const { origin, upstream } = target;
  if (rows.some(pr => !pr || !['open', 'closed'].includes(pr.state) || !pr.head || !pr.base || !Number.isSafeInteger(pr.number))) return { reason: 'upstream-pr-state-unavailable' };
  const matches = rows.filter(pr => pr?.head?.repo?.id === origin.repositoryId
    && same(pr.head.repo.full_name, origin.fullName)
    && pr.head.ref === branch && pr.base?.repo?.id === upstream.repositoryId
    && same(pr.base.repo.full_name, upstream.fullName)
    && Number.isSafeInteger(pr.number) && pr.number > 0);
  const url = pr => `https://${upstream.webHost}/${upstream.fullName}/pull/${pr.number}`;
  const open = matches.find(pr => pr.state === 'open');
  if (open) return { reason: 'upstream-pr-awaiting-maintainer', prUrl: url(open), nextAction: 'Use Upstream Contributions to review or follow up with the maintainer.' };
  const merged = matches.find(pr => pr.state === 'closed' && pr.base.ref === upstream.branch
    && same(pr.head.sha, tip) && typeof pr.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at))
    && SHA.test(pr.merge_commit_sha || ''));
  if (merged) return { merged: true, prUrl: url(merged), mergedAt: merged.merged_at };
  return { reason: 'upstream-contribution-unverified', nextAction: 'Preserved locally: no exact merged upstream pull request proves this branch tip shipped.' };
}

export async function reconcileUpstream(app, { cleanup = true, activeAgentIds = new Set(), claimOwners, pendingMergeBranches, manualReconcile = false } = {}) {
  const repoPath = app.repoPath;
  const refusal = runningCheckoutRefusal(repoPath);
  if (refusal) throw new Error(`Branch reconciliation ${refusal}`);
  if (claimOwners === undefined) claimOwners = { agents: await readClaimOwnershipAgents(), readAgents: readClaimOwnershipAgents };
  const target = await resolveAppContributionTarget(app);
  const runtime = await readContributionRuntimeBranches(repoPath);
  if (!target || !runtime) throw new Error('Cannot verify fork and runtime branch identities for local retirement.');
  const { origin, upstream } = target;
  if (pendingMergeBranches === undefined) pendingMergeBranches = await readPendingMergeBranches(app).catch(() => null);
  const forge = await resolveForgeExecOptions(repoPath, { forgeAccount: app.forgeAccount });
  const query = async endpoint => safeJSONParse(await execGh(['api', '--hostname', upstream.apiHost, endpoint], 10000,
    { cwd: forge.cwd, env: withoutServerSecretsEnv(forge.env) }).catch(() => null), null);
  const scopeHold = async branch => {
    const current = await getAppById(app.id).catch(() => null);
    if (current?.repoPath !== repoPath || current.contributionMode !== 'upstream' || current.forgeAccount !== app.forgeAccount) return 'upstream-contribution-target-changed';
    const localOrigin = await getOriginInfo(repoPath).catch(() => null);
    if (!same(localOrigin?.fullName, origin.fullName) || !same(localOrigin?.host, origin.host)) return 'upstream-contribution-target-changed';
    const currentTarget = await resolveAppContributionTarget(current).catch(() => null);
    if (!currentTarget || !['origin', 'upstream'].every(key => currentTarget[key]?.repositoryId === target[key].repositoryId
      && same(currentTarget[key].fullName, target[key].fullName) && currentTarget[key].branch === target[key].branch
      && same(currentTarget[key].host ?? currentTarget[key].apiHost, target[key].host ?? target[key].apiHost))) return 'upstream-contribution-target-changed';
    const queued = await readPendingMergeBranches(current).catch(() => null);
    if (queued === null || (branch ? queued?.has(branch) : queued?.size > 0)) return 'pending-merge-owner';
    return null;
  };
  const snapshot = await readRepoBranchSnapshot(repoPath);
  const result = { ...empty(), defaultBranch: upstream.branch, upstreamCleanupOnly: true };
  for (const b of snapshot.branches) {
    if ([...PROTECTED_BRANCHES, ...runtime, origin.branch, upstream.branch].includes(b.name)) continue;
    const holder = snapshot.worktrees.find(tree => tree.branch === `refs/heads/${b.name}`);
    const row = { branch: b.name, tip: b.tip, ...(holder && { worktreePath: holder.path, path: holder.path, worktreeLocked: Boolean(holder.locked), worktreeAgeMs: await worktreeAgeMs(holder.path) }) };
    if (!isContributionFeatureBranch(b.name, origin, upstream, runtime)) {
      result.skipped.push({ ...row, reason: 'upstream-contribution-unverified' });
      continue;
    }
    const params = new URLSearchParams({ state: 'all', head: `${origin.owner}:${b.name}`, per_page: '100' });
    const readDisposition = async () => contributionDisposition(await query(`repos/${upstream.fullName}/pulls?${params}`), target, b.name, b.tip);
    const disposition = await readDisposition();
    if (!disposition.merged) {
      result.skipped.push({ ...row, ...disposition });
      continue;
    }
    if (!cleanup || pendingMergeBranches === null || pendingMergeBranches?.has(b.name)) {
      result.skipped.push({ ...row, prUrl: disposition.prUrl, reason: !cleanup ? 'cleanup-disabled' : 'pending-merge-owner' });
      continue;
    }
    // Merge proof is already pinned to the exact immutable head; this local
    // guard is repeated under the retirement ownership lock before removal.
    const upstreamRetirementGuard = async (tip, path) => {
      if (tip !== b.tip) return 'branch-head-changed';
      const scope = await scopeHold(b.name);
      if (scope) return scope;
      const fresh = await readDisposition();
      if (!fresh.merged || fresh.prUrl !== disposition.prUrl) return fresh.reason || 'upstream-contribution-unverified';
      const currentRuntime = await readContributionRuntimeBranches(repoPath);
      if (!isContributionFeatureBranch(b.name, origin, upstream, currentRuntime)) return 'protected-branch';
      if (path) {
        if (!manualReconcile) {
          const physical = canonicalizePath(path);
          if (![PATHS.worktrees, join(repoPath, '.claude', 'worktrees')].filter(Boolean).some(root => { const canonicalRoot = canonicalizePath(root); return physical !== canonicalRoot && isPathAtOrInsideDir(canonicalRoot, physical); })) return 'worktree-unmanaged-location';
          const idle = await checkoutIdleMs(path);
          if (!Number.isFinite(idle) || idle < ANCESTRY_RETIREMENT_IDLE_MS) return 'checkout-recently-touched';
        }
        const { readWorktreeStatus } = await import('../worktreeManager.js');
        const status = await readWorktreeStatus(path, { includeIgnored: true });
        if (status === null) return 'worktree-status-unavailable';
        // Permit only shared dependency symlinks, never authored edits or
        // ignored caches/data. Git removal remains non-force.
        if (await externalDetachedHasWork(status, repoPath, path)) return 'worktree-dirty';
        if (await probeProcessCwdInside(path, { requireComplete: !manualReconcile }) !== false) return 'checkout-process-active';
      }
      return null;
    };
    const retired = await cleanupMerged(repoPath, b.tip, [{ ...row, prUrl: disposition.prUrl }], {
      activeAgentIds, claimOwners, appId: app.id, manualReconcile, upstreamRetirementGuard, upstreamMergedAt: disposition.mergedAt,
    });
    result.cleaned.push(...retired.cleaned);
    result.skipped.push(...retired.skipped.map(hold => ({ ...row, ...hold, prUrl: disposition.prUrl })));
  }
  // Detached heads have no PR identity. Only actual ancestry of a current
  // upstream default head (already available locally) proves containment.
  const remaining = await readRepoBranchSnapshot(repoPath);
  const detached = remaining.worktrees.slice(1).filter(tree => !tree.branch && !tree.bare && !tree.prunable);
  let verified = [];
  if (detached.length) {
    const current = await query(`repos/${upstream.fullName}/branches/${encodeURIComponent(upstream.branch)}`);
    const tip = current?.name === upstream.branch && SHA.test(current.commit?.sha || '') ? current.commit.sha : null;
    const local = tip && await execGit(['cat-file', '-e', `${tip}^{commit}`], repoPath, { ignoreExitCode: true, env: { ...repoObservationEnv(), GIT_NO_REPLACE_OBJECTS: '1' } }).catch(() => null);
    if (local?.exitCode === 0) {
      for (const tree of await gatherDetachedWorktrees(repoPath, tip, remaining.worktrees)) {
        const ancestor = await execGit(['merge-base', '--is-ancestor', tree.head, tip], repoPath,
          { ignoreExitCode: true, env: { ...repoObservationEnv(), GIT_NO_REPLACE_OBJECTS: '1' } }).catch(() => null);
        if (ancestor?.exitCode === 0) verified.push(tree);
      }
      if (cleanup && pendingMergeBranches !== null) {
        const reaped = await reapDetachedWorktrees(repoPath, tip, verified, { activeAgentIds, claimOwners, appId: app.id, manualReconcile, strictRemoval: true, scopeHold: async (path, head) => {
          const scope = await scopeHold();
          if (scope) return scope;
          const latest = await query(`repos/${upstream.fullName}/branches/${encodeURIComponent(upstream.branch)}`);
          const latestTip = latest?.name === upstream.branch && SHA.test(latest.commit?.sha || '') ? latest.commit.sha : null;
          if (!latestTip) return 'upstream-contribution-target-changed';
          const ancestral = await execGit(['merge-base', '--is-ancestor', head, latestTip], repoPath,
            { ignoreExitCode: true, env: { ...repoObservationEnv(), GIT_NO_REPLACE_OBJECTS: '1' } }).catch(() => null);
          if (ancestral?.exitCode !== 0) return 'not-merged-on-recheck';
          if (await probeProcessCwdInside(path, { requireComplete: !manualReconcile }) !== false) return 'checkout-process-active';
          return null;
        } });
        result.cleaned.push(...reaped.cleaned);
        result.detachedWorktrees.push(...reaped.held);
        result.skipped.push(...reaped.skipped);
      }
    }
  }
  result.worktreeInventory = await gatherRecoveryWorktrees(repoPath, null, verified);
  return result;
}

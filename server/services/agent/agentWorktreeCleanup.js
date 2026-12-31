/** Reconcile a completed agent’s checkout with its task and delivery disposition. */

import { join } from 'node:path';
import { emitLog } from '../cos/cosEvents.js';
import { getTaskById } from '../cos/cosTaskStore.js';
import { getAgent } from '../cos/cosAgentLifecycle.js';
import { deleteRemoteBranchAtHead } from '../git/remoteBranch.js';
import { hasBranchMergeEvidence } from '../git/branchEvidence.js';
import { resolveForgeForRepo } from '../forgeAuth.js';
import { isClaimCheckoutPath } from '../../lib/claimContinuation.js';
import { isTruthyMeta } from './agentState.js';
import { PATHS } from '../../lib/fileUtils.js';
import { execGit } from '../../lib/execGit.js';
import { resolveTaskRemoteBranch } from '../../lib/taskTargetBranch.js';
import { PR_COMPLETIONS, PR_COMPLETION_VALUES, PR_CREATION, PR_MISSING_CATEGORY, leavesPrForHuman, prClaimWasVerified } from '../../lib/prDisposition.js';
import { DEFAULT_REVIEW_STOP_MODE } from '../../lib/reviewerConfig.js';
import { findPullRequestForBranch } from '../github/github.js';
import { findMergeRequestForBranch } from '../gitlab.js';
import { lockfileDeliverable } from './agentResumePointers.js';
import { cleanupClaimBranchWorktrees } from './agentClaimBranchCleanup.js';
import { readCheckoutPathPresence } from '../repoCleanupObservation.js';
import { deferFollowUpWhileBranchHeld, handoffFollowUpAfterRelease, handoffPublishedPullRequest, openWorktreePullRequest } from './agentWorktreePrDelivery.js';

export { releaseRetryHold } from './agentRetryHoldRelease.js';
export { lockfileDeliverable };
export { recordTaskResumePointer, resolveTaskResumePatch, resolveResumePointer, resumePointerMetadata } from './agentResumePointers.js';
export { spawnReviewLoopFollowUp } from './agentFollowUpSpawning.js';

// In-flight cleanup per agentId, so two completion paths racing to clean the
// SAME agent coalesce onto one run instead of tripping over each other.
//
// A completing agent reaches cleanup twice by design: the runner path
// (`handleAgentCompletion` → `runAgentCompletionCleanup`) AND the spawner's
// `finally` safety net (agentTuiSpawning.js / agentCliSpawning.js), which fires
// unconditionally so a throw from `finalizeAgent` can never strand a worktree.
// Neither knows about the other, and they are driven by independent events, so
// they overlap. The loser then ran `git status --porcelain` while the winner was
// mid-`git worktree remove --force`, saw the in-progress deletions as ` D <path>`
// dirt, and reported "Worktree preserved — uncommitted changes detected" for a
// worktree that removed cleanly milliseconds later — a false warning AND a false
// user notification on a successful run (observed on agent-ce67bb09, whose PR had
// already merged). Sanctioned by the Security Model's re-entrancy-guard carve-out:
// this is one actor's duplicate in-flight operation, not two competing humans.
const inFlightCleanups = new Map();
// Fail closed even when the agent store cannot persist the hold. Normally the
// persisted metadata owns recovery across restarts; this covers sibling cleanup
// callbacks in the process where that write failed.
const publicationHolds = new Map();

/**
 * Clean up a worktree for a completed agent.
 * Reads worktree metadata from the agent's registered state and removes the worktree.
 * `prCreation` (see `PR_CREATION`) decides who opens the change request:
 * `'always'` pushes and creates one instead of auto-merging; `'if-missing'` does
 * that only when the forge confirms the agent — which owned its own PR workflow —
 * opened none (#3733); `'never'` leaves it entirely to the agent.
 * `prCompletion` decides whether the PR is reviewed then merged, merged after
 * green CI, or intentionally left open. The explicit leave-open policy does
 * not spawn a post-PR agent.
 * `reviewers` is the ordered reviewer list (e.g. `[codex, antigravity, copilot]`); the native
 * GitHub Copilot review is pre-requested here only when copilot LEADS the list (otherwise
 * the follow-up requests it at its turn so Copilot sees the post-fix diff). `reviewStopMode`
 * (`all`/`on-findings`/`on-clean`) is threaded into the follow-up's
 * metadata. CLI reviewers (claude/antigravity/codex/grok) are always driven by the follow-up agent,
 * which works on any forge; copilot is GitHub-only and dropped on non-GitHub remotes.
 * When skipMerge is true (review-loop follow-up agents), the cleanup never auto-merges
 * the worktree branch into the source workspace because `gh pr merge` already handled it.
 * Otherwise, merges the worktree branch back to the source branch on success.
 *
 * Re-entrant per `agentId`: a second call that arrives while the first is still
 * running joins it and resolves with the SAME warnings rather than starting a
 * competing pass (see `inFlightCleanups`). The joiner's `options` are therefore
 * ignored — one completing agent gets one cleanup, and the two duplicate callers
 * this guards against derive their options from the same task metadata anyway.
 */
export async function cleanupAgentWorktree(agentId, success, options = {}) {
  const existing = inFlightCleanups.get(agentId);
  // Join the pass already underway. Its warnings are the run's warnings — the
  // duplicate caller must not re-derive them from a half-removed worktree.
  if (existing) return existing;

  const run = runCleanupAgentWorktree(agentId, success, options);
  const settled = run.finally(() => { inFlightCleanups.delete(agentId); });
  inFlightCleanups.set(agentId, settled);
  return settled;
}

// A disposition is selected once, after forge evidence is available. Merge is
// still governed by success/skipMerge even for stand-down: the existing local
// cleanup contract is independent of who opened the PR.
const WORKTREE_DISPOSITIONS = Object.freeze({
  'not-a-worktree': Object.freeze({ merge: false }),
  discard: Object.freeze({ merge: false }),
  'open-pr': Object.freeze({ merge: false }),
  'stand-down': Object.freeze({}),
  'stand-down-uncertain': Object.freeze({}),
  'stranded-pr-handoff': Object.freeze({}),
  'delivered-pr': Object.freeze({ merge: false }),
  'merge-or-preserve': Object.freeze({}),
});

/** Pure policy: unknown forge evidence must never authorize a duplicate PR. */
export function resolveWorktreeDisposition({ isWorktree, success, prCreation, discardWorktree, skipMerge, prClaimVerdict }) {
  let name = 'merge-or-preserve';
  if (isWorktree === false) name = 'not-a-worktree';
  else if (discardWorktree) name = 'discard';
  else if (prCreation === PR_CREATION.IF_MISSING) {
    if (success) {
      if (prClaimVerdict?.category === PR_MISSING_CATEGORY) name = 'open-pr';
      else name = prClaimWasVerified(prClaimVerdict) ? 'stand-down' : 'stand-down-uncertain';
    } else if (prClaimVerdict?.mergedExactHead === true) {
      name = 'delivered-pr';
    } else if (prClaimVerdict?.status === 'found' && prClaimVerdict.url && ['OPEN', 'OPENED'].includes(String(prClaimVerdict.detail).toUpperCase())) {
      name = 'stranded-pr-handoff';
    }
  } else if (success && prCreation === PR_CREATION.ALWAYS) name = 'open-pr';

  return {
    disposition: name,
    merge: success && !skipMerge,
    ...WORKTREE_DISPOSITIONS[name],
  };
}

async function worktreeCleanupContext(agentId, options) {
  const agentState = await getAgent(agentId).catch(() => null);
  const metadata = agentState?.metadata;
  // An in-place claim continuation is registered in the worktree shape but runs
  // inside the claim checkout. It has no `<worktrees>/<agentId>` tree to merge
  // or remove, so it retires as a claim.
  const continuesClaim = Boolean(metadata?.isWorktree) && !metadata.isPersistentWorktree
    && isClaimCheckoutPath(metadata.workspacePath, PATHS.worktrees);
  const claimBranches = [...new Set([
    ...(Array.isArray(metadata?.claimBranches) ? metadata.claimBranches : []),
    metadata?.claimBranch,
    continuesClaim ? metadata.worktreeBranch : null,
  ].filter(b => typeof b === 'string' && b.trim()))];
  // Completion holds apply to every checkout shape: a later run resumes in what
  // this one left behind.
  const holds = {
    runtimeVerificationRequested: agentState?.result?.taskOutcome?.recovery?.mode === 'runtime',
    githubCiWaitRequested: agentState?.result?.taskOutcome?.recovery?.mode === 'github-ci',
    dependencyWaitRequested: agentState?.result?.taskOutcome?.recovery?.mode === 'dependency-wait',
    startedAt: agentState?.startedAt, instanceId: metadata?.instanceId,
    taskId: agentState?.taskId || options?.originalTask?.id,
  };
  const { sourceWorkspace, worktreeBranch } = metadata || {};
  if (!metadata?.isWorktree || metadata.isPersistentWorktree || continuesClaim || !sourceWorkspace || !worktreeBranch) {
    return {
      ...holds,
      isWorktree: false,
      claimBranches,
      sourceWorkspace: sourceWorkspace || metadata?.workspacePath || null,
      agentState,
      remoteTimeoutMs: options?.remoteTimeoutMs,
    };
  }
  const normalized = cleanupOptions(options);
  return {
    ...normalized,
    ...holds,
    ...(normalized.originalTask?.metadata?.prCompletion === PR_COMPLETIONS.DRAFT ? { prCompletion: PR_COMPLETIONS.LEAVE_OPEN, skipMerge: true } : {}),
    isWorktree: true, agentId, sourceWorkspace, worktreeBranch, claimBranches, agentState,
    discardWorktree: isTruthyMeta(normalized.originalTask?.metadata?.discardWorktree),
    worktreePath: metadata.workspacePath || join(PATHS.worktrees, agentId),
    publishedPrUrl: metadata.publishedPrUrl, handedOffPrUrl: metadata.handedOffPrUrl,
    publicationValidation: publicationHolds.get(agentId) || metadata.publicationValidation,
    securityScan: metadata.securityScan,
    securityScanControl: metadata.securityScanControl,
    warnings: [],
  };
}

async function probeWorktreePr(context, success) {
  if (!context.isWorktree || context.discardWorktree || context.prCreation !== PR_CREATION.IF_MISSING) return null;
  const { worktreePath, worktreeBranch, agentOutput } = context;
  if (success) {
    const { verifyPrClaim } = await import('./agentPrVerification.js');
    // `agentOutput` (the run's output buffer) rides along so the probe can
    // recognize the parallel-claim stand-down the same way finalize did —
    // without it, cleanup would re-ask the forge, see "no PR", and open a
    // DUPLICATE of the change request the summary says already landed.
    const { extractFinalSummary } = await import('./agentSummaryExtraction.js');
    const agentSummary = extractFinalSummary(agentOutput);
    return verifyPrClaim({ task: context.originalTask, workspacePath: worktreePath, success: true, prExpected: true, agentSummary })
      .catch(err => ({ ok: false, category: 'forge-unreachable', message: err.message }));
  }
  const forge = await resolveForgeForRepo(worktreePath).catch(() => null);
  if (!forge) return { status: 'unavailable' };
  const found = forge.cli === 'glab'
    ? await findMergeRequestForBranch(worktreeBranch, worktreePath).catch(() => ({ status: 'unavailable' }))
    : await findPullRequestForBranch(worktreeBranch, { cwd: worktreePath, env: forge.env || null })
      .catch(() => ({ status: 'unavailable' }));
  if (found.status === 'found' && String(found.detail).toUpperCase() === 'MERGED' && found.headRefOid
    && !leavesPrForHuman(context.originalTask)) {
    const tip = await execGit(['rev-parse', '--verify', `refs/heads/${worktreeBranch}`], context.sourceWorkspace,
      { ignoreExitCode: true }).catch(() => null);
    if (tip?.exitCode === 0 && tip.stdout.trim() === found.headRefOid) return { ...found, mergedExactHead: true };
  }
  return found;
}

async function runCleanupAgentWorktree(agentId, success, options = {}) {
  const context = await worktreeCleanupContext(agentId, options);
  if (context.agentState?.metadata?.contributionExecution || options.originalTask?.metadata?.contributionExecution) {
    const receipt = context.agentState?.metadata?.contributionPullRequest;
    const pin = context.agentState?.metadata?.contributionExecution;
    if (success && context.isWorktree && pin?.baseSha && pin.assignedBranch === context.worktreeBranch
      && context.agentState?.metadata?.contributionUnchangedHead === pin.baseSha) {
      // The server proved the assigned checkout contained no new commits.
      // Reuse exact-head, non-forced removal, then retire only the unchanged local ref.
      const { removeWorktree, deleteCompletedLocalBranch } = await import('../worktree/remove.js');
      const removed = await removeWorktree(agentId, context.sourceWorkspace, context.worktreeBranch, { unchangedUpstreamHead: pin.baseSha }).catch(() => null);
      if (!removed?.removed) return ['Unchanged upstream audit checkout retained because its clean identity could not be verified.'];
      const retired = await deleteCompletedLocalBranch(context.sourceWorkspace, context.worktreeBranch, pin.baseSha).catch(() => false);
      return retired ? [] : ['Unchanged upstream audit branch retained; checkout released.'];
    }
    if (success && context.isWorktree && receipt?.headSha && receipt.branch === context.worktreeBranch) {
      // Exact published head permits removal of the clean checkout only, not its branch.
      const { removeWorktree } = await import('../worktree/remove.js');
      const removed = await removeWorktree(agentId, context.sourceWorkspace, context.worktreeBranch, { publishedPrHead: receipt.headSha }).catch(() => null);
      return removed?.removed ? [] : ['Published upstream contribution; clean checkout could not be released. Branch preserved.'];
    }
    if (success && receipt?.headSha && context.claimBranches?.includes(receipt.branch)) {
      const { cleanupPublishedContributionClaim } = await import('./agentClaimBranchCleanup.js');
      return await cleanupPublishedContributionClaim({ agentId, sourceWorkspace: context.sourceWorkspace,
        workspacePath: context.agentState.metadata.workspacePath, branch: receipt.branch, head: receipt.headSha })
        .then(removed => removed ? [] : ['Published upstream contribution; claim checkout retained because its clean identity could not be verified.'], () => ['Published upstream contribution; claim checkout retained.']);
    }
    return [];
  }
  if (context.githubCiWaitRequested && context.taskId) {
    const held = await getTaskById(context.taskId);
    const recovery = held?.metadata?.taskOutcome?.recovery;
    if (held?.metadata?.githubCiWait?.sourceAgentId === agentId && held.metadata.githubCiWait.sourceStartedAt === context.startedAt
      && recovery?.mode === 'github-ci' && Array.isArray(recovery.targets)) {
      const waitingBranches = new Set(recovery.targets.map(target => target.branch));
      if (waitingBranches.has(context.worktreeBranch)) return [];
      context.claimBranches = context.claimBranches.filter(branch => !waitingBranches.has(branch));
    }
  }
  if (context.dependencyWaitRequested) {
    // Completion callers still hold the pre-finalize task snapshot. Only the
    // fresh accepted wait can retain this exact investigator generation,
    // including the interval between ready dispatch and successor claiming.
    const held = context.taskId ? await getTaskById(context.taskId) : null;
    const wait = held?.metadata?.investigationDependencyWait;
    if (held?.taskType === 'internal' && isTruthyMeta(held.metadata?.blockedSystemRecovery)
      && isTruthyMeta(held.metadata?.preserveOriginalBudget) && wait?.version === 1
      && ['waiting', 'ready'].includes(wait.phase) && ['blocked', 'pending', 'in_progress'].includes(held.status)
      && wait.sourceAgentId === agentId && wait.sourceStartedAt === context.startedAt
      && wait.instanceId === context.instanceId) return [];
  }
  if (context.runtimeVerificationRequested) {
    const held = context.taskId ? await getTaskById(context.taskId) : null;
    if (held?.metadata?.runtimeVerificationId === `${held.id}:${agentId}`
      && held.metadata.runtimeVerification?.agentId === agentId) return [];
  }
  if (['running', 'blocked'].includes(context.publicationValidation?.status)) {
    return [`Publication validation ${context.publicationValidation.status} for ${context.worktreeBranch}; worktree preserved at ${context.worktreePath}. Resume the task after resolving the validation outcome.`];
  }
  context.checkoutGone = context.isWorktree && await readCheckoutPathPresence(context.worktreePath) === false;
  if (success && context.publishedPrUrl) return settlePublishedPullRequest(context);
  const verdict = await probeWorktreePr(context, success);
  const disposition = resolveWorktreeDisposition({ ...context, success, prClaimVerdict: verdict });
  reportWorktreeDisposition(context, disposition, verdict);
  switch (disposition.disposition) {
    case 'not-a-worktree':
      return cleanupClaimBranchWorktrees(agentId, context);
    case 'discard':
      return discardAgentWorktree(context);
    case 'open-pr':
      return openWorktreePullRequest(context, publicationHolds);
    case 'delivered-pr':
      await mergeOrPreserveWorktree({ ...context, skipMerge: true }, disposition);
      break;
    case 'stranded-pr-handoff': {
      const released = await mergeOrPreserveWorktree(context, disposition);
      if (released?.cleanupIncomplete) {
        deferFollowUpWhileBranchHeld(context, verdict.url);
        break;
      }
      await handoffFollowUpAfterRelease(context, verdict.url, {
        prCompletion: PR_COMPLETION_VALUES.includes(context.prCompletion)
          ? context.prCompletion : PR_COMPLETIONS.REVIEW_THEN_MERGE,
      }, 'orphaned');
      break;
    }
    case 'stand-down':
    case 'stand-down-uncertain':
    case 'merge-or-preserve':
      await mergeOrPreserveWorktree(context, disposition);
      break;
  }
  return context.warnings;
}

/** PortOS already opened this run's pull request, so a replay only finishes what
 * is left. Publishing again would restore the merged branch and open a second one.
 */
async function settlePublishedPullRequest(context) {
  if (context.handedOffPrUrl !== context.publishedPrUrl) {
    const { probePrForBranch } = await import('../prProbe.js');
    const pr = await probePrForBranch(context.sourceWorkspace, context.worktreeBranch).catch(() => null);
    if (!pr?.readable || (context.checkoutGone && pr.prUrl !== context.publishedPrUrl)) {
      context.warnings.push(`Pull request ${context.publishedPrUrl} could not be read to finish handoff; cleanup will retry.`);
      return context.warnings;
    }
    if (pr.prState === 'OPEN') {
      if (context.checkoutGone) return handoffPublishedPullRequest(context, pr.cli);
      return openWorktreePullRequest(context, publicationHolds);
    }
  }
  await mergeOrPreserveWorktree({ ...context, skipMerge: true }, { merge: false });
  return context.warnings;
}

function reportWorktreeDisposition({ agentId, worktreeBranch, prCreation, warnings, checkoutGone }, { disposition }, verdict) {
  switch (disposition) {
    case 'open-pr':
      if (prCreation !== PR_CREATION.IF_MISSING) break;
      emitLog('warn', `🌳 ${agentId} owned its PR workflow but opened no pull request for ${worktreeBranch} — PortOS is opening one`, { agentId, branchName: worktreeBranch });
      warnings.push(`Agent ${agentId} was told to open its own pull request for ${worktreeBranch} but did not; PortOS opened it instead.`);
      break;
    case 'stand-down':
      emitLog('info', `🌳 ${agentId} opened its own pull request for ${worktreeBranch} — PortOS is standing down`, { agentId, branchName: worktreeBranch });
      break;
    case 'stand-down-uncertain': {
      // An earlier pass removed the checkout with merge evidence: nothing is left to confirm.
      if (checkoutGone) break;
      const why = verdict?.category || 'nothing to verify against';
      emitLog('warn', `🌳 Could not confirm a pull request for ${worktreeBranch} (${why}) — keeping the branch rather than opening a possible duplicate`, { agentId, branchName: worktreeBranch });
      warnings.push(`Could not confirm a pull request for ${worktreeBranch} (${why}); the branch was preserved for manual follow-up rather than risking a duplicate PR.`);
      break;
    }
    case 'stranded-pr-handoff':
      emitLog('warn', `🌳 ${agentId} failed after opening ${verdict.url} — handing the PR to a follow-up so it isn't stranded`, { agentId, prUrl: verdict.url, branchName: worktreeBranch });
      warnings.push(`Agent ${agentId} failed after opening ${verdict.url}; a follow-up was queued to land it.`);
      break;
  }
}

function cleanupOptions({ prCreation = PR_CREATION.NEVER, prCompletion = null, requestCopilotReview: legacyRequestCopilotReview = false, reviewers, usernames = [], optionalReviewers = [], reviewerMaxRounds = {}, reviewStopMode = DEFAULT_REVIEW_STOP_MODE, reviewerModels = null, reviewerEfforts = null, skipMerge = false, description = null, agentOutput = null, originalTask = null } = {}) {
  return { prCreation, prCompletion, legacyRequestCopilotReview, reviewers, usernames,
    optionalReviewers, reviewerMaxRounds, reviewStopMode,
    reviewerModels, reviewerEfforts, skipMerge, description, agentOutput, originalTask };
}

async function discardAgentWorktree({ agentId, sourceWorkspace, worktreeBranch }) {
  const { removeWorktree } = await import('../worktreeManager.js');
  emitLog('info', `🌳 Discarding worktree for reasoning agent ${agentId} (no merge, no PR)`, { agentId, branchName: worktreeBranch });
  // `discardDirt`: the discard prompt explicitly invites scratch edits ("only
  // the completion sentinel is kept"), and removeWorktree otherwise ABORTS on
  // any non-lockfile dirt — so an agent that took its own prompt at its word
  // stranded a full checkout on disk, once per run, forever.
  const result = await removeWorktree(agentId, sourceWorkspace, worktreeBranch, { merge: false, discardDirt: true }).catch(err => {
    emitLog('warn', `🌳 Worktree discard failed for ${agentId}: ${err.message}`, { agentId });
    return { warnings: [`Worktree discard failed: ${err.message}`] };
  });
  return result?.warnings || [];
}

// A healthy handoff owns the branch until it merges (#12247); anything else
// open or unreadable is preserved for recovery.
const preservedPrState = (pr) => (pr?.mergeHandoffQueued === true ? 'pending-merge handoff'
  : pr?.autoMergeEnabled === true ? 'pending GitHub auto-merge' : 'unconfirmed PR recovery');

/** Why this checkout stays, in the words the run's card shows. */
function keptPrWarning(pr, branch) {
  if (!pr?.readable) return `The pull request for ${branch} could not be read; the branch and its worktree were kept.`;
  const request = `Pull request ${pr.prUrl || `for ${branch}`}`;
  return pr.prState === 'CLOSED' ? `${request} was closed without merging; the branch and its worktree were kept.`
    : `${request} is still open; the branch and its worktree are kept until it merges.`;
}

async function mergeOrPreserveWorktree({ agentId, sourceWorkspace, worktreeBranch, warnings, skipMerge, originalTask, prCompletion, publishedPrUrl, checkoutGone }, disposition) {
  // Default: auto-merge on success, just cleanup on failure.
  // Review-loop follow-up agents pass skipMerge: true because gh pr merge already
  // handled the merge upstream — re-merging the worktree branch into the local
  // source workspace would duplicate the squashed commits.
  const shouldMerge = disposition.merge;
  if (skipMerge) {
    const meta = originalTask?.metadata;
    const forkPrNumber = meta?.forkHead && (meta.reviewLoopPRNumber || meta.prRemediationNumber);
    const pr = await import('../prProbe.js').then(({ probePrForBranch, probeChangeRequestState }) =>
      meta?.forkHead
        ? probeChangeRequestState(sourceWorkspace, { number: forkPrNumber, branch: resolveTaskRemoteBranch(meta) })
        : probePrForBranch(sourceWorkspace, worktreeBranch)).catch(() => null);
    if (!pr?.readable || (pr.prState && pr.prState !== 'MERGED')) {
      // Failed/unreadable CI or unpublished commits need recovery, which needs this
      // branch. The warning keeps this step pending, so a later merge finishes it.
      // A request left open on purpose is the finished result, not a held cleanup.
      emitLog('info', `🌳 Preserving ${preservedPrState(pr)} worktree for ${agentId}`, { agentId, branchName: worktreeBranch });
      const expected = prCompletion === PR_COMPLETIONS.LEAVE_OPEN && !publishedPrUrl;
      if (!expected && !checkoutGone) warnings.push(keptPrWarning(pr, worktreeBranch));
      return;
    }
  }
  emitLog('info', `🌳 Cleaning up worktree for agent ${agentId} (merge: ${shouldMerge})`, {
    agentId, branchName: worktreeBranch, merge: shouldMerge
  });

  // Cleanup retains branches without merge evidence, including failed runs and
  // successful runs whose PR could not be confirmed. Their retry can resume
  // from the preserved work through resolveResumeBranch below.
  const { removeWorktree } = await import('../worktreeManager.js');
  const result = await removeWorktree(agentId, sourceWorkspace, worktreeBranch, {
    merge: shouldMerge,
    ...lockfileDeliverable(originalTask),
  }).catch(err => {
    emitLog('warn', `🌳 Worktree cleanup failed for ${agentId}: ${err.message}`, { agentId });
    return { cleanupIncomplete: true, warnings: [`Worktree cleanup failed: ${err.message}`] };
  });
  warnings.push(...(result?.warnings || []));

  // The branch just landed by local merge. If the agent pushed it anyway — an
  // older prompt said `/do:push` under this posture, and the repo's own
  // "commit and push" convention still reaches every agent — origin holds a
  // copy nothing will ever read.
  if (result?.merged) await deleteMergedRemoteCopy(agentId, sourceWorkspace, worktreeBranch);
  return result;
}

/**
 * Delete origin's copy of a worktree branch that cleanup just merged locally.
 *
 * Cheap on the common path, narrow on the rare one:
 *   - A push from the worktree updates the shared clone's remote-tracking ref,
 *     so `refs/remotes/origin/<branch>` answers "did this agent push?" with one
 *     local rev-parse and no network. Absent ⇒ nothing to do. (A push from some
 *     other clone is invisible here; branch reconcile still sees it.)
 *   - Merge evidence uses `git.hasBranchMergeEvidence` — the predicate the branch-
 *     reconcile reaper and `removeWorktree` already use — so a copy the agent
 *     amended or rebased after pushing (patch-equivalent, not an ancestor) still
 *     counts as landed, and an unresolvable object fails closed.
 *   - The delete goes through `deleteRemoteBranchAtHead`, leased on the SHA this
 *     clone last pushed: refused as "head changed" if origin has since moved or
 *     the tracking ref is stale. Nothing is deleted on stale knowledge.
 * Never adds a warning: a warning holds the run's cleanup open, and a copy that
 * could not be deleted is what branch reconcile's orphan-remote pass removes.
 */
async function deleteMergedRemoteCopy(agentId, sourceWorkspace, branchName) {
  const tracked = await execGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branchName}`], sourceWorkspace, { ignoreExitCode: true })
    .catch(() => null);
  const pushedSha = tracked?.exitCode === 0 ? tracked.stdout.trim() : '';
  if (!pushedSha) return;
  const hasMergeEvidence = await hasBranchMergeEvidence(sourceWorkspace, pushedSha, 'HEAD').catch(() => false);
  if (!hasMergeEvidence) {
    emitLog('warn', `🌳 origin/${branchName} (${pushedSha.slice(0, 7)}) has no established merge evidence in the checkout that received the branch — left in place for branch reconcile`, { agentId, branchName });
    return;
  }
  const why = await deleteRemoteBranchAtHead(sourceWorkspace, branchName, pushedSha).catch(err => `deletion failed: ${err.message}`);
  if (!why) {
    emitLog('info', `🌳 ${agentId} pushed ${branchName} but cleanup merged it locally — deleted the remote copy`, { agentId, branchName });
    return;
  }
  emitLog('warn', `🌳 Could not delete origin/${branchName} after merging it locally (${why}) — left for branch reconcile`, { agentId, branchName });
}

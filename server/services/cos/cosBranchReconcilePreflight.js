/** Classify and reconcile managed branches before dispatching a CoS branch-reconcile task. */

import { emitLog } from './cosEvents.js';
import { execGit } from '../../lib/execGit.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { isMergeHandoffEnabled } from '../../lib/mergeGateContract.js';
import { resolveReconcileDrainGate } from './cosPerpetualDrainGates.js';
import { isCompletionReviewRequired, isReviewHeldOpen } from '../branchReconcile/classify.js';

/**
 * `, N <noun> (reason, reason)` for a park/dispatch log line — or `''` when the set
 * is empty, so a caller can concatenate it unconditionally. The reconcile park log
 * reports four such sets (held-back worktrees, toggle-gated branches, live-owned
 * branches, superseded branches) and every one of them must stay visible: a set
 * that silently reads as "nothing" is how a lingering worktree once hid behind
 * "cleaned 0" for weeks.
 * @param {object[]|undefined} items
 * @param {string} noun - phrase following the count
 * @param {(item:object)=>string} [describe] - per-item detail, deduped in parens
 */
const countSuffix = (items, noun, describe) => {
  const list = items || [];
  if (!list.length) return '';
  const detail = describe ? ` (${[...new Set(list.map(describe))].join(', ')})` : '';
  return `, ${list.length} ${noun}${detail}`;
};

/**
 * Retire merged local work held for completion review when cleanup is enabled. The inventory is persisted
 * first so each release binds to the exact row it names. Returns the retired
 * rows and the attempted retirements that stayed held.
 */
async function retireCompletedLocalWork(app, result, { cleanupMerged, reapSuperseded, heldLive }) {
  const shippedSuperseded = reapSuperseded !== false && result.superseded?.some(row => row.holdReason === 'worktree-dirty');
  if (cleanupMerged === false || (!shippedSuperseded && !result.wip?.some(isCompletionReviewRequired))) return { held: [], retired: [] };
  const { describeIdleReconcilePark } = await import('../branchReconcile.js');
  const { recordBranchReconcileOutcome } = await import('../branchReconcileOutcome.js');
  const inventory = describeIdleReconcilePark(result.skipped || [], heldLive, {
    wip: result.wip, worktreeInventory: result.worktreeInventory,
    detachedWorktrees: result.detachedWorktrees, superseded: result.superseded,
  });
  await recordBranchReconcileOutcome(app.id, { status: 'running', reason: 'retiring-merged-checkouts',
    remaining: inventory.remaining, nextAction: 'Retire merged local checkouts, then continue the sweep.' });
  const { retireCompletedCheckouts } = await import('../heldCheckoutRecovery.js');
  return retireCompletedCheckouts(app, result, { shippedSuperseded });
}

// Fold branches the retirement pass already retired out of every scan list and
// into `cleaned`, so the rest of the pre-step sees them as done.
function dropRetiredBranches(result, retirements) {
  const retiredNames = new Set(retirements.retired.map(row => row.branch));
  if (!retiredNames.size) return;
  const live = row => !retiredNames.has(row.branch);
  result.wip = result.wip.filter(live);
  result.merged = result.merged?.filter(live);
  result.skipped = result.skipped.filter(live);
  result.worktreeInventory = result.worktreeInventory.filter(live);
  result.superseded = result.superseded?.filter(live);
  for (const row of retirements.retired) {
    if (row.delivery === 'superseded') {
      result.reapedSuperseded ??= [];
      result.reapedSuperseded.push(row.branch);
    } else {
      result.cleaned.push(row.branch);
    }
  }
}

// A clean, unowned in-flight checkout strictly ahead of its PR's published head
// has no remaining delivery owner (#22984). A lease-guarded fast-forward cannot
// overwrite unique published work, so a coordinator validates and publishes it.
// Behind, diverged, dirty and owned checkouts stay held.
const unpublishedFastForward = (branch, delivery) => (
  delivery.reason === 'delivery-local-ahead' && delivery.ancestry?.relation === 'local-ahead'
  && !branch.liveOwnerReason && !branch.worktreeDirty && !branch.worktreeStatusUnavailable
    ? { localHead: delivery.ancestry.localHead, publishedHead: delivery.ancestry.publishedHead }
    : null
);

/**
 * Why an open PR on the delivery path is held rather than dispatched. The
 * existing review-loop can merge; a resolve-only schedule cannot grant that
 * authority by entering this earlier deterministic dispatch path. An in-flight
 * unpublished fast-forward instead returns `{ fastForward }` for a coordinator.
 */
async function resolveDeliveryHoldReason(app, result, branch, actions, { inFlight = false } = {}) {
  const hold = (reason, extra = {}) => ({ reason, prUrl: branch.openPr?.url, ...extra });
  if (actions.autoMerge === false) return hold('auto-merge-disabled');
  const { inspectOpenDeliveryRepair } = await import('../repoCleanupObservation.js');
  const delivery = await inspectOpenDeliveryRepair(app.repoPath, branch.branch, branch.openPr?.url, { forgeAccount: app.forgeAccount ?? null })
    .catch(() => ({ reason: 'delivery-evidence-unavailable' }));
  const fastForward = inFlight ? unpublishedFastForward(branch, delivery) : null;
  if (fastForward) return { fastForward };
  if (delivery.evidence?.conflicts && actions.resolveConflicts === false) return hold('conflict-resolution-disabled');
  const tree = result.worktreeInventory?.find(row => row.branch === branch.branch && row.path === branch.worktreePath);
  if (!delivery.headSha || tree?.locked !== false) return hold(delivery.reason || 'completed-review-target-unverified');
  const { inspectOrQueueCompletedReview } = await import('../repoCleanupRecovery.js');
  const review = await inspectOrQueueCompletedReview({ repoPath: app.repoPath,
    branch: branch.branch, prUrl: branch.openPr.url, headSha: delivery.headSha, worktreePath: tree.path, forgeAccount: app.forgeAccount ?? null, repairEvidence: delivery.evidence })
    .catch(() => ({ reason: 'completed-review-inspection-unavailable' }));
  if (review?.disposition === 'reconcile-repair' && tree.managed === true && !branch.liveOwnerReason
    && !branch.worktreeDirty && !branch.worktreeStatusUnavailable && delivery.actionable === true
    && review.reviewTarget?.headSha === branch.tip && tree.head === branch.tip) return { repair: delivery.evidence };
  const reason = review?.reason || delivery.reason || 'completed-review-target-unverified';
  const nextAction = [
    reason === 'review-owner-ambiguous' ? 'Resolve competing or unverified execution owners before resuming the original review workflow.' : null,
    reason === 'review-task-missing' ? 'The original owner task is missing. Restore its trusted task record before resuming review; do not recreate its budgets or infer its policy from PR text.' : null,
    reason === 'review-task-unavailable' ? 'The original owner task could not be read. Restore task-store availability and rerun reconciliation.' : null,
    delivery.evidence?.conflicts ? 'The published branch conflicts with the default branch.' : null,
    delivery.evidence?.changesRequested ? 'The pull request has requested changes.' : null,
    delivery.evidence?.checks?.length ? `Failed checks: ${delivery.evidence.checks.map(check => `${check.name} (${check.conclusion})`).join(', ')}. Inspect their logs before repair or a justified rerun.` : null,
  ].filter(Boolean).join(' ');
  return hold(reason, { ...(nextAction && { nextAction }), ...(review?.taskId && { taskId: review.taskId }) });
}

/**
 * CI waiting and an open PR alone do not require a provider. Existing local
 * receipts were nudged earlier; only current exact-head code repair and an
 * unowned unpublished fast-forward are cognitive. Splits the in-flight set (plus review-held open PRs) into branches
 * a coordinator must drive and routine delivery holds.
 */
async function classifyInFlightDelivery(app, result, actions, manualReconcile) {
  const routineDeliveryHolds = [];
  const cognitiveInFlight = [];
  const reviewHeldOpen = (result.wip || []).filter(isReviewHeldOpen);
  for (const branch of [...result.inFlight, ...reviewHeldOpen]) {
    const heldForReview = reviewHeldOpen.includes(branch);
    // A user sweep drives unowned open PRs even without a PortOS review record.
    if ((manualReconcile || branch.state !== 'IN_REVIEW') && !heldForReview) { cognitiveInFlight.push(branch); continue; }
    const { fastForward, repair, ...hold } = await resolveDeliveryHoldReason(app, result, branch, actions, { inFlight: !heldForReview });
    if (fastForward) cognitiveInFlight.push({ ...branch, unpublishedFastForward: fastForward });
    else if (repair) cognitiveInFlight.push({ ...branch, state: 'IN_REVIEW', deliveryRepair: repair });
    else routineDeliveryHolds.push({ branch: branch.branch, ...hold });
  }
  return { cognitiveInFlight, routineDeliveryHolds };
}

const readBranchTip = async (repoPath, branch) =>
  (await execGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoPath).catch(() => null))?.stdout?.trim() || null;

// Every actionable branch was attempted at its current revision: park the full
// set as no-progress so the sweep ends instead of re-dispatching it. `settled`
// keeps the attempts for the next sweep; without it that sweep tries them again.
async function parkUnchangedAttempts(taskSchedule, taskType, app, allActionable, idlePark, settled) {
  await taskSchedule.parkPerpetual(taskType, app.id, {
    reason: 'no-progress', actionableCount: allActionable.length, signature: null, ...(settled ?? { branchAttempts: null }),
    counts: { ...idlePark.counts, unchangedBranches: allActionable.length },
    skipCauses: { ...idlePark.skipCauses, 'unchanged-after-attempt': allActionable.length },
    notLaterThan: idlePark.notLaterThan
  });
}

const MERGEABLE_RECONCILE_STATES = new Set(['NEEDS_PR', 'IN_REVIEW', 'CONFLICTED', 'ABANDONED_WIP']);

// Only this deterministic scan writes the assignment. Schedule/run overrides
// cannot supply it; registration snapshots it before any coordinator executes.
const buildReconcileAssignment = (app, origin, actionable, actions, manualReconcile) => {
  const targets = actionable.filter(branch => branch.state !== 'COMPARE_SHIPPED_CLAIM');
  return origin && targets.length ? {
    appId: app.id, repoPath: app.repoPath,
    ...(manualReconcile && { manualReconcile: true }),
    origin: { host: origin.host, fullName: origin.fullName },
    targets: targets.map(branch => ({ branch: branch.branch, workspacePath: branch.worktreePath || null,
      merge: actions.autoMerge !== false && MERGEABLE_RECONCILE_STATES.has(branch.state) })),
  } : null;
};

/**
 * branch-reconcile deterministic pre-step: run the peer-safe reconcile on the
 * app's repo (remove fully-merged orphaned local branches + worktrees, classify
 * the rest), then perpetual-drain semantics — dispatch only while an actionable
 * in-flight set remains and its signature advanced; else PARK on the recheck
 * cadence. Returns `{ skip }` for every no-dispatch path (own park/log inside),
 * or `{ skip: false, block }` with `{inFlightBranches}`. Empty block for every
 * non-branch-reconcile type. `onlyChanged` (a "When agents are done" task) leaves
 * the branches of the last finished sweep alone until they or the default branch
 * change.
 */
export async function resolveBranchReconcileBlock(app, taskType, metadata, taskSchedule, { onlyChanged = false, manualReconcile = false } = {}) {
  if (taskType !== 'branch-reconcile') return { skip: false, block: '' };
  const { reconcile, filterActionable, limitBranchesForAgent, formatInFlightForPrompt, actionableSignature, describeIdleReconcilePark } = await import('../branchReconcile.js');
  const { formatSupersededForPrompt } = await import('../supersededLedger.js');
  const { recordBranchReconcileOutcome } = await import('../branchReconcileOutcome.js');
  const { readReconcileOwnership } = await import('../reconcileOwnership.js');
  // A saved receipt already owns its PR: its exact local successor is woken
  // before the owners are read, since conflict recovery may persist a new owner.
  // Claim worktrees use a branch-shaped directory name, not the `agent-*` id
  // stored on the run, so the live records' workspace basenames join the
  // ownership set — and a run that cut its own claim tree keeps the source repo
  // as its workspace, so its registered branch bindings are passed as well.
  const { pendingMergeBranches, activeAgentIds, claimOwners, ownersError } = await readReconcileOwnership(app, { nudge: app.contributionMode !== 'upstream' && metadata.autoMerge !== false, rereadApp: true });
  if (ownersError) emitLog('warn', `branch-reconcile skipped for ${app.name}: active agent state unreadable (${ownersError.message})`, { appId: app.id, analysisType: taskType });
  if (!claimOwners) {
    await taskSchedule.parkPerpetual(taskType, app.id, { reason: 'owner-state-unavailable' });
    return { skip: true };
  }
  // Action toggles were merged (global → per-app override) + value-constrained
  // by sanitizeTaskMetadata into `metadata`; each is ON unless explicitly false.
  const actions = {
    cleanupMerged: metadata.cleanupMerged,
    openPr: metadata.openPr,
    resolveConflicts: metadata.resolveConflicts,
    autoMerge: metadata.autoMerge,
    finishAbandoned: metadata.finishAbandoned
  };
  const result = await reconcile(app.repoPath, {
    appId: app.id,
    cleanup: actions.cleanupMerged !== false,
    checkNotPlannedClaims: true,
    ...(manualReconcile && { manualReconcile: true }),
    // A fresh SUPERSEDED verdict is terminal: nothing else retires the branch,
    // so holding it only re-reports it. Backup-first, behind the same owner gates.
    reapSuperseded: actions.cleanupMerged !== false && metadata.reapSuperseded !== false,
    ...(pendingMergeBranches !== undefined && { pendingMergeBranches }),
    activeAgentIds,
    claimOwners,
    // The app's gh account pin, so a repo owned by another GitHub account is
    // polled with a credential that can see it (#7540).
    forgeAccount: app.forgeAccount || null
  }).catch((err) => {
    emitLog('warn', `branch-reconcile pre-step failed for ${app.name}: ${err.message}`, { appId: app.id });
    return null;
  });
  // A failed scan is treated as transient (git/gh blip) — skip WITHOUT parking
  // so the next tick retries instead of waiting out a full recheck cadence.
  if (!result) {
    await recordBranchReconcileOutcome(app.id, { status: 'incomplete', reason: 'scan-unavailable', nextAction: 'Restore repository access and run branch reconciliation again.' });
    return { skip: true };
  }
  // An upstream contribution scan grants no coordinator authority, even if
  // a future result accidentally contains actionable ordinary branches.
  if (app.contributionMode === 'upstream' || result.upstreamCleanupOnly) {
    const inventory = describeIdleReconcilePark(result.skipped || [], [], {
      detachedWorktrees: result.detachedWorktrees, worktreeInventory: result.worktreeInventory,
    });
    await recordBranchReconcileOutcome(app.id, {
      status: inventory.remaining.length ? 'incomplete' : 'drained', reason: inventory.reason,
      remaining: inventory.remaining, remoteInventory: result.orphanRemotes,
      nextAction: inventory.remaining.length ? 'Review local holds and upstream contributions; maintainer approval is required upstream.' : null,
    });
    await taskSchedule.parkPerpetual(taskType, app.id, {
      reason: inventory.reason, actionableCount: 0, signature: null, branchAttempts: null,
      counts: inventory.counts, skipCauses: inventory.skipCauses, notLaterThan: inventory.notLaterThan,
    });
    emitLog('info', `branch-reconcile ${app.name}: retired ${result.cleaned.length} verified local contribution branches/worktrees; no upstream changes made`, { appId: app.id, analysisType: taskType });
    return { skip: true };
  }
  // Same treatment for a cycle the reconciler skipped because `gh` was unreadable
  // (#3358): its empty in-flight set is "we could not ask", not "nothing to do",
  // so parking on it would sit out a full recheck cadence over a network blip.
  if (result.forgeUnavailable) {
    await recordBranchReconcileOutcome(app.id, { status: 'incomplete', reason: 'forge-unavailable', nextAction: 'Restore forge access and run branch reconciliation again.' });
    emitLog('info', `🔀 branch-reconcile skipped for ${app.name}: forge unreachable (gh ${result.forgeStatus || 'error'})`, { appId: app.id, analysisType: taskType });
    return { skip: true };
  }
  // A gh read that failed AFTER the probe passed leaves PR state unknown, so
  // every un-merged branch classified WIP and the actionable set below would be
  // empty for a reason that has nothing to do with the repo. Retry next tick
  // rather than parking. Merged branches were still cleaned (git truth), so log
  // that before bailing.
  if (result.prStateUnavailable) {
    await recordBranchReconcileOutcome(app.id, { status: 'incomplete', reason: 'pr-state-unavailable', nextAction: 'Restore pull request access and run branch reconciliation again.' });
    emitLog('info', `🔀 branch-reconcile deferred for ${app.name}: PR state unreadable this cycle (cleaned ${result.cleaned.length} merged branch(es))`, { appId: app.id, analysisType: taskType });
    return { skip: true };
  }
  if (result.cleaned.length) {
    emitLog('info', `🔀 branch-reconcile ${app.name}: cleaned ${result.cleaned.length} merged branch(es)`, { appId: app.id, analysisType: taskType });
  }
  // Reported separately from `cleaned`: a superseded branch's commits are NOT
  // ancestors of the default branch — the work landed there under other names.
  if (result.reapedSuperseded?.length) {
    emitLog('info', `🔀 branch-reconcile ${app.name}: reaped ${result.reapedSuperseded.length} verified-superseded branch(es)`, { appId: app.id, analysisType: taskType });
  }
  // Verified-superseded branches are reaped by the reconciler itself (reported in
  // `reapedSuperseded`). What is left in `superseded` is the reap's leftovers —
  // held by a lock, a live agent, or the reapSuperseded toggle — so name them rather than letting them
  // vanish into a quiet park; the invisibility is the same failure mode as a
  // lingering worktree reported as "cleaned 0".
  // Branches somebody is actively working in (a running CoS agent, a live human
  // /claim, a locked worktree) are classified WIP and never reach `inFlight` — the
  // reconcile is DONE when they are all that's left, not stuck. Named in the park
  // log so "nothing actionable" doesn't read as "no branches exist".
  const heldLive = (result.wip || []).filter((b) => b.liveOwnerReason);
  const heldLiveSuffix = countSuffix(heldLive, 'branch(es) left to their live owners', (b) => b.liveOwnerReason);
  // A detached worktree has no branch to list anywhere else, so name it here too.
  const detachedSuffix = countSuffix(result.detachedWorktrees, 'detached worktree(s) held back', (d) => d.reason);
  // Merged local work the scan held back retires before dispatch; each release
  // binds to the inventory row published first.
  const retirements = await retireCompletedLocalWork(app, result, { cleanupMerged: actions.cleanupMerged, reapSuperseded: metadata.reapSuperseded, heldLive });
  dropRetiredBranches(result, retirements);
  const backedUp = retirements.retired.filter(row => row.delivery === 'superseded');
  if (backedUp.length) emitLog('info', `🔀 branch-reconcile ${app.name}: backed up and retired ${backedUp.length} shipped stale checkout(s)`, { appId: app.id });
  const supersededSuffix = countSuffix(result.superseded, 'branch(es) verified superseded, reap held back', (b) => b.holdReason);
  const { cognitiveInFlight, routineDeliveryHolds } = await classifyInFlightDelivery(app, result, actions, manualReconcile);
  const allActionable = filterActionable(cognitiveInFlight, actions);
  const actionableNames = new Set(allActionable.map(branch => branch.branch));
  // A row already accounted for as actionable, a held retirement, or a routine
  // delivery hold is reported there, so the idle inventory must not repeat it.
  const accountedNames = new Set([...actionableNames,
    ...retirements.held.map(held => held.branch), ...routineDeliveryHolds.map(held => held.branch)]);
  const unaccounted = row => !accountedNames.has(row.branch);
  const idlePark = describeIdleReconcilePark([...(result.skipped || []).filter(unaccounted), ...retirements.held, ...routineDeliveryHolds], heldLive, {
    wip: result.wip?.filter(unaccounted), detachedWorktrees: result.detachedWorktrees, superseded: result.superseded,
    claimMarkersHeld: result.claimMarkersHeld,
    worktreeInventory: result.worktreeInventory?.filter(tree => !actionableNames.has(tree.branch)) ?? result.worktreeInventory,
    gated: cognitiveInFlight.filter(branch => !allActionable.includes(branch))
  });
  // This is a scan outcome, not the coordinator's success flag or a claim that
  // the repository contains only its default branch. Keep known holds visible.
  const dispatchedOutcome = await recordBranchReconcileOutcome(app.id, {
    status: 'running', reason: 'batch-pending',
    // Shared-origin branches without a local ref/checkout may belong to another
    // install. Keep their report visible without making local completion wait
    // for that machine's work. Unknown remote state still fails closed below.
    remoteInventory: result.orphanRemotes ?? { reaped: [], reported: [] },
    remaining: [
      ...idlePark.remaining,
      ...allActionable.map(b => ({ branch: b.branch, reason: 'actionable' })),
      ...(result.orphanRemotes?.remoteUnavailable ? [{ reason: 'remote-state-unavailable' }] : []),
    ],
    nextAction: 'Continue the bounded sweep and rescan after the final batch.',
  });
  // An app removed during the scan no longer owns a coordinator or a park.
  if (dispatchedOutcome === null) return { skip: true };
  if (allActionable.length === 0) {
    // Definitive idle: nothing in-flight to drive. Park on the recheck cadence,
    // clearing the progress signature so a fresh set later dispatches and zeroing the
    // dispatch budget — this drain converged, so the next one gets a full one.
    // "Held back" vs "quiet repo", plus the early-wake deadline — see describeIdleReconcilePark.
    const { reason, heldBackMerged, counts, skipCauses, notLaterThan } = idlePark;
    await taskSchedule.parkPerpetual(taskType, app.id, {
      reason, actionableCount: 0, signature: null, branchAttempts: null, counts, skipCauses, notLaterThan
    });
    // Surface merged branches held back by a protection guard so a lingering
    // worktree isn't an invisible "cleaned 0".
    const heldSuffix = countSuffix(heldBackMerged, 'merged branch(es) held back', (s) => s.reason);
    // In-flight branches that exist but were filtered out by a disabled action
    // toggle are the OTHER way "nothing in-flight" can lie — say so, or the user
    // sees a park while real branches sit there (the same invisibility that hid
    // the abandoned-worktree case).
    const gatedSuffix = countSuffix(cognitiveInFlight.filter(branch => !allActionable.includes(branch)), 'in-flight branch(es) skipped by disabled action toggles', (b) => b.state);
    const deliverySuffix = countSuffix(routineDeliveryHolds, 'delivery branch(es) awaiting completion', branch => branch.reason);
    const disposition = dispatchedOutcome.remaining?.length ? 'no coordinator task eligible; unresolved holds retained' : 'no remaining branch work';
    emitLog('info', `🔀 branch-reconcile parked for ${app.name}: ${disposition} (cleaned ${result.cleaned.length}${heldSuffix}${gatedSuffix}${deliverySuffix}${heldLiveSuffix}${supersededSuffix}${detachedSuffix})`, { appId: app.id });
    return { skip: true };
  }
  // Retain attempted revisions across caps/manual retries. A blocked prefix must
  // not monopolize every window; changed revisions are eligible again, and old
  // entries disappear with their branches. The full-set park ends this sweep.
  const drain = await taskSchedule.getPerpetualDrainState(taskType, app.id);
  // An unreadable tip is no change, so it keeps the settled branches settled.
  const defaultTip = onlyChanged ? await readBranchTip(app.repoPath, result.defaultBranch) ?? drain.settledTip ?? 'unreadable' : null;
  const reopened = drain.settledTip && defaultTip !== drain.settledTip;
  const branchAttempts = Object.create(null);
  for (const branch of reopened ? [] : allActionable) {
    const signature = actionableSignature([branch]);
    if (drain.branchAttempts?.[branch.branch] === signature) branchAttempts[branch.branch] = signature;
  }
  const actionable = limitBranchesForAgent(
    allActionable.filter(b => !Object.hasOwn(branchAttempts, b.branch)), metadata.branchesPerAgent
  );
  if (!actionable.length) {
    await parkUnchangedAttempts(taskSchedule, taskType, app, allActionable, idlePark, defaultTip && { branchAttempts, settledTip: defaultTip });
    return { skip: true };
  }
  for (const branch of actionable) branchAttempts[branch.branch] = actionableSignature([branch]);
  // Convergence guards — no-progress, then the consecutive-dispatch cap. See
  // resolveReconcileDrainGate for why one brake isn't enough.
  const dispatch = await resolveReconcileDrainGate(taskSchedule, taskType, app, {
    signature: actionableSignature(actionable),
    actionableCount: actionable.length,
    label: '🔀 branch-reconcile',
    unit: 'branch(es)',
    branchAttempts,
    // Size the manual sweep once. A moving backlog cannot grow its budget.
    ...(manualReconcile && !drain.dispatchCount && { sweepBatches: Math.ceil(allActionable.length / actionable.length) }),
  });
  if (!dispatch) return { skip: true };
  const origin = await getOriginInfo(app.repoPath).catch(() => null);
  if (manualReconcile) metadata.manualReconcile = true;
  metadata.reconcileAssignment = buildReconcileAssignment(app, origin, actionable, actions, manualReconcile);
  metadata.perpetual = true;
  const supersededBlock = formatSupersededForPrompt(result.superseded || []);
  const block = [
    await formatInFlightForPrompt(actionable, {
      app,
      defaultBranch: result.defaultBranch,
      actions,
      branchesPerAgent: metadata.branchesPerAgent,
      repoPath: app.repoPath,
      appId: app.id,
      mergeHandoff: isMergeHandoffEnabled(app.mergeHandoffMinQueuedRuns),
      detachedWorktrees: result.detachedWorktrees
    }),
    supersededBlock
  ].filter(Boolean).join('\n');
  const batchSuffix = allActionable.length > actionable.length
    ? ` (selected ${actionable.length} of ${allActionable.length})`
    : '';
  emitLog('info', `🔀 branch-reconcile dispatching for ${app.name}: ${actionable.length} in-flight branch(es)${batchSuffix}${heldLiveSuffix}${supersededSuffix}${detachedSuffix}`, { appId: app.id, analysisType: taskType });
  return { skip: false, block };
}

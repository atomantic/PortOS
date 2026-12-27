/** Coordinate durable pending PR merges, pinned handoff validation, escalation, and checkout retirement. */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { execGh, ensureForgeReachable } from '../github/github.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { readPullRequest } from '../prView.js';
import { getAppById, updateApp, getActiveApps } from '../apps.js';
import { mergePR } from '../git/prs.js';
import { replaceByMetadata, removeByMetadata, NOTIFICATION_TYPES, PRIORITY_LEVELS } from '../notifications.js';
import { classifyPrFailure } from './prFailure.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { githubRepoSpec, githubApiHost } from '../../lib/workTracker.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { readPullRequestDiff } from '../../lib/github/ghRawOutput.js';
import { isPlainObject } from '../../lib/objects.js';
import { PR_COMPLETIONS, prHeldForOperator, resolvePrCompletion } from '../../lib/prDisposition.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';

// The pending-merge sweep runs on its own CoS timer (`cos-pending-merge-sweep`
// in cos.js) every 30 minutes. Six hours is long enough for an ordinary CI
// queue, while still surfacing a wedged provider or branch protection rule
// before a merge-only PR silently leaks forever. cos.js drives its interval off
// PENDING_MERGE_SWEEP_INTERVAL_MS so `MAX_PENDING_MERGE_TICKS` keeps mapping to
// wall-clock hours rather than to restarts (#3630).
export const PENDING_MERGE_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
const RECOVERED_CLEANUP_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_MERGE_TICKS = 12;
// Bound concurrent app sweeps and per-app PR status polls so multi-app workspaces
// drain promptly without flooding `gh` subprocesses or hitting forge rate limits
// (mirrors ACCOUNT_SYNC_CONCURRENCY in githubNotifications.js).
const PENDING_MERGE_APP_CONCURRENCY = 3;
const PENDING_MERGE_PR_READ_CONCURRENCY = 3;
// Withheld-assessment causes that repeat identically until the head or the
// untrusted-content configuration changes. Transport and readiness failures
// are deliberately absent: they heal without either changing.
const STABLE_ASSESSMENT_CAUSES = new Set([
  'untrusted-content-model-required', 'untrusted-content-context-too-small', 'untrusted-content-too-large',
  'untrusted-content-policy-invalid', 'untrusted-content-endpoint-blocked', 'untrusted-content-blocked',
  'security-model-withheld', 'security-model-uncertain', 'security-model-assessment-required',
]);

const GREEN_CHECK_VERDICTS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
// Every app lives in the same apps.json store, so this must be one global tail
// rather than a per-app map: simultaneous writes for different app ids would
// otherwise still load stale whole-file snapshots and clobber one another.
const queuePendingMergeWrite = createFileWriteQueue();
// Bumped when an untrusted-content policy save clears holds. A sweep that
// already read its entries must not write a hold back over that save.
let assessmentHoldGeneration = 0;
const pendingMergeSweeps = new Map();
const pendingMergeResweeps = new Map();

/**
 * Read the merge-only PRs that a completed PortOS agent handed to the queue's
 * deterministic CI gate. No scheduled task owns this list, so turning one off
 * must never clear it.
 */
export function readPendingMergePrs(app) {
  return Array.isArray(app?.pendingMergePrs) ? app.pendingMergePrs : [];
}

const pendingMergeKey = (pending) => `${pending?.prNumber ?? ''}:${pending?.prUrl ?? ''}`;

function normalizePendingMerge(pending) {
  if (!pending || typeof pending !== 'object') return null;
  if (!Number.isInteger(pending.prNumber) || pending.prNumber < 1) return null;
  if (typeof pending.prUrl !== 'string' || !pending.prUrl) return null;
  if (typeof pending.prBranch !== 'string' || !pending.prBranch) return null;
  if (!pending.sourceTask || typeof pending.sourceTask !== 'object') return null;
  return {
    ...pending,
    ticks: Number.isInteger(pending.ticks) && pending.ticks >= 0 ? pending.ticks : 0,
  };
}


async function mutatePendingMergePrs(appId, mutate, afterWrite) {
  return queuePendingMergeWrite(async () => {
    const app = await getAppById(appId);
    if (!app) return null;
    const next = mutate(readPendingMergePrs(app).map(normalizePendingMerge).filter(Boolean));
    const updated = await updateApp(appId, { pendingMergePrs: next });
    if (afterWrite && updated) await afterWrite(updated);
    return updated;
  });
}

// A policy save re-arms withheld merges even when the saved JSON is unchanged:
// the usual fix is a provider default model, which is not part of the policy
// document. Only an attention string that names the withheld code is cleared.
export async function clearPendingMergeAssessmentHolds() {
  assessmentHoldGeneration += 1;
  const apps = await getActiveApps().catch(() => []);
  for (const app of apps) {
    if (!readPendingMergePrs(app).some((entry) => entry?.assessmentWithheld)) continue;
    await mutatePendingMergePrs(app.id, (current) => current.map((entry) => {
      const held = entry?.assessmentWithheld;
      if (!held) return entry;
      const { assessmentWithheld: _held, attention, ...rest } = entry;
      const heldCode = typeof held.code === 'string' ? held.code : '';
      if (typeof attention === 'string' && heldCode && attention.includes(heldCode)) return rest;
      return attention === undefined ? rest : { ...rest, attention };
    }));
  }
}

/**
 * Persist a merge-only PR for the next pending-merge sweep. The source
 * task carries only the fields the escalation path needs to recreate today's
 * merge follow-up, rather than retaining the whole completed task payload.
 */
export async function queuePendingMerge(appId, pending) {
  const normalized = normalizePendingMerge(pending);
  if (!appId || !normalized) return false;

  const result = await mutatePendingMergePrs(appId, (existing) => {
    const key = pendingMergeKey(normalized);
    const index = existing.findIndex((entry) => pendingMergeKey(entry) === key);
    if (index === -1) return [...existing, normalized];
    // Only a newly verified handoff replaces a head binding: an unbound
    // duplicate would otherwise reopen the legacy merge-current-head path.
    if (existing[index].handoff && !normalized.handoff) return existing;
    const next = [...existing];
    // Preserve the existing tick count so a duplicated completion callback
    // cannot reset an already-wedged PR's bounded-watch budget. A handoff of a
    // different head is a new binding with its own budget.
    const sameBinding = existing[index].handoff?.headSha === normalized.handoff?.headSha;
    next[index] = { ...normalized, ticks: sameBinding ? existing[index].ticks : 0 };
    return next;
  });
  return Boolean(result);
}

/**
 * True only when an OPEN PR is cleanly mergeable and every reported check has
 * reached a non-blocking green verdict. An empty rollup remains pending: a
 * just-opened PR often reports no checks before CI attaches, and merging then
 * would race the gate this queue is meant to enforce.
 */
export function isPendingMergeReady(prView) {
  if (String(prView?.state || '').toUpperCase() !== 'OPEN') return false;
  if (String(prView?.mergeStateStatus || '').toUpperCase() !== 'CLEAN') return false;
  const rollup = Array.isArray(prView?.statusCheckRollup) ? prView.statusCheckRollup : [];
  return rollup.length > 0 && rollup.every((check) => {
    const verdict = String(check?.conclusion || check?.state || '').toUpperCase();
    return GREEN_CHECK_VERDICTS.has(verdict);
  });
}

async function readPendingPullRequest(repoSpec, prNumber, { cwd, env } = {}) {
  return readPullRequest(prNumber,
    'number,title,body,commits,headRefOid,author,state,isDraft,baseRefName,baseRefOid,mergeable,mergeStateStatus,statusCheckRollup',
    { repoSpec, cwd, env });
}

const HANDOFF_POLICIES = new Set([PR_COMPLETIONS.MERGE_ON_GREEN, PR_COMPLETIONS.REVIEW_THEN_MERGE]);
const INVALID_HANDOFF = Symbol('invalid-handoff');
const CLEANUP_REQUIRES_RECOVERY = new Set([
  'receipt-checkout-locked', 'receipt-checkout-head-unverified', 'receipt-pr-head-changed',
  'pr-completion-human-handoff', 'checkout-head-changed', 'checkout-branch-changed',
  'checkout-lock-changed', 'checkout-primary', 'protected-branch',
]);

// An agent handoff (#12247) pins the coordinator to one reviewed head. A legacy
// PortOS-opened entry has no binding; a present-but-malformed one never merges.
function readHandoffBinding(entry) {
  if (!Object.hasOwn(entry, 'handoff')) return null;
  const binding = entry.handoff;
  return isPlainObject(binding) && /^[0-9a-f]{40}$/.test(binding.headSha)
    && typeof binding.repository === 'string' && binding.repository
    && typeof binding.agentId === 'string' && binding.agentId
    && HANDOFF_POLICIES.has(binding.prCompletion) ? binding : INVALID_HANDOFF;
}

// A handoff's recovery inherits its recorded review policy and roster: a CI
// fix or moved head is new, unreviewed code and must not ride the old verdict.
function followUpPolicy(entry, binding) {
  const roster = binding && isPlainObject(entry.followUp) ? entry.followUp : {};
  return {
    prCompletion: binding ? binding.prCompletion : PR_COMPLETIONS.MERGE_ON_GREEN,
    reviewers: Array.isArray(roster.reviewers) ? roster.reviewers : [],
    usernames: Array.isArray(roster.usernames) ? roster.usernames : [],
    optionalReviewers: Array.isArray(roster.optionalReviewers) ? roster.optionalReviewers : [],
    reviewerMaxRounds: isPlainObject(roster.reviewerMaxRounds) ? roster.reviewerMaxRounds : {},
  };
}

async function currentHandoffOwnerPolicy(binding, { recovery = false } = {}) {
  if (!binding) return null; // Legacy PortOS-opened entries have no task binding.
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  const task = binding.taskId && await getTaskById(binding.taskId).catch(() => null);
  if (!task || task.id !== binding.taskId) return { ownerDeferred: true };
  const metadata = task.metadata || {};
  if (prHeldForOperator(task) || resolvePrCompletion(metadata) !== binding.prCompletion) {
    return { ownerBlocked: 'The coordinating task completion policy changed; a fresh verified handoff is required' };
  }
  if (task.status === 'pending' || (recovery && task.status === 'in_progress')) return { ownerDeferred: true };
  if (!['in_progress', 'completed'].includes(task.status)) {
    return { ownerBlocked: `The coordinating task is ${task.status || 'unreadable'}` };
  }
  return null;
}

async function notifyPendingMergeTimeout(app, pending, reason, description = null) {
  const key = `${app.id}:${pending.prNumber}`;
  return replaceByMetadata('pendingMergeKey', key, {
    type: NOTIFICATION_TYPES.AGENT_WARNING,
    priority: PRIORITY_LEVELS.HIGH,
    title: `Pending PR #${pending.prNumber} needs attention`,
    description: description || (readHandoffBinding(pending)
      ? `PR polling needs attention after ${MAX_PENDING_MERGE_TICKS} checks because ${reason}. PortOS retains its pending-merge receipt and continues checking for recovery.`
      : `PortOS stopped polling this PR after ${MAX_PENDING_MERGE_TICKS} checks because ${reason}.`),
    link: pending.prUrl,
    metadata: { appId: app.id, pendingMergePrNumber: pending.prNumber, pendingMergeKey: key }
  }, n => n.metadata?.appId === app.id && n.metadata.pendingMergePrNumber === pending.prNumber).catch((err) => {
    console.error(`❌ Failed to notify about pending PR #${pending.prNumber}: ${err.message}`);
    return null;
  });
}

function withdrawUnqueuedPendingWarnings(app, keep = new Set()) {
  const pending = new Set(readPendingMergePrs(app).map(entry => entry?.prNumber));
  return removeByMetadata('appId', app.id, n => {
    const prNumber = n.metadata?.pendingMergePrNumber;
    return n.type === NOTIFICATION_TYPES.AGENT_WARNING && Number.isInteger(prNumber)
      && !pending.has(prNumber) && !keep.has(prNumber);
  }).catch((err) => console.error(`❌ Failed to withdraw pending PR warnings for app ${app.id}: ${err.message}`));
}

// A permanent cleanup hold needs a named task, not an invisible retry loop.
// Manual policy holds remain with their owner and never grant new authority.
async function recoverHeldCleanup(app, entry, binding) {
  if (entry.cleanup?.reason === 'pr-completion-human-handoff') return entry;
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  if (entry.cleanup?.recoveryTaskId) {
    const task = await getTaskById(entry.cleanup.recoveryTaskId).catch(() => null);
    return task?.status === 'completed' && !entry.cleanup.recoveryCompleted
      ? { ...entry, cleanup: { ...entry.cleanup, status: 'pending', retryAt: 0, recoveryCompleted: true } } : entry;
  }
  if (await currentHandoffOwnerPolicy(binding, { recovery: true })) return entry;
  const { loadState } = await import('../cos/cosState.js');
  const stateConfig = (await loadState().catch(() => null))?.config;
  if (stateConfig && stateConfig.autoApproveInvestigations !== true) return entry;
  const { addTask } = await import('../cos/cosTaskStore.js');
  const task = await addTask({
    description: `[Recovery] Prepare retained checkout for coordinator retirement: ${entry.prBranch} in ${app.name || app.id}`,
    app: app.id, priority: 'HIGH', isRecovery: true, useWorktree: false,
    metadata: { existingBranch: entry.prBranch, recoveryOrigin: { parentAgentId: binding.agentId,
      parentTaskId: binding.taskId, subsystem: 'repository-cleanup' } },
    context: `PR ${entry.prUrl} is MERGED at ${binding.headSha}; cleanup is still owned by its receipt.
Repository: ${app.repoPath}
Checkout: ${binding.worktreePath}
Retained reason: ${entry.cleanup.reason}
Repair only the blocker for this checkout and leave removal to the retirement service. Do not copy the checkout into an archive. Do not delete the checkout or refs yourself. Re-read live ownership, locks, head and completion policy. A merged clean checkout is removed in place; a dirty, unmerged, protected, or live-owned checkout stays. Never infer inactivity from an absent process or missing registry entry. Do not reopen or merge the PR, change the primary checkout, bypass unmanaged-location guards, remove another agent’s lock, or discard content. If retirement is not authorized, retain the checkout and record the exact owner, blocker and next step.`,
  }, 'user').catch(() => null);
  return task?.id ? { ...entry, cleanup: { ...entry.cleanup, recoveryTaskId: task.id } } : entry;
}

async function finishMergedReceipt(app, entry, binding) {
  const outcome = await retireMergedReceipt(app, entry, binding);
  // The run that opened this pull request ended before it merged.
  const agentId = binding?.agentId || entry.sourceAgentId;
  if (!outcome && agentId) {
    await loadLateBoundService('agentReleasedCompletion').then(({ finishReleasedCompletion }) => finishReleasedCompletion(agentId))
      .catch(error => console.warn(`⚠️ Completion of ${agentId} not settled after PR #${entry.prNumber} merged: ${error.message}`));
  }
  return outcome;
}

async function retireMergedReceipt(app, entry, binding) {
  // Legacy queue records did not bind a checkout. Their existing branch
  // reconciliation remains the cleanup owner; never infer a deletion target.
  if (!binding?.worktreePath) return null;
  const recoveryCompleted = entry.cleanup?.recoveryCompleted === true;
  const held = entry.cleanup?.status === 'held';
  if (held && (!recoveryCompleted || entry.cleanup.reason === 'pr-completion-human-handoff')) {
    return recoverHeldCleanup(app, entry, binding);
  }
  if (Date.now() < (entry.cleanup?.retryAt || 0)) return entry;
  const { retirePendingMergeCheckout } = await import('../heldCheckoutRecovery.js');
  const result = await retirePendingMergeCheckout({
    repoPath: app.repoPath, prUrl: entry.prUrl, expectedHeadSha: binding.headSha,
    release: { path: binding.worktreePath, head: binding.headSha, branch: entry.prBranch, locked: false, lockReason: null },
  }, { forgeAccount: app.forgeAccount ?? null }).catch(error => ({ ok: false, reason: error.message }));
  if (result.ok && result.branchDeleted) {
    console.log(`🧹 Pending PR #${entry.prNumber}: merged checkout removed`);
    return null;
  }
  if (result.reason === 'checkout-not-found') {
    console.log(`🧹 Pending PR #${entry.prNumber}: checkout already absent`);
    return null;
  }
  const attempts = (entry.cleanup?.attempts || 0) + 1;
  const reason = result.reason || result.branchRetainedReason || 'branch-retained';
  const requiresRecovery = CLEANUP_REQUIRES_RECOVERY.has(reason);
  const cleanup = { ...entry.cleanup, status: recoveryCompleted || requiresRecovery || attempts >= MAX_PENDING_MERGE_TICKS ? 'held' : 'pending',
    reason, attempts, retryAt: Date.now() + (recoveryCompleted ? RECOVERED_CLEANUP_RETRY_INTERVAL_MS : PENDING_MERGE_SWEEP_INTERVAL_MS),
    ...(result.archiveDir ? { archiveDir: result.archiveDir } : {}) };
  if (!entry.cleanup || (cleanup.status === 'held' && (!held || entry.cleanup.reason !== reason))) {
    const retryNote = recoveryCompleted
      ? 'PortOS retries retirement once a day after cleanup recovery.'
      : `Pending cleanup retries every 30 minutes, up to ${MAX_PENDING_MERGE_TICKS} attempts; held cleanup requires explicit recovery.`;
    await notifyPendingMergeTimeout(app, entry, null,
      `PR #${entry.prNumber} is merged. Its receipt still owns cleanup: ${reason}. The checkout stays until the retirement service removes a merged clean tree. ${retryNote}`);
  }
  return { ...entry, cleanup };
}

/**
 * Drive merge-only PortOS PRs on the sweep cadence. Green PRs are
 * merged without consuming an agent lane; only a classified CI failure or
 * merge conflict recreates the pre-existing merge-only follow-up agent. An
 * agent handoff (cosMergeHandoff.js) merges only its recorded head; a moved
 * head drops the binding and dispatches the recorded review/validation policy.
 */
export function processPendingMergePrs(app, { spendTicks = true, receipts = null } = {}) {
  return joinPendingMergeSweep(app?.id, () => runPendingMergePrs(app, { spendTicks, receipts }),
    { spendTicks, fullQueue: receipts === null });
}

// The timer sweep, the task-generator sweep and a receipt sweep can overlap:
// a caller joins the app's in-flight pass rather than double-escalating or
// double-merging the same entry. Registration is synchronous, so a pass started
// by one caller is visible to the next before either awaits. A caller joins the
// newest pass only if that pass covers what it needs (the whole queue, and a
// tick charge when it spends one); otherwise it runs after that pass, so a
// narrow receipt nudge never absorbs the 30-minute timer's full sweep.
function joinPendingMergeSweep(appId, start, { spendTicks = false, fullQueue = true } = {}) {
  if (!appId) return start();
  const tail = pendingMergeSweeps.get(appId);
  if (tail && (tail.fullQueue || !fullQueue) && (tail.spendTicks || !spendTicks)) return tail.promise;
  const entry = { spendTicks, fullQueue };
  entry.promise = (tail ? tail.promise.catch(() => null).then(start) : start()).finally(() => {
    if (pendingMergeSweeps.get(appId) === entry) pendingMergeSweeps.delete(appId);
  });
  pendingMergeSweeps.set(appId, entry);
  return entry.promise;
}

// Each per-entry step answers `{ outcome, tally }`: `outcome` is the entry to
// persist (`null` drops it) and `tally` holds the sweep counters it adds.
const NOT_ASSESSED = { reason: null, hold: null };

function addTally(result, tally) {
  for (const [counter, count] of Object.entries(tally)) result[counter] = (result[counter] || 0) + count;
}

async function validateHandoffBinding(entry, origin) {
  const binding = readHandoffBinding(entry);
  if (!binding || binding === INVALID_HANDOFF) return binding;
  const { repositoryKey } = await import('../mergeHandoffOwner.js');
  return binding.repository === repositoryKey(origin) ? binding : INVALID_HANDOFF;
}

// One spent cycle. At the budget a bound receipt stays queued in attention for
// recovery, while a legacy entry is dropped; both notify once.
async function advanceTicks(ctx, entry, base, binding, { reason, attention = reason }) {
  const next = { ...base, ticks: entry.ticks + ctx.charge };
  if (next.ticks < MAX_PENDING_MERGE_TICKS) return { outcome: next, tally: {} };
  if (!entry.attention) await notifyPendingMergeTimeout(ctx.app, entry, reason);
  return { outcome: binding ? { ...next, ticks: MAX_PENDING_MERGE_TICKS, attention } : null, tally: { timedOut: 1 } };
}

// An unreadable PR is still a cycle this entry spent pending, so it has to
// tick. A PR whose `gh pr view` fails PERMANENTLY (deleted PR, renamed repo,
// revoked token) would otherwise be re-queued unchanged forever:
// MAX_PENDING_MERGE_TICKS never fires, the entry leaks in apps.json, and we
// re-shell to `gh` on every cadence with nothing surfaced to the user. The
// cycle is both an error and a tick.
async function settleUnreadablePr(entry, binding, ctx) {
  const step = await advanceTicks(ctx, entry, entry, binding, {
    reason: 'it could not be read from the forge', attention: 'forge-unreadable',
  });
  return { outcome: step.outcome, tally: { ...step.tally, errors: 1 } };
}

// The owning task deferred (keep waiting) or refused (hold until a fresh
// verified handoff replaces this receipt).
async function holdForOwner(app, entry, binding, ownerBlocked, retained = entry) {
  if (ownerBlocked) await notifyPendingMergeTimeout(app, entry, null,
    `PR #${entry.prNumber} remains owned by task ${binding.taskId}: ${ownerBlocked}.`);
  return { outcome: ownerBlocked ? { ...retained, recoveryBlocked: ownerBlocked } : retained, tally: { waiting: 1 } };
}

async function escalatePrFailure(entry, binding, { failure, headMoved }, { app }) {
  try {
    const ownerPolicy = await currentHandoffOwnerPolicy(binding, { recovery: true });
    if (ownerPolicy) return await holdForOwner(app, entry, binding, ownerPolicy.ownerBlocked);
    const { spawnReviewLoopFollowUp } = await loadLateBoundService('agentWorktreeCleanup');
    const recovery = await spawnReviewLoopFollowUp({
      originalAgentId: entry.sourceAgentId || null,
      originalTask: entry.sourceTask,
      prUrl: entry.prUrl,
      prBranch: entry.prBranch,
      sourceWorkspace: app.repoPath,
      ...followUpPolicy(entry, binding),
    });
    if (recovery?.deferred) return { outcome: entry, tally: { waiting: 1 } };
    if (recovery?.blocked) {
      await notifyPendingMergeTimeout(app, entry, null,
        `PR #${entry.prNumber} remains owned by review task ${recovery.id}: ${recovery.blocked}. Resume that task after resolving the blocker; its worktree and exact-head merge gate are preserved.`);
      return { outcome: { ...entry, recoveryBlocked: recovery.blocked }, tally: {} };
    }
    if (!recovery?.id) return { outcome: { ...entry, attention: 'recovery-not-persisted' }, tally: { errors: 1 } };
    console.log(`🔁 Pending PR #${entry.prNumber}: ${failure}; coordinator ${recovery?.id || 'queued'}${recovery?.resumed ? ' resumed' : ''}`);
    if (!headMoved) return { outcome: null, tally: { escalated: 1 } };
    console.warn(`⚠️ Pending merge handoff for PR #${entry.prNumber} invalidated: head moved from the handed-off commit`);
    return { outcome: null, tally: { escalated: 1, invalidated: 1 } };
  } catch (err) {
    console.error(`❌ Failed to escalate PR #${entry.prNumber}: ${err.message}`);
    return { outcome: entry, tally: { errors: 1 } };
  }
}

// The last assessment withheld for this exact head and configuration. While
// neither has changed a retry cannot succeed, so the sweep skips the classifier
// run; the entry stays in attention.
async function unchangedAssessmentHold(entry, prView) {
  const held = entry.assessmentWithheld;
  if (!held) return null;
  const { getContributionAssessmentFingerprint } = await import('../untrustedContent.js');
  const policy = await getContributionAssessmentFingerprint().catch(() => null);
  return policy && held.policy === policy && String(prView.headRefOid || '').toLowerCase() === held.headSha ? held : null;
}

async function describeWithheldAssessment(assessment, expectedHeadSha) {
  const code = assessment.code || 'security-action-assessment-unavailable';
  const detail = assessment.cause ? `${code}: ${assessment.cause}` : code;
  // `message` is server-authored. A thrown error's message is not: it can
  // echo the contribution, so the assessment catch records only the code.
  const message = typeof assessment.message === 'string'
    ? assessment.message.replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
    : '';
  const reason = message ? `${detail} — ${message}` : detail;
  // Evidence, mutable-state, transport and provider-readiness failures can
  // clear on a retry of the same head; only a stable outcome of this head
  // under this configuration is cached.
  if (assessment.code !== 'security-action-assessment-withheld' || !STABLE_ASSESSMENT_CAUSES.has(assessment.cause)) {
    return { reason, hold: null };
  }
  const { getContributionAssessmentFingerprint } = await import('../untrustedContent.js');
  const policy = await getContributionAssessmentFingerprint().catch(() => null);
  return { reason, hold: policy ? { headSha: String(expectedHeadSha).toLowerCase(), code: detail, policy, reason } : null };
}

// Answers the merge attempt (or owner policy) plus
// the withheld-assessment evidence the settle path records.
async function mergeAssessedHead(entry, binding, { app, origin, repoSpec, forgeExec }) {
  const currentPr = await readPendingPullRequest(repoSpec, entry.prNumber, forgeExec);
  if (!currentPr || !isPendingMergeReady(currentPr)) {
    return { merge: { success: false, error: 'Current head is not merge-ready' }, assessed: NOT_ASSESSED };
  }
  const expectedHeadSha = binding ? binding.headSha : currentPr.headRefOid;
  if (String(currentPr.headRefOid || '').toLowerCase() !== String(expectedHeadSha).toLowerCase()) {
    return { merge: { success: false, error: 'Current head is not the handed-off head' }, assessed: NOT_ASSESSED };
  }
  const { assessPullRequestForAction } = await import('../prReviewerSecurity.js');
  const readDiff = () => readPullRequestDiff(
    (args) => execGh(args, undefined, { ...forgeExec, backoffKey: repoSpec }), entry.prNumber, repoSpec,
  ).catch(() => null);
  const assessment = await assessPullRequestForAction({
    pr: currentPr, diff: await readDiff(), repoFullName: origin.fullName,
    readPr: () => readPendingPullRequest(repoSpec, entry.prNumber, forgeExec),
    readDiff,
    readIssue: async (number) => safeJSONParse(await execGh([
      'api', '--hostname', githubApiHost(origin.host), `repos/${origin.fullName}/issues/${number}`,
    ], undefined, { ...forgeExec, backoffKey: repoSpec }).catch(() => null), null),
  }).catch(() => ({ ok: false, code: 'security-action-assessment-error' }));
  const assessed = assessment.ok ? NOT_ASSESSED : await describeWithheldAssessment(assessment, expectedHeadSha);
  // Re-read the durable owner's policy after remote assessment and
  // immediately before merge. Waiting CI is not authority to
  // ignore a later manual hold or a changed review requirement.
  const ownerPolicy = await currentHandoffOwnerPolicy(binding);
  if (ownerPolicy) return { merge: ownerPolicy, assessed };
  const merge = assessment.ok
    ? await mergePR(app.repoPath, entry.prNumber, {
      forgeAccount: app?.forgeAccount || null, expectedHeadSha,
    }).catch((err) => ({ success: false, error: err.message }))
    : { success: false, error: assessed.reason };
  return { merge, assessed };
}

// Answers `{ step }` when the entry is finished this sweep, otherwise
// `{ assessed }` for the settle path.
async function attemptMerge(entry, binding, prView, ctx) {
  const ownerPolicy = await currentHandoffOwnerPolicy(binding);
  if (ownerPolicy) return { step: await holdForOwner(ctx.app, entry, binding, ownerPolicy.ownerBlocked) };
  // GitHub's required checks on the merge ref are the merge gate; the merge is
  // pinned to the handed-off (or assessed) head. A local merged-tree guard is
  // an opt-in diagnostic, never a precondition.
  const { merge, assessed } = await mergeAssessedHead(entry, binding, ctx);
  if (merge.ownerDeferred || merge.ownerBlocked) {
    const held = assessed.hold ? { ...entry, assessmentWithheld: assessed.hold } : entry;
    return { step: await holdForOwner(ctx.app, entry, binding, merge.ownerBlocked, held) };
  }
  if (merge.success) {
    return { step: { outcome: await finishMergedReceipt(ctx.app, entry, binding), tally: { merged: 1 } } };
  }
  console.error(`❌ Deterministic merge failed for PR #${entry.prNumber}: ${merge.error || 'unknown error'}`);
  return { assessed };
}

// Merge a ready PR, otherwise spend a tick toward the budget.
async function mergeOrSettle(entry, binding, prView, ctx) {
  const ready = isPendingMergeReady(prView);
  const cachedHold = ready ? await unchangedAssessmentHold(entry, prView) : null;
  let assessed = { reason: cachedHold?.reason, hold: cachedHold };
  if (ready && !cachedHold) {
    const attempt = await attemptMerge(entry, binding, prView, ctx);
    if (attempt.step) return attempt.step;
    assessed = attempt.assessed;
  }
  const { assessmentWithheld: _previous, ...settled } = entry;
  const reason = String(prView.state || '').toUpperCase() !== 'OPEN'
    ? `it is ${String(prView.state).toLowerCase()} rather than open`
    : assessed.reason || 'CI or mergeability did not settle';
  return advanceTicks(ctx, entry, assessed.hold ? { ...settled, assessmentWithheld: assessed.hold } : settled, binding, { reason });
}

async function processReadablePr(entry, binding, prView, ctx) {
  const state = String(prView.state || '').toUpperCase();
  if (state === 'MERGED') return { outcome: await finishMergedReceipt(ctx.app, entry, binding), tally: {} };
  if (state === 'CLOSED') {
    if (!binding) return { outcome: null, tally: {} };
    if (entry.recoveryBlocked !== 'pr-closed-unmerged') await notifyPendingMergeTimeout(ctx.app, entry, null,
      `PR #${entry.prNumber} was closed without merging. Its receipt retains the branch and checkout; explicit disposition is required.`);
    return { outcome: { ...entry, recoveryBlocked: 'pr-closed-unmerged' }, tally: {} };
  }
  // A refused owner/policy or exhausted budget remains refused even if CI
  // later turns green. Only a fresh verified handoff replaces this receipt.
  if (entry.recoveryBlocked) return { outcome: entry, tally: {} };
  // A head other than the one handed off was never validated by that run:
  // drop the binding and dispatch fresh validation/review rather than merge.
  const headMoved = binding && String(prView.headRefOid || '').toLowerCase() !== binding.headSha;
  const failure = headMoved ? 'head-moved' : classifyPrFailure(prView);
  if (failure) return escalatePrFailure(entry, binding, { failure, headMoved }, ctx);
  return mergeOrSettle(entry, binding, prView, ctx);
}

const isMergedTreeRefusal = value => typeof value === 'string' && value.startsWith('merged-tree-');

// Receipts persisted before #14184 may hold a merged-tree preparation turn and
// refusals only that guard produced. Release the turn and drop those refusals
// so the receipt proceeds on its remaining gates; other holds stay.
function retireLegacyMergeGuardState(entry) {
  if (!entry.mergePreparationKey && !entry.mergedTreeGuard
    && !isMergedTreeRefusal(entry.recoveryBlocked) && !isMergedTreeRefusal(entry.attention)) return entry;
  const { mergePreparationKey: _turn, mergedTreeGuard: _guard, ...rest } = entry;
  if (isMergedTreeRefusal(rest.recoveryBlocked)) delete rest.recoveryBlocked;
  if (isMergedTreeRefusal(rest.attention)) delete rest.attention;
  return rest;
}

async function prefetchPendingMergeEntry(stored, ctx) {
  if (Date.now() < (stored.cleanup?.retryAt || 0)) return { stored, skipped: true };
  const entry = retireLegacyMergeGuardState(stored);
  const binding = await validateHandoffBinding(entry, ctx.origin);
  if (binding === INVALID_HANDOFF) return { stored, entry, binding };
  const prView = await readPendingPullRequest(ctx.repoSpec, entry.prNumber, ctx.forgeExec);
  return { stored, entry, binding, prView };
}

async function processPendingMergeEntry({ stored, skipped, entry, binding, prView }, ctx) {
  if (skipped) return { outcome: stored, tally: {} };
  if (binding === INVALID_HANDOFF) {
    if (!entry.recoveryBlocked) await notifyPendingMergeTimeout(ctx.app, entry, null,
      'PortOS will not merge this handed-off PR: its recorded head/policy binding is unreadable or names another repository. Verify the PR and merge or re-dispatch it.');
    return { outcome: { ...entry, recoveryBlocked: 'handoff-binding-unreadable' }, tally: { invalidated: 1 } };
  }
  if (!prView) return settleUnreadablePr(entry, binding, ctx);
  const step = await processReadablePr(entry, binding, prView, ctx);
  return { outcome: step.outcome, tally: { checked: 1, ...step.tally } };
}

async function runPendingMergePrs(app, { spendTicks, receipts = null }) {
  // Reconcile against the entire live queue, even for empty or receipt-only
  // sweeps. Read it under the queue's write lock so a new receipt is preserved.
  // The caller's snapshot may predate earlier apps' gh sweeps, so the fresh
  // read taken under the write lock owns the queue and the sweep context.
  let freshApp = app;
  if (app?.id) await queuePendingMergeWrite(async () => {
    const current = await getAppById(app.id);
    if (current) {
      freshApp = current;
      await withdrawUnqueuedPendingWarnings(current);
    }
  });
  const pending = readPendingMergePrs(freshApp).map(normalizePendingMerge).filter(Boolean)
    .filter(entry => receipts === null || (entry.handoff?.receiptId && receipts.includes(entry.handoff.receiptId)));
  if (pending.length === 0) return { ok: true, checked: 0, merged: 0, escalated: 0, timedOut: 0 };

  const origin = await getOriginInfo(freshApp?.repoPath).catch(() => null);
  const repoSpec = githubRepoSpec(origin);
  if (!repoSpec) return { ok: false, reason: 'not-a-github-repo' };

  // Run gh as the account THIS app's repo needs, not gh's ambient active login
  // (#7540) — mirrors appPullRequests.fetchGithubPullRequests.
  const forgeExec = await resolveForgeExecOptions(freshApp?.repoPath, { forgeAccount: freshApp?.forgeAccount });

  // Skip rather than poll every pending PR into an `errors` count we can't act on.
  const forge = await ensureForgeReachable('merge-queue', {
    hostname: githubApiHost(origin.host),
    ...(forgeExec.customEnv ? { env: forgeExec.customEnv } : {}),
  });
  if (!forge.ok) return { ok: false, reason: 'forge-unreachable', forgeStatus: forge.status };

  const ctx = { app: freshApp, origin, repoSpec, forgeExec, charge: spendTicks ? 1 : 0 };
  const outcomes = new Map();
  const withheldGenerations = new Map();
  const timedOut = new Set();
  const result = { ok: true, checked: 0, merged: 0, escalated: 0, invalidated: 0, timedOut: 0, errors: 0 };

  // Pre-fetch read-only PR views with bounded concurrency, then apply merges,
  // escalations, and checkout retirements sequentially in original queue order
  // so mutating operations on the same repository never race.
  const prefetched = await mapWithConcurrency(pending, PENDING_MERGE_PR_READ_CONCURRENCY,
    (stored) => prefetchPendingMergeEntry(stored, ctx));

  for (const prepared of prefetched) {
    const key = pendingMergeKey(prepared.stored);
    withheldGenerations.set(key, assessmentHoldGeneration);
    const { outcome, tally } = await processPendingMergeEntry(prepared, ctx);
    outcomes.set(key, outcome);
    if (tally.timedOut) timedOut.add(prepared.stored.prNumber);
    addTally(result, tally);
  }

  await mutatePendingMergePrs(app.id, (current) => current.flatMap((entry) => {
    const observed = pending.find(item => pendingMergeKey(item) === pendingMergeKey(entry));
    // A new receipt can arrive while a sweep waits on GitHub or recovery. It
    // owns its new head; an old sweep must not delete or overwrite that work.
    if (!observed || JSON.stringify(observed) !== JSON.stringify(entry)) return [entry];
    const outcomeKey = pendingMergeKey(entry);
    let outcome = outcomes.get(outcomeKey);
    if (outcome?.assessmentWithheld && withheldGenerations.get(outcomeKey) !== assessmentHoldGeneration) {
      const { assessmentWithheld: _stale, ...withoutHold } = outcome;
      outcome = withoutHold;
    }
    return outcome === undefined ? [entry] : outcome ? [outcome] : [];
  }), async (current) => {
    // A newly raised legacy timeout remains visible until the next pass.
    await withdrawUnqueuedPendingWarnings(current, timedOut);
  });
  return result;
}

/**
 * Drain every app's pending merge-only PRs.
 *
 * `queuePendingMerge` is written from the agent-completion path whenever a
 * merge-on-green PR is opened, so the drain runs on its own timer and never
 * depends on a scheduled task being enabled: an unread list would leave green
 * PRs open forever at `ticks: 0`, and the `MAX_PENDING_MERGE_TICKS` escape
 * hatch would never fire.
 *
 * Called from the CoS evaluation tick and the `cos-pending-merge-sweep` timer.
 * Never throws: each app is swept independently and a failure is returned in
 * `failures`, so one unreachable forge can't stall the caller.
 *
 * @returns {Promise<{checked: number, merged: number, escalated: number,
 *   timedOut: number, failures: number}>}
 */
export async function sweepPendingMergePrs() {
  const totals = { checked: 0, merged: 0, escalated: 0, timedOut: 0, failures: 0 };
  const apps = await getActiveApps().catch(() => []);
  const results = await mapWithConcurrency(apps, PENDING_MERGE_APP_CONCURRENCY, async (app) => {
    try {
      return { app, result: await processPendingMergePrs(app) };
    } catch (err) {
      return { app, result: { ok: false, reason: err.message } };
    }
  });
  for (const { app, result } of results) {
    if (!result?.ok) {
      totals.failures += 1;
      console.log(`⚠️ Pending-merge sweep failed for ${app.name}: ${result?.reason || 'unknown error'}`);
      continue;
    }
    totals.checked += result.checked || 0;
    totals.merged += result.merged || 0;
    totals.escalated += result.escalated || 0;
    totals.timedOut += result.timedOut || 0;
  }
  return totals;
}

/**
 * One immediate pass over an app right after a handoff receipt (#12247), so a
 * head whose CI already settled merges now instead of at the next 30-minute
 * timer. It spends no tick budget — the receipt is not a cadence cycle — and
 * never throws: the timer sweep remains the owner of every queued entry.
 */
export function _sweepPendingMergeApp(appId) {
  const inFlight = pendingMergeSweeps.get(appId)?.promise;
  if (!inFlight) return receiptSweep(appId);
  // That pass read the queue before this receipt was written: reload it once the
  // pass settles. Receipts arriving meanwhile share the one follow-up pass.
  if (!pendingMergeResweeps.has(appId)) {
    pendingMergeResweeps.set(appId, inFlight.catch(() => null).then(() => {
      pendingMergeResweeps.delete(appId);
      return receiptSweep(appId);
    }));
  }
  return pendingMergeResweeps.get(appId);
}

function receiptSweep(appId) {
  return joinPendingMergeSweep(appId, async () => {
    // A timer sweep may join this pass, so it answers in the same result shape.
    const app = await getAppById(appId);
    return app ? runPendingMergePrs(app, { spendTicks: false }) : { ok: false, reason: 'app-not-found' };
  }, { spendTicks: false, fullQueue: true }).catch((err) => {
    console.error(`❌ Receipt pending-merge sweep failed for app ${appId}: ${err.message}`);
    return null;
  });
}

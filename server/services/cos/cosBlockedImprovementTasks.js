/** Settle failed claim and improvement runs when their issue closes or their coordinator is due again. */

import { isTruthyMeta } from '../../lib/metadataFlags.js';
import { explicitPrCompletion, PR_COMPLETIONS } from '../../lib/prDisposition.js';
import { hasClaimFlowContract } from '../../lib/claimFlowTaskTypes.js';
import { RELEASE_REMEDIATION_REQUIRED } from '../../lib/agent/agentOutcome.js';
import { NON_AUTO_RETRY_BLOCK_CATEGORIES, TASK_BLOCKED_WAIT_CATEGORY } from '../../lib/taskBlockCategories.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { safeJSONParse } from '../../lib/fileUtils.js';
import { expandHome } from '../../lib/paths.js';
import { resolveAppForgeTarget } from '../../lib/workTracker.js';
import { resolveForgeExecOptions } from '../forgeExecOptions.js';
import { execGh } from '../github/github.js';
import { RECURRING_IMPROVEMENT_COORDINATOR_TYPES } from '../taskTypeHooks.js';
import { isBlockedClaimIssueClosed, resolveBlockedClaimIssues } from '../blockedClaimIssue.js';
import { isRecoveryTask } from '../recoveryTasks.js';
import { isFailureBlockedImprovement, improvementTaskType } from './cosImprovementQueuePolicy.js';
import { updateTask } from './cosTaskStore.js';

const BLOCKED_CLAIM_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MAX_CONCURRENT_CLAIM_CHECKS = 4;
const nextIssueCheck = new Map();

function isSettleableFailureBlock(metadata = {}) {
  const category = metadata.blockedCategory;
  return !metadata.blocker && category !== RELEASE_REMEDIATION_REQUIRED
    && (category === 'task-recovery-exhausted' || !NON_AUTO_RETRY_BLOCK_CATEGORIES.has(category));
}

function canSettleFailedImprovement(task) {
  return isFailureBlockedImprovement(task) && !isRecoveryTask(task) && isSettleableFailureBlock(task.metadata);
}

/**
 * A claim's goal is its issue, whichever queue created the task: a pinned
 * "claim #N and ship it" from the Issues page is a user task with no
 * improvement type, yet it is just as moot once the issue closes.
 */
// A generic project claim block is not necessarily waiting on CI. Before a
// cooldown spends another agent or a spent budget leaves a permanent hold,
// verify branch/issue evidence. Human decisions and explicit delivery waits
// retain their existing owners. A generic approval hold can only become moot
// if the exact work was independently merged and all its claims retired; this
// check never grants the declined permission or resumes that operation.
function canVerifyBlockedProjectClaim(task, taskType = 'internal') {
  const m = task?.metadata || {};
  const approvalHold = m.blockedCategory === 'task-approval' && m.deliveryDecisionAgentId
    && m.taskOutcome?.status === 'blocked' && m.taskOutcome.recovery?.mode === 'approval'
    && !m.taskOutcome.recovery.code;
  return taskType === 'internal' && task?.status === 'blocked'
    && (approvalHold || m.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY
      || m.blockedCategory === 'task-recovery-exhausted' && m.deliveryDecisionAgentId && m.taskOutcome?.status === 'blocked')
    && hasClaimFlowContract(task) && !isRecoveryTask(task) && !m.blocker && !m.githubCiWait
    && (approvalHold || !m.taskOutcome?.recovery)
    && !isTruthyMeta(task.approvalRequired) && !isTruthyMeta(m.approvalRequired)
    && explicitPrCompletion(task) !== PR_COMPLETIONS.LEAVE_OPEN;
}

function canSettleBlockedClaim(task, taskType = 'user') {
  if (task.status !== 'blocked' || isRecoveryTask(task) || !hasClaimFlowContract(task)) return false;
  const m = task.metadata || {};
  if (m.blockedCategory === TASK_BLOCKED_WAIT_CATEGORY || m.blockedCategory === 'task-approval'
    || taskType === 'internal' && m.blockedCategory === 'task-recovery-exhausted' && m.deliveryDecisionAgentId) {
    return canVerifyBlockedProjectClaim(task, taskType);
  }
  if (m.blockedCategory === 'user-terminated') return false;
  return isSettleableFailureBlock(task.metadata);
}

async function updateInactiveBlockedTask(task, updates, now, taskType) {
  const updated = await updateTask(task.id, updates, taskType, {
    now,
    expectedStatus: 'blocked',
    expectedTask: { metadata: task.metadata },
    recoveryOwner: { requireInactive: true },
    suppressCompletionWake: true,
  });
  return updated?.status === (updates.status ?? 'blocked') && !updated.statusChanged && !updated.error ? updated : null;
}

async function settleBlockedImprovement(task, taskOutcome, taskOutcomeNote, now, taskType = 'internal') {
  return updateInactiveBlockedTask(task, { status: 'completed', metadata: { taskOutcome, taskOutcomeNote } }, now, taskType);
}

/**
 * Complete blocked claim tasks whose every bound issue is closed.
 * `taskType` names the store `tasks` came from ('internal' or 'user').
 */
export async function settleClosedBlockedClaims(tasks, appsById, now, taskType = 'internal') {
  for (const [id, nextAt] of nextIssueCheck) {
    if (nextAt <= now) nextIssueCheck.delete(id);
  }
  const closed = await mapWithConcurrency(tasks, MAX_CONCURRENT_CLAIM_CHECKS, async task => {
    let app = appsById.get(task.metadata?.app);
    if (!app || !canSettleBlockedClaim(task, taskType) || nextIssueCheck.has(task.id)) return null;
    const verifiedDelivery = canVerifyBlockedProjectClaim(task, taskType);
    nextIssueCheck.set(task.id, Date.now() + BLOCKED_CLAIM_CHECK_INTERVAL_MS);
    // A fork-scoped claim retains its own repository authority when settling a
    // blocked issue; a same-number upstream issue cannot settle it.
    if (task.metadata.contributionModeAtQueue === 'origin' && task.metadata.contributionTargetAtQueue) {
      const { resolvePinnedForkOperationApp } = await import('../managedAppRepositories.js');
      app = await resolvePinnedForkOperationApp(app, task.metadata).catch(() => null);
      if (!app) return null;
    }
    const { blockedIssues, blockedIssue } = task.metadata;
    // An existing stamp already binds its issue set and repository. Only unstamped tasks use history.
    let issues = blockedIssues ?? (blockedIssue ? [blockedIssue] : null);
    if (verifiedDelivery) {
      // A stale stamp cannot hide a sibling claim recorded by an earlier run.
      const fresh = await resolveBlockedClaimIssues(task, app).catch(() => []);
      if (!fresh.length || issues && (!Array.isArray(issues) || issues.some(issue => !fresh.some(row => row.number === issue.number && row.repo === issue.repo)))) return null;
      issues = fresh;
    } else if (!issues) {
      issues = await resolveBlockedClaimIssues(task, app).catch(() => []);
      if (!issues.length) return null;
      // Guard the backfill against a newer block or an owner that resumed while history was read.
      task = await updateInactiveBlockedTask(task, { metadata: { blockedIssues: issues } }, now, taskType);
      if (!task) return null;
    }
    if (!Array.isArray(issues) || !issues.length) return null;
    for (const issue of issues) {
      if (!await isBlockedClaimIssueClosed(app, issue).catch(() => false)) return null;
    }
    if (verifiedDelivery) {
      const { verifyRetiredBlockedClaim } = await import('./blockedClaimRetirementEvidence.js');
      if (!await verifyRetiredBlockedClaim(task, app, issues)) return null;
    }
    const numbers = issues.map(({ number }) => `#${number}`).join(', ');
    const note = issues.length === 1 ? `Issue ${numbers} is closed.` : `Issues ${numbers} are closed.`;
    const approvalNote = task.metadata.blockedCategory === 'task-approval'
      ? ' The approval hold became moot; no permission was granted and no held operation was retried.' : '';
    return { task, note: verifiedDelivery ? `${note} Historical claims were merged and their checkout and refs are gone.${approvalNote}` : note };
  });
  const settled = new Set();
  for (const { task, note } of closed.filter(Boolean)) {
    if (await settleBlockedImprovement(task, 'moot', note, now, taskType)) settled.add(task.id);
  }
  return settled;
}

/** Health checks run even when no improvement cron is due. Limit the fresh
 * project-claim probes; the existing per-task cadence also covers cron evaluation.
 */
export async function settleBlockedProjectClaims(now = Date.now()) {
  const [{ getAllTasks }, { getActiveApps }] = await Promise.all([import('./cosTaskStore.js'), import('../apps.js')]);
  const { cos } = await getAllTasks();
  const eligible = (cos?.tasks || []).filter(task => canVerifyBlockedProjectClaim(task) && (nextIssueCheck.get(task.id) || 0) <= now);
  if (!eligible.length) return new Set();
  const apps = await getActiveApps();
  const appsById = new Map(apps.map(app => [app.id, app]));
  const candidates = eligible.filter(task => appsById.has(task.metadata.app)).slice(0, MAX_CONCURRENT_CLAIM_CHECKS);
  return settleClosedBlockedClaims(candidates, appsById, now);
}

/**
 * The user queue never reaches the improvement tick, so the evaluation loop
 * settles its pinned claims here with the same guards and recheck interval.
 */
export async function settleClosedBlockedUserClaims(userTaskData, now = Date.now()) {
  const blocked = (userTaskData?.grouped?.blocked || []).filter(canSettleBlockedClaim);
  if (!blocked.length) return new Set();
  const { getActiveApps } = await import('../apps.js');
  const apps = await getActiveApps().catch(() => []);
  return settleClosedBlockedClaims(blocked, new Map(apps.map(app => [app.id, app])), now, 'user');
}

const REVIEW_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const MAX_REVIEW_CHECKS_PER_TICK = 8;
const nextReviewCheck = new Map();

function withheldReviewBinding(task) {
  const metadata = task.metadata || {};
  const pipeline = metadata.pipeline;
  const scan = pipeline?.securityScan;
  if (task.status !== 'blocked' || metadata.analysisType !== 'pr-reviewer'
    || metadata.blockedCategory !== 'public-review-no-cleared-prs'
    || metadata.blocker || metadata.resumeWorktreePath || metadata.deliveryRecovery || isRecoveryTask(task)
    || pipeline?.currentStage !== 1 || scan?.completed !== true || scan.noActionsTaken !== true
    || scan.status !== 'findings' || scan.safePrCount !== 0 || scan.reports?.length !== 1) return null;
  const report = scan.reports[0];
  if (!Number.isSafeInteger(report?.number) || report.number < 1
    || !/^[a-f0-9]{40}$/.test(report.headRefOid || '') || report.safe !== false || report.passed !== false
    || !scan.repoFullName || !scan.defaultBranch || !report.url
    || (pipeline.sweepPullRequest != null && pipeline.sweepPullRequest !== report.number)
    || (metadata.targetPullRequest != null && metadata.targetPullRequest !== report.number)
    || (metadata.issueWatcher?.repoFullName && metadata.issueWatcher.repoFullName !== scan.repoFullName)) return null;
  return { repoFullName: scan.repoFullName, defaultBranch: scan.defaultBranch, number: report.number, headRefOid: report.headRefOid, url: report.url };
}

/** Retire a legacy security hold only on the exact closed GitHub PR revision.
 * This is a status-only check: do not fetch contribution text, retry review,
 * or turn the preserved screening evidence into a passing verdict.
 */
export async function settleClosedWithheldReviews(tasks, appsById, now) {
  for (const [key, nextAt] of nextReviewCheck) {
    if (nextAt <= now) nextReviewCheck.delete(key);
  }
  const groups = new Map();
  for (const task of tasks) {
    const binding = withheldReviewBinding(task);
    const app = appsById.get(task.metadata?.app);
    if (!binding || !app?.repoPath) continue;
    const key = JSON.stringify([app.id, binding.repoFullName, binding.defaultBranch, binding.number, binding.headRefOid, binding.url]);
    if (nextReviewCheck.has(key)) continue;
    if (!groups.has(key)) {
      if (groups.size >= MAX_REVIEW_CHECKS_PER_TICK) continue;
      groups.set(key, { app, binding, tasks: [] });
    }
    groups.get(key).tasks.push(task);
  }
  const settled = new Set();
  for (const key of groups.keys()) nextReviewCheck.set(key, now + REVIEW_CHECK_INTERVAL_MS);
  await mapWithConcurrency([...groups.values()], MAX_CONCURRENT_CLAIM_CHECKS, async group => {
    const { app, binding } = group;
    const repoPath = expandHome(app.repoPath);
    let result;
    try {
      const { tracker, target } = await resolveAppForgeTarget(app, { repoPath });
      if (tracker !== 'github' || target?.forge !== 'github' || !target.webHost
        || target.fullName !== binding.repoFullName
        || binding.url !== `https://${target.webHost}/${target.fullName}/pull/${binding.number}`) return;
      const options = await resolveForgeExecOptions(repoPath, { forgeAccount: app.forgeAccount });
      const raw = await execGh(['pr', 'view', String(binding.number), '--repo', target.repoSpec,
        '--json', 'number,state,url,headRefOid,baseRefName'], 10_000, options);
      result = safeJSONParse(raw, null);
    } catch {
      return;
    }
    if (result?.number !== binding.number || result.url !== binding.url || result.headRefOid !== binding.headRefOid
      || result.baseRefName !== binding.defaultBranch || !['MERGED', 'CLOSED'].includes(result.state)) return;
    const note = `Review withheld; no review was posted by this task. PR #${binding.number} was ${result.state.toLowerCase()} independently at the screened revision. The original guard receipt is preserved.`;
    for (const task of group.tasks) {
      try {
        if (await settleBlockedImprovement(task, 'withheld', note, now)) settled.add(task.id);
      } catch {
        console.warn(`⚠️ Could not record withheld review resolution for task ${task.id}; the task is retained`);
      }
    }
  });
  return settled;
}

export async function settleDueBlockedCoordinators(tasks, dueTypesByApp, now) {
  const settled = new Set();
  for (const task of tasks) {
    const type = improvementTaskType(task);
    const metadata = task.metadata || {};
    if (!RECURRING_IMPROVEMENT_COORDINATOR_TYPES.has(type) || !dueTypesByApp.get(metadata.app || null)?.has(type)
      || !canSettleFailedImprovement(task) || metadata.resumeWorktreePath || metadata.deliveryRecovery) continue;
    if (await settleBlockedImprovement(task, 'superseded', 'The next scheduled run is due.', now)) {
      settled.add(task.id);
    }
  }
  return settled;
}

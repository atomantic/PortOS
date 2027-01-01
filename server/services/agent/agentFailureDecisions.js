/** Resolve retry, hold and escalation decisions for failed or undelivered tasks. */

import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { emitLog } from '../cos/cosEvents.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { TASK_BLOCKED_WAIT_CATEGORY } from '../../lib/taskBlockCategories.js';
import { HOST_WAIT_RECHECK_MS, nativeFileNotificationsUnavailable } from '../nativeWatchHealth.js';
import { clearedRetryHoldMetadata, retryHoldMetadata } from '../../lib/taskRetryHold.js';
import { isReleaseTask, postReleaseCheckpoint, RELEASE_REMEDIATION_REQUIRED } from '../../lib/agent/agentOutcome.js';

import { maybeCreateInvestigationTask } from './agentInvestigationTasks.js';

// Max retries before blocking a task
export const MAX_TASK_RETRIES = 3;
const FIRST_BLOCK_WAIT_MS = 15 * 60_000;
const NEXT_BLOCK_WAIT_MS = 60 * 60_000;

/**
 * Pure decision logic for {@link resolveFailedTaskUpdate} — no I/O, and no clock
 * beyond the injectable `now`.
 *
 * Decides whether a failed task should be blocked or held for retry, the metadata
 * fields to merge over `task.metadata` (the failure/blocked timestamps stay with
 * the async wrapper; the retry hold's own stamp is part of the marker pair, so it
 * is written here from the injected `now` rather than split across two files), and
 * the analysis to hand to an investigation task. Extracted so the branching can be
 * unit-tested directly (see `agentErrorAnalysis.test.js`) instead of through a
 * drift-prone inline copy. Whether an investigation task is actually created stays
 * the sole concern of {@link maybeCreateInvestigationTask}.
 *
 * `in_progress` is the RETRY status, not a typo: a retryable failure is held
 * non-spawnable until its resume pointer is resolved (#3373, lib/taskRetryHold.js).
 * `agentId` is stamped INTO that hold so only the run that armed it can release it.
 *
 * @returns {{
 *   status: 'blocked'|'in_progress',
 *   investigationAnalysis: object|null,
 *   metadataUpdates: { failureCount?: number, lastErrorCategory?: string, [k: string]: unknown }
 * }}
 */
export function resolveFailedTaskDecision(task, errorAnalysis, { agentId = null, now = Date.now() } = {}) {
  if (errorAnalysis?.category === 'permission-denied' && errorAnalysis.completionReason === 'permission-prompt-loop') {
    const reason = errorAnalysis.message;
    return { status: 'blocked', investigationAnalysis: null, metadataUpdates: {
      failureCount: (Number(task.metadata?.failureCount) || 0) + 1,
      lastErrorCategory: 'permission-denied', blockedCategory: 'task-approval',
      blockedReason: reason, deliveryDecisionAgentId: agentId,
      taskOutcome: { status: 'blocked', reason, recovery: { mode: 'approval', options: [
        'Inspect the requested operation and continue the retained work only within verified permissions.',
        'Leave the operation held and preserve the work without further automatic attempts.',
      ] } },
    } };
  }
  // A PERMANENT failure (#6124) re-fails identically on every re-dispatch — a
  // pipeline stage whose agent finished with no parseable output has nothing a
  // retry could read differently. Block on the FIRST occurrence, ahead of the
  // actionable branch, and file NO investigation task: an investigation agent
  // is another unbounded spawn against a cause the block already names.
  if (errorAnalysis?.permanent || ['content-refusal', 'content-filtered'].includes(errorAnalysis?.category)) {
    return {
      status: 'blocked',
      investigationAnalysis: null,
      metadataUpdates: {
        failureCount: (Number(task.metadata?.failureCount) || 0) + 1,
        lastErrorCategory: errorAnalysis.category || 'unknown',
        blockedReason: errorAnalysis.message || 'The run failed permanently and will not be retried',
        blockedCategory: errorAnalysis.category || 'permanent-failure'
      }
    };
  }

  // Actionable errors get blocked immediately. The investigation task (created
  // by the wrapper unless the failure is an API-access error) gets the original
  // analysis verbatim.
  if (errorAnalysis?.actionable) {
    return {
      status: 'blocked',
      investigationAnalysis: errorAnalysis,
      metadataUpdates: {
        blockedReason: errorAnalysis.message,
        blockedCategory: errorAnalysis.category
      }
    };
  }

  // Non-actionable errors: track retry count and block once the task has either
  // failed too many times in a row or spawned too many agents in total.
  const failureCount = (Number(task.metadata?.failureCount) || 0) + 1;
  const totalSpawns = Number(task.metadata?.totalSpawnCount) || 0;
  const lastErrorCategory = errorAnalysis?.category || 'unknown';

  if (totalSpawns >= MAX_TOTAL_SPAWNS || failureCount >= MAX_TASK_RETRIES) {
    const blockedAnalysis = {
      ...(errorAnalysis || {}),
      message: `Task failed ${failureCount} times: ${errorAnalysis?.message || 'unknown error'}`,
      suggestedFix: `The task has failed ${failureCount} times. The latest failure was classified as ${lastErrorCategory}. ${errorAnalysis?.suggestedFix || 'Investigate agent output logs.'}`,
      category: lastErrorCategory
    };
    return {
      status: 'blocked',
      investigationAnalysis: blockedAnalysis,
      metadataUpdates: {
        failureCount,
        lastErrorCategory,
        blockedReason: `Max retries exceeded (${failureCount}/${MAX_TASK_RETRIES}): ${lastErrorCategory}`,
        blockedCategory: lastErrorCategory
      }
    };
  }

  // Retry: propagate compaction hints for retry prompt injection.
  //
  // The retry is NOT made spawnable here (#3373). The status stays `in_progress`
  // and the task carries the retry-hold marker, because the resume pointer that
  // lets this retry adopt the branch its dead run left behind can only be resolved
  // after `cleanupAgentWorktree` decides what survived — which happens after this
  // write lands. Flipping to `pending` now would let the dequeue that
  // `agent:completed` schedules claim the retry with no pointer and start clean.
  // `releaseRetryHold` (agentWorktreeCleanup.js) does the flip to `pending`
  // together with the pointer, in one write; `handleOrphanedTask` finishes the
  // transition if this process dies in between. See lib/taskRetryHold.js.
  const compaction = errorAnalysis?.compaction || null;
  return {
    status: 'in_progress',
    investigationAnalysis: null,
    metadataUpdates: {
      failureCount,
      lastErrorCategory,
      ...retryHoldMetadata(agentId, now),
      ...(compaction && { compaction })
    }
  };
}

/** An unfinished deliverable is recoverable work, not a permanent process failure.
 * Reuse the existing bounded retry, without spawning investigations about an
 * agent's prose.
 */
export function resolveUndeliveredTaskUpdate(task, outcome, agentId, now = Date.now(), { hostUnavailable = nativeFileNotificationsUnavailable } = {}) {
  if (outcome.recovery?.mode === 'host') {
    // The run named a host capability this machine has lost. Hold the task without
    // spending its retry budget; the cooldown sweeper resumes it once the probe sees
    // events again. When the probe says the host is fine, the claim is not evidence:
    // fall back to the ordinary blocked handling, which does count.
    if (!hostUnavailable()) return resolveUndeliveredTaskUpdate(task, { ...outcome, recovery: undefined }, agentId, now, { hostUnavailable });
    return { status: 'blocked', metadata: { ...task.metadata, ...clearedRetryHoldMetadata(),
      deliveryDecisionAgentId: agentId, taskOutcome: outcome,
      blockedCategory: TASK_BLOCKED_WAIT_CATEGORY, hostCapabilityWait: outcome.recovery.capability,
      blockedReason: `${outcome.reason}\nWaiting for this machine's ${outcome.recovery.capability} to return; the retry budget is unchanged.`,
      blockedAt: new Date(now).toISOString(), cooldownUntil: new Date(now + HOST_WAIT_RECHECK_MS).toISOString(),
    } };
  }
  const approval = outcome.recovery?.mode === 'approval';
  const decision = resolveFailedTaskDecision(task, { category: `task-${outcome.status}`, message: outcome.reason }, { agentId, now });
  // These continuations already start from a reported publication. Give the
  // existing task one chance to act on the findings, not successive runs to
  // confirm the same release. An explicit operator reset can start a new attempt.
  const releaseTask = isReleaseTask(task);
  const previousCheckpoint = releaseTask && postReleaseCheckpoint(task.metadata?.taskOutcome?.recovery);
  const reportedCheckpoint = releaseTask && postReleaseCheckpoint(outcome.recovery);
  const checkpoint = reportedCheckpoint || (!outcome.recovery && previousCheckpoint);
  const repeated = checkpoint && previousCheckpoint && Number(task.metadata?.failureCount) > 0
    && ['repository', 'tag', 'check'].every((key) => previousCheckpoint[key].toLowerCase() === checkpoint[key].toLowerCase());
  const retainedOutcome = checkpoint ? { ...outcome, recovery: checkpoint } : outcome;
  if (checkpoint && (repeated || decision.status === 'blocked')) {
    return { status: 'blocked', metadata: { ...task.metadata, ...decision.metadataUpdates, ...clearedRetryHoldMetadata(),
      taskOutcome: retainedOutcome, deliveryDecisionAgentId: agentId,
      blockedCategory: RELEASE_REMEDIATION_REQUIRED,
      blockedAt: new Date(now).toISOString(),
      blockedReason: `${checkpoint.tag} was reported published, but ${checkpoint.check} did not pass.\n${outcome.reason}\nContinue the retained remediation or prepare a separate fix and version if authorized. Do not republish this tag. No further verification-only retry was queued.`,
    } };
  }
  if (outcome.status === 'blocked' && !retainedOutcome.recovery?.mode && decision.status === 'in_progress') {
    const waitMs = decision.metadataUpdates.failureCount <= 1 ? FIRST_BLOCK_WAIT_MS : NEXT_BLOCK_WAIT_MS;
    return { status: 'blocked', metadata: { ...task.metadata, ...decision.metadataUpdates, ...clearedRetryHoldMetadata(),
      deliveryDecisionAgentId: agentId, taskOutcome: retainedOutcome,
      blockedCategory: TASK_BLOCKED_WAIT_CATEGORY, blockedReason: outcome.reason, blockedAt: new Date(now).toISOString(),
      cooldownUntil: new Date(now + waitMs).toISOString(),
    } };
  }
  if (!approval && decision.status !== 'blocked') return { status: decision.status,
    metadata: { ...task.metadata, ...decision.metadataUpdates, deliveryDecisionAgentId: agentId, blockedReason: undefined, blockedCategory: undefined, blockedAt: undefined, taskOutcome: retainedOutcome } };
  const options = approval ? outcome.recovery.options : [
    'Fix the reported cause and retry the retained work with a fresh retry budget.',
    'Keep the task stopped and preserve its work; do not spend more agent runs.',
  ];
  return { status: 'blocked', metadata: { ...task.metadata, ...decision.metadataUpdates,
    taskOutcome: outcome, deliveryDecisionAgentId: agentId, blockedCategory: approval ? 'task-approval' : 'task-recovery-exhausted',
    blockedAt: new Date(now).toISOString(),
    blockedReason: `${outcome.reason}\n${approval ? 'Approval required before proceeding.' : 'Automatic recovery stopped at the retry/spawn safety limit.'}\nOptions:\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`,
  } };
}

/**
 * Pure decision for the type-LEVEL failure ledger (#2616), distinct from the
 * per-instance retry decision above. Given a finished run's exit-code success,
 * whether the user terminated it, and the programmatic-I/O hook result (if any),
 * decide what signal to feed the per-type consecutive-failure ledger:
 *
 *   - `'skip'`    — don't touch the ledger (user-terminated run).
 *   - `'success'` — reset the type's failure counter.
 *   - `'failure'` — increment it (with `category`).
 *
 * The key case this exists for: a programmatic-I/O run that exits 0 but whose
 * `.agent-done` output was unparseable (`hookResult.outcome.reason ===
 * 'unparseable-response'`) — or whose hook threw (`hookResult.threw`) — produced
 * nothing usable, so it's a FAILURE even though the exit code says success. Other
 * benign hook reasons (such as a duplicate) leave the
 * exit-code verdict intact. Extracted pure so the branching is unit-tested here.
 *
 * @returns {{ record: 'skip'|'success'|'failure', category: string|null }}
 */
export function resolveTypeFailureSignal({ success, terminatedByUser = false, hookResult = null, errorCategory = null } = {}) {
  if (terminatedByUser) return { record: 'skip', category: null };

  // An already-failed run keeps its real exit-code category; the hook override
  // only UPGRADES an exit-0 (`success`) run to a failure (the exit-0-but-
  // unparseable / thrown-hook case). A hook that throws on top of a run that
  // already failed for e.g. `rate-limit` must not relabel the cause `hook-error`.
  if (!success) return { record: 'failure', category: errorCategory || 'unknown' };

  if (hookResult?.ran) {
    if (hookResult.threw) return { record: 'failure', category: 'hook-error' };
    if (hookResult.outcome?.accepted === false) {
      return { record: 'failure', category: hookResult.outcome.reason || 'output-hook-rejected' };
    }
    if (hookResult.outcome?.reason === 'unparseable-response') return { record: 'failure', category: 'unparseable-response' };
  }

  return { record: 'success', category: null };
}

/**
 * Handle task status update after agent failure.
 * Tracks retry count and blocks the task after MAX_TASK_RETRIES,
 * creating an investigation task instead of retrying endlessly.
 *
 * Returns { status, metadata } to apply to the task. A retry does NOT come back
 * `pending`: it comes back `in_progress` + the retry-hold marker, and only becomes
 * spawnable once `releaseRetryHold` writes the resume pointer (#3373).
 */
export async function resolveFailedTaskUpdate(task, errorAnalysis, agentId, now = Date.now()) {
  if (isPrivateSecurityTask(task)) {
    return { status: 'blocked', metadata: { ...task.metadata, blockedAt: new Date(now).toISOString(),
      blockedCategory: 'private-security-assessment-failed',
      blockedReason: 'Private assessment did not produce a validated report. Inspect its local output and configuration; no automatic investigation or provider fallback will run.' } };
  }

  const decision = resolveFailedTaskDecision(task, errorAnalysis, { agentId, now });
  const { failureCount, lastErrorCategory } = decision.metadataUpdates;

  // Actionable errors get blocked immediately (investigation task created unless API access is denied)
  if (errorAnalysis?.actionable) {
    emitLog('warn', `🚫 Task ${task.id} blocked: ${errorAnalysis.message} (${errorAnalysis.category})`, {
      taskId: task.id, category: errorAnalysis.category
    });
    if (decision.investigationAnalysis) await maybeCreateInvestigationTask(agentId, task, decision.investigationAnalysis);
    return {
      status: decision.status,
      metadata: { ...task.metadata, ...decision.metadataUpdates, blockedAt: new Date(now).toISOString() }
    };
  }

  if (decision.status === 'blocked') {
    emitLog('warn', `🚫 Task ${task.id} blocked after ${failureCount} failures (${lastErrorCategory})`, {
      taskId: task.id, failureCount, category: lastErrorCategory
    });
    // A null analysis is the permanent-failure branch's explicit "do not
    // investigate" — see resolveFailedTaskDecision. Every other blocked path
    // supplies one.
    if (decision.investigationAnalysis) await maybeCreateInvestigationTask(agentId, task, decision.investigationAnalysis);
    const at = new Date(now).toISOString();
    return {
      status: 'blocked',
      metadata: { ...task.metadata, ...decision.metadataUpdates, lastFailureAt: at, blockedAt: at }
    };
  }

  emitLog('info', `🔄 Task ${task.id} retry ${failureCount}/${MAX_TASK_RETRIES} held for cleanup (${lastErrorCategory})`, {
    taskId: task.id, failureCount, maxRetries: MAX_TASK_RETRIES, category: lastErrorCategory
  });
  return {
    status: decision.status,
    metadata: { ...task.metadata, ...decision.metadataUpdates, lastFailureAt: new Date(now).toISOString() }
  };
}

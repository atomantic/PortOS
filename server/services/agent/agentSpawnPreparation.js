import { settleMergedReviewFollowUpBeforeSpawn } from '../reviewFollowUpCompletion.js';
import { isCleanupOnlyRecovery, settleCleanupBeforeSpawn } from '../cleanupOnlyCompletion.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { loadState } from '../cos/cosState.js';
import { hasActiveTaskOwner } from './agentState.js';
import { getTaskById, updateTask } from '../cos/cosTaskStore.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';
import { isInternalTaskId } from '../../lib/taskParser.js';
import { isRetryHeld } from '../../lib/taskRetryHold.js';
import { MAX_SPAWNS_BLOCKED_CATEGORY } from '../../lib/taskBlockCategories.js';
import { PATHS } from '../../lib/fileUtils.js';
import { getAppWorkspace } from './agentPromptBuilder.js';
import { publicReviewPostureForProfile, PUBLIC_REVIEW_NO_TOOL_POSTURE } from '../../lib/provider/providerVendors.js';
import { ensureInstanceId } from '../instanceIdentity.js';
import { isClaimableBy, buildClaim, buildRelease, isTargetedElsewhere } from '../cos/cosTaskClaim.js';
import { releaseAppReviewMarker } from '../appActivity.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { isExpectedUnpersistedMiss } from '../../lib/autonomousJobTask.js';
import { outsideGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { isDeepStrictEqual } from 'node:util';
import { isStitchEvaluationTask, retireStitchEvaluationTask } from '../../lib/stitchEvaluationTypes.js';

const ROOT_DIR = PATHS.root;

export function createAgentSpawnContext(task) {
  const context = {
    task,
    instanceId: null,
    agentId: null,
    claimAcquired: false,
    spawnWorktree: null,
    // A server-provisioned claim checkout (claimCheckoutProvision.js). Its
    // directory is `claim-*`, not `agent-<id>`, so it is removed by path.
    spawnClaimCheckout: null,
    handedOff: false,
    setupCatchArmed: false,
    // Set once the agent record exists, so a blocked stop can retire it.
    registeredRunId: null,
  };

  context.releaseStitchPromptClaim = async () => {
    const claim = context.stitchPromptClaim;
    if (!claim) return;
    context.stitchPromptClaim = null;
    await import('../stitchBrowser/evaluationTask.js')
      .then(({ releaseStitchEvaluationPrompt }) => releaseStitchEvaluationPrompt(claim.task, claim.id))
      .catch(err => emitLog('warn', `Failed to release unlaunched Stitch prompt claim: ${err.message}`, { taskId: context.task.id }));
  };

  context.cleanupOnError = async (error) => {
    if (context.upstreamClaim && !context.handedOff) {
      const { app, issueNumber, receipt, inboxOptions } = context.upstreamClaim;
      context.upstreamClaim = null;
      await import('../appIssues.js').then(({ releaseAppIssueClaim }) =>
        releaseAppIssueClaim(app, issueNumber, { upstreamReceipt: receipt, ...inboxOptions })).catch(() =>
        emitLog('warn', 'Could not release the unlaunched upstream claim marker; check the issue before retrying', { taskId: context.task.id }));
    }
    // A transient/pre-claim hold does not own the persisted snapshot. Only a
    // successful terminal CAS or a verified ephemeral job may abandon it.
    if (context.stitchOwnershipLost) await context.releaseStitchPromptClaim();
    if (context.stitchAbandonTask && !context.stitchOwnershipLost) await import('../stitchBrowser/evaluationTask.js')
      .then(({ abandonStitchEvaluation }) => abandonStitchEvaluation(context.stitchAbandonTask))
      .catch(err => emitLog('warn', `Failed to retire Stitch evaluation preparation: ${err.message}`, { taskId: context.task.id }));

    if (context.claimAcquired) {
      await updateTask(context.task.id, { metadata: buildRelease() }, context.task.taskType || 'user').catch((err) => {
        emitLog('warn', `Failed to release claim for task ${context.task.id}: ${err.message}`, { taskId: context.task.id });
      });
    }
    await releaseAppReviewMarker(context.task.metadata?.app).catch(err => {
      emitLog('warn', `Failed to release app review marker for ${context.task.metadata?.app}: ${err.message}`, { taskId: context.task.id });
    });
    if (context.spawnWorktree) {
      const { removeWorktree } = await import('../worktreeManager.js');
      const sourceWorkspace = context.task.metadata?.app
        ? await getAppWorkspace(context.task.metadata.app).catch(() => ROOT_DIR)
        : ROOT_DIR;
      await removeWorktree(context.agentId, sourceWorkspace, context.spawnWorktree.branchName, { discardDirt: true }).catch((cleanupErr) => {
        emitLog('warn', `Failed to remove the worktree of failed spawn ${context.agentId}: ${cleanupErr.message}`, { agentId: context.agentId, taskId: context.task.id });
      });
    }
    if (context.spawnClaimCheckout) {
      const { repoPath, worktreePath, branchName, takeover } = context.spawnClaimCheckout;
      context.spawnClaimCheckout = null;
      // An earlier run's checkout, with its uncommitted work, is not ours to remove.
      if (takeover?.reused) return;
      const { removeWorktreeAtPath } = await import('../worktreeManager.js');
      // Nothing has run in it yet, so a fresh branch carries no work to keep; a
      // taken-over one carries the earlier run's.
      await removeWorktreeAtPath(repoPath, worktreePath, { branchName, deleteBranch: !takeover, force: true }).catch((cleanupErr) => {
        emitLog('warn', `Failed to remove the claim checkout of failed spawn ${context.agentId}: ${cleanupErr.message}`, { agentId: context.agentId, taskId: context.task.id });
      });
    }
  };

  // A record left `running` with no process keeps owning its claim branch until
  // the orphan sweep, so another run on the same issue is refused (#25331).
  // Same order as the sweep: close the run, then retire the agent.
  context.retireRegisteredRun = async (reason) => {
    const runId = context.registeredRunId;
    if (!runId) return;
    context.registeredRunId = null;
    const { agentId, task: { id: taskId } } = context;
    emitLog('info', `⏭️ Agent ${agentId} stopped before launch: ${reason}`, { agentId, taskId });
    const warn = (step) => (err) => emitLog('warn', `Failed to ${step} of unlaunched agent ${agentId}: ${err.message}`, { agentId, taskId });
    // Leave the spawn's Git scope before completing the record so `agent:completed`
    // and any downstream dequeue/refill do not inherit a soon-to-close lifetime.
    await outsideGitMutationLifetime(async () => {
      await import('./agentRunTracking.js')
        .then(({ completeAgentRun }) => completeAgentRun(runId, '', 1, 0, { category: 'spawn-error', message: reason }, false))
        .catch(warn('close the run'));
      await import('../cos/cosAgentLifecycle.js')
        .then(({ completeAgent }) => completeAgent(agentId, { success: false, error: reason }))
        .catch(warn('complete the record'));
    });
  };

  context.blockAndBail = async ({ reason, category, infrastructureCode, emit = 'agent:error', emitPayload = {}, persist = true, expectedDispatch = null }) => {
    // An unpersisted hold leaves the task pending for the next dequeue, so this
    // line is its only record; without it the lane cycles silently (#16177).
    if (!persist) emitLog('info', `⏸️ Task ${context.task.id} stays pending: ${reason}`, { taskId: context.task.id });
    if (persist) {
      // Closing a one-shot task is terminal; fence even early setup refusals.
      if (isStitchEvaluationTask(context.task) && !expectedDispatch) {
        expectedDispatch = context.stitchExpectedDispatch ?? { status: context.task.status || 'pending', metadata: context.task.metadata };
      }
      const taskUpdate = isStitchEvaluationTask(context.task)
        ? retireStitchEvaluationTask({ ...context.task, metadata: expectedDispatch.metadata }, reason, category) : {
        status: 'blocked',
        metadata: {
          ...context.task.metadata,
          blockedReason: reason,
          blockedCategory: category,
          blockedAt: new Date().toISOString(),
        },
      };
      const blocked = await updateTask(context.task.id, taskUpdate, context.task.taskType || 'user', ...(expectedDispatch ? [{ expectedStatus: expectedDispatch.status, expectedTask: { metadata: expectedDispatch.metadata } }] : [])).catch((err) => {
        emitLog('warn', `Failed to persist blocked state for task ${context.task.id}: ${err.message}`, { taskId: context.task.id });
        return { error: err.message || 'blocked write failed' };
      });
      // Only for a blocked task: a pending one would be redispatched at once by
      // `agent:completed`, so there the sweep's delay stays as the backoff. An
      // unpersisted scheduled job has no queued task to redispatch.
      const ownedEphemeralMiss = context.stitchAbandonTask && isExpectedUnpersistedMiss(context.task, blocked?.error);
      if (expectedDispatch && (!blocked || blocked.error || blocked.statusChanged) && !ownedEphemeralMiss) {
        // A concurrent task edit/claim owns the row now; do not release it.
        context.claimAcquired = false;
        context.stitchOwnershipLost = true;
      } else if (!blocked?.error || isExpectedUnpersistedMiss(context.task, blocked.error)) {
        if (taskUpdate.status === 'completed') {
          context.stitchAbandonTask = { ...context.task, metadata: expectedDispatch.metadata };
          setImmediate(() => cosEvents.emit('cos:dequeue-requested'));
        }
        await context.retireRegisteredRun(reason);
      }
    }
    await context.cleanupOnError(reason);
    if (emit === 'agent:error'
      && publicReviewPostureForProfile(context.task.metadata?.executionProfile) === PUBLIC_REVIEW_NO_TOOL_POSTURE
      && (infrastructureCode || category?.startsWith('public-review-model-') || category === 'public-review-provider-unsupported')) {
      const { reportReviewInfrastructureFailure } = await import('../reviewInfrastructureFailure.js');
      await reportReviewInfrastructureFailure({ code: infrastructureCode || category, task: context.task }).catch(() => {
        emitLog('warn', 'Could not report PR review infrastructure failure', { taskId: context.task.id });
      });
      emit = 'warn-log';
    }
    if (emit === 'agent:error') {
      cosEvents.emit('agent:error', { taskId: context.task.id, error: reason, ...emitPayload });
    } else if (emit === 'warn-log') {
      emitLog(category === 'public-review-no-cleared-prs' ? 'info' : 'warn', `Public review withheld for task ${context.task.id}: ${category}`, { taskId: context.task.id });
    }
    return null;
  };

  return context;
}

export async function prepareAgentSpawn(task, context = createAgentSpawnContext(task)) {
  if (task && !task.taskType) {
    task.taskType = isInternalTaskId(task.id || '') ? 'internal' : 'user';
  }

  // The spawn lock only covers dispatch. A prior run can own this task long
  // after that lock and the presentation-only spawn grace window end.
  const state = await loadState();
  if (hasActiveTaskOwner(task.id, state.agents)) {
    console.log(`⏭️ Task ${task.id} already has an active owner — skipping duplicate dispatch`);
    return null;
  }

  let instanceId;
  try {
    instanceId = await ensureInstanceId();
  } catch (err) {
    emitLog('error', `Failed to resolve instance identity for task ${task.id}: ${err?.message || err}`, { taskId: task.id });
    return null;
  }
  context.instanceId = instanceId;
  if (isTargetedElsewhere(task.metadata, instanceId)) {
    console.log(`📍 Task ${task.id} is assigned to another install — skipping spawn on this install`);
    return null;
  }
  if (!isClaimableBy(task.metadata, instanceId)) {
    console.log(`🔒 Task ${task.id} has a live lease on another install — skipping spawn on this install`);
    return null;
  }

  const checked = await getTaskById(task.id).then(value => ({ value }), () => ({ failed: true }));
  const checkedTask = checked.value;
  if (checked.failed || (!checkedTask && !isExpectedUnpersistedMiss(task, 'Task not found'))) {
    emitLog('warn', `Holding task ${task.id}: task state is unavailable`, { taskId: task.id });
    await context.cleanupOnError('task state unavailable');
    return null;
  }
  if (isStitchEvaluationTask(task) && checkedTask
    && (!isStitchEvaluationTask(checkedTask) || checkedTask.metadata?.stitchEvaluationId !== task.metadata?.stitchEvaluationId)) {
    emitLog('info', `Holding task ${task.id}: Stitch preparation changed before claim`, { taskId: task.id });
    await context.cleanupOnError('Stitch preparation changed before claim');
    return null;
  }
  if (isCleanupOnlyRecovery(task) && await settleCleanupBeforeSpawn(task)) {
    await context.cleanupOnError('retirement dispatch settled or changed');
    return null;
  }

  const reviewSettlement = await settleMergedReviewFollowUpBeforeSpawn(task);
  if (reviewSettlement) {
    await context.cleanupOnError('review follow-up settled or changed');
    // No agent:completed follows this path. Wake normal gated dequeue after
    // this dispatch unwinds and releases its dedup/capacity reservations.
    if (reviewSettlement === 'completed') setImmediate(() => cosEvents.emit('cos:dequeue-requested'));
    return null;
  }

  const totalSpawns = Number(checkedTask?.metadata?.totalSpawnCount ?? task.metadata?.totalSpawnCount) || 0;
  if (totalSpawns >= MAX_TOTAL_SPAWNS) {
    console.log(`🚫 Task ${task.id} hit max total spawns (${totalSpawns}/${MAX_TOTAL_SPAWNS}), blocking`);
    return context.blockAndBail({
      reason: `Max total spawns exceeded (${totalSpawns}/${MAX_TOTAL_SPAWNS})`,
      category: MAX_SPAWNS_BLOCKED_CATEGORY,
      emit: 'none',
    });
  }

  context.agentId = `agent-${uuidv4().slice(0, 8)}`;

  const fresh = await getTaskById(task.id).then(value => ({ value }), () => ({ failed: true }));
  const freshTask = fresh.value;
  if (fresh.failed || !!checkedTask !== !!freshTask || (checkedTask && (checkedTask.status !== freshTask.status
    || !isDeepStrictEqual(checkedTask.metadata, freshTask.metadata)))) {
    emitLog('warn', `Holding task ${task.id}: ${fresh.failed ? 'task state could not be read' : 'task changed after spawn budget verification'}`, { taskId: task.id });
    await context.cleanupOnError('task changed after spawn budget verification');
    return null;
  }
  if (freshTask) {
    if (isRetryHeld(freshTask.metadata)) {
      console.log(`⏳ Task ${task.id} is held for its retry pointer — not spawning until cleanup releases it`);
      await context.cleanupOnError('retry held pending cleanup');
      return null;
    }
    if (isTargetedElsewhere(freshTask.metadata, instanceId)) {
      console.log(`📍 Task ${task.id} is assigned to another install — yielding on this install`);
      await context.cleanupOnError('assigned to another instance');
      return null;
    }
    if (!isClaimableBy(freshTask.metadata, instanceId)) {
      console.log(`🔒 Task ${task.id} was claimed by another install during dispatch — yielding on this install`);
      await context.cleanupOnError('claimed by another instance');
      return null;
    }
    const claimUpdate = await updateTask(task.id, {
      metadata: buildClaim(instanceId),
    }, task.taskType || 'user', { expectedStatus: freshTask.status,
      expectedTask: { description: freshTask.description, priority: freshTask.priority, metadata: freshTask.metadata } }).catch(err => {
      emitLog('warn', `Holding task ${task.id}: claim write failed: ${err?.message || String(err)}`, { taskId: task.id });
      return null;
    });
    if (!claimUpdate || claimUpdate.error || claimUpdate.statusChanged) {
      if (claimUpdate?.error) emitLog('warn', `Holding task ${task.id}: claim refused: ${claimUpdate.error}`, { taskId: task.id });
      else if (claimUpdate?.statusChanged) emitLog('info', `Holding task ${task.id}: task or ownership changed during claim`, { taskId: task.id });
      await context.cleanupOnError('task or claim changed during dispatch');
      return null;
    }
    context.claimAcquired = true;
    task.metadata = claimUpdate.metadata;
  } else if (isStitchEvaluationTask(task) && isExpectedUnpersistedMiss(task, 'Task not found')) {
    // Both reads proved the generated job is intentionally unpersisted, and
    // the task's unique job-run id exclusively identifies this snapshot.
    context.stitchAbandonTask = { ...task, metadata: structuredClone(task.metadata) };
  }

  context.setupCatchArmed = true;
  return context;
}

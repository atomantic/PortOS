/** Initialize the Chief of Staff service and connect queue, job and agent lifecycle events. */

import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { outsideGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { cancel as cancelEvent } from '../eventScheduler.js';
import { recordJobExecution } from '../autonomousJobs.js';
import { addNotification, NOTIFICATION_TYPES } from '../notifications.js';
import { loadState, ensureDirectories, isDaemonRunning } from './cosState.js';
import { cosEvents, emitLog } from './cosEvents.js';
import { retryTasksResolvedByInvestigation } from '../investigationRetry.js';
import { reconcileCompletedReviewInvestigation } from '../reviewInfrastructureFailure.js';
import { handBackBlockedPrRemediation } from '../blockedPrRemediation.js';
import { notifyCriticalHealth, clearCriticalHealthIfRecovered } from '../healthCriticalNotifier.js';
import { initializeAgentFeedback } from './cosAgentFeedback.js';
import { scheduleNextImprovementCheck, queueDependentsOfFinishedTask, registerSingleJobSchedule, clearSpawningJob, handleJobSpawnFailed, handleJobAgentCompleted } from './cosJobScheduler.js';
import { dequeueNextTask, scheduleDequeue, tryImmediateSpawn } from './cosDequeue.js';
import { isActiveTaskStatus } from './cosImprovementQueuePolicy.js';
import { resetOrphanedTasks } from './cosOrphanReset.js';
import { agentScheduledType, perpetualRefillPlan, refillPerpetualForCompletedAgent } from './cosPerpetualRefill.js';
import { start } from './cosDaemonLifecycle.js';

export { dequeueNextTask, perpetualRefillPlan, resetOrphanedTasks, start };
export { isPaused, isRunning, pause, resume, resumeDeferredCompletions, stop } from './cosDaemonLifecycle.js';
export { updateConfig } from './cosConfigUpdate.js';
export { forceSpawnTask } from './cosForceSpawn.js';
export { isPerpetualRefillCandidate } from './cosPerpetualRefill.js';
export { getStatus } from './cosStatusRead.js';

/**
 * Wire event listeners, load state, and auto-start the daemon when configured.
 * Called once from `server/index.js` during boot.
 */
export async function init() {
  await ensureDirectories();
  initializeAgentFeedback();

  // Settles once every completion continuation started so far is done.
  let completionWork = Promise.resolve();

  // When an agent completes, refill perpetual work then dequeue the next task
  cosEvents.on('agent:completed', (agent) => {
    // Settle deterministic cleanup even for one-shot/failed runs. Then refill
    // before dequeue so unrelated idle work cannot take the newly freed slot.
    // Each phase owns its rejection because this is an event boundary.
    const continuation = new Promise(resolve => setImmediate(() => {
      resolve(Promise.resolve()
        .then(async () => {
          if (agent?.metadata?.recoveryOrigin?.subsystem === 'repository-cleanup') {
            const { settleRetirementReviewRun } = await import('../branchReconcileCompletion.js');
            await settleRetirementReviewRun(agent);
          }
          if (agentScheduledType(agent) !== 'branch-reconcile') return;
          const { settleBranchReconcileRun } = await import('../branchReconcileCompletion.js');
          await settleBranchReconcileRun(agent);
        })
        .catch(err => console.error(`❌ Branch reconciliation completion failed: ${err.message}`))
        .then(async () => {
          if (!isDaemonRunning() || !agent?.taskId) return;
          const { recoverBlockedSystemTask } = await import('../blockedSystemInvestigation.js');
          await recoverBlockedSystemTask(agent.taskId);
        })
        .catch(err => console.error(`❌ Blocked-system investigation recovery failed: ${err.message}`))
        // A run that finished as the server exits still finalizes, but admits
        // nothing next (#14170). The hourly improvement check resumes the drain.
        .then(() => (isHostShuttingDown() ? null : refillPerpetualForCompletedAgent(agent)))
        .catch(err => console.error(`❌ Perpetual refill after ${agent?.id} failed: ${err.message}`))
        // Same window as the refill above: this runs before the completing
        // task's `updateTask` settles it, so the idle tier's generator must
        // exclude it from any in-flight tally (#3179).
        .then(() => dequeueNextTask({ ignoreTaskId: agent?.taskId }))
        .catch(err => console.error(`❌ Dequeue after ${agent?.id} completion failed: ${err.message}`)));
    }));
    completionWork = Promise.all([completionWork, continuation]).then(() => {});

    handleJobAgentCompleted(agent).catch(err =>
      console.error(`❌ Failed to record job incident for agent ${agent?.id}: ${err.message}`));

    // Create notification when a daily briefing completes. A run that ended without
    // saving a briefing (handleJobAgentCompleted records that on the job) must not
    // announce one: the tab would open on "No briefing yet".
    if (agent?.metadata?.jobId === 'job-daily-briefing' && agent?.result?.success) {
      import('./cosReports.js')
        .then(async ({ getTodaysBriefing, getBriefingImageAttachments }) => {
          const briefing = await getTodaysBriefing({ startedAt: agent.startedAt });
          if (!briefing) {
            console.log(`📋 Daily briefing run ${agent.id} finished without a saved briefing, so no ready notification`);
            return null;
          }
          const attachments = await getBriefingImageAttachments(briefing.date);
          return addNotification({
            type: NOTIFICATION_TYPES.BRIEFING_READY,
            title: 'Daily Briefing Ready',
            description: `Your daily briefing for ${briefing.date} is ready for review.`,
            priority: 'low',
            link: '/cos/briefing',
            metadata: { date: briefing.date, agentId: agent.id, ...(attachments.length ? { attachments } : {}) }
          });
        })
        .catch(err => console.error(`❌ Failed to create briefing notification: ${err.message}`));
    }
  });

  const refillSwarm = agentId => import('../swarmCleanupRefill.js')
    .then(({ refillDeliveredCleanupSwarm }) => refillDeliveredCleanupSwarm(agentId, {
      wake: async () => { await dequeueNextTask(); }, refillPlan: perpetualRefillPlan,
    }));

  cosEvents.on('swarm:cleanup-delivery-verified', ({ agentId }) => {
    refillSwarm(agentId).catch(err => console.error(`❌ Swarm cleanup continuation failed: ${err.message}`));
  });

  // Record autonomous job execution only after the agent actually spawns.
  // Update lastRun BEFORE clearing the spawning guard to prevent a race where
  // a pending timer fires between clearSpawningJob and recordJobExecution,
  // sees no guard and stale lastRun, and spawns a duplicate agent.
  cosEvents.on('job:spawned', async ({ jobId }) => {
    await recordJobExecution(jobId).catch(err =>
      console.error(`❌ Failed to record job execution for ${jobId}: ${err.message}`)
    );
    clearSpawningJob(jobId, { spawned: true });
    // Re-register with updated lastRun so the next timer has the correct delay
    await registerSingleJobSchedule(jobId).catch(err =>
      console.error(`❌ Failed to re-register job schedule for ${jobId}: ${err.message}`)
    );
  });

  cosEvents.on('job:spawn-failed', ({ jobId, reason, error }) =>
    handleJobSpawnFailed(jobId, reason, error).catch(err =>
      console.error(`❌ Failed to re-arm job schedule after spawn failure for ${jobId}: ${err.message}`)
    )
  );

  // Event-driven triggers: task/file changes → dequeueNextTask.
  // The task store (cosTaskStore.js) persists tasks and emits this event; the
  // spawn-side reaction lives here so the store stays free of scheduler logic.
  // - 'added': fill open slots via dequeueNextTask, and (for user tasks) also
  //   fire tryImmediateSpawn so the just-added task starts instantly, bypassing
  //   the evaluation interval that's meant for system task generation.
  // - 'approved': a newly approved task can now spawn — re-run dequeue. Either
  //   queue: a user row withheld by the #7300 hold is released the same way.
  // - 'unblocked': a blocked or completed task flipped back to pending (#2614, #12058)
  //   is newly spawnable exactly like an approval — re-run dequeue.
  // - 'requeued': an in_progress task flipped back to pending — a failed run's
  //   retry released from its cleanup hold (#3373) or an orphan sweep requeue.
  //   Newly spawnable, and long after the completion dequeue ran — re-run dequeue.
  // - a transition INTO `completed` (any action): if the finished task is an
  //   INVESTIGATION, revive the failure-blocked task(s) it was diagnosing instead
  //   of leaving them for a human to un-block by hand.
  cosEvents.on('tasks:changed', (data) => {
    reconcileCompletedReviewInvestigation(data)
      ?.catch(() => emitLog('warn', 'Could not reconcile completed PR review investigation', { taskId: data.task.id }));
    if (!isDaemonRunning() || !data?.action) return;
    if (data.action === 'added') {
      // An explicit dispatcher (for example a scheduled job's Run now route)
      // owns the spawn and will call forceSpawnTask after persistence. Skipping
      // the automatic wake here prevents that dispatcher from racing a normal
      // internal-task dequeue and reporting a false in-progress failure.
      if (data.suppressDequeue) return;
      // Order matters: dequeueNextTask is scheduled before the user-task
      // tryImmediateSpawn, matching the pre-extraction sequence (addTask emitted
      // tasks:changed — registering dequeue via this listener — before it called
      // setImmediate(tryImmediateSpawn)). dequeue fills slots in priority order
      // first; tryImmediateSpawn then handles the just-added task.
      scheduleDequeue();
      // Like scheduleDequeue, this leaves the adding caller's Git scope.
      if (data.type === 'user' && data.task) setImmediate(() => outsideGitMutationLifetime(() => tryImmediateSpawn(data.task)
        .catch(err => console.error(`❌ Immediate spawn for task ${data.task?.id} failed: ${err?.message ?? String(err)}`))));
    } else if (data.action === 'approved' || data.action === 'unblocked' || data.action === 'requeued') {
      if (data.suppressDequeue) return;
      scheduleDequeue();
    } else if (data.suppressCompletionWake !== true && data.task?.status === 'completed' && data.previousStatus !== 'completed') {
      // A finished investigation releases the task(s) its failure was blocking
      // (see investigationRetry.js). Keyed on the completion rather than on who
      // wrote it, so it covers BOTH an investigation agent finishing its run and
      // a human ticking the task off after fixing the cause by hand — and on the
      // TRANSITION, not the level, so a later edit to an already-completed
      // investigation can't spend a second auto-retry on a task that re-blocked.
      // The service no-ops for every other completed task, and each revive emits
      // its own `unblocked` above, which is what re-runs the dequeue.
      setImmediate(() => retryTasksResolvedByInvestigation(data.task)
        .catch(err => console.error(`❌ Auto-retry after investigation ${data.task?.id} failed: ${err.message}`)));
      // A failure-park investigation releases the scheduled task it was filed for.
      if (data.task.metadata?.scheduleFailurePark) {
        setImmediate(() => import('../taskScheduleParkInvestigation.js')
          .then(({ unparkAfterFailureParkInvestigation }) => unparkAfterFailureParkInvestigation(data.task))
          .catch(err => console.error(`❌ Unpark after investigation ${data.task?.id} failed: ${err.message}`)));
      }
    }
  });

  const { bindCompletionRetirementEvents, isManualCleanupRecheck, verificationPassesDone } = await import('../agent/agentRepoStateVerification.js');

  // A task that left the queue can be the dependency another task waits for.
  // Let the completion or cleanup continuation go first: it queues the next hop
  // of a drain, and a dependent waits for the whole drain.
  cosEvents.on('tasks:changed', (data) => {
    if (!isDaemonRunning() || data?.suppressCompletionWake || !data?.task) return;
    if (!isActiveTaskStatus(data.previousStatus) || isActiveTaskStatus(data.task.status)) return;
    verificationPassesDone()
      .then(() => completionWork)
      .then(() => (isHostShuttingDown() ? null : queueDependentsOfFinishedTask(data.task)))
      .catch(err => console.error(`❌ Starting the tasks that wait for ${data.task.id} failed: ${err.message}`));
  });

  // A delivery follow-up owns a parent continuation, not a new cron obligation.
  // Replay of the same completed observation is safe: the parent verifier binds
  // its exact cleanup owner and receipt, and coalesces concurrent wake-ups.
  bindCompletionRetirementEvents(cosEvents);

  // A run published while its checkout cleanup was held is unsuccessful, so the
  // completion refill above skipped it. Its one settlement continues that drain.
  cosEvents.on('agent:cleanup-settled', (agent) => {
    if (isManualCleanupRecheck()) return;
    const continuation = new Promise(resolve => setImmediate(() => resolve(outsideGitMutationLifetime(() => Promise.resolve()
      .then(() => {
        if (isHostShuttingDown()) return null;
        // Verified swarm delivery may have started the next batch during the
        // hold; only that path's marker knows.
        return agent.metadata?.swarmCleanupDelivery ? refillSwarm(agent.id) : refillPerpetualForCompletedAgent(agent);
      })
      .catch(err => console.error(`❌ Perpetual refill after cleanup of ${agent.id} failed: ${err.message}`))
      .then(() => dequeueNextTask({ ignoreTaskId: agent.taskId }))
      .catch(err => console.error(`❌ Dequeue after ${agent.id} cleanup failed: ${err.message}`))))));
    completionWork = Promise.all([completionWork, continuation]).then(() => {});
  });

  const { bindInvestigationDependencyEvents, reconcileInvestigationDependencies } = await import('../investigationDependencyWait.js');
  bindInvestigationDependencyEvents(cosEvents);
  await reconcileInvestigationDependencies().catch(error => console.warn(`⚠️ Investigation dependency recovery deferred: ${error.message}`));

  // Contributor remediation retains its forge hand-back when blocked. Ordinary
  // merge follow-ups stay in automated recovery rather than the human inbox.
  cosEvents.on('tasks:changed', (data) => {
    handBackBlockedPrRemediation(data)
      .catch(err => console.error(`❌ Blocked PR remediation hand-back failed for task ${data?.task?.id}: ${err.message}`));
    if (isDaemonRunning() && data?.type === 'internal' && data.task?.status === 'blocked') {
      import('../blockedSystemInvestigation.js').then(({ recoverBlockedSystemTask }) => recoverBlockedSystemTask(data.task.id))
        .catch(err => console.error(`❌ Blocked-system investigation recovery failed: ${err.message}`));
    }
  });

  // A critical health transition reaches the bell even when no CoS view is open.
  cosEvents.on('health:critical', (issues) => {
    notifyCriticalHealth(issues)
      .catch(err => console.error(`❌ Critical-health notification failed: ${err.message}`));
  });
  cosEvents.on('health:check', (check) => {
    clearCriticalHealthIfRecovered(check)
      .catch(err => console.error(`❌ Critical-health recovery check failed: ${err.message}`));
  });

  // Changing the investigation override can make an already-queued held task
  // eligible. Re-run the normal dequeue so autonomy, budgets, leases, and
  // capacity remain the same as for every other system task.
  cosEvents.on('config:changed', () => {
    if (isDaemonRunning()) {
      scheduleDequeue();
      // Standing role/grant changes reconcile immediately; the watchdog's
      // persisted policy fingerprint coalesces unrelated config updates.
      import('../developmentWatchdog.js').then(({ runDevelopmentWatchdog }) => runDevelopmentWatchdog({ source: 'configuration' }))
        .catch(err => console.error(`❌ Development watchdog configuration reconciliation failed: ${err.message}`));
    }
  });

  cosEvents.on('task:on-demand-requested', () => {
    if (isDaemonRunning()) scheduleDequeue();
  });

  // The improvement-check timer (cosJobScheduler.scheduleNextImprovementCheck)
  // queues eligible improvement tasks then asks for a dequeue via this event,
  // since dequeueNextTask lives here. Mirrors the pre-extraction direct call.
  cosEvents.on('cos:dequeue-requested', () => {
    if (isDaemonRunning()) scheduleDequeue();
  });

  // Autonomous job lifecycle → re-register/cancel individual job timers
  cosEvents.on('jobs:toggled', async ({ id, enabled }) => {
    if (isDaemonRunning()) await registerSingleJobSchedule(id, { onEnable: enabled === true }).catch(err =>
      console.error(`❌ Failed to register job schedule on toggle for ${id}: ${err?.message ?? String(err)}`)
    );
  });

  cosEvents.on('jobs:updated', async ({ id, updates }) => {
    if (isDaemonRunning()) await registerSingleJobSchedule(id, { onEnable: updates?.enabled === true }).catch(err =>
      console.error(`❌ Failed to register job schedule on update for ${id}: ${err?.message ?? String(err)}`)
    );
  });

  cosEvents.on('jobs:created', async ({ id }) => {
    if (isDaemonRunning()) await registerSingleJobSchedule(id).catch(err =>
      console.error(`❌ Failed to register job schedule on create for ${id}: ${err?.message ?? String(err)}`)
    );
  });

  cosEvents.on('jobs:deleted', async ({ id }) => {
    cancelEvent(`job:${id}`);
  });

  // Schedule changes → re-compute next improvement check
  cosEvents.on('schedule:changed', async () => {
    if (isDaemonRunning()) await scheduleNextImprovementCheck().catch(err =>
      console.error(`❌ Failed to schedule next improvement check: ${err?.message ?? String(err)}`)
    );
  });

  const state = await loadState();

  // Auto-start when alwaysOn/autoStart is set, OR when the previous process left
  // `running: true` on disk. The in-memory daemon flag dies with the process, but
  // initializePersistentMindSupervisor (orphan-turn recovery + watchdog) only
  // runs inside start(). Without this, a portos-server restart with the mind mid-
  // turn leaves activeTurn stuck on disk forever — especially once the instance
  // password is on and keepalive's unauthenticated POST /api/cos/start 401s.
  if (state.config.alwaysOn || state.config.autoStart || state.running) {
    const reason = (state.config.alwaysOn || state.config.autoStart)
      ? 'alwaysOn mode'
      : 'persisted running=true after restart';
    console.log(`🚀 CoS auto-starting (${reason})`);
    await start();
  }
}

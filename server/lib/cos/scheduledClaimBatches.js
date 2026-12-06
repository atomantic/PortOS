/** Clock batches queue one normal CoS agent per issue, never nested workers. */
import { isTruthyMeta } from '../metadataFlags.js';

export function hasCustomClaimPrompt(interval) {
  return Boolean(interval?.promptCustomized || interval?.promptSource === 'user');
}

export function canUseParallelClaimBatches(taskType, interval) {
  return taskType === 'claim-issue' && interval?.type === 'cron' && interval.perpetual !== true
    && !hasCustomClaimPrompt(interval);
}

export function usesParallelClaimBatches(taskType, interval) {
  return canUseParallelClaimBatches(taskType, interval) && interval.taskMetadata?.parallelClaimBatches === true;
}

export const scheduledClaimBatchTaskId = (appId, issue, tick) => `sys-claim-batch-${appId.slice(0, 8)}-${issue}-${tick.toString(36)}`;

/** A clocked exact-issue claim, not an untargeted swarm or an ordinary system task. */
export function isScheduledClaimBatchTask(task) {
  const meta = task?.metadata;
  if (meta?.analysisType !== 'claim-issue' || !isTruthyMeta(meta.claimFlow) || typeof meta.app !== 'string' || !meta.app
    || typeof meta.claimTarget !== 'string' || !/^[1-9][0-9]*$/.test(meta.claimTarget)
    || typeof meta.scheduledClaimBatchAt !== 'string') return false;
  const tick = Date.parse(meta.scheduledClaimBatchAt);
  return Number.isFinite(tick) && task.id === scheduledClaimBatchTaskId(meta.app, meta.claimTarget, tick);
}

export function scheduledClaimBatchCapacity(state, tasks, appId, pendingReservations = 0) {
  const limit = state.config?.maxConcurrentAgents;
  if (!Number.isSafeInteger(limit) || limit < 1) return 0;
  const projectLimit = state.config.maxConcurrentAgentsPerProject || limit;
  const running = Object.values(state.agents || {}).filter(agent => agent.status === 'running');
  const runningIds = new Set(running.map(agent => agent.taskId));
  // Reserve queued or launching members of earlier batches, even before CoS
  // registers a running agent. Actual spawn uses normal CoS admission again.
  const outstanding = tasks.filter(task => task.metadata?.scheduledClaimBatchAt && ['pending', 'in_progress'].includes(task.status)
    && !runningIds.has(task.id));
  const projectRunning = running.filter(agent => (agent.metadata?.taskApp || agent.metadata?.app) === appId).length;
  const projectPending = outstanding.filter(task => task.metadata.app === appId).length;
  return Math.max(0, Math.min(limit - running.length - outstanding.length - pendingReservations,
    projectLimit - projectRunning - projectPending));
}

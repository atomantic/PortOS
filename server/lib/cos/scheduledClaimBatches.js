/** Clock batches queue overlapping claim-issue swarm agents within CoS agent capacity. */
import { isTruthyMeta } from '../metadataFlags.js';

// Mirrors SWARM_COUNT_MIN/MAX in cosTaskMetadata.js without pulling server-only
// validation schemas into client bundles that import this leaf.
const MIN_SWARM_BATCH_SIZE = 2;
const MAX_SWARM_BATCH_SIZE = 12;

export function hasCustomClaimPrompt(interval) {
  return Boolean(interval?.promptCustomized || interval?.promptSource === 'user');
}

export function hasSwarmBatchSize(taskMetadata) {
  const count = Number(taskMetadata?.swarmCount);
  return Number.isSafeInteger(count) && count >= MIN_SWARM_BATCH_SIZE && count <= MAX_SWARM_BATCH_SIZE;
}

export function canUseParallelClaimBatches(taskType, interval) {
  return taskType === 'claim-issue' && interval?.type === 'cron' && interval.perpetual !== true
    && !hasCustomClaimPrompt(interval);
}

export function usesParallelClaimBatches(taskType, interval) {
  return canUseParallelClaimBatches(taskType, interval)
    && interval.taskMetadata?.parallelClaimBatches === true
    && hasSwarmBatchSize(interval.taskMetadata);
}

export const scheduledClaimBatchTaskId = (appId, tick) => `sys-claim-batch-${appId.slice(0, 8)}-${tick.toString(36)}`;

const legacyScheduledClaimBatchTaskId = (appId, issue, tick) =>
  `sys-claim-batch-${appId.slice(0, 8)}-${issue}-${tick.toString(36)}`;

/** A clocked overlapping claim-issue swarm task, not an ordinary system task. */
export function isScheduledClaimBatchSwarmTask(task) {
  const meta = task?.metadata;
  if (meta?.analysisType !== 'claim-issue' || !isTruthyMeta(meta.claimFlow) || typeof meta.app !== 'string' || !meta.app
    || meta.claimTarget || !hasSwarmBatchSize(meta) || typeof meta.scheduledClaimBatchAt !== 'string') return false;
  const tick = Date.parse(meta.scheduledClaimBatchAt);
  return Number.isFinite(tick) && task.id === scheduledClaimBatchTaskId(meta.app, tick);
}

/** Legacy exact-issue batch task queued before overlapping batches launched swarms. */
function isLegacyScheduledClaimBatchTask(task) {
  const meta = task?.metadata;
  if (meta?.analysisType !== 'claim-issue' || !isTruthyMeta(meta.claimFlow) || typeof meta.app !== 'string' || !meta.app
    || typeof meta.claimTarget !== 'string' || !/^[1-9][0-9]*$/.test(meta.claimTarget)
    || typeof meta.scheduledClaimBatchAt !== 'string') return false;
  const tick = Date.parse(meta.scheduledClaimBatchAt);
  return Number.isFinite(tick) && task.id === legacyScheduledClaimBatchTaskId(meta.app, meta.claimTarget, tick);
}

/** A clocked scheduled claim batch task (current swarm batch or legacy exact-issue batch). */
export function isScheduledClaimBatchTask(task) {
  return isScheduledClaimBatchSwarmTask(task) || isLegacyScheduledClaimBatchTask(task);
}

export function scheduledClaimBatchCapacity(state, tasks, appId, countPendingReservations = () => 0) {
  const limit = state.config?.maxConcurrentAgents;
  if (!Number.isSafeInteger(limit) || limit < 1) return 0;
  const projectLimit = state.config.maxConcurrentAgentsPerProject || limit;
  const running = Object.values(state.agents || {}).filter(agent => agent.status === 'running');
  const runningIds = new Set(running.map(agent => agent.taskId));
  // Reserve queued or launching members of earlier batches, even before CoS
  // registers a running agent. Actual spawn uses normal CoS admission again.
  const outstanding = tasks.filter(task => task.metadata?.scheduledClaimBatchAt && ['pending', 'in_progress'].includes(task.status)
    && !runningIds.has(task.id));
  // A launching batch already reserves a slot through its queue row. Exclude
  // those task ids from the in-process spawn reservations, just as registered
  // running agents are excluded, so each batch consumes exactly one slot.
  const pendingReservations = countPendingReservations(outstanding.map(task => task.id));
  const projectRunning = running.filter(agent => (agent.metadata?.taskApp || agent.metadata?.app) === appId).length;
  const projectPending = outstanding.filter(task => task.metadata.app === appId).length;
  return Math.max(0, Math.min(limit - running.length - outstanding.length - pendingReservations,
    projectLimit - projectRunning - projectPending));
}

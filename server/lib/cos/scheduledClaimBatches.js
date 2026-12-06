/** Clock batches queue one normal CoS agent per issue, never nested workers. */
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

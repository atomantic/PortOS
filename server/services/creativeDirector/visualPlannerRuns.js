/** Track exact provider runs for cancellation of data-only visual commission planning. */
const live = new Map();

async function requestStop(entry) {
  if (!entry.providerRunId || entry.settled || entry.stopping || entry.stoppedProvider) return;
  entry.stopping = true;
  try {
    const { stopRun } = await import('../runner.js');
    entry.stoppedProvider = await stopRun(entry.providerRunId);
  } catch (error) {
    console.log(`⚠️ CD visual planner stop failed: ${error.message}`);
  } finally {
    entry.stopping = false;
    // Admission and CLI registration are separated by an async boundary. If Stop
    // landed in that gap, retry briefly for the actual child. A not-yet-admitted
    // call is refused by beforeExecute instead and never needs a child to kill.
    if (!entry.stoppedProvider && entry.admitted && !entry.settled && entry.retries++ < 8) {
      entry.retryTimer = setTimeout(() => { void requestStop(entry); }, 25);
      entry.retryTimer.unref?.();
    }
  }
}

export function trackVisualPlanner(projectId, runId) {
  const entry = { projectId, runId, canceled: false, admitted: false, settled: false, retries: 0 };
  live.set(runId, entry);
  return {
    get canceled() { return entry.canceled; },
    onRunCreated(providerRunId) {
      entry.providerRunId = providerRunId;
      if (entry.canceled) void requestStop(entry);
    },
    admit() { entry.admitted = true; },
    settle() {
      entry.settled = true;
      clearTimeout(entry.retryTimer);
      live.delete(runId);
    },
  };
}

/** Hard stop can cancel all currently tracked runs; repin/retirement narrows to exact rows. */
export async function cancelVisualPlannerRuns(projectId, runIds = null) {
  const entries = [...live.values()].filter(entry => entry.projectId === projectId && (!runIds || runIds.has(entry.runId)));
  for (const entry of entries) entry.canceled = true;
  await Promise.all(entries.map(requestStop));
}

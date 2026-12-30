/** Stitch app-wide task identity and immutable no-tool delivery posture. */
export const STITCH_EVALUATION_TASK_TYPE = 'stitch-evaluation';
export const stitchOnDemandTaskId = requestId => `sys-stitch-demand-${requestId}`;
export const STITCH_EVALUATION_EXECUTION_PROFILE = 'stitch-evaluation';
export const STITCH_EVALUATION_DELIVERY = Object.freeze({
  executionProfile: STITCH_EVALUATION_EXECUTION_PROFILE,
  readOnly: true, useWorktree: false, openPR: false, fileIssues: false,
  noCodeOutput: true, worktreeChangesExpected: false, simplify: false, reviewLoop: false,
});
export const isStitchEvaluationTask = task => task?.metadata?.analysisType === STITCH_EVALUATION_TASK_TYPE
  || task?.metadata?.taskAnalysisType === STITCH_EVALUATION_TASK_TYPE;

/** Idempotently enforce the evaluator's immutable posture before persistence
 * and again before dispatch, never treating schedule metadata as authority. */
export function applyStitchEvaluationDelivery(metadata) {
  Object.assign(metadata, STITCH_EVALUATION_DELIVERY);
  delete metadata.pipeline;
  return metadata;
}

/** One prepared cohort authorizes only one evaluation attempt. Close its
 * queue row without claiming delivery success; retry means a fresh app run. */
export function retireStitchEvaluationTask(task, reason, category) {
  const note = `${reason || 'Stitch evaluation did not complete.'} Run a fresh app evaluation from its scheduled task; this attempt cannot be replayed.`;
  return {
    status: 'completed',
    metadata: {
      ...task.metadata,
      retryPendingCleanup: undefined,
      retryPendingSince: undefined,
      blockedReason: undefined,
      blockedCategory: undefined,
      blockedAt: undefined,
      cooldownUntil: undefined,
      lastErrorCategory: category || 'stitch-evaluation-incomplete',
      taskOutcomeNote: note,
      taskOutcome: { status: 'incomplete', reason: note },
    },
  };
}

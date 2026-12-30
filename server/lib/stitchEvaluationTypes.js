/** Stitch app-wide task identity and immutable no-tool delivery posture. */
export const STITCH_EVALUATION_TASK_TYPE = 'stitch-evaluation';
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

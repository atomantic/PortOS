/** Stable public entry points for the merge-on-green queue and its handoff follow-ups. */

export {
  PENDING_MERGE_SWEEP_INTERVAL_MS,
  MAX_PENDING_MERGE_TICKS,
  readPendingMergePrs,
  clearPendingMergeAssessmentHolds,
  queuePendingMerge,
  isPendingMergeReady,
  processPendingMergePrs,
  sweepPendingMergePrs,
  _sweepPendingMergeApp,
} from './mergeQueue/pendingMerge.js';
export {
  HANDOFF_FOLLOW_UP_INTERVAL_MS,
  HANDOFF_FOLLOW_UP_FAST_POLLS,
  HANDOFF_FOLLOW_UP_BACKOFF_MS,
  HANDOFF_FOLLOW_UP_CAP_MS,
  mergeHandoffSuccessorBlocked,
  followUpHandoffReceipt,
  setHandoffFollowUpGate,
  cancelHandoffFollowUps,
  nudgeLocalPendingMergePrs,
} from './mergeQueue/handoffFollowUp.js';

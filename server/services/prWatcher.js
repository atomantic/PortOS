/** Stable public entry points for PR discovery, pending merges, and handoff follow-ups. */

export {
  getSelfLogin,
  __resetSelfLoginCache,
  readPrWatcherState,
  persistPrWatcherState,
  checkPullRequests,
  formatPullRequestsForPrompt,
} from './prWatcher/discovery.js';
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
} from './prWatcher/pendingMerge.js';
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
} from './prWatcher/handoffFollowUp.js';

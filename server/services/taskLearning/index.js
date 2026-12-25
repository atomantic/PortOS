/**
 * Task Learning Service — barrel
 *
 * Keeps run statistics from completed tasks: success rates, durations and
 * error categories.
 *
 * The implementation is split by concern:
 *   - store.js                — shared persistence, cache, mutex, pure helpers
 *   - metrics.js              — recording completions + rebuilding aggregates
 *   - reset.js                — destructive per-task-type reset leaf (imported by
 *                               metrics; owns no cycle)
 *   - performance.js          — success summaries and the per-task-type rows
 *   - safetyKind.js           — outward-facing/irreversible safety-kind classifier
 *   - durations.js            — duration estimates + queue completion
 *   - lifecycle.js            — init wiring + history backfill
 *
 * This barrel is the shared entry point for callers of `taskLearning.js`.
 */

export {
  clearLearningCache,
  extractTaskType,
  classifyUntypedTask,
  isSandboxedTaskType,
  EXTERNAL_UNTYPED_TASK_TYPE,
  appendRecentOutcome,
  computeWindowedStats,
  computeEffectiveSuccessRate,
  isSkipCandidate,
  EFFECTIVE_RATE_MIN_WINDOW_SAMPLES,
  RECENT_OUTCOMES_CAP,
  DEFAULT_WINDOW_MAX_COUNT,
  DEFAULT_WINDOW_MAX_AGE_MS,
  ENVIRONMENTAL_ERROR_CATEGORIES
} from './store.js';

export {
  recordTaskCompletion,
  buildTaskTelemetryContext,
  computeLatencySplit,
  recordFailureSignature,
  recordEnvironmentalFailure
} from './metrics.js';

export {
  purgeEnvironmentalFailuresForType,
  resetTaskTypeLearning,
  removeTaskTypeFromLearningData
} from './reset.js';

export {
  getPerformanceSummary,
  getLearningSummary
} from './performance.js';

export {
  getTaskDurationEstimate,
  getAllTaskDurations
} from './durations.js';

export {
  classifySafetyKind,
  requiresSafetyApproval,
  REVERSIBLE_SAFETY_KIND,
  OUTWARD_SAFETY_KINDS,
  DEFAULT_ALWAYS_APPROVE_KINDS
} from './safetyKind.js';

export {
  initTaskLearning,
  backfillFromHistory
} from './lifecycle.js';

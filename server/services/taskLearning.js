/**
 * Task Learning Service
 *
 * Keeps run statistics from completed tasks: success rates, durations and
 * error categories.
 *
 * The implementation lives in `./taskLearning/` (split by concern: store,
 * metrics, performance, durations, lifecycle).
 * This file is a stable barrel that preserves the original public API so
 * every importer of `./taskLearning.js` keeps working unchanged.
 */

export * from './taskLearning/index.js';

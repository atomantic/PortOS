/**
 * Programmatic scheduled-task handlers: work PortOS performs ITSELF (no agent, no CoS task).
 * Each module exports:
 *   run({ params, job, force })   → { dispatched, summary?, reason?, detail? }
 *
 * `run` may spend and reports `dispatched: false` with a `reason` when it declines.
 * Modules are lazy-imported so naming types does not load the universe store and media queue.
 */

/**
 * Task type → module import thunk. The TASK-TYPE list lives in `taskScheduleRegistry.js`
 * (`PROGRAMMATIC_SCHEDULED_TASK_TYPES`), not derived from these keys, so that widely
 * imported registry takes no import (server/AGENTS.md "Import scoping");
 * `taskScheduleRegistry.programmatic.test.js` asserts the two agree.
 */
export const SCHEDULED_HANDLER_MODULES = {
  'quality-audit-batch': () => import('./qualityAuditBatch.js'),
  'music-video-autopilot': () => import('./musicVideoAutopilot.js'),
  'code-animation-benchmark': () => import('./codeAnimationBenchmark.js'),
  'universe-bible-describe': () => import('./universeBibleDescribe.js'),
  'universe-bible-images': () => import('./universeBibleImages.js'),
};

// `Object.hasOwn`: an inherited key like 'constructor' must not resolve to a module.
const load = async (taskType) =>
  (typeof taskType === 'string' && Object.hasOwn(SCHEDULED_HANDLER_MODULES, taskType)
    ? SCHEDULED_HANDLER_MODULES[taskType]()
    : null);

/** Run one handler; a throw becomes a non-dispatch so one failure does not stop the caller's drain. */
export async function runScheduledHandler({ taskType, params, job, force = false } = {}) {
  // Lazy init and synchronous handler throws share the rejected-promise boundary.
  return load(taskType)
    .then((mod) => mod
      ? mod.run({ params, job, force })
      : { dispatched: false, reason: `unknown scheduled handler: ${taskType}` })
    .catch((err) => ({ dispatched: false, reason: `handler failed: ${err.message}` }));
}

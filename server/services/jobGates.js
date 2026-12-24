/**
 * Job Gates Service
 *
 * Provides precondition checks ("gates") for autonomous jobs that determine
 * whether an LLM agent actually needs to be spawned. When a gate returns
 * { shouldRun: false }, the job completes successfully without consuming
 * an agent slot or incurring LLM costs.
 *
 * Gate functions are pure async predicates registered by job ID. Each returns:
 *   { shouldRun: boolean, reason: string, context?: object }
 *
 * To add a new gate, register it in the GATES object below.
 */

/**
 * Autobiography gate: the story prompt is an optional per-install feature, so
 * the job stays silent on an install where the user turned it off — the job's
 * own `enabled` flag governs the cadence, the feature flag governs whether the
 * feature exists here at all.
 */
async function autobiographyPromptGate() {
  const { isInstanceFeatureEnabled } = await import('./instanceFeatures.js');
  if (await isInstanceFeatureEnabled('autobiography')) {
    return { shouldRun: true, reason: 'Autobiography feature enabled' };
  }
  return { shouldRun: false, reason: 'Autobiography feature disabled on this instance' };
}

/**
 * Registry of gate functions keyed by job ID.
 * Jobs without a gate entry always run (no precondition).
 */
const GATES = Object.assign(Object.create(null), {
  'job-autobiography-prompt': autobiographyPromptGate
});

/**
 * Check whether a job should run by evaluating its gate function.
 * Jobs without a registered gate always pass (shouldRun: true).
 *
 * @param {string} jobId - The job ID to check
 * @returns {Promise<{shouldRun: boolean, reason: string, context?: object}>}
 */
export async function checkJobGate(jobId) {
  const gateFn = GATES[jobId];
  if (!gateFn) {
    return { shouldRun: true, reason: 'No gate configured' };
  }
  return gateFn();
}

/**
 * Check if a job has a gate registered.
 * @param {string} jobId
 * @returns {boolean}
 */
export function hasGate(jobId) {
  return  Object.hasOwn(GATES, jobId);
}

/**
 * Get all registered gate IDs (for introspection/UI).
 * @returns {string[]}
 */
export function getRegisteredGates() {
  return Object.keys(GATES);
}

// GATES is not exported to prevent external mutation — use checkJobGate/hasGate/getRegisteredGates instead

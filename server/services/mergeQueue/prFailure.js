/** Classify why an unmerged pull request cannot merge, from a `gh pr view` read. Pure. */

// gh's statusCheckRollup mixes CheckRun (`conclusion`) and StatusContext (`state`); both are upper-cased.
// CANCELLED, SKIPPED and NEUTRAL are ambiguous, so they are not counted as a failure.
const FAILED_CHECK_VERDICTS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);

/**
 * Classify a `gh pr view --json state,mergeStateStatus,statusCheckRollup` read.
 *
 *   - `merge-conflict`    — `mergeStateStatus` is DIRTY. Checked first: a conflicted
 *                           branch is the more fundamental blocker.
 *   - `validation-failed` — a check reported a failing verdict.
 *
 * Returns null when the PR is merged or no failure is indicated.
 */
export function classifyPrFailure(prView) {
  if (!prView || typeof prView !== 'object') return null;
  if (String(prView.state || '').toUpperCase() === 'MERGED') return null;
  if (String(prView.mergeStateStatus || '').toUpperCase() === 'DIRTY') return 'merge-conflict';
  const rollup = Array.isArray(prView.statusCheckRollup) ? prView.statusCheckRollup : [];
  for (const check of rollup) {
    const verdict = String(check?.conclusion || check?.state || '').toUpperCase();
    if (FAILED_CHECK_VERDICTS.has(verdict)) return 'validation-failed';
  }
  return null;
}

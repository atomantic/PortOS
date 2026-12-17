/**
 * One concern: recognise the handled, self-clearing waits `execGh` rejects
 * with — a GitHub quota pause (`GITHUB_QUOTA_WAIT`) or a per-key failure
 * cooldown (`GH_BACKOFF_ACTIVE`). Callers log these on stdout as a non-failure
 * instead of stderr. Kept out of github.js so suites that mock that module
 * wholesale still get the real predicate.
 */
export function isGhHandledWait(err) {
  return err?.code === 'GITHUB_QUOTA_WAIT' || err?.code === 'GH_BACKOFF_ACTIVE';
}

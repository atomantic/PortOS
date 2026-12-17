/**
 * Recognises the handled, self-clearing waits `execGh` rejects with: a GitHub
 * quota pause or a per-key failure cooldown.
 *
 * Callers log these on stdout as a non-failure. Kept out of github.js so suites
 * that mock that module still get the real predicate.
 */
export function isGhHandledWait(err) {
  return err?.code === 'GITHUB_QUOTA_WAIT' || err?.code === 'GH_BACKOFF_ACTIVE';
}

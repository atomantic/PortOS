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

/**
 * Handled waits plus a cancelled call (PM2 shutdown aborts in-flight `execGh`):
 * expected degraded states that must not reach stderr ("stderr means investigate").
 */
export function isExpectedGhSkipError(err) {
  return isGhHandledWait(err) || err?.name === 'AbortError';
}

/** Single-line stdout log for an expected skip: `⏳` for a wait, `🛑` for a cancelled call. */
export function logExpectedGhSkip(label, action, err) {
  const marker = err?.name === 'AbortError' ? '🛑' : '⏳';
  console.log(`${marker} ${label}: ${action} skipped: ${err.message}`);
}

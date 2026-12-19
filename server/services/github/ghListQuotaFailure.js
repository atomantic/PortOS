/** Public issue/PR list response: do not leak raw gh diagnostics to the UI. */
export function ghListQuotaFailure({ retryAt }) {
  return {
    reason: 'gh-rate-limited',
    transient: true,
    headline: 'GitHub rate limit reached',
    remedy: Number.isFinite(retryAt) ? null : 'Wait for the GitHub quota to reset',
    ...(Number.isFinite(retryAt) ? { retryAt: new Date(retryAt).toISOString() } : {}),
  };
}

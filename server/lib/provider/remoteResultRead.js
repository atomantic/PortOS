/** Repeating reads from a hosted media provider: which failures are temporary, and `readHostedResult` for a finished, billed result. */

import { describeFetchError } from '../fetchErrorChain.js';
import { retryWithBackoff } from '../retryWithBackoff.js';

// How often a host may answer "not now" to a finished result's read: with the waits below, a little over a
// minute, so an ordinary rate limit or restart passes. A lost connection has no such limit.
const MAX_REFUSED_READS = 10;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 15_000;
// A step that overran its own limit by this much was interrupted by host sleep.
const HOST_SUSPENDED_MS = 60_000;

/** How long the host slept during a step started at `startedAt` that can last `limitMs` at most, or 0. */
export function hostSleptMs(startedAt, limitMs) {
  const overrun = Date.now() - startedAt - limitMs;
  return overrun > HOST_SUSPENDED_MS ? overrun : 0;
}

/** An HTTP answer that says "not now": timeout, too early, rate limited or a server fault. */
export const isTransientReadStatus = (status) => status === 408 || status === 425 || status === 429
  || (status >= 500 && status <= 599);

/** The provider answered and refused this read for good (`err.upstreamStatus`: a revoked key, an unknown request). */
export const isPermanentReadRefusal = (err) => {
  const status = err?.upstreamStatus;
  return status >= 400 && status < 500 && !isTransientReadStatus(status);
};

/** The finished render's result is gone (`err.resultStatus`, the answer to its read), so reading it again cannot help. */
export const isResultGone = (err) => err?.resultStatus === 404 || err?.resultStatus === 410;

/** The exchange broke or timed out, before or during the body (undici reports a cut body as `terminated`). */
export const isConnectionFailure = (err) => err?.name === 'AbortError' || err?.name === 'TimeoutError'
  || /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|UND_ERR_(SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|fetch failed|network error|socket hang up|terminated/i
    .test(describeFetchError(err));

/**
 * Read the result of a finished, already billed render, repeating a read that fails temporarily for up to
 * `timeoutMs`, not counting host sleep. `read(remainingMs)` makes one whole attempt, body included; when the
 * host answers with an error status it throws with `transientRead: isTransientReadStatus(status)`. Any other
 * error that is not a connection failure is final. `signal` (the job's cancel) ends an attempt or a wait at once.
 */
export function readHostedResult(read, { signal, timeoutMs, label }) {
  let refused = 0;
  let remainingMs = timeoutMs;
  let startedAt;
  const waitMs = (attempt) => Math.min(RETRY_BASE_MS * (2 ** attempt), RETRY_MAX_MS);
  const isTemporary = (err) => (err.transientRead === undefined ? isConnectionFailure(err) : err.transientRead && ++refused < MAX_REFUSED_READS);
  return retryWithBackoff(() => {
    startedAt = Date.now();
    return read(remainingMs);
  }, {
    attempts: Number.MAX_SAFE_INTEGER,
    signal,
    delayFn: waitMs,
    retryIf: (err, attempt) => {
      if (!hostSleptMs(startedAt, remainingMs)) remainingMs -= Date.now() - startedAt;
      remainingMs -= waitMs(attempt);
      return remainingMs > 0 && isTemporary(err);
    },
    onRetry: (err, { attempt }) => {
      if (attempt === 0) console.log(`⏳ ${label} was interrupted, trying again: ${err.message}`);
    },
  });
}

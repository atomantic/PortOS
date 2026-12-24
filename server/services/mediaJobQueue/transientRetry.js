/**
 * Requeue policy for a render a hosted provider turned away for a moment (#24580).
 *
 * `isTransientFailure(payload)` reads a provider failure as busy, rate limited
 * or briefly down. `planTransientRetry(job, payload)` decides whether that job
 * goes back to the front of its swim lane instead of failing: only when the
 * provider did not render (so nothing was billed or produced) and attempts
 * remain. The waiting job holds its whole swim lane until `transientRetryAt`
 * (`transientRetryHoldUntil`), so the jobs queued behind it do not dispatch into
 * the same outage. Both fields are persisted, so a restart keeps the wait.
 */

import { existsSync } from 'node:fs';
import { formatClockWithZone } from '../../lib/timezone.js';
import { isTransientProviderError, TRANSIENT_RETRY_DELAYS_MS } from '../../lib/provider/providerTransientRetry.js';
import { parseQuotaDeferral } from '../../lib/image/imageQuotaSignal.js';
import { normalizeTempPaths } from './persistence.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';
import { isLocalFinishReplay } from './jobLane.js';

export const TRANSIENT_HTTP_STATUSES = Object.freeze([429, 500, 502, 503, 504]);

// Subscription CLI lanes: a failed run there exits without an artifact and
// without a per-render charge, so "no output" is enough to prove it did not render.
const SUBSCRIPTION_CLI_LANES = new Set(['image:codex', 'image:grok', 'image:agy', 'video:grok']);

let retryDelaysMs = TRANSIENT_RETRY_DELAYS_MS;

const failureStatus = (payload) => Number(payload?.upstreamStatus ?? payload?.status ?? payload?.statusCode);

/** Busy, rate limited or briefly down, by its HTTP status or its words. */
export function isTransientFailure(payload) {
  if (TRANSIENT_HTTP_STATUSES.includes(failureStatus(payload))) return true;
  const message = String(payload?.error || payload?.message || '');
  return isTransientProviderError(typeof payload?.transient === 'boolean'
    ? { message, transient: payload.transient } : message);
}

function didNotRender(job, payload) {
  if (payload?.notRendered === true) return true;
  if (!SUBSCRIPTION_CLI_LANES.has(`${job.kind}:${job.params?.mode}`)) return false;
  return !payload?.filename && !(Array.isArray(payload?.results) && payload.results.length);
}

// A requeue re-dispatches the same params, so every staged upload must still be
// on disk; an adapter that already released its inputs fails as before.
const stagedInputsPresent = (params) => [params?.uploadedTempPath, params?.audioFilePath,
  ...normalizeTempPaths(params?.uploadedTempPaths)].filter(Boolean).every((path) => existsSync(path));

// Multi-part renders can have published earlier parts; a production attempt
// carries a dispatch receipt that must not be replayed.
const singleRender = (params) => !(Array.isArray(params?.chainDurations) && params.chainDurations.length > 1)
  && !(Number(params?.chunks) > 1) && !params?.videoProduction;

/**
 * Whether this failure qualifies for a requeue at all, attempts aside. An
 * exhausted quota that states its reset is not a blip: it fails as before and
 * the quota cooldown (limits.js) holds the jobs behind it until that instant.
 */
export function isRequeueableFailure(job, payload) {
  return !job.cancelRequested && !isRemoteMediaJob(job) && !isLocalFinishReplay(job)
    && singleRender(job.params) && isTransientFailure(payload) && didNotRender(job, payload)
    && !parseQuotaDeferral(String(payload?.error || '')) && stagedInputsPresent(job.params);
}

export const transientRetryLimit = () => retryDelaysMs.length;

/** `{ attempt, retryAt }` for a requeue, or null when the job should settle. */
export function planTransientRetry(job, payload, now = Date.now()) {
  if (!isRequeueableFailure(job, payload)) return null;
  const done = Number.isSafeInteger(job.transientAttempts) && job.transientAttempts > 0 ? job.transientAttempts : 0;
  if (done >= retryDelaysMs.length) return null;
  return { attempt: done + 1, retryAt: now + retryDelaysMs[done] };
}

/** The terminal error once the retries are used up, naming them. */
export function exhaustedTransientError(job, payload, error) {
  const done = Number.isSafeInteger(job.transientAttempts) ? job.transientAttempts : 0;
  if (done < 1 || !isRequeueableFailure(job, payload)) return error;
  return `${error} (provider still busy after ${done} ${done === 1 ? 'retry' : 'retries'})`;
}

/**
 * The instant a queued job's swim lane is held until, or 0 when it is clear.
 * A persisted instant further out than the longest wait is not one this queue
 * wrote, so it holds nothing rather than parking the lane indefinitely.
 */
export function transientRetryHoldUntil(job, now = Date.now()) {
  const retryAt = job?.transientRetryAt;
  if (job?.status !== 'queued' || !Number.isFinite(retryAt) || retryAt <= now) return 0;
  return retryAt - now <= Math.max(...retryDelaysMs) ? retryAt : 0;
}

export const TRANSIENT_WAIT_PATTERN = /^Provider busy: retry \d+ of \d+ at /;
export function transientRetryMessage(attempt, retryAt, timeZone) {
  return `Provider busy: retry ${attempt} of ${transientRetryLimit()} at ${formatClockWithZone(retryAt, timeZone)}`;
}

// Test-only: shorten the waits so a suite can drive the whole cycle.
export function setTransientRetryDelaysForTests(delays = TRANSIENT_RETRY_DELAYS_MS) {
  retryDelaysMs = delays;
}

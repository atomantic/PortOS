/**
 * The machine-local "waiting for a stopped local runtime" hold of the Persistent Mind.
 *
 * With the maintainer role enabled, every provider call re-reads the pinned local runtime's model catalog. A stopped
 * on-demand runtime (Splash, Slotstream, MTPLX, ...) is a valid idle state that PortOS deliberately never starts on its
 * own, so that refusal is transient rather than a policy verdict: the wake is held under a typed pause until the exact
 * configured runtime serves the configured model again, then resumed once. The hold records the route and a
 * fingerprint of the config it was refused under, so recovery never resumes onto a different provider, model, role or
 * grant set. It lives in machine-local CoS state only and is never federated.
 */
import { trimTo } from '../textUtils.js';

/** `unavailableReason` a call denial carries when the pinned local runtime's model catalog did not answer. */
export const LOCAL_CATALOG_UNAVAILABLE = 'local-catalog-unavailable';

const PAUSE_PREFIX = 'Waiting for the local model runtime:';

/** Readiness re-checks list models only (`GET /v1/models`); they back off from 30 seconds to a 10-minute ceiling. */
export const LOCAL_RUNTIME_PROBE_BASE_MS = 30_000;
export const LOCAL_RUNTIME_PROBE_MAX_MS = 10 * 60_000;

/** The visible pause reason: what stopped and the one action that continues the wake. */
export function localRuntimeWaitPauseReason(label) {
  const name = trimTo(label, 80) || 'the configured runtime';
  return `${PAUSE_PREFIX} ${name} is not serving its model catalog. Start ${name} to continue; `
    + 'Persistent Mind resumes its pending wake on its own once the configured model answers.';
}

export function isLocalRuntimeWaitPauseReason(reason) {
  return typeof reason === 'string' && reason.startsWith(PAUSE_PREFIX);
}

const asFingerprint = (value) => (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null);
const asIso = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
const asManageUrl = (value) => (typeof value === 'string' && /^\/[A-Za-z0-9/_-]{0,200}$/.test(value) ? value : null);

/**
 * The hold record, or null when any identifying field is missing. It is only meaningful while the mind is paused
 * under the wait reason: `normalizePersistentMindState` drops it otherwise, so a user pause, resume, stop or message
 * that replaces the reason also ends the hold.
 */
export function normalizeLocalRuntimeWait(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const wait = {
    runtimeKind: trimTo(raw.runtimeKind, 40),
    runtimeLabel: trimTo(raw.runtimeLabel, 80),
    manageUrl: asManageUrl(raw.manageUrl),
    providerId: trimTo(raw.providerId, 200),
    model: trimTo(raw.model, 500),
    fingerprint: asFingerprint(raw.fingerprint),
    since: asIso(raw.since),
  };
  return wait.runtimeKind && wait.providerId && wait.model && wait.fingerprint && wait.since ? wait : null;
}

/** The live hold of a normalized mind state, or null. */
export function activeLocalRuntimeWait(mind) {
  return mind?.status === 'paused' && isLocalRuntimeWaitPauseReason(mind.pauseReason)
    ? normalizeLocalRuntimeWait(mind.localRuntimeWait)
    : null;
}

/** @param {number} attempt zero-based readiness re-check count */
export function localRuntimeProbeDelayMs(attempt = 0) {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(LOCAL_RUNTIME_PROBE_MAX_MS, LOCAL_RUNTIME_PROBE_BASE_MS * (2 ** Math.min(n, 8)));
}

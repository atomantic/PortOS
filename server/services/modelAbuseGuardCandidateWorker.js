/**
 * The warm worker for the shadow guard candidate: one Python process that keeps
 * the classifier loaded between screens (`lib/jsonLineWorker.js`).
 *
 * Nothing here runs at boot or on import. The process starts for the first
 * shadow score of an installed candidate and the idle timer stops it, which is
 * what returns the model's memory between bursts of screening.
 */

import { createJsonLineWorker } from '../lib/jsonLineWorker.js';
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';
import {
  MODEL_ABUSE_GUARD_CANDIDATE_IDLE_UNLOAD_MS,
  MODEL_ABUSE_GUARD_CANDIDATE_MAX_QUEUED_REQUESTS,
  MODEL_ABUSE_GUARD_CANDIDATE_MAX_REPLY_CHARS,
  MODEL_ABUSE_GUARD_CANDIDATE_REQUEST_TIMEOUT_MS,
  MODEL_ABUSE_GUARD_CANDIDATE_START_TIMEOUT_MS,
} from '../lib/modelAbuseGuard.js';
import { notifyGuardCandidateChanged } from './modelAbuseGuardCandidateEvents.js';

const worker = createJsonLineWorker({
  label: 'Guard candidate worker',
  codePrefix: 'guard-candidate',
  idleUnloadMs: MODEL_ABUSE_GUARD_CANDIDATE_IDLE_UNLOAD_MS,
  startTimeoutMs: MODEL_ABUSE_GUARD_CANDIDATE_START_TIMEOUT_MS,
  requestTimeoutMs: MODEL_ABUSE_GUARD_CANDIDATE_REQUEST_TIMEOUT_MS,
  maxReplyChars: MODEL_ABUSE_GUARD_CANDIDATE_MAX_REPLY_CHARS,
  maxQueuedRequests: MODEL_ABUSE_GUARD_CANDIDATE_MAX_QUEUED_REQUESTS,
  onResidencyChange: () => notifyGuardCandidateChanged('status'),
});

export const requestGuardCandidateWorker = worker.request;
export const stopGuardCandidateWorker = worker.stop;
export const isGuardCandidateWorkerResident = worker.isResident;
export const drainGuardCandidateWorkerStops = worker.drainStops;

registerShutdownHook('guardCandidateWorker:stop', stopGuardCandidateWorker);
registerShutdownHook('guardCandidateWorker:drain', drainGuardCandidateWorkerStops);

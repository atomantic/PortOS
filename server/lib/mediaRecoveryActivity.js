/**
 * Identify recoverable media jobs, segment processes and completed accelerator claims.
 */

import { isPlainObject } from './objects.js';

export const JOB_KINDS = Object.freeze([
  'video', 'video-upscale', 'video-erase', 'video-stitch', 'video-vertical',
  'continuity-audit', 'video-sharing', 'html-composition', 'image', 'audio', 'supercollider', 'daw-bounce',
]);
export const JOB_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'canceled']);

export const isEmptyLegacyMediaJob = job => isPlainObject(job) && Object.keys(job).length === 0;

// Retired training jobs are still recognized on disk so the queue can cancel
// interrupted training without touching its process or artifacts.
export const isValidPersistedMediaJob = job => isPlainObject(job) && typeof job.id === 'string'
  && (JOB_KINDS.includes(job.kind) || job.kind === 'training') && JOB_STATUSES.includes(job.status);

/** A queued or terminal-looking job can still own an interrupted provider. */
export function remoteMediaRecoveryPending(job) {
  return (job.status === 'queued' && (job.params?.remoteMedia?.reconcile === true
      || job.params?.reattach === true || job.params?.topazRecovery === true || Boolean(job.remoteRequest)))
    || job.params?.remotePeerReservation === true
    || job.result?.topazUncertain === true;
}

export function mediaRecoveryPending(job) {
  if (isEmptyLegacyMediaJob(job)) return false;
  if (!isPlainObject(job) || !JOB_STATUSES.includes(job.status)) return true;
  return job.status === 'running' || remoteMediaRecoveryPending(job) || Boolean(job.durabilityPending);
}

// Chained local renders persist their child identity even if the outer job is
// already failed. A physically surviving segment still owns its output files.
export const recordedMediaChildIds = jobs => jobs.flatMap(job => Array.isArray(job?.videoExecutions)
  ? job.videoExecutions.map(execution => execution?.childJobId) : [])
  .filter(id => typeof id === 'string' && /^[a-z0-9-]{8,}$/i.test(id));

export const isCompletedLocalClaim = (claim, completed) => typeof claim?.token === 'string'
  && completed?.token === claim.token && completed.pid === claim.pid && completed.ownerPid === claim.pid
  && Number.isFinite(Date.parse(completed.finishedAt));

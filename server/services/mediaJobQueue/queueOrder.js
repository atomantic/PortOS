/**
 * "Run next": move one waiting job to the head of its own swim lane.
 *
 * Only the order changes. Dispatch still walks the queue front to back and
 * still honours lane limits, holds, schedules and GPU quiet hours, so the
 * moved job starts exactly when the lane's first slot frees and never earlier.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { queue } from './state.js';
import { jobSwimlane } from './limits.js';
import { persist } from './persistence.js';
import { recomputeQueuePositions } from './sse.js';
import { wakeWorker } from './scheduler.js';

export const RUN_NEXT_NOT_FOUND = 'NOT_FOUND';
export const RUN_NEXT_NOT_QUEUED = 'JOB_NOT_QUEUED';
export const RUN_NEXT_ORDERED = 'JOB_IN_ORDERED_SEQUENCE';

// A Director shot conditioned on the previous shot's frame belongs to an
// ordered sequence: its place in line is part of the production plan.
export function orderedSequenceReason(job) {
  if (job.params?.continuityAudit?.previousAssetId) {
    return 'This render continues from the previous shot, so its place in the sequence is fixed';
  }
  return null;
}

export async function moveJobToFront(jobId) {
  const job = queue.find((entry) => entry.id === jobId);
  if (!job) throw new ServerError('Job not found in the waiting queue', { status: 404, code: RUN_NEXT_NOT_FOUND });
  if (job.status !== 'queued' || job.admitting || job.durabilityPending) {
    throw new ServerError('Only a queued job can be moved to the front', { status: 409, code: RUN_NEXT_NOT_QUEUED });
  }
  const reason = orderedSequenceReason(job);
  if (reason) throw new ServerError(reason, { status: 409, code: RUN_NEXT_ORDERED });

  const lane = jobSwimlane(job);
  const first = queue.findIndex((entry) => jobSwimlane(entry) === lane);
  const from = queue.indexOf(job);
  if (from === first) return { moved: false, position: job.position };
  queue.splice(from, 1);
  queue.splice(first, 0, job);
  recomputeQueuePositions();
  console.log(`⏫ media-job [${job.id.slice(0, 8)}] moved to the front of ${lane} (position ${job.position})`);
  await persist();
  wakeWorker();
  return { moved: true, position: job.position };
}

/**
 * Single source of a media job's scheduling lane. Dependency-free of the queue
 * state in limits.js so projections (sanitizeJob) and admission (runJobNow)
 * classify a job exactly as the scheduler does — including the local-GPU
 * override for finish replays.
 */

import { mediaJobExecutionLane, mediaJobSwimlane } from '../../lib/generationModes.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';

export const isLocalFinishReplay = (job) => job.kind === 'image' && job.params?.visualProfile && job.params?.visualProfileSource
  && !job.params?.remoteMedia?.reconcile && job.params?.remotePeerReservation !== true;

const laneInput = (job) => ({
  kind: job.kind,
  mode: job.params?.mode || job.mode,
  remote: isRemoteMediaJob(job),
  peerId: job.params?.remoteMedia?.peerId,
});
export const jobLane = (job) => isLocalFinishReplay(job) ? 'gpu' : mediaJobExecutionLane(laneInput(job));
// The unit that owns slots and queue positions: one per cloud provider, one per
// federated peer, one for this machine's accelerator. Work waits only behind
// work in its own swim lane.
export const jobSwimlane = (job) => isLocalFinishReplay(job) ? 'gpu:local' : mediaJobSwimlane(laneInput(job));

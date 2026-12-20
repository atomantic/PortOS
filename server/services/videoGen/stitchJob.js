/**
 * Hand stitching as a media job (#13000). The concat runs ffmpeg for as long as
 * the clips are long, so `POST /api/video-gen/stitch` queues it and returns the
 * job; the new gallery row lands when the worker finishes.
 *
 * Chained and continuous renders call `stitchVideos` directly with their own id.
 */

import { createDerivedJobRunner } from '../mediaJobQueue/derivedJobRunner.js';
import { enqueueJob, listJobs } from '../mediaJobQueue/index.js';
import { videoGenEvents } from './events.js';
import { stitchVideos } from './stitchVideos.js';

export const STITCH_JOB_KIND = 'video-stitch';

const pendingAdmissions = new Map();

const stitchKey = (videoIds) => videoIds.join(',');

/**
 * Queue a stitch of `videoIds` (in order). A queued or running job for the same
 * ordered ids is returned instead of starting a second encode and a second row.
 */
export async function enqueueStitch(videoIds) {
  const key = stitchKey(videoIds);
  const pending = pendingAdmissions.get(key);
  if (pending) return { ...await pending, deduplicated: true };
  const live = listJobs({ kind: STITCH_JOB_KIND })
    .find((j) => (j.status === 'queued' || j.status === 'running') && j.params?.stitchKey === key);
  if (live) return { jobId: live.id, position: live.position, status: live.status, deduplicated: true };
  const admission = enqueueJob({
    kind: STITCH_JOB_KIND,
    params: {
      videoIds,
      stitchKey: key,
      prompt: `Stitch ${videoIds.length} videos`,
    },
  });
  pendingAdmissions.set(key, admission);
  return admission.finally(() => pendingAdmissions.delete(key));
}

const runner = createDerivedJobRunner({
  label: 'Video stitch',
  events: videoGenEvents,
  started: (id, { videoIds }) => ({ id, stitchedFrom: videoIds, etaMs: null }),
  run: ({ jobId, params: { videoIds }, signal, beginPublication }) =>
    stitchVideos(videoIds, { id: jobId, signal, beginPublication }),
});

export const { cancel } = runner;
export const runVideoStitch = ({ jobId, videoIds }) => runner.start(jobId, { videoIds });

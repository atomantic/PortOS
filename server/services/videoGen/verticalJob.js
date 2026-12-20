/**
 * "Make it vertical" as a media job. The ffmpeg re-encode runs as long as the clip
 * is long, so `POST /api/video-gen/history/:id/vertical` queues it and returns the
 * job; the new gallery row lands when the worker finishes.
 */

import { createDerivedJobRunner } from '../mediaJobQueue/derivedJobRunner.js';
import { enqueueJob, listJobs } from '../mediaJobQueue/index.js';
import { ServerError } from '../../lib/errorHandler.js';
import { probeVideoStreamInfo } from '../../lib/ffmpeg.js';
import { isAlreadyTallEnough } from '../../lib/verticalReframe.js';
import { videoGenEvents } from './events.js';
import { resolveHistoryItem, resolveSourcePath } from './upscaleVideo.js';
import { verticalReframeHistoryItem } from './verticalReframe.js';

export const VERTICAL_JOB_KIND = 'video-vertical';

const pendingAdmissions = new Map();

/**
 * Queue a vertical export of `historyId` at `ratioId`. A clip already as tall as
 * the target is refused up front (400); a queued or running export of the same
 * clip and ratio is returned instead of starting a second encode.
 */
export async function enqueueVertical(historyId, ratioId) {
  const key = `${historyId}:${ratioId}`;
  const pending = pendingAdmissions.get(key);
  if (pending) return { ...await pending, deduplicated: true };
  const live = listJobs({ kind: VERTICAL_JOB_KIND })
    .find((j) => (j.status === 'queued' || j.status === 'running') && j.params?.verticalKey === key);
  if (live) return { jobId: live.id, position: live.position, status: live.status, deduplicated: true };
  // Registered before any await so a concurrent identical request joins this admission.
  const admission = (async () => {
    const item = await resolveHistoryItem(historyId);
    const { width, height } = await probeVideoStreamInfo(resolveSourcePath(item));
    if (isAlreadyTallEnough(width, height, ratioId)) {
      throw new ServerError(`This clip is already as tall as ${ratioId}`, { status: 400, code: 'ALREADY_VERTICAL' });
    }
    return enqueueJob({
      kind: VERTICAL_JOB_KIND,
      params: { historyId, ratio: ratioId, verticalKey: key, prompt: `Make ${ratioId} vertical copy` },
    });
  })();
  pendingAdmissions.set(key, admission);
  return admission.finally(() => pendingAdmissions.delete(key));
}

const runner = createDerivedJobRunner({
  label: 'Vertical export',
  events: videoGenEvents,
  started: (id, { historyId }) => ({ id, verticalFrom: historyId, etaMs: null }),
  run: ({ jobId, params: { historyId, ratio }, signal, beginPublication }) =>
    verticalReframeHistoryItem(historyId, ratio, { id: jobId, signal, beginPublication }),
});

export const { cancel } = runner;
export const runVideoVertical = ({ jobId, historyId, ratio }) => runner.start(jobId, { historyId, ratio });

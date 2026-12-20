/**
 * Project-scoped bulk actions on the Music Video board's scene renders (#24583).
 *
 * Cancel this project's queued jobs, and re-queue its failed ones with their
 * exact params. Both stay inside one project; the Render Queue's own bulk cancel
 * is per kind across every project.
 */

import { cancelQueuedJobs, getJob, listJobs, removeArchivedJob } from '../mediaJobQueue/index.js';
import { retryMediaJob } from '../mediaJobRetry/retryMediaJob.js';
import { isProjectSceneJob, listFailedSceneJobs, sceneJobSlot, sceneJobSlotKeys, sceneSlotKey } from './sceneJobs.js';

export const cancelQueuedSceneJobs = (projectId) => cancelQueuedJobs({ match: (job) => isProjectSceneJob(job, projectId) });

const SLOT_TAKE_KIND = { start: 'image', end: 'endImage', clip: 'video', upscale: 'video' };

// A take that landed after the job failed fills the slot already; re-rendering would pay twice for it.
function hasNewerTake(scene, job, slot) {
  const failedAt = Date.parse(job.completedAt || job.queuedAt || 0);
  const kind = SLOT_TAKE_KIND[slot];
  return (scene?.takes || []).some((take) => take.kind === kind && Date.parse(take.createdAt) > failedAt);
}

/**
 * Re-queue the newest failed (not canceled) render of each shot slot through the shared retry. Answers
 * `{ retried, skipped, failed, reason? }`: skipped renders are older duplicate failures (their archived row is dropped),
 * slots already queued or running, shots holding a newer take, or shots that no longer exist; `failed` are retries
 * the queue or the shot's current state refused, `reason` being the first refusal.
 */
export async function retryFailedSceneJobs(project, { operatorHostControl = false } = {}) {
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  let retried = 0;
  let skipped = 0;
  let failed = 0;
  let reason = null;
  const inFlight = new Set(listJobs()
    .filter((job) => (job.status === 'queued' || job.status === 'running') && isProjectSceneJob(job, project.id))
    .flatMap(sceneJobSlotKeys));
  const seen = new Set();
  for (const entry of listFailedSceneJobs(project.id)) {
    if (entry.status !== 'failed') continue;
    const key = sceneSlotKey(entry.sceneId, entry.slot);
    if (seen.has(key)) {
      removeArchivedJob(entry.jobId);
      skipped += 1;
      continue;
    }
    seen.add(key);
    if (inFlight.has(key)) {
      skipped += 1;
      continue;
    }
    const job = getJob(entry.jobId);
    const scene = scenes.get(entry.sceneId);
    if (!job || !scene || hasNewerTake(scene, job, sceneJobSlot(job))) {
      skipped += 1;
      continue;
    }
    // One refusal (an uploaded input since cleaned up, a provider cap) must not strand the rest of the batch.
    const result = await retryMediaJob(job, {}, { operatorHostControl }).then(() => true, (err) => {
      console.log(`⚠️ music-video retry-failed ${project.id.slice(0, 8)}/${entry.sceneId} skipped: ${err.message}`);
      reason ??= err.message;
      return false;
    });
    if (result) retried += 1;
    else failed += 1;
  }
  return { retried, skipped, failed, ...(reason ? { reason } : {}) };
}

/**
 * Project-scoped bulk actions on the Music Video board's scene renders (#24583).
 *
 * Cancel this project's queued jobs, and re-queue its failed ones with their
 * exact params. Both stay inside one project; the Render Queue's own bulk cancel
 * is per kind across every project.
 */

import { cancelQueuedJobs, canCheckAgain, getJob, listJobs, removeArchivedJob } from '../mediaJobQueue/index.js';
import { retryMediaJob } from '../mediaJobRetry/retryMediaJob.js';
import { hasNewerTake, isProjectSceneJob, listFailedSceneJobs, sceneJobSlotKeys, sceneSlotKey } from './sceneJobs.js';

export const cancelQueuedSceneJobs = (projectId) => cancelQueuedJobs({ match: (job) => isProjectSceneJob(job, projectId) });

/**
 * Re-queue one failed (not canceled) render of each shot slot through the shared retry: a render that its provider
 * accepted and that can still be collected, which costs nothing, or else the newest. Answers
 * `{ retried, skipped, failed, reason? }`: skipped renders are the slot's other failures (an older one without an
 * accepted render leaves the archive), slots already queued or running, shots holding a newer take, or shots that no
 * longer exist; `failed` are retries the queue or the shot's current state refused, `reason` being the first refusal.
 */
export async function retryFailedSceneJobs(project) {
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  let retried = 0;
  let skipped = 0;
  let failed = 0;
  let reason = null;
  const inFlight = new Set(listJobs()
    .filter((job) => (job.status === 'queued' || job.status === 'running') && isProjectSceneJob(job, project.id))
    .flatMap(sceneJobSlotKeys));
  const slots = Map.groupBy(listFailedSceneJobs(project.id).filter((entry) => entry.status === 'failed'),
    (entry) => sceneSlotKey(entry.sceneId, entry.slot));
  for (const [key, [{ sceneId, jobId }, ...older]] of slots) {
    const newest = getJob(jobId);
    const collectable = [newest, ...older.map((entry) => getJob(entry.jobId))].find((job) => job && canCheckAgain(job));
    for (const entry of older) {
      const job = getJob(entry.jobId);
      if (job && !canCheckAgain(job)) removeArchivedJob(entry.jobId);
    }
    skipped += older.length;
    const scene = scenes.get(sceneId);
    if (inFlight.has(key) || !newest || !scene || hasNewerTake(scene, newest)) {
      skipped += 1;
      continue;
    }
    // One refusal (an uploaded input since cleaned up, a provider cap) must not strand the rest of the batch.
    const result = await retryMediaJob(collectable ?? newest, {}).then(() => true, (err) => {
      console.log(`⚠️ music-video retry-failed ${project.id.slice(0, 8)}/${sceneId} skipped: ${err.message}`);
      reason ??= err.message;
      return false;
    });
    if (result) retried += 1;
    else failed += 1;
  }
  return { retried, skipped, failed, ...(reason ? { reason } : {}) };
}

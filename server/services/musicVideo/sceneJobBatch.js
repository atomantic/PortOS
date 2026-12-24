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
 * Re-queue one failed render of each shot slot whose newest render was not canceled through the shared retry: a render that its provider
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
  const slots = Map.groupBy(listFailedSceneJobs(project.id), (entry) => sceneSlotKey(entry.sceneId, entry.slot));
  for (const [key, rows] of slots) {
    const [entry, ...older] = rows.filter((row) => row.status === 'failed');
    const newest = entry && getJob(entry.jobId);
    const collectable = [newest, ...older.map((row) => getJob(row.jobId))].find((job) => job && canCheckAgain(job));
    // The user canceled a newer render of this slot, so an older failure is not paid for again.
    if (!entry || (rows[0].status === 'canceled' && !collectable)) continue;
    const { sceneId } = entry;
    for (const row of older) {
      const job = getJob(row.jobId);
      if (job && !canCheckAgain(job)) removeArchivedJob(row.jobId);
    }
    skipped += older.length;
    const scene = scenes.get(sceneId);
    if (inFlight.has(key) || !newest || !scene || hasNewerTake(scene, entry)) {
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

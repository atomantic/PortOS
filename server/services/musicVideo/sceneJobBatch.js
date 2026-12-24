/**
 * Project-scoped bulk actions on the Music Video board's scene renders (#24583).
 *
 * Cancel this project's queued jobs, re-queue its failed ones with their exact
 * params, and list the failed ones with what that retry costs. All stay inside
 * one project; the Render Queue's own bulk cancel is per kind across every project.
 */

import { retryCostUsd } from '../../lib/video/renderRetryPrice.js';
import { cancelQueuedJobs, canCheckAgain, getJob, listJobs, removeArchivedJob } from '../mediaJobQueue/index.js';
import { retryMediaJob } from '../mediaJobRetry/retryMediaJob.js';
import { renderFitsShot } from './collectableClips.js';
import { currentFailedSceneJobs, hasNewerTake, isProjectSceneJob, listFailedSceneJobs, sceneJobSlotKeys, sceneSlotKey } from './sceneJobs.js';

export const cancelQueuedSceneJobs = (projectId) => cancelQueuedJobs({ match: (job) => isProjectSceneJob(job, projectId) });

/**
 * The project's failed renders by shot slot, and `pick(key, rows)`: the slot's newest failure as `entry`, its `older` ones, and
 * the `job` a retry sends (null when it sends none). `isCollected` marks an accepted render that is fetched for no new charge.
 */
function failedSceneSlots(project) {
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const inFlight = new Set(listJobs()
    .filter((job) => (job.status === 'queued' || job.status === 'running') && isProjectSceneJob(job, project.id))
    .flatMap(sceneJobSlotKeys));
  const pick = (key, rows) => {
    const [entry, ...older] = rows.filter((row) => row.status === 'failed');
    const newest = entry && getJob(entry.jobId);
    const collectable = [newest, ...older.map((row) => getJob(row.jobId))].find((job) => job && canCheckAgain(job));
    // The user canceled a newer render of this slot, so an older failure is not paid for again.
    if (!entry || (rows[0].status === 'canceled' && !collectable)) return { entry: null, older: [], job: null, isCollected: false };
    const scene = scenes.get(entry.sceneId);
    const isOver = inFlight.has(key) || !newest || !scene || hasNewerTake(scene, entry);
    return { entry, older, job: isOver ? null : collectable ?? newest, isCollected: Boolean(collectable) };
  };
  return { slots: Map.groupBy(listFailedSceneJobs(project.id), (row) => sceneSlotKey(row.sceneId, row.slot)), pick };
}

/**
 * The rows of `currentFailedSceneJobs`, each with `retryCostUsd`: what **Retry failed** pays for its slot. It is 0 when the retry
 * sends nothing, collects an accepted render, refuses a changed shot or runs on an unmetered backend, and null when the price is not known.
 */
export function listFailedSceneRetries(project, isCollectable) {
  const { slots, pick } = failedSceneSlots(project);
  return currentFailedSceneJobs(project, isCollectable).map((row) => {
    const key = sceneSlotKey(row.sceneId, row.slot);
    const { job, isCollected } = pick(key, slots.get(key));
    return { ...row, retryCostUsd: job && !isCollected && renderFitsShot(project, job) ? retryCostUsd(job) : 0 };
  });
}

/**
 * Re-queue one failed render of each shot slot whose newest render was not canceled through the shared retry: a render that its provider
 * accepted and that can still be collected, which costs nothing, or else the newest. Answers
 * `{ retried, skipped, failed, reason? }`: skipped renders are the slot's other failures (an older one without an
 * accepted render leaves the archive), slots already queued or running, shots holding a newer take, or shots that no
 * longer exist; `failed` are retries the queue or the shot's current state refused, `reason` being the first refusal.
 */
export async function retryFailedSceneJobs(project) {
  let retried = 0;
  let skipped = 0;
  let failed = 0;
  let reason = null;
  const { slots, pick } = failedSceneSlots(project);
  for (const [key, rows] of slots) {
    const { entry, older, job } = pick(key, rows);
    if (!entry) continue;
    for (const row of older) {
      const old = getJob(row.jobId);
      if (old && !canCheckAgain(old)) removeArchivedJob(row.jobId);
    }
    skipped += older.length;
    if (!job) {
      skipped += 1;
      continue;
    }
    // One refusal (an uploaded input since cleaned up, a provider cap) must not strand the rest of the batch.
    const result = await retryMediaJob(job, {}).then(() => true, (err) => {
      console.log(`⚠️ music-video retry-failed ${project.id.slice(0, 8)}/${entry.sceneId} skipped: ${err.message}`);
      reason ??= err.message;
      return false;
    });
    if (result) retried += 1;
    else failed += 1;
  }
  return { retried, skipped, failed, ...(reason ? { reason } : {}) };
}

/**
 * The scene renders a project still has in flight (#10154).
 *
 * The board's per-scene spinners live in React state, so a reload used to drop
 * them while the media-job queue kept rendering (and the completion hooks kept
 * attaching the result). This reads the queue — the one source of truth — for
 * the live image/video jobs tagged with `params.musicVideo.{projectId,sceneId}`
 * so a reloaded board can restore the spinners and not re-submit duplicates
 * (paid ones on fal). Only `queued`/`running` jobs qualify; cast-and-sets jobs
 * carry the same tag key but no `sceneId`, so they are excluded.
 *
 * `listFailedSceneJobs` reads the same tags off the archive's failed/canceled
 * rows (24 h retention) so the board's Renders strip survives a reload (#24583).
 */

import { listJobs, holdForJob, transientRetryHoldUntil } from '../mediaJobQueue/index.js';
import { isRemoteMediaJob } from '../mediaJobQueue/remoteMediaJob.js';
import { mediaJobExecutionLane } from '../../lib/generationModes.js';

const LANE_BY_KIND = Object.freeze({ image: 'image', video: 'video', 'video-upscale': 'upscale', 'video-erase': 'video' });

// Where a clip renders, for the shot's "Rendering grok…" placeholder take: the cloud
// provider's mode, a federated peer, or this machine's GPU.
function videoJobLabel(job) {
  if (isRemoteMediaJob(job)) return 'peer';
  return mediaJobExecutionLane({ kind: job.kind, mode: job.params?.mode }) === 'cloud' ? job.params.mode : 'local';
}

// What keeps a waiting render from starting, for the board's Renders strip (#24705): the hold's
// id (the Resume target) and its fixed cause text, and the instant a busy provider's retry is parked
// until. Ids, fixed text and times only; no prompt text.
function waitingFields(job) {
  const hold = holdForJob(job);
  const retryAt = transientRetryHoldUntil(job);
  return {
    ...(hold ? { held: { holdId: hold.id, cause: hold.cause } } : {}),
    ...(retryAt ? { waitingUntil: new Date(retryAt).toISOString() } : {}),
  };
}

export function listInFlightSceneJobs(projectId) {
  const out = [];
  for (const job of listJobs()) {
    if (job.status !== 'queued' && job.status !== 'running') continue;
    const lane = LANE_BY_KIND[job.kind];
    const tag = job.params?.musicVideo;
    if (!lane || tag?.projectId !== projectId) continue;
    const extra = { ...(lane === 'video' ? { label: videoJobLabel(job), ...(tag.tier ? { tier: tag.tier } : {}) } : {}), ...waitingFields(job) };
    // One sequence clip (#14241) is in flight on every scene it covers.
    if (!tag.sceneId) {
      for (const span of tag.sequence?.spans || []) out.push({ jobId: job.id, lane, sceneId: span.sceneId, status: job.status, ...extra });
      continue;
    }
    // An end-frame render (#11173) restores into the board's end-frame lane.
    out.push({ jobId: job.id, lane: lane === 'image' && tag.slot === 'end' ? 'endImage' : lane, sceneId: tag.sceneId, status: job.status, ...extra });
  }
  return out;
}

// The scene a job renders for: its own, or the first shot a sequence clip covers.
const jobSceneId = (tag) => tag.sceneId || tag.sequence?.spans?.[0]?.sceneId || null;

/** Whether `job` is one of this project's scene frame/clip renders (the rows the Renders strip counts). */
export function isProjectSceneJob(job, projectId) {
  const tag = job.params?.musicVideo;
  return !!LANE_BY_KIND[job.kind] && tag?.projectId === projectId && !!jobSceneId(tag);
}

// The take kind a lane's render lands as, for "is there a newer take in this slot".
export function sceneJobSlot(job) {
  if (job.kind === 'image') return job.params?.musicVideo?.slot === 'end' ? 'end' : 'start';
  return job.kind === 'video-upscale' ? 'upscale' : 'clip';
}

const SLOT_TAKE_KIND = { start: 'image', end: 'endImage', clip: 'video', upscale: 'video' };

/** Whether a take landed after a `listFailedSceneJobs` row ended: it fills the job's slot already, and re-rendering would pay twice for it. */
export function hasNewerTake(scene, { slot, at }) {
  const endedAt = Date.parse(at || 0);
  return (scene?.takes || []).some((take) => take.kind === SLOT_TAKE_KIND[slot] && Date.parse(take.createdAt) > endedAt);
}

/** The `sceneId:slot` render slot a scene and slot name identify. */
export const sceneSlotKey = (sceneId, slot) => `${sceneId}:${slot}`;

/** Every `sceneId:slot` a job fills: a sequence clip covers each scene it spans. */
export function sceneJobSlotKeys(job) {
  const tag = job.params?.musicVideo;
  const slot = sceneJobSlot(job);
  const sceneIds = tag?.sceneId ? [tag.sceneId] : (tag?.sequence?.spans || []).map((span) => span.sceneId);
  return sceneIds.map((sceneId) => sceneSlotKey(sceneId, slot));
}

/**
 * The project's failed and canceled scene renders still in the media queue's archive, newest first. `isCollectable(job)`
 * marks a paid clip that can still be fetched for no new charge (collectableClips.js) with `collectable: true`.
 */
export function listFailedSceneJobs(projectId, isCollectable = () => false) {
  const out = [];
  for (const job of listJobs()) {
    if (job.status !== 'failed' && job.status !== 'canceled') continue;
    if (!isProjectSceneJob(job, projectId)) continue;
    out.push({
      jobId: job.id,
      lane: LANE_BY_KIND[job.kind],
      sceneId: jobSceneId(job.params.musicVideo),
      slot: sceneJobSlot(job),
      status: job.status,
      error: typeof job.error === 'string' ? job.error : null,
      at: job.completedAt || job.queuedAt || null,
      ...(isCollectable(job) ? { collectable: true } : {}),
    });
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/**
 * The rows of `listFailedSceneJobs` that are still the state of their shot: one per render slot, a collectable clip
 * before the newest. A shot that was removed or that got a take since has none.
 */
export function currentFailedSceneJobs(project, isCollectable) {
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const slots = Map.groupBy(listFailedSceneJobs(project.id, isCollectable), (row) => sceneSlotKey(row.sceneId, row.slot));
  return [...slots.values()].map((rows) => rows.find((row) => row.collectable) ?? rows[0])
    .filter((row) => scenes.has(row.sceneId) && !hasNewerTake(scenes.get(row.sceneId), row));
}

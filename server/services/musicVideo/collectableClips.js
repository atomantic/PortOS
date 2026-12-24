/**
 * Which failed render of a Music Video shot still fits it, and which paid clip can be fetched without a new charge (#26730).
 */
import { authoredShotPrompt } from '../../lib/musicVideo/musicVideoShotPrompt.js';
import { musicVideoDependencyChanges } from '../../lib/musicVideo/musicVideoDependencies.js';
import { isLayeredComposition, sceneVisualLayer } from '../../lib/musicVideo/musicVideoLayers.js';
import { sceneRenderShot, shotRequestSpanSec } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { canCheckAgain, listJobs } from '../mediaJobQueue/index.js';
import { hasNewerTake } from './sceneJobs.js';

const sceneOf = (project, job) => project.scenes?.find((entry) => entry.sceneId === job.params.musicVideo.sceneId) ?? null;

/** Whether the frames and references of a render, and for a clip its shot type and timing, are still the shot's. */
export function renderFitsShot(project, job) {
  const { musicVideo, shotInstruction, musicVideoDependencies } = job.params;
  const scene = sceneOf(project, job);
  if (musicVideo.sceneId && !scene) return false;
  if (musicVideoDependencies && musicVideoDependencyChanges(project, musicVideoDependencies).length) return false;
  if (job.kind !== 'video' || !scene) return true;
  const interval = shotInstruction?.songInterval;
  return !((musicVideo.expectedShot && sceneRenderShot(scene) !== musicVideo.expectedShot)
    || (musicVideo.storyboardStill && (scene.referenceImageId !== musicVideo.storyboardStill
      || sceneVisualLayer(scene, { layered: isLayeredComposition(project) }) !== 'footage'))
    || (interval && (interval.startSec !== scene.startSec || interval.endSec !== scene.endSec)));
}

/** Whether a failed clip can still be collected and is the one its shot asks for now. An extension or a refined copy never fills a shot. */
export function isCollectableClip(project, job) {
  if (job.kind !== 'video' || !canCheckAgain(job) || job.params.musicVideoExtend || job.params.refinement) return false;
  const scene = sceneOf(project, job);
  const { musicVideoAuthoredPrompt, musicVideoSpanSec } = job.params;
  return Boolean(scene) && musicVideoAuthoredPrompt === authoredShotPrompt(scene)
    && (musicVideoSpanSec === undefined || musicVideoSpanSec === shotRequestSpanSec(scene, project.scenes))
    && renderFitsShot(project, job);
}

/** The shot's newest clip that is collected for no new charge, or null. A clip take that landed after it fills the shot already. */
export function collectableClip(project, sceneId) {
  return listJobs({ kind: 'video' })
    .filter((job) => job.params?.musicVideo?.projectId === project.id && job.params.musicVideo.sceneId === sceneId
      && isCollectableClip(project, job) && !hasNewerTake(sceneOf(project, job), { slot: 'clip', at: job.completedAt || job.queuedAt }))
    .sort((a, b) => String(b.completedAt || b.queuedAt).localeCompare(String(a.completedAt || a.queuedAt)))[0] ?? null;
}

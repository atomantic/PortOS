/** Trim a Music Video shot's selected clip to the frames the shot plays and select the trimmed take. */

import { ServerError } from '../../../lib/errorHandler.js';
import { probeFrameCount } from '../../../lib/ffmpeg.js';
import { shotClipTrimBasis, shotClipTrimPlan } from '../../../lib/musicVideo/musicVideoClipTrim.js';
import { assertMusicVideoMedia } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { resolveClipFps, trimHistoryItem } from '../../videoGen/trim.js';
import { resolveHistoryItem, resolveSourcePath } from '../../videoGen/upscaleVideo.js';
import { musicVideoEvents } from '../events.js';
import { attachTrimmedClipTake } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';

const trimming = new Set();

/**
 * Cut the shot's selected clip (`historyId`, which must still be selected) to
 * its played window as a new gallery clip, file it as a take, select it and
 * move the shot's offset so the render shows the same frames. The source clip
 * stays as a take. Resolves `{ scene, take, selected, video, keptFrames, totalFrames }`;
 * `selected` is false when the shot changed while the clip was cut.
 */
export async function trimShotClipToSpan(projectId, sceneId, historyId) {
  const key = JSON.stringify([projectId, sceneId]);
  if (trimming.has(key)) throw new ServerError('This shot is already being trimmed.', { status: 409, code: 'TRIM_PENDING' });
  trimming.add(key);
  try {
    const project = await requireProject(projectId);
    const scene = project.scenes?.find((entry) => entry.sceneId === sceneId);
    if (!scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
    if (scene.videoHistoryId !== historyId) {
      throw new ServerError('The selected shot clip changed. Review the shot and try again.', { status: 409, code: 'TRIM_SHOT_CHANGED' });
    }
    assertMusicVideoMedia(project, 'video', 'shot trim');
    const item = await resolveHistoryItem(historyId);
    const sourcePath = resolveSourcePath(item);
    const fps = await resolveClipFps(item, sourcePath);
    const totalFrames = await probeFrameCount(sourcePath);
    const plan = shotClipTrimPlan(project, scene, { fps, totalFrames });
    if (!plan.ok) throw new ServerError(plan.reason, { status: 422, code: plan.code });

    const basis = shotClipTrimBasis(scene);
    const video = await trimHistoryItem(historyId, {
      ...(plan.startFrame > 0 ? { startSec: plan.startFrame / fps } : {}),
      ...(plan.endFrame < totalFrames ? { endSec: plan.endFrame / fps } : {}),
    });
    const { scene: updated, take, selected } = await attachTrimmedClipTake(projectId, sceneId, {
      assetId: video.id, trimmedFrom: historyId, offsetFrames: plan.offsetFrames,
      stillPlanned: (current) => shotClipTrimBasis(current) === basis,
    });
    musicVideoEvents.emit('scene-video', {
      projectId, sceneId, videoHistoryId: updated.videoHistoryId ?? null, takes: updated.takes,
      lastFailure: updated.lastFailure ?? null, takeId: take.takeId, offsetFrames: updated.offsetFrames ?? null,
    });
    console.log(`✂️ Music video shot ${projectId.slice(0, 8)}/${sceneId} clip trimmed to ${plan.keptFrames} of ${totalFrames} frames${selected ? '' : ' (left unselected: the shot changed)'}`);
    return { scene: updated, take, selected, video, keptFrames: plan.keptFrames, totalFrames };
  } finally {
    trimming.delete(key);
  }
}

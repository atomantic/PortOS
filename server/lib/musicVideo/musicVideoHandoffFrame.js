/**
 * Music Video handoffs between the first and last frames of neighboring shots.
 *
 * Continuing shots: `sceneClipOutFrameSec(scene, clipDurationSec, fps)` is the time in a shot's clip
 * of the last frame the cut shows (performance edit in/out, loop wrap, hold past the clip's end);
 * `previousShot(project, sceneId)` is the shot before it by start time.
 *
 * A clip is usually longer than the shot that plays it (a 5.9 s fal clip under
 * a 4.04 s shot), and the cut stops it at the shot's out-point. A continuing
 * shot must start from the frame the viewer last saw, not from the clip's true
 * last frame, which can be seconds further on. That frame sits at the clip's
 * in-point plus the shot's authored span, using the same rules as the render:
 *  - a performance take starts at its edit in-point and stops at its edit out-point;
 *  - a looping shot wraps around the clip;
 *  - a non-looping shot longer than its clip holds the clip's last frame.
 *  - a shot's clip speed and frame offset move where it ends, and a reversed clip
 *    ends on an earlier frame (its first frame when the shot outlasts it).
 * The returned time is the last displayed frame, one frame before the out-point.
 */
import { isEndFrameImageEffect, scenePhotoSequence, photoSequenceIndex } from './musicVideoImageEffects.js';
import { clipPlaybackWindow, clipOffsetSec, clipReversed, clipSpeedRate, isLayeredComposition, sceneHasAuthoredSpan, sceneVisualLayer } from './musicVideoLayers.js';
import { isContinuingScene, resolveSourceTake } from './musicVideoSourceTake.js';
import { selectedPerformanceInstruction } from './musicVideoShotTiming.js';
import { round3 } from '../primitives/roundNumber.js';

/**
 * Seconds into the scene's clip of the last frame the cut shows, or null when
 * the scene is untimed or the clip length is unknown. `fps` sets the one-frame
 * step back from the out-point (24 when unknown).
 */
export function sceneClipOutFrameSec(scene, clipDurationSec, fps = 24) {
  const duration = Number(clipDurationSec);
  if (!sceneHasAuthoredSpan(scene) || !(duration > 0)) return null;
  const frameSec = 1 / (Number(fps) > 0 ? Number(fps) : 24);
  const span = scene.endSec - scene.startSec;
  const edit = selectedPerformanceInstruction(scene)?.edit ?? null;
  // Mirrors render.js: a hand-set speed reads the clip faster or slower, and an offset starts it
  // later (or, negative, holds its first frame that long first).
  const rate = clipSpeedRate(scene);
  const offset = clipOffsetSec(scene);
  // A reversed clip is read once from its end, so the cut ends on an earlier frame of it.
  if (!edit && clipReversed(scene)) {
    const read = Math.max(0, offset) + Math.max(0, span + Math.min(0, offset)) * rate;
    return round3(Math.min(duration - frameSec, Math.max(0, duration - read + frameSec * rate)));
  }
  const inSec = edit ? Math.min(Math.max(0, edit.inSec), duration) : 0;
  const stopSec = edit ? Math.min(edit.outSec, duration) : duration;
  // Only a pre-#8964 scene (no `loop` key) or `loop: true` repeats, and a performance take never does.
  const loops = !edit && scene.loop !== false;
  const playable = stopSec - inSec;
  if (!(playable > 0)) return round3(inSec);
  const start = Math.max(0, offset);
  const played = start + Math.max(0, span + Math.min(0, offset)) * rate;
  const within = loops && played > playable ? played % playable || playable : Math.min(played, playable);
  return round3(Math.max(inSec, inSec + within - frameSec * rate));
}

/** Seconds into the clip of the first frame the cut shows. */
export function sceneClipInFrameSec(scene, clipDurationSec, fps = 24, edit = selectedPerformanceInstruction(scene)?.edit ?? null) {
  const duration = Number(clipDurationSec);
  if (!sceneHasAuthoredSpan(scene) || !(duration > 0)) return null;
  const frameSec = 1 / (Number(fps) > 0 ? Number(fps) : 24);
  const lastFrame = Math.max(0, duration - frameSec);
  const { inSec, rate } = clipPlaybackWindow(scene, edit, duration);
  const start = inSec * rate;
  const atSec = clipReversed(scene) ? Math.max(0, lastFrame - start) : Math.min(start, lastFrame);
  // A seek just after the last frame would yield no image.
  return Math.min(round3(atSec), Math.floor(lastFrame * 1000) / 1000);
}

/** The selected still or clip the cut shows at the requested edge of a shot. */
export function shotHandoffSource(project, shot, { fps = 24, edge = 'end' } = {}) {
  if (!shot) return null;
  const layer = sceneVisualLayer(shot, { layered: isLayeredComposition(project) });
  if (layer === 'still') {
    const sequence = sceneHasAuthoredSpan(shot) ? scenePhotoSequence(shot, { fps, beats: project.audioAnalysis?.beats || [] }) : null;
    if (edge === 'start') {
      const imageId = sequence ? sequence.imageIds[0] : shot.referenceImageId;
      return imageId ? { imageId } : null;
    }
    const lastPhoto = sequence?.imageIds[photoSequenceIndex(sequence, (Math.round(shot.endSec * fps) - 1) / fps, { fps })];
    const imageId = isEndFrameImageEffect(shot.imageEffect) && shot.endFrameOff !== true && shot.endImageId
      ? shot.endImageId : sequence ? lastPhoto : shot.referenceImageId;
    return imageId ? { imageId } : null;
  }
  if (layer !== 'footage') return null;
  if (edge === 'start') {
    if (isContinuingScene(shot)) {
      const take = resolveSourceTake(shot, project.scenes);
      if (take?.videoHistoryId) return { clip: true, videoHistoryId: take.videoHistoryId, edit: { inSec: take.inSec, outSec: take.outSec } };
      const imageId = take?.referenceImageId || shot.referenceImageId;
      return imageId ? { imageId } : null;
    }
    if (!shot.videoHistoryId && shot.referenceImageId) return { imageId: shot.referenceImageId };
  }
  return shot.videoHistoryId ? { clip: true } : null;
}

/** Adjacent shots are determined by authored start time. */
function adjacentShot(project, sceneId, step) {
  const timed = (project?.scenes || [])
    .filter((s) => sceneHasAuthoredSpan(s))
    .sort((a, b) => a.startSec - b.startSec);
  const idx = timed.findIndex((s) => s.sceneId === sceneId);
  return idx < 0 ? null : timed[idx + step] ?? null;
}

export const previousShot = (project, sceneId) => adjacentShot(project, sceneId, -1);
export const nextShot = (project, sceneId) => adjacentShot(project, sceneId, 1);

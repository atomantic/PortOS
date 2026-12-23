/**
 * The takes an editor offers to Compare look (#25118), as `{ id, label, ref, trim }` for POST /api/video-gen/look-compare.
 *
 * Film and Music Video build theirs here so both send the same shape; the server resolves the media and
 * clamps the trim to the file.
 */

import { filmShotSourceWindow } from '../../../server/lib/film/retime/shotSourceWindow.js';
import { shotPlayedSourceWindow } from '../../../server/lib/musicVideo/musicVideoClipTrim.js';
import { CLIP_TIMING_FPS, wordTimedScenes } from '../../../server/lib/musicVideo/musicVideoLayers.js';
import { isContinuingScene, resolveSourceTake } from '../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { round3 } from '../../../server/lib/primitives/roundNumber.js';

const dur = (scene) => (Number.isFinite(scene?.endSec) && Number.isFinite(scene?.startSec) ? Math.max(0, scene.endSec - scene.startSec) : null);

/** Film shots' saved takes. A clip is trimmed to the source window the film plays: start offset, length and speed. */
export function filmCompareMedia(scenes = []) {
  return scenes.flatMap((scene) => (scene.takes || [])
    .filter((take) => take?.filename && take.review !== 'rejected')
    .map((take, index) => {
      // A film shot carries its finishing fields, so it is its own finishing entry. Reverse plays this same window backwards.
      const { startSec, requiredEndSec } = filmShotSourceWindow(scene, scene);
      const length = dur(scene);
      // A very short slowed-down shot still shows one frame.
      const endSec = Math.max(requiredEndSec, round3(startSec + 1 / CLIP_TIMING_FPS));
      const trim = take.video && (startSec > 0 || length) ? { startSec, ...(length ? { endSec } : {}) } : null;
      return {
        id: `${scene.sceneId}:${take.filename}`,
        label: `Shot ${scene.sceneId} · ${take.label || take.name || `Take ${index + 1}`}${take.video ? ' (clip)' : ''}`,
        ref: { kind: take.video ? 'video' : 'image', id: take.filename },
        trim,
      };
    }));
}

/** Music Video shots' selected clip, else their frame. A clip is trimmed to the source window the render plays. */
export function musicVideoCompareMedia(scenes = [], shotName = null, { wordCutBoard = false } = {}) {
  // A board cut on sung words plays every timed shot's saved span.
  const timed = wordTimedScenes({ wordCutBoard }, scenes);
  return scenes.flatMap((scene, index) => {
    const label = shotName ? shotName(scene) : `Shot ${index + 1}`;
    // A returning shot plays a window of another shot's clip, never one of its own.
    const source = resolveSourceTake(scene, scenes);
    const clipId = source ? source.videoHistoryId : isContinuingScene(scene) ? null : scene.videoHistoryId;
    if (clipId) {
      const trim = source ? shotPlayedSourceWindow(timed[index], source) : shotPlayedSourceWindow(timed[index]);
      return [{ id: `${scene.sceneId}:clip`, label: `${label} (clip)`, ref: { kind: 'video', id: clipId }, trim: trim && { startSec: trim.startSec, ...(trim.endSec === undefined ? {} : { endSec: trim.endSec }), ...(trim.fromEnd ? { fromEnd: true } : {}) } }];
    }
    const imageId = source?.referenceImageId || scene.referenceImageId;
    return imageId ? [{ id: `${scene.sceneId}:frame`, label: `${label} (frame)`, ref: { kind: 'image', id: imageId }, trim: null }] : [];
  });
}

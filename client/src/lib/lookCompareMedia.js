/**
 * The takes an editor offers to Compare look (#25118), as `{ id, label, ref, trim }` for POST /api/video-gen/look-compare.
 *
 * Film and Music Video build theirs here so both send the same shape; the server resolves the media and
 * clamps the trim to the file.
 */

const dur = (scene) => (Number.isFinite(scene?.endSec) && Number.isFinite(scene?.startSec) ? Math.max(0, scene.endSec - scene.startSec) : null);

/** Film shots' saved takes. A clip is trimmed to the shot's start offset and length, as the film plays it. */
export function filmCompareMedia(scenes = []) {
  return scenes.flatMap((scene) => (scene.takes || [])
    .filter((take) => take?.filename && take.review !== 'rejected')
    .map((take, index) => {
      const start = Number.isFinite(scene.clipStartSec) && scene.clipStartSec > 0 ? scene.clipStartSec : 0;
      const length = dur(scene);
      const trim = take.video && (start > 0 || length) ? { startSec: start, ...(length ? { endSec: start + length } : {}) } : null;
      return {
        id: `${scene.sceneId}:${take.filename}`,
        label: `Shot ${scene.sceneId} · ${take.label || take.name || `Take ${index + 1}`}${take.video ? ' (clip)' : ''}`,
        ref: { kind: take.video ? 'video' : 'image', id: take.filename },
        trim,
      };
    }));
}

/** Music Video shots' selected clip, else their frame. A clip is read from its start for the shot's length. */
export function musicVideoCompareMedia(scenes = [], shotName = null) {
  return scenes.flatMap((scene, index) => {
    const label = shotName ? shotName(scene) : `Shot ${index + 1}`;
    const length = dur(scene);
    if (scene.videoHistoryId) {
      return [{ id: `${scene.sceneId}:clip`, label: `${label} (clip)`, ref: { kind: 'video', id: scene.videoHistoryId }, trim: length ? { startSec: 0, endSec: length } : null }];
    }
    return scene.referenceImageId ? [{ id: `${scene.sceneId}:frame`, label: `${label} (frame)`, ref: { kind: 'image', id: scene.referenceImageId }, trim: null }] : [];
  });
}

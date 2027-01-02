/** Identify the selected picture interval independently of its position on the Film clock. */
import { filmDefaultTake } from '../filmScript.js';
import { normalizeCrop, normalizeFrame, shotCrop } from '../filmFrame.js';
import { cleanShotFinishing } from '../shotFinishing.js';

export function filmShotRange(scenes, startShotId, endShotId) {
  const start = scenes.findIndex(shot => shot.sceneId === startShotId);
  const end = scenes.findIndex(shot => shot.sceneId === endShotId);
  return start >= 0 && end >= start ? scenes.slice(start, end + 1) : [];
}

export function filmCuePicture(scenes, finishing, startShotId, endShotId) {
  const frame = normalizeFrame(finishing?.frame);
  return filmShotRange(scenes, startShotId, endShotId).map(shot => {
    const take = filmDefaultTake(shot);
    const settings = finishing?.shots?.[shot.sceneId];
    const crop = shotCrop(frame, settings);
    // Recorded only off their defaults, so cues made before these existed stay current on normal-speed shots.
    const { speedFps, reverse } = (take?.video && cleanShotFinishing(settings)) || {};
    return {
      shotId: shot.sceneId, take: take?.src ?? null,
      durationSec: Math.round((shot.endSec - shot.startSec) * 1000) / 1000,
      clipStartSec: take?.video ? settings?.clipStartSec ?? 0 : 0,
      holdLastFrame: !!(take?.video && settings?.holdLastFrame), mirror: !!settings?.mirror,
      ...(crop ? { crop: { aspect: frame.aspect, ...crop } } : {}),
      ...(speedFps ? { speedFps } : {}), ...(reverse ? { reverse } : {}),
    };
  });
}

export function filmCuePictureStale(source, scenes, finishing) {
  if (!Array.isArray(source?.picture) || !source.picture.length) return true;
  const first = source.picture[0]?.shotId;
  const last = source.picture.at(-1)?.shotId;
  const current = filmCuePicture(scenes, finishing, first, last);
  // A text-only cue never saw the picture: only its anchored shots must still exist, in order.
  if (source.pictureDependent === false) return current.length !== source.picture.length
    || current.some((shot, index) => shot.shotId !== source.picture[index]?.shotId);
  // Both sides' keys: a setting returned to its default is absent now but still recorded in the source.
  return current.length !== source.picture.length || current.some(({ crop, ...shot }, index) => {
    const { crop: priorCrop, ...prior } = source.picture[index] ?? {};
    return crop?.aspect !== priorCrop?.aspect || JSON.stringify(normalizeCrop(crop)) !== JSON.stringify(normalizeCrop(priorCrop))
      || Object.keys({ ...prior, ...shot }).some(key => prior[key] !== shot[key]);
  });
}

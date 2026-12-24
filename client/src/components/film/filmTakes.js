import { filmDefaultTake, hasUsableFilmClip, hasUsableFilmPicture } from '../../lib/filmScript.js';

// A shot's takes on screen: this visit's auditions first, then the saved TAKE notes in script order.
// Rejected saved takes come last, so the first choice is the take the cut uses.
export function shotChoices(shot, takes) {
  const audition = Object.hasOwn(takes, shot.sceneId) ? takes[shot.sceneId] : [];
  const saved = shot.takes.filter((item) => !audition.some((t) => t.src === item.src));
  return [
    ...audition.map((item) => (item.file ? item : shot.takes.find((t) => t.src === item.src))).filter(Boolean),
    ...saved.filter((item) => item.review !== 'rejected'),
    ...saved.filter((item) => item.review === 'rejected'),
  ];
}

// The cut uses each shot's default saved take. True when some shot shows a different take on screen.
export function hasUnsavedDefaultTake(scenes, takes) {
  return scenes.some((shot) => {
    const shown = shotChoices(shot, takes)[0];
    const used = filmDefaultTake(shot);
    return shown ? Boolean(shown.file) || (used !== null && shown.src !== used.src) : false;
  });
}

// Each shot's rail poster: the shown still for the open shot, else the still its default take names.
export function shotPosters(scenes, shot, take, src) {
  const map = new Map();
  for (const scene of scenes) {
    if (shot && scene.sceneId === shot.sceneId && take && !take.video && take.review !== 'rejected' && src) {
      map.set(scene.sceneId, src);
      continue;
    }
    const still = filmDefaultTake(scene, { kind: 'still' });
    if (still) map.set(scene.sceneId, still.src);
  }
  return map;
}

// The failed renders the board offers to retry: a failed (not canceled) render on a shot that has no
// picture (`hasPicture`) and is not rendering another. A later render, a take or a render in flight supersedes it.
export function failedShotRenders(scenes, rendering, failed, hasPicture) {
  const map = new Map();
  for (const shot of scenes) {
    const entry = failed.get(shot.sceneId);
    if (entry?.status === 'failed' && !hasPicture(shot) && !rendering.has(shot.sceneId)) map.set(shot.sceneId, entry);
  }
  return map;
}

export const failedStillShots = (scenes, rendering, failed) => failedShotRenders(scenes, rendering, failed, hasUsableFilmPicture);
export const failedClipShots = (scenes, rendering, failed) => failedShotRenders(scenes, rendering, failed, hasUsableFilmClip);

/** A take's media library id: a still's filename, or a clip's history id, which is its file's stem. */
export const filmTakeAssetId = (take) => (take.video ? take.filename.replace(/\.[^.]+$/, '') : take.filename);

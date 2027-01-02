import { filmDefaultTake, hasUsableFilmClip, hasUsableFilmPicture } from '../../lib/filmScript.js';
import { videoFramePosterSrc } from '../../lib/imageThumbnailSrc.js';
import { CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';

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

/** Approving puts a take in the cut, so only a take approved earlier, with another in the cut now, needs a way back. */
export const canReturnToCut = (take, current) => Boolean(take && !take.file && take.review === 'approved' && take.src !== current?.src);

// The cut uses each shot's default saved take. True when some shot shows a different take on screen.
export function hasUnsavedDefaultTake(scenes, takes) {
  return scenes.some((shot) => {
    const shown = shotChoices(shot, takes)[0];
    const used = filmDefaultTake(shot);
    return shown ? Boolean(shown.file) || (used !== null && shown.src !== used.src) : false;
  });
}

const openTake = (scene, shot, take) => (scene.sceneId === shot?.sceneId && take?.review !== 'rejected' ? take : null);
// The clip a shot's poster comes from, or null when it shows a still.
function posterClip(scene, shot, take) {
  const shown = openTake(scene, shot, take);
  const preferred = shown?.video && !shown.file ? shown : filmDefaultTake(scene);
  return preferred?.video ? preferred : null;
}

// Each shot's rail poster follows the open preview or the saved take in the cut. `lastSecs` has `shotPicture`'s `lastSec`
// of each shot, for pictures at a cut.
export function shotPosters(scenes, shot, take, src, clipStarts = {}, lastSecs = {}) {
  const map = new Map();
  for (const scene of scenes) {
    const shown = openTake(scene, shot, take);
    if (shown && !shown.video && src) {
      map.set(scene.sceneId, src);
      continue;
    }
    const picture = shotPicture(scene, { clipStartSec: clipStarts[scene.sceneId], shownClip: posterClip(scene, shot, take), lastSec: lastSecs[scene.sceneId] });
    if (picture) map.set(scene.sceneId, picture);
  }
  return map;
}

/**
 * Each shot's picture at its two cuts, `{ first, last }`, both like `shotPosters`: a clip's frame where the shot starts
 * and where it ends, swapped when it plays backwards. `takeSeconds` (each take's length by file name) keeps a shot
 * that holds its last frame inside its file.
 */
export function shotEdgePosters(scenes, shot, take, src, takeSeconds = null) {
  const [first, last, lastSecs] = [{}, {}, {}];
  for (const scene of scenes) {
    const startSec = scene.clipStartSec ?? 0;
    const playedEnd = startSec + (scene.endSec - scene.startSec) * clipSpeedRate(scene);
    const endSec = Math.min(playedEnd, takeSeconds?.get(posterClip(scene, shot, take)?.filename) ?? playedEnd);
    const lastSec = endSec - 1 / CLIP_TIMING_FPS;
    lastSecs[scene.sceneId] = lastSec;
    first[scene.sceneId] = scene.reverse ? lastSec : startSec;
    last[scene.sceneId] = scene.reverse ? startSec : lastSec;
  }
  return { first: shotPosters(scenes, shot, take, src, first, lastSecs), last: shotPosters(scenes, shot, take, src, last, lastSecs) };
}

// The failed renders the board offers to retry: a failed (not canceled) render on a shot that has no
// picture (`hasPicture`) and is not rendering another. A later render, a take or a render in flight supersedes it.
// An end frame or a still edit (`addsTake`) is offered although the shot has a picture.
// A failed clip extension is not one: it is sent again from its take, not by a batch retry.
function failedShotRenders(scenes, rendering, failed, hasPicture) {
  const map = new Map();
  for (const shot of scenes) {
    const entry = failed.get(shot.sceneId);
    if (entry?.status === 'failed' && !entry.extension && (entry.addsTake || !hasPicture(shot)) && !rendering.has(shot.sceneId)) map.set(shot.sceneId, entry);
  }
  return map;
}

export const failedStillShots = (scenes, rendering, failed) => failedShotRenders(scenes, rendering, failed, hasUsableFilmPicture);
export const failedClipShots = (scenes, rendering, failed) => failedShotRenders(scenes, rendering, failed, hasUsableFilmClip);

/** A take's media library id: a still's filename, or a clip's history id, which is its file's stem. */
export const filmTakeAssetId = (take) => (take.video ? take.filename.replace(/\.[^.]+$/, '') : take.filename);

/** A clip's poster frame, kept under the video-thumbnails folder by its history id. */
const filmClipPosterSrc = (take) => `/data/video-thumbnails/${encodeURIComponent(filmTakeAssetId(take))}.jpg`;

/**
 * A shot's picture: the explicitly shown clip (at its trim start), otherwise
 * its default still or first usable clip. The library intentionally calls this
 * without a shown clip to keep its still-first cover.
 * A picture at a cut has `lastSec`, where the last frame starts that the shot plays from the file. Any other picture of a
 * clip that starts at 0 is the stored poster, which is from the middle of the file.
 */
export function shotPicture(shot, { failed = [], clipStartSec = 0, shownClip = null, lastSec } = {}) {
  const takes = (shot?.takes ?? []).filter(take => take.review !== 'rejected' && !failed.includes(take.src));
  const timed = Number.isFinite(clipStartSec) && (lastSec !== undefined || clipStartSec > 0);
  const clipPicture = (clip) => {
    if (!clip?.video || clip.file || clip.review === 'rejected' || failed.includes(clip.src)) return null;
    const frame = timed ? videoFramePosterSrc(clip.filename, clipStartSec, lastSec) : null;
    if (frame && !failed.includes(frame)) return frame;
    const poster = filmClipPosterSrc(clip);
    return failed.includes(poster) ? null : poster;
  };
  const preferred = clipPicture(shownClip);
  if (preferred) return preferred;
  const still = takes.find(take => !take.video);
  if (still) return still.src;
  for (const clip of takes) {
    const picture = clipPicture(clip);
    if (picture) return picture;
  }
  return null;
}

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

// Each shot's rail poster follows the open preview or the saved take in the cut.
export function shotPosters(scenes, shot, take, src, clipStarts = {}) {
  const map = new Map();
  for (const scene of scenes) {
    const shown = scene.sceneId === shot?.sceneId && take?.review !== 'rejected' ? take : null;
    if (shown && !shown.video && src) {
      map.set(scene.sceneId, src);
      continue;
    }
    const preferred = shown?.video && !shown.file ? shown : filmDefaultTake(scene);
    const picture = shotPicture(scene, { clipStartSec: clipStarts[scene.sceneId], shownClip: preferred?.video ? preferred : null });
    if (picture) map.set(scene.sceneId, picture);
  }
  return map;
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
 */
export function shotPicture(shot, { failed = [], clipStartSec = 0, shownClip = null } = {}) {
  const takes = (shot?.takes ?? []).filter(take => take.review !== 'rejected' && !failed.includes(take.src));
  const timed = Number.isFinite(clipStartSec) && clipStartSec > 0;
  const clipPicture = (clip) => {
    if (!clip?.video || clip.file || clip.review === 'rejected' || failed.includes(clip.src)) return null;
    if (timed) {
      const id = encodeURIComponent(filmTakeAssetId(clip));
      const frame = `/data/video-poster-thumbnails/${id}.at-${Math.round(clipStartSec * 10)}.webp`;
      if (!failed.includes(frame)) return frame;
    }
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

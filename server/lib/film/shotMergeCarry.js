/** What a Film shot that took its neighbour in keeps of both: their finishing, a sound that follows the shots and the sound cues placed at them. */

// The Film page and the shot-edits API both call this, so their merges cannot differ. The script half of a merge is
// `mergeFilmShot` (filmScript.js) and the 3D blocking half `joinFilmPrevizShot` (filmPreviz.js).

import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../musicVideo/signalTuning.js';
import { joinFraming } from './filmFrame.js';
import { filmDefaultTake, filmScript } from './filmScript.js';
import { applyShotPatch } from './shotFinishing.js';
import { mergeShotEffects } from './shotText.js';
import { mergeFollowPiece } from './soundtrack/followShots.js';

// The settings that say how a take plays, as against those of the shot it is in.
const CLIP_FIELDS = ['clipStartSec', 'clipVolume', 'speedFps', 'reverse', 'holdLastFrame', 'mirror', 'framing', 'screenTravel'];

const secondsOf = (shot) => shot.endSec - shot.startSec;

/**
 * The merge that `made`, the answer of `mergeFilmShot`, did to shot `keptId` of `scenes`, as the functions below and
 * `joinFilmPrevizShot` take it. `first`, `second` and `merged` are the two shots and the joined one, `removedClip` says
 * that the joined shot plays the removed shot's take, `ownerId` whose clip that is, `video` that it is a clip, and
 * `fraction` is the earlier shot's share of the joined length.
 */
export function filmShotMerge(scenes, made, keptId, side) {
  const { removedId } = made;
  const index = scenes.findIndex(({ sceneId }) => sceneId === keptId);
  const [first, second] = scenes.slice(side === 'next' ? index : index - 1);
  const merged = filmScript(made.body).scenes.find(({ sceneId }) => sceneId === keptId);
  const [firstSec, secondSec] = [first, second].map(secondsOf);
  // With no usable take of its own the kept shot plays the other one's.
  const removedClip = !filmDefaultTake(scenes[index]) && Boolean(filmDefaultTake(first.sceneId === removedId ? first : second));
  return {
    keptId, removedId, side, first, second, merged, firstSec, secondSec, removedClip,
    ownerId: removedClip ? removedId : keptId, video: Boolean(filmDefaultTake(merged)?.video), fraction: firstSec / (firstSec + secondSec),
  };
}

/**
 * The finishing map `shots` after the merge, as `{ shots, droppedGlitches, heldSec, reversed }`. Everything not merged here stays
 * the kept shot's, and the removed shot's own settings stay, for Undo. With `removedClip` the settings of that clip come with
 * it. `heldSec` is how far the clip moves in the film for lack of footage, later when it is `reversed`.
 */
export function mergeShotFinishing(shots, { keptId, removedId, side, firstSec, secondSec, video = false, removedClip = false }) {
  const kept = shots[keptId] ?? {};
  const removed = shots[removedId] ?? {};
  const [first, second] = side === 'next' ? [kept, removed] : [removed, kept];
  const clip = removedClip ? removed : kept;
  const clipIsSecond = removedClip === (side === 'next');
  const reversed = Boolean(clip.reverse);
  // The clip must play at the same film time. Forward it moves when the shot gains time before it; reversed,
  // when the shot gains time after it.
  const addedSec = reversed ? (clipIsSecond ? 0 : secondSec) : (clipIsSecond ? firstSec : 0);
  const rate = clipSpeedRate(clip);
  const wanted = Math.round(((clip.clipStartSec ?? 0) - addedSec * rate) * 1000) / 1000;
  const heldSec = video && wanted < 0 ? Math.round((-wanted / rate) * 1000) / 1000 : 0;
  if (!shots[keptId] && !shots[removedId]) return { shots, droppedGlitches: 0, heldSec, reversed };
  const { droppedGlitches = 0, ...effects } = mergeShotEffects(first, second, firstSec, { keepSecond: side === 'previous' });
  const framing = joinFraming(first.framing, second.framing);
  return {
    shots: applyShotPatch(shots, keptId, {
      ...effects,
      endFrame: second.endFrame, endFramePrompt: second.endFramePrompt, keptStart: kept.keptStart ?? removed.keptStart,
      ...(removedClip ? Object.fromEntries(CLIP_FIELDS.map((field) => [field, removed[field]])) : {}),
      // One move for both when they are one, else the framing of the shot whose clip plays.
      ...(framing ? { framing } : {}),
      ...(addedSec ? { clipStartSec: Math.max(0, wanted) } : {}),
    }),
    droppedGlitches, heldSec, reversed,
  };
}

/** `merge` as `mergeShotTrack` takes it: each shot with its finishing. `shots` is the map before the merge and `entry` the joined shot's after it. */
export const mergedSound = ({ first, second, merged, keptId, removedId, ownerId }, shots, entry) => {
  const before = (shot) => ({ shot, entry: shots?.[shot.sceneId] });
  return { first: before(first), second: before(second), merged: { shot: merged, entry }, keptId, removedId, ownerId };
};

/**
 * Soundtrack `track` after the merge, as `{ track, silenced }`. A track that follows the shots joins their parts, and `silenced`
 * says that one was left out. A cue of either shot keeps its film second, now counted from the kept shot. It is the same object
 * when it plays nothing of either shot.
 */
export function mergeShotTrack(track, sound) {
  const { first, second, merged, keptId, removedId } = sound;
  if (track.followShots) {
    const { followShots, silenced } = mergeFollowPiece(track.followShots, sound);
    return { track: followShots === track.followShots ? track : { ...track, followShots }, silenced };
  }
  if (track.anchorShotId !== keptId && track.anchorShotId !== removedId) return { track, silenced: false };
  const laterSec = track.anchorShotId === second.shot.sceneId ? secondsOf(first.shot) : 0;
  return {
    track: { ...track, anchorShotId: keptId, offsetSec: Math.round((track.offsetSec + laterSec) * 1000) / 1000, anchorAtSec: merged.shot.startSec },
    silenced: false,
  };
}

/** What a merge could not keep, in words. A forward clip lacks footage before its start, so it plays early; a reversed one then plays late. */
export const filmMergeLosses = ({ heldSec = 0, reversed = false, droppedGlitches = 0, silenced = false }) => [
  heldSec && `Its clip has no more footage, so it now plays ${heldSec} s ${reversed ? 'later' : 'earlier'}.`,
  droppedGlitches && `Glitches left out: ${droppedGlitches}, because a shot holds ${MUSIC_VIDEO_SHOT_GLITCH_LIMIT}.`,
  silenced && 'One shot\'s followed sound could not be joined and is silent in the merged shot.',
].filter(Boolean);

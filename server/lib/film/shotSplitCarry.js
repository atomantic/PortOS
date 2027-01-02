/** What each half of a split Film shot keeps of its finishing and of a sound that follows the shots. */

// The Film page and the shot-edits API both call this, so their splits cannot differ. The script half of a split is
// `splitFilmShot` (filmScript.js) and the 3D blocking half `splitFilmPrevizShot` (filmPreviz.js).

import { clipSpeedRate } from '../musicVideo/musicVideoLayers.js';
import { splitFraming } from './filmFrame.js';
import { applyShotPatch } from './shotFinishing.js';
import { splitShotEffects } from './shotText.js';
import { splitFollowPiece } from './soundtrack/followShots.js';

/**
 * The split that `made`, the answer of `splitFilmShot`, did to `shot`, as the functions below take it: `{ fromId, toId, firstSec,
 * lengthSec, video }`. `video`: the shot plays a clip.
 */
export const filmShotSplit = (shot, made) => ({
  fromId: shot.sceneId, toId: made.newId, firstSec: made.firstSec, lengthSec: shot.endSec - shot.startSec, video: Boolean(made.take?.video),
});

/**
 * The finishing map `shots` after the split: what belonged to the shot's end moves onto `toId`, and what belonged to the whole
 * shot is copied. A clip's source window is `[clipStartSec, clipStartSec + lengthSec × rate]`, read backwards when reversed, so
 * each half takes its own part of it and the picture does not jump at the cut. A frame that moves does the same.
 */
export function splitShotFinishing(shots, { fromId, toId, firstSec, lengthSec, video }) {
  // A video shot with no saved finishing still needs the second half's clip start.
  if (!shots[fromId] && !video) return shots;
  const from = shots[fromId] ?? {};
  const [firstEffects, secondEffects] = splitShotEffects(from, firstSec);
  const { filmLook, clipVolume, prompt, motionMode, motionPrompt, frameReferences, clipReferences, endFrame, endFramePrompt, startFrameLayout, clipStartSec, speedFps, reverse, holdLastFrame, screenTravel, mirror, framing, camera } = from;
  // Forward, the second half starts after the source the first one played. Reversed, the first half plays the
  // later part of the source, so its start moves and the second half keeps the original one.
  const laterStart = (sec) => Math.round(((clipStartSec ?? 0) + sec * clipSpeedRate({ speedFps })) * 1000) / 1000;
  const [firstFraming, secondFraming] = splitFraming(framing, firstSec / lengthSec);
  const next = applyShotPatch(shots, fromId, {
    ...firstEffects,
    framing: firstFraming,
    // The picture the shot ends on is now the second half's.
    endFrame: null, endFramePrompt: null,
    ...(video && reverse ? { clipStartSec: laterStart(lengthSec - firstSec) } : {}),
  });
  return applyShotPatch(next, toId, {
    filmLook, clipVolume, prompt, motionMode, motionPrompt, frameReferences, clipReferences, endFrame, endFramePrompt, startFrameLayout, speedFps, reverse, holdLastFrame, screenTravel, mirror, framing: secondFraming, camera, ...secondEffects,
    ...(video ? { clipStartSec: reverse ? clipStartSec : laterStart(firstSec) } : {}),
  });
}

/** Soundtrack `track` after the split. `shot` and `entry` are the split shot and its finishing as they were. */
export const splitShotTrack = (track, shot, entry, split) => (
  track.followShots ? { ...track, followShots: splitFollowPiece(track.followShots, shot, entry, split) } : track
);

// The one reading of which part of its take a retimed Film shot plays (start offset, speed, reverse), shared by every reader that is not the cut itself.

import { cleanShotFinishing } from '../shotFinishing.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { round3 } from '../../primitives/roundNumber.js';

// Down to the millisecond: a seek at a time rounded up past a frame's timestamp skips that frame.
const floor3 = (sec) => Math.floor(sec * 1000 + 1e-6) / 1000;

/**
 * The source window of `shot` under its finishing entry, which is `finishing.shots[shot.sceneId]` and never the whole
 * finishing object. It plays take seconds `[clipStartSec, clipStartSec + length × rate]`, from the far end when reversed
 * (unlike Music Video, whose reverse counts from the end of the file).
 *
 * - `startSec`: the take second the window opens at (the start offset, no later than a known take's end).
 * - `endSec`: the take second it closes at, cut off at `durationSec` (a shorter take is all there is to show before a hold).
 * - `requiredEndSec`: how long a take must be to fill the shot.
 * - `rate`: take seconds played per shot second (2 at 2x, 0.5 at half speed); always positive.
 * - `reversed`: the window plays from `endSec` back to `startSec`.
 * - `firstFrameSec`, `lastFrameSec`: seek times of the take frames the cut shows first and last, when the cut runs at the
 *   take's frame rate `fps`. The cut trims on whole frames and, when sped up, its resample keeps the last of the
 *   `ceil(rate)` frames that fall on its first output frame, so the first frame shown is that far into the window.
 *   A cut at another frame rate resamples the take first, and a shot whose length is not whole frames is fitted to the
 *   cut's frame grid. These can then be one source frame off.
 */
export function filmShotSourceWindow(shot, finishingEntry, { durationSec, fps } = {}) {
  const { clipStartSec = 0, speedFps = 0, reverse = false } = cleanShotFinishing(finishingEntry) ?? {};
  const rate = clipSpeedRate({ speedFps });
  const requiredEndSec = round3(clipStartSec + (shot.endSec - shot.startSec) * rate);
  const endSec = durationSec > 0 ? Math.min(requiredEndSec, durationSec) : requiredEndSec;
  const frameRate = fps > 0 ? fps : 24;
  const takeFrames = durationSec > 0 ? Math.max(1, Math.round(durationSec * frameRate)) : Infinity;
  const startFrame = Math.min(Math.round(clipStartSec * frameRate), takeFrames - 1);
  // A window under one source frame shows that one frame, never one from before the start.
  const lastFrame = Math.max(startFrame, Math.min(Math.round(endSec * frameRate), takeFrames) - 1);
  const lead = Math.max(0, Math.min(Math.ceil(rate - 1e-9) - 1, lastFrame - startFrame));
  const at = (frame) => floor3(frame / frameRate);
  return {
    startSec: durationSec > 0 ? Math.min(clipStartSec, durationSec) : clipStartSec,
    endSec, requiredEndSec, rate, reversed: reverse,
    firstFrameSec: at(reverse ? lastFrame - lead : startFrame + lead),
    lastFrameSec: at(reverse ? startFrame : lastFrame),
  };
}

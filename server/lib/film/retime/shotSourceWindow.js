// The one reading of which part of its take a retimed Film shot plays (start offset, speed, reverse), shared by every reader that is not the cut itself.

import { cleanShotFinishing } from '../shotFinishing.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { shownSourceFrame } from '../../video/videoTimelineCutFrames.js';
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

// Where inside the film frame a seek lands. The cut resamples a take of another rate to the nearest film frame, so a
// picture at rest is looked up just short of half a frame on: the last moment at which the take still shows what the cut
// shows. A clip that goes on to play starts near the top of the frame, or it would run past its out point at the next cut,
// and from 0 when that is its first frame: there is no earlier one to land on.
const AT_REST = 0.49;
const PLAYING = 0.05;

/**
 * The take second to seek a video element to for the picture that the cut shows `withinSec` into `shot`, in a film of
 * `fps` frames a second. The take may have another rate. Past the last frame it has for the shot, that frame.
 * `playing` is for a clip that plays on from there.
 */
export function filmSourceFrameSec(shot, finishingEntry, withinSec, { durationSec, fps, playing = false } = {}) {
  const frameRate = fps > 0 ? fps : 24;
  const { startSec, endSec, reversed } = filmShotSourceWindow(shot, finishingEntry, { durationSec, fps });
  const segment = { inSec: startSec, outSec: endSec, speedFps: finishingEntry?.speedFps, reverse: reversed };
  // The cut rounds a shot's start onto the film's frames; a clock shows the frame it is in.
  const filmFrame = Math.floor((shot.startSec + withinSec) * frameRate + 1e-6) - Math.round(shot.startSec * frameRate + 1e-6);
  const lastFrame = durationSec > 0 ? Math.max(1, Math.round(durationSec * frameRate)) - 1 : Infinity;
  const frame = Math.min(lastFrame, shownSourceFrame(segment, Math.max(0, filmFrame), frameRate));
  if (playing && frame === 0) return 0;
  return (frame + (playing ? PLAYING : AT_REST)) / frameRate;
}

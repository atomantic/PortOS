/** A Film shot's frame loop: its stills shown one after another, over and over, like an animated GIF. Shared with the shot editor. */

import { scenePhotoSequence } from '../musicVideo/musicVideoImageEffects.js';

export const FRAME_LOOP_FPS = 24;
export const FRAME_LOOP_FRAMES = Object.freeze({ min: 2, max: 24 });
/** Seconds each still stays up: one frame of video at least. */
export const FRAME_LOOP_HOLD_SEC = Object.freeze({ min: 0.04, max: 30 });
export const FRAME_LOOP_HOLD_FRAMES = Object.freeze({ min: 1, max: FRAME_LOOP_HOLD_SEC.max * FRAME_LOOP_FPS, default: 4 });
export const FRAME_LOOP_MAX_SEC = 120;

/** The stills of one pass in order. Back and forth returns through the middle ones, so neither end shows twice in a row. */
export const loopCycle = (frames, pingPong) => (pingPong ? [...frames, ...frames.slice(1, -1).reverse()] : [...frames]);

/** The loop as Music Video's photo sequence, so both draw overlaps and layouts alike. `layouts` runs parallel to `frames`. */
export const loopSequence = ({ frames, hold, pingPong, overlapFrames = 0, layouts = [] }) => scenePhotoSequence({
  visualLayer: 'still',
  photoSequence: {
    imageIds: loopCycle(frames, pingPong), intervalFrames: hold, overlapFrames,
    layouts: loopCycle(frames.map((_, index) => layouts[index] ?? null), pingPong),
  },
}, { fps: FRAME_LOOP_FPS });

/** Whole video frames: each still's hold, one pass, and the clip, which covers `coverSec` and shows at least one full pass. */
export function frameLoopLength({ frames, holdSec, pingPong, coverSec = 0 }) {
  const hold = Math.max(1, Math.round(holdSec * FRAME_LOOP_FPS));
  const cycle = hold * loopCycle(frames, pingPong).length;
  const total = Math.max(cycle, Math.ceil(coverSec * FRAME_LOOP_FPS - 1e-6));
  return { hold, cycle, total, seconds: total / FRAME_LOOP_FPS };
}

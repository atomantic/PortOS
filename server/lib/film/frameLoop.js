/** A Film shot's frame loop: its stills shown one after another, over and over, like an animated GIF. Shared with the shot editor. */

export const FRAME_LOOP_FPS = 24;
export const FRAME_LOOP_FRAMES = Object.freeze({ min: 2, max: 24 });
/** Seconds each still stays up. */
export const FRAME_LOOP_HOLD_SEC = Object.freeze({ min: 0.05, max: 5, default: 0.15 });
export const FRAME_LOOP_MAX_SEC = 120;

/** The stills of one pass in order. Back and forth returns through the middle ones, so neither end shows twice in a row. */
export const loopCycle = (frames, pingPong) => (pingPong ? [...frames, ...frames.slice(1, -1).reverse()] : [...frames]);

/** Whole video frames: each still's hold, one pass, and the clip, which covers `coverSec` and shows at least one full pass. */
export function frameLoopLength({ frames, holdSec, pingPong, coverSec = 0 }) {
  const hold = Math.max(1, Math.round(holdSec * FRAME_LOOP_FPS));
  const cycle = hold * loopCycle(frames, pingPong).length;
  const total = Math.max(cycle, Math.ceil(coverSec * FRAME_LOOP_FPS - 1e-6));
  return { hold, cycle, total, seconds: total / FRAME_LOOP_FPS };
}

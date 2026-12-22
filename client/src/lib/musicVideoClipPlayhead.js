/**
 * `offsetFramesAtPlayhead` turns the frame a shot's source clip player shows into the shot's clip Offset (`offsetFrames`).
 *
 * The shot then opens on that frame at its cut. Offsets count on the CLIP_TIMING_FPS grid from the
 * shot's source in point (`inSec`). A reversed shot reads the file from its end, so its offset counts back from there.
 */

import { CLIP_OFFSET_FRAMES_RANGE, CLIP_TIMING_FPS } from './musicVideoLayers.js';
import { videoFrameAt } from '../hooks/useVideoFrame.js';

/** The offset (whole frames, clamped to the allowed range) that opens the shot on the frame at `timeSec`; null without a readable time. */
export function offsetFramesAtPlayhead({ timeSec, inSec = 0, durationSec = null, reversed = false, fps = CLIP_TIMING_FPS }) {
  if (!Number.isFinite(timeSec) || timeSec < 0) return null;
  const frame = videoFrameAt(timeSec, fps);
  let sourceFrame = frame;
  if (reversed) {
    if (!(Number.isFinite(durationSec) && durationSec > 0)) return null;
    sourceFrame = Math.max(0, Math.round(durationSec * fps - 1 - frame));
  }
  const offset = sourceFrame - Math.round((Number(inSec) || 0) * fps);
  return Math.min(CLIP_OFFSET_FRAMES_RANGE.max, Math.max(CLIP_OFFSET_FRAMES_RANGE.min, offset));
}

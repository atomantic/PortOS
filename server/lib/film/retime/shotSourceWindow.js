// The one reading of which part of its take a retimed Film shot plays (start offset, speed, reverse), shared by every reader that is not the cut itself.

import { cleanShotFinishing } from '../shotFinishing.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { round3 } from '../../primitives/roundNumber.js';

/**
 * The source window of `shot` under its finishing entry: it plays take seconds `[clipStartSec, clipStartSec + length × rate]`,
 * from the far end when reversed (unlike Music Video, whose reverse counts from the end of the file).
 *
 * `requiredEndSec` is how long a take must be to fill the shot; `endSec` is that, cut off at `durationSec` when the take is
 * known (a shorter take is all there is to show before a hold). `firstFrameSec` and `lastFrameSec` are the take times of the
 * first and last frames the cut shows: one source frame inside the window at its far end, the start itself at its near end.
 */
export function filmShotSourceWindow(shot, finishing, { durationSec, fps } = {}) {
  const { clipStartSec = 0, speedFps = 0, reverse = false } = cleanShotFinishing(finishing) ?? {};
  const rate = clipSpeedRate({ speedFps });
  const requiredEndSec = round3(clipStartSec + (shot.endSec - shot.startSec) * rate);
  const endSec = durationSec > 0 ? Math.min(requiredEndSec, durationSec) : requiredEndSec;
  const frameSec = 1 / (fps > 0 ? fps : 24);
  const nearSec = durationSec > 0 ? Math.min(clipStartSec, Math.max(0, durationSec - frameSec)) : clipStartSec;
  // A window under one source frame shows that one frame, never one from before the start.
  const near = round3(nearSec);
  const far = round3(Math.max(nearSec, endSec - frameSec));
  return {
    startSec: durationSec > 0 ? Math.min(clipStartSec, durationSec) : clipStartSec,
    endSec, requiredEndSec, rate, reversed: reverse,
    firstFrameSec: reverse ? far : near,
    lastFrameSec: reverse ? near : far,
  };
}

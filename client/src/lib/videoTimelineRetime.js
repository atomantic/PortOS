/**
 * Speed and hold changes of a Video Timeline clip, with the fades, glitches and text of the clip fitted to its new length.
 *
 * Glitches and text are timed in seconds from the clip's start, so at a new speed they would show over another picture.
 * They stay on their own picture instead, as they do in a roll and as an attached overlay does. Only when they start
 * and end moves: how long a glitch or a text entrance lasts, and the rhythm of repeats, stay as they were set.
 */

import { isWholeShotSignal } from '../../../server/lib/musicVideo/signalTuning.js';
import { SHOT_TEXT_LIMITS } from '../../../server/lib/film/shotText.js';
import { round3 } from '../../../server/lib/primitives/roundNumber.js';
import { clipSpeedRate } from './musicVideoLayers.js';
import { fitFadePatch, playedDuration, segmentDuration } from './videoTimelineModel.js';

/** The fields to merge into `clip` for a `{ speedFps }` or `{ holdSec }` change. `undefined` takes a field off the clip. */
export function retimePatch(clip, patch) {
  const next = { ...clip, ...patch };
  const scale = clipSpeedRate(clip) / clipSpeedRate(next);
  const timed = {};
  if (scale !== 1) {
    const end = playedDuration(clip);
    // In the held last frame, a moment keeps its distance from where the hold begins.
    const moved = (sec) => round3(Math.min(SHOT_TEXT_LIMITS.startMax, sec < end ? sec * scale : playedDuration(next) + sec - end));
    if (clip.glitches) timed.glitches = clip.glitches.map((glitch) => (isWholeShotSignal(glitch) ? glitch : { ...glitch, atSec: moved(glitch.atSec) }));
    const text = clip.textEffect;
    if (text?.startSec > 0 || text?.endSec != null) {
      const startSec = moved(text.startSec ?? 0);
      timed.textEffect = {
        ...text,
        ...(text.startSec > 0 ? { startSec } : {}),
        ...(text.endSec == null ? {} : { endSec: Math.max(moved(text.endSec), round3(startSec + SHOT_TEXT_LIMITS.windowMin)) }),
      };
    }
  }
  return fitFadePatch(clip, { ...patch, ...timed }, segmentDuration(next));
}

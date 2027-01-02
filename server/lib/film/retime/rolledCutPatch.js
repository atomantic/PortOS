// The finishing changes that keep two Film shots' pictures, text and glitches where they are in film time when the cut between them moves (#28326).

import { MUSIC_VIDEO_TRANSITION_STYLES } from '../../musicVideo/musicVideoTransitions.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { isWholeShotSignal } from '../../musicVideo/signalTuning.js';
import { round3 } from '../../primitives/roundNumber.js';
import { SHOT_TEXT_LIMITS } from '../shotText.js';

// The cut refuses a held clip that starts within 0.05 s of its take's end. One millisecond more keeps rounding off that edge.
const HELD_START_MARGIN_SEC = 0.051;
// Less of a glitch than this paints no frame of its own.
const MIN_GLITCH_SEC = 1 / 48;

// `entry`'s clip start `shotSec` later. It cannot be before the take's first frame, and a held take needs a frame left to
// hold (`takeSec` is the take's length, when known). `lost` when the picture could not keep its place.
function movedClipStart({ clipStartSec = 0, speedFps, holdLastFrame }, shotSec, takeSec) {
  const wanted = round3(clipStartSec + shotSec * clipSpeedRate({ speedFps }));
  const latest = holdLastFrame && takeSec > 0 ? Math.max(clipStartSec, round3(takeSec - HELD_START_MARGIN_SEC), 0) : Infinity;
  const next = Math.min(latest, Math.max(0, wanted));
  return { patch: { clipStartSec: next }, lost: next === wanted ? [] : ['clip'] };
}

// The glitch `delta` seconds earlier in its shot, or null when all of it falls before the shot's new start. Repeats that
// start before it are dropped while a later one remains, so the ones left keep their own times. A last one that the new
// start cuts into is shortened, so it still ends when it did.
function earlierGlitch(glitch, delta) {
  if (isWholeShotSignal(glitch)) return glitch;
  const every = glitch.count > 1 && glitch.everySec > 0 ? glitch.everySec : 0;
  const count = every ? glitch.count : 1;
  const length = glitch.lengthSec || (MUSIC_VIDEO_TRANSITION_STYLES[glitch.style]?.frames.length ?? 1) / 24;
  if (delta > 0 && glitch.atSec + (count - 1) * every + length - delta < MIN_GLITCH_SEC) return null;
  const passed = every ? Math.min(count - 1, Math.max(0, Math.ceil((delta - glitch.atSec) / every - 1e-6))) : 0;
  const atSec = round3(glitch.atSec + passed * every - delta);
  return {
    ...glitch,
    atSec: Math.max(0, atSec),
    ...(passed ? { count: count - passed } : {}),
    ...(atSec < 0 ? { lengthSec: round3(length + atSec) } : {}),
  };
}

// Text keeps its start and end in film time. Without a start time it shows from the shot's start, so only its end moves.
// Text with less than its shortest window left is hidden, which keeps its words.
function earlierText(effect, delta) {
  const timedStart = effect.startSec > 0;
  const timedEnd = effect.endSec != null;
  if (!timedStart && !timedEnd) return effect;
  const startSec = timedStart ? Math.max(0, round3(effect.startSec - delta)) : 0;
  const ended = timedEnd && delta > 0 && round3(effect.endSec - delta) < SHOT_TEXT_LIMITS.windowMin;
  return {
    ...effect,
    ...(timedStart ? { startSec } : {}),
    ...(timedEnd ? { endSec: Math.max(0, round3(effect.endSec - delta)) } : {}),
    ...(ended ? { hidden: true } : {}),
  };
}

/**
 * The patch for the shot after the cut, whose start moves `delta` seconds (negative is earlier). `video`: it plays a clip
 * of `takeSec` seconds. `lost` names what could not be kept: 'clip', 'text', 'glitch'.
 */
export function rolledStartPatch(entry = {}, delta, { video = false, takeSec } = {}) {
  // A reversed clip counts its window from the shot's end, which does not move.
  const clip = video && !entry.reverse ? movedClipStart(entry, delta, takeSec) : { patch: {}, lost: [] };
  const glitches = entry.glitches?.map((glitch) => earlierGlitch(glitch, delta));
  const textEffect = entry.textEffect && earlierText(entry.textEffect, delta);
  const lostGlitch = glitches?.some((glitch, index) => !glitch || glitch.count !== entry.glitches[index].count);
  return {
    patch: {
      ...clip.patch,
      ...(glitches ? { glitches: glitches.filter(Boolean) } : {}),
      ...(textEffect ? { textEffect } : {}),
    },
    lost: [...clip.lost, ...(textEffect?.hidden && !entry.textEffect.hidden ? ['text'] : []), ...(lostGlitch ? ['glitch'] : [])],
  };
}

/** The same for the shot before the cut: only a reversed clip moves, because it counts its window from the end that moved. */
export const rolledEndPatch = (entry = {}, delta, { video = false, takeSec } = {}) => (
  video && entry.reverse ? movedClipStart(entry, -delta, takeSec) : { patch: {}, lost: [] }
);

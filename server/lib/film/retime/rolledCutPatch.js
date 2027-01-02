// The finishing changes that keep two Film shots' pictures, text and glitches where they are in film time when the cut between them moves (#28326).

import { MUSIC_VIDEO_TRANSITION_STYLES } from '../../musicVideo/musicVideoTransitions.js';
import { clipSpeedRate } from '../../musicVideo/musicVideoLayers.js';
import { isWholeShotSignal } from '../../musicVideo/signalTuning.js';
import { round3 } from '../../primitives/roundNumber.js';

// A clip cannot start before its first frame.
const movedClipStart = ({ clipStartSec = 0, speedFps }, shotSec) => Math.max(0, round3(clipStartSec + shotSec * clipSpeedRate({ speedFps })));

// The glitch `delta` seconds earlier in its shot, or null when all of it falls before the shot's new start.
// Repeats that fall there are dropped, so the ones left keep their own times.
function earlierGlitch(glitch, delta) {
  if (isWholeShotSignal(glitch)) return glitch;
  const every = glitch.count > 1 && glitch.everySec > 0 ? glitch.everySec : 0;
  const count = every ? glitch.count : 1;
  const length = glitch.lengthSec || (MUSIC_VIDEO_TRANSITION_STYLES[glitch.style]?.frames.length ?? 1) / 24;
  const passed = every ? Math.max(0, Math.floor((delta - glitch.atSec - length) / every + 1e-6) + 1)
    : glitch.atSec + length <= delta ? 1 : 0;
  if (passed >= count) return null;
  return {
    ...glitch,
    atSec: Math.max(0, round3(glitch.atSec + passed * every - delta)),
    ...(passed ? { count: count - passed } : {}),
  };
}

// Text with no start time shows from the shot's start, so it stays. Text that ended before the new start is hidden,
// which keeps its words.
function earlierText(effect, delta) {
  if (!(effect?.startSec > 0)) return effect;
  const ended = effect.endSec != null && effect.endSec <= delta;
  return {
    ...effect,
    startSec: Math.max(0, round3(effect.startSec - delta)),
    ...(effect.endSec == null ? {} : { endSec: Math.max(0, round3(effect.endSec - delta)) }),
    ...(ended ? { hidden: true } : {}),
  };
}

/** The patch for the shot after the cut, whose start moves `delta` seconds (negative is earlier). `video`: it plays a clip. */
export function rolledStartPatch(entry = {}, delta, { video = false } = {}) {
  const glitches = entry.glitches?.map((glitch) => earlierGlitch(glitch, delta)).filter(Boolean);
  return {
    // A reversed clip counts its window from the shot's end, which does not move.
    ...(video && !entry.reverse ? { clipStartSec: movedClipStart(entry, delta) } : {}),
    ...(glitches ? { glitches } : {}),
    ...(entry.textEffect ? { textEffect: earlierText(entry.textEffect, delta) } : {}),
  };
}

/** The patch for the shot before the cut: only a reversed clip moves, because it counts its window from the end that moved. */
export const rolledEndPatch = (entry = {}, delta, { video = false } = {}) => (
  video && entry.reverse ? { clipStartSec: movedClipStart(entry, -delta) } : {}
);

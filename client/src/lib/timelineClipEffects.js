/**
 * The effects of one Video Timeline clip for its editor: what a change saves, where the player shows it, which effects another one keeps from playing, and their names.
 *
 * A segment is a shot to the effect controls that Film and Music Video share, with two differences: an effect it does not
 * have is absent (the schema refuses null), and its cut effect has no switched-off state.
 */

import { sceneCutEffect } from '../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { MUSIC_VIDEO_WIPE_SEC } from '../../../server/lib/musicVideo/musicVideoWipes.js';
import { shotTextWindow } from '../../../server/lib/film/shotText.js';
import { isFilmLookNeutral } from './filmLook.js';
import { shotEffectLabel, shotEffects } from './musicVideoShotEffects.js';

const isOff = (value) => value == null || value.length === 0 || value.enabled === false;

/** The fields to merge into a segment for a control's `patch`. `undefined` takes a field off the segment. */
export const segmentEffectPatch = (patch) => Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, isOff(value) ? undefined : value]));

// Where an effect plays on the timeline, `[from, to, best]`: `best` is the moment that shows it well. Null while it draws nothing.
function playsAt({ cutEffect, transitionIn, transitionOut, wipeIn, wipeOut, textEffect, filmLook }, { startSec, endSec, isLast, fps }) {
  if (cutEffect) {
    const { style, overlapSec } = sceneCutEffect({ cutEffect });
    if (style === 'beat-toggle') return null;
    const before = isLast ? overlapSec : overlapSec / 2;
    return [Math.max(startSec, endSec - before), isLast ? endSec : endSec + before, Math.max(startSec, endSec - before / 2)];
  }
  if (wipeIn || wipeOut) {
    const from = wipeIn ? startSec : endSec;
    const sec = (wipeIn ?? wipeOut).lengthSec ?? MUSIC_VIDEO_WIPE_SEC.default;
    return [from, from + sec, from + sec / 2];
  }
  // Every cut glitch covers the frame on each side of its cut.
  if (transitionIn) return [startSec, startSec + 1 / fps, startSec + 0.5 / fps];
  if (transitionOut) return [endSec - 1 / fps, endSec, endSec - 0.5 / fps];
  if (textEffect) {
    const window = shotTextWindow(textEffect, startSec, endSec);
    if (!window) return null;
    const middle = (window.startSec + window.endSec) / 2;
    return [Math.min(middle, window.startSec + (textEffect.entranceSec ?? 0)), window.endSec, middle];
  }
  return filmLook ? [startSec, endSec, startSec] : null;
}

/**
 * Where to put the playhead, now at `sec`, so the player shows the effect that `patch` sets on a clip
 * (`{ startSec, endSec, isLast, fps }`). Null when it shows there already or draws nothing. Glitches inside a clip have
 * `glitchPreviewTime`.
 */
export function effectCueSec(patch, clip, sec) {
  const at = playsAt(patch, clip);
  return !at || (sec >= at[0] && sec < at[1]) ? null : at[2];
}

/** In words, why effects of the clip at `index` do not play: a cut shows one effect, and another one has it. */
export function blockedEffectNotes(segments, index) {
  const before = segments[index - 1];
  const { transitionIn, wipeIn, wipeOut } = segments[index];
  const takesCut = (segment) => sceneCutEffect(segment)?.enabled;
  return [
    (transitionIn || wipeIn) && before && (before.transitionOut || before.wipeOut || (wipeIn && takesCut(before)))
      && 'The effect in does not play: the clip before has an effect on the same cut.',
    wipeOut && index + 1 < segments.length && takesCut(segments[index])
      && 'The wipe out does not play: this clip has another effect into the next one.',
  ].filter(Boolean);
}

/** The names of a segment's effects in the order they play, then its look and its text. Empty for a plain clip. */
export function segmentEffectLabels(segment) {
  // A scene without a start has no timed glitches.
  const { start, mid, end } = shotEffects({ ...segment, startSec: 0 });
  return [
    ...[...start, ...mid, ...end].map(shotEffectLabel),
    ...(isFilmLookNeutral(segment.filmLook) ? [] : ['Film look']),
    ...(segment.textEffect && !segment.textEffect.hidden ? ['Text'] : []),
  ];
}

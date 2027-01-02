/** The join of a fitted score, shared by the render, its tests and the editor's audition so all three play the same ranges and gains. */

/** `fade` bounds the crossfade a user can choose. The others are what a fit may differ from the asked length by. */
export const MUSIC_FIT_FADE = Object.freeze({ min: 0.02, max: 1, default: 0.06 });
// A fit never plays past the cut by more than a frame of film, and may end up to half a second before it.
export const MUSIC_FIT_LATE_SEC = 1 / 24;
export const MUSIC_FIT_EARLY_SEC = 0.5;
const FITTED_NAME_RE = /^music-fit-(?:(.+)-)?(\d+)-[0-9a-f]{16}\.wav$/;

/** `{ title, durationSec }` read back from a fitted score's file name (`fittedScoreFilename`), or null for any other file. */
export function fittedScoreName(filename) {
  const match = FITTED_NAME_RE.exec(filename);
  if (!match) return null;
  return { title: `${match[1]?.replaceAll('-', ' ') ?? 'Score'} · fitted`, durationSec: Number(match[2]) / 1000 };
}

/** How much of the score an audition of the join plays on each side of it. */
export const MUSIC_FIT_AUDITION_SEC = 3;

/**
 * The gains of the outgoing and incoming side `t` (0–1) of the way through a crossfade, as ffmpeg's `acrossfade` applies them.
 * `qsin` keeps the power of two unrelated sounds level. Two sides that play the same recording add up in phase, so
 * `qsin` would bulge by 3 dB there: `tri` is their equal-power curve.
 */
export const joinGains = (curve, t) => (curve === 'tri'
  ? { out: 1 - t, in: t }
  : { out: Math.cos(t * Math.PI / 2), in: Math.sin(t * Math.PI / 2) });

/**
 * What to play, and when, to hear a seam: `[{ atSec, sourceSec, durationSec, fadeIn?, fadeOut? }]`, times in seconds from the
 * start of playback and inside the source file. A fade is `{ atSec, durationSec, curve }`, its `atSec` from the part's own start.
 * `range` is the part of the source being fitted. `joinOnly` plays the seconds around the join; `original` plays the source
 * through the same moment without the cut.
 */
export function fitSchedule(range, seam, { original = false, joinOnly = false } = {}) {
  const { outSec, inSec, fadeSec, curve } = seam;
  const from = joinOnly ? Math.max(range.startSec, outSec - MUSIC_FIT_AUDITION_SEC) : range.startSec;
  if (original) {
    const to = joinOnly ? Math.min(range.endSec, outSec + MUSIC_FIT_AUDITION_SEC) : range.endSec;
    return [{ atSec: 0, sourceSec: from, durationSec: to - from }];
  }
  const to = joinOnly ? Math.min(range.endSec, inSec + MUSIC_FIT_AUDITION_SEC) : range.endSec;
  const half = fadeSec / 2;
  const fade = { durationSec: fadeSec, curve };
  const joinAt = outSec - half - from;
  return [
    { atSec: 0, sourceSec: from, durationSec: joinAt + fadeSec, fadeOut: { atSec: joinAt, ...fade } },
    { atSec: joinAt, sourceSec: inSec - half, durationSec: to - inSec + half, fadeIn: { atSec: 0, ...fade } },
  ];
}

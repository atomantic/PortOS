/** Apply sample-aware clip edits shared by the DAW timeline and atomic session edits. */
import { DAW_MAX_SECONDS, DAW_SAMPLE_RATE } from './dawLimits.js';

const MIN_SPAN = 1 / DAW_SAMPLE_RATE;
const round = (seconds) => Math.round(seconds * DAW_SAMPLE_RATE) / DAW_SAMPLE_RATE;

/** How long one pass through a clip's trimmed source lasts on the timeline. */
export const clipPassSeconds = (clip) => (clip.outSec - clip.inSec) / clip.playbackRate;

/** The seconds a clip actually sounds: a looped clip fills its span, a one-shot ends with its source. */
export const clipPlaySeconds = (clip) => (clip.loop ? clip.durationSec : Math.min(clip.durationSec, clipPassSeconds(clip)));

export const fitFades = (clip) => ({
  ...clip,
  fadeInSec: Math.min(clip.fadeInSec, clip.durationSec),
  fadeOutSec: Math.min(clip.fadeOutSec, clip.durationSec),
});

const fitClipDuration = (startSec, seconds) => Math.max(MIN_SPAN, Math.min(DAW_MAX_SECONDS - startSec, round(seconds)));

export const moveClip = (clip, startSec) => Number.isFinite(startSec)
  ? { ...clip, startSec: Math.min(DAW_MAX_SECONDS - clip.durationSec, Math.max(0, round(startSec))) }
  : clip;

/** Drag the left edge to `startSec`: the source start moves with it, the right edge stays put. */
export function trimClipStart(clip, startSec) {
  if (!Number.isFinite(startSec)) return clip;
  const end = clip.startSec + clip.durationSec;
  const earliest = Math.max(0, clip.loop ? 0 : clip.startSec - clip.inSec / clip.playbackRate);
  const latestEnd = clip.loop ? end : Math.min(end, clip.startSec + clipPassSeconds(clip));
  const latest = Math.max(clip.startSec, latestEnd - MIN_SPAN);
  const next = Math.min(latest, Math.max(earliest, round(startSec)));
  const durationSec = fitClipDuration(next, end - next);
  if (clip.loop) {
    // A looped clip keeps its loop region; its span just begins earlier or later.
    return fitFades({ ...clip, startSec: next, durationSec });
  }
  const inSec = Math.max(0, round(clip.inSec + (next - clip.startSec) * clip.playbackRate));
  // Leave room for a full sample even when subtracting fractional source offsets.
  const lastIn = Math.max(clip.inSec, clip.outSec - MIN_SPAN - Number.EPSILON * clip.outSec);
  return fitFades({ ...clip, startSec: next, durationSec, inSec: Math.min(inSec, lastIn) });
}

/**
 * Drag the right edge so the clip ends at `endSec`. A one-shot cannot outrun
 * its source (`sourceSeconds`, when the decoded file is known); a looped clip
 * can be stretched as far as the session allows.
 */
export function trimClipEnd(clip, endSec, sourceSeconds = null) {
  if (!Number.isFinite(endSec)) return clip;
  if (clip.loop) return fitFades({ ...clip, durationSec: fitClipDuration(clip.startSec, endSec - clip.startSec) });
  const sourceEnd = Number.isFinite(sourceSeconds) && sourceSeconds > clip.inSec
    ? Math.min(DAW_MAX_SECONDS, sourceSeconds) : clip.outSec;
  const durationSec = fitClipDuration(clip.startSec, Math.min(endSec - clip.startSec, (sourceEnd - clip.inSec) / clip.playbackRate));
  const outSec = Math.min(sourceEnd, round(clip.inSec + durationSec * clip.playbackRate));
  const firstOut = Math.min(clip.outSec, clip.inSec + MIN_SPAN + Number.EPSILON * (clip.inSec + MIN_SPAN));
  return fitFades({ ...clip, durationSec, outSec: Math.max(firstOut, outSec) });
}

export const setClipFades = (clip, { fadeInSec = clip.fadeInSec, fadeOutSec = clip.fadeOutSec }) => fitFades({
  ...clip,
  fadeInSec: Math.max(0, round(fadeInSec)),
  fadeOutSec: Math.max(0, round(fadeOutSec)),
});

/**
 * Cut a clip at timeline second `atSec` into two clips that sound exactly like
 * the original. Returns null when the cut is outside the clip. A looped clip
 * cannot be cut into an equivalent pair (each half would restart its loop), so
 * it returns null too.
 */
export function splitClip(clip, atSec, idFor) {
  const offset = round(atSec - clip.startSec);
  if (!Number.isFinite(atSec) || clip.loop || offset < MIN_SPAN || offset > clip.durationSec - MIN_SPAN) return null;
  const cut = round(clip.inSec + offset * clip.playbackRate);
  const passEnd = clip.startSec + clipPassSeconds(clip);
  const rightStart = round(atSec);
  const rightDuration = round(clip.durationSec - offset);
  if (atSec >= passEnd || cut - clip.inSec < MIN_SPAN || clip.outSec - cut < MIN_SPAN
    || rightDuration < MIN_SPAN || rightStart + rightDuration > DAW_MAX_SECONDS) return null;
  const left = { ...clip, durationSec: offset, outSec: cut, fadeOutSec: 0, fadeInSec: Math.min(clip.fadeInSec, offset) };
  const right = {
    ...clip, id: idFor(), startSec: rightStart, durationSec: rightDuration, inSec: cut,
    fadeInSec: 0, fadeOutSec: Math.min(clip.fadeOutSec, rightDuration),
  };
  return [left, right];
}

export function duplicateClip(clip, idFor) {
  const startSec = round(clip.startSec + clip.durationSec);
  if (startSec + clip.durationSec > DAW_MAX_SECONDS) return null;
  return { ...clip, id: idFor(), startSec };
}

/** Turning loop on keeps the span; turning it off ends the clip with its source. */
export function toggleClipLoop(clip) {
  if (clip.loop) return fitFades({ ...clip, loop: false, durationSec: fitClipDuration(clip.startSec, Math.min(clip.durationSec, clipPassSeconds(clip))) });
  return { ...clip, loop: true };
}

/** Change speed: the clip keeps its source region and its length follows the new rate. */
export function setClipRate(clip, playbackRate) {
  if (!Number.isFinite(playbackRate)) return clip;
  const rate = Math.min(4, Math.max(0.25, playbackRate));
  const durationSec = clip.loop ? clip.durationSec : fitClipDuration(clip.startSec, (clip.outSec - clip.inSec) / rate);
  return fitFades({ ...clip, playbackRate: rate, durationSec });
}

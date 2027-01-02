// Film soundtrack levels and placement of cues that may repeat and anchor to a shot.

// Pure and shared by the prepared cut, the OTIO export and the rehearsal player, so each places a cue on the same film second.
import { MAX_VOLUME } from '../../video/videoTimelineConstraints.js';

// A prepared cut must be able to reproduce every level offered by Film.
export const soundtrackGainLimit = role => role === 'voiceover' || role === 'dialogue' ? MAX_VOLUME : 1;

/** A cue that stops before its file ends fades out over this long. */
export const CUE_FADE_OUT_SEC = 0.5;

// 0 unless the cue is stopped inside the film seconds [from, to). The export window and the Stage level share this.
const cueFadeOutSec = ({ startSec, stopSec }, from, to) => (stopSec === null || stopSec >= to ? 0
  : Math.max(0, Math.min(CUE_FADE_OUT_SEC, stopSec - Math.max(from, startSec))));

/** The share of its set level a resolved cue plays at on film second `t`, in a film that ends at `filmEndSec`. */
export function cueFadeLevel(cue, t, filmEndSec) {
  const fade = cueFadeOutSec(cue, 0, filmEndSec);
  return fade ? Math.min(1, Math.max(0, (cue.stopSec - t) / fade)) : 1;
}

const rounded = (value) => Math.round(value * 1e3) / 1e3;

/**
 * Each track with its place on the film clock: `startSec` (anchor shot start, or the film start, plus `offsetSec`),
 * `stopSec` (`startSec` plus `endSec`, or null when it plays to the end of its file) and `anchorMissing`.
 * A cue whose anchor shot left the script keeps its last known second (`anchorAtSec`) and is flagged `anchorMissing`.
 */
export function resolveSoundtrackCues(plan, tracks) {
  const starts = new Map((plan?.scenes ?? []).map((shot) => [shot.sceneId, shot.startSec]));
  return (tracks ?? []).map((track) => {
    const anchored = Boolean(track.anchorShotId);
    const anchorMissing = anchored && !starts.has(track.anchorShotId);
    const base = !anchored ? 0 : anchorMissing ? (track.anchorAtSec ?? 0) : starts.get(track.anchorShotId);
    const startSec = rounded(base + track.offsetSec);
    return { ...track, startSec, stopSec: track.endSec ? rounded(startSec + track.endSec) : null, anchorMissing };
  });
}

/**
 * The part of one resolved track inside the film seconds [from, to), or null when it is silent there.
 * `mediaOffsetSec` is how far into the file the cut starts; `fadeOutSec` is set only when the cue is stopped inside the range.
 */
export function cueWindow(cue, from, to) {
  if (cue.muted || cue.gain === 0) return null;
  const start = Math.max(from, cue.startSec);
  const stop = cue.stopSec === null ? to : Math.min(to, cue.stopSec);
  if (start >= stop) return null;
  const fadeOutSec = cueFadeOutSec(cue, from, to);
  return {
    startSec: start, durationSec: stop - start, mediaOffsetSec: start - cue.startSec,
    ...(fadeOutSec ? { fadeOutSec } : {}),
  };
}

/** The name a track goes by among the others: a cue's own id, else its role (which a film-wide track binds once). */
export const soundtrackTrackKey = (track) => track.id ?? track.role;

/** What a cut and its messages call a track: its role, or its label when it has none. */
export const soundtrackTrackName = (track) => (track.role ? `${track.role[0].toUpperCase()}${track.role.slice(1)}` : track.label || 'Music');

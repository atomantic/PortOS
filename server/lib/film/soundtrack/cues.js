// Film soundtrack levels and placement of cues that may repeat and anchor to a shot.

// Pure and shared by the prepared cut, the OTIO export and the rehearsal player, so each places a cue on the same film second.
import { MAX_VOLUME } from '../../video/videoTimelineConstraints.js';

// A prepared cut must be able to reproduce every level offered by Film.
export const soundtrackGainLimit = role => role === 'voiceover' || role === 'dialogue' ? MAX_VOLUME : 1;

/** A cue that stops before its file ends fades out over this long. */
const CUE_FADE_OUT_SEC = 0.5;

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
  const stopped = cue.stopSec !== null && cue.stopSec < to;
  return {
    startSec: start, durationSec: stop - start, mediaOffsetSec: start - cue.startSec,
    ...(stopped ? { fadeOutSec: Math.min(CUE_FADE_OUT_SEC, stop - start) } : {}),
  };
}

/** The name a track goes by among the others: a cue's own id, else its role (which a film-wide track binds once). */
export const soundtrackTrackKey = (track) => track.id ?? track.role;

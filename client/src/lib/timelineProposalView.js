/**
 * Pure helpers for comparing a Video Timeline with its suggested edits: both cuts on one clock, and what a frame of either one is.
 */

import { audioTrackStateAt, findSegmentAt, playedDuration, timelineDuration } from './videoTimelineModel.js';

const AUDITION_SEC = 1;

/**
 * Both cuts as they play, on a clock as long as the longer one, so one program time can be shown in either.
 * `resolveLanes` gives the editor's own playback lanes. The shorter cut gets an empty `pastEnd` entry for the rest.
 */
export function compareSides(lanes, segments, resolveLanes) {
  const cuts = [lanes.segments, segments].map((entries) => {
    const playback = resolveLanes({ ...lanes, segments: entries });
    return { segments: playback.segments, tracks: playback.audio.tracks, totalSec: timelineDuration(playback.segments) };
  });
  const totalSec = Math.max(...cuts.map((cut) => cut.totalSec));
  const [original, proposed] = cuts.map((cut) => {
    const gap = totalSec - cut.totalSec;
    return {
      ...cut,
      clipCount: cut.segments.length,
      segments: gap > 0 ? [...cut.segments, { type: 'still', durationSec: gap, pastEnd: true }] : cut.segments,
      // The render stops an audio track where the cut ends, without moving its fade.
      endedTracks: cut.tracks.map((track) => ({ ...track, durationSec: 0 })),
    };
  });
  return { totalSec, original, proposed };
}

/** The part of a cut to play to judge the edit at `atSec`: a second on each side of it, inside the cut. */
export const auditionRange = (side, atSec) => ({
  fromSec: Math.max(0, Math.min(atSec, side.totalSec) - AUDITION_SEC),
  untilSec: Math.min(side.totalSec, atSec + AUDITION_SEC),
});

/**
 * What a cut shows and plays at `sec`. `note` says why there is no picture. `silent` is true where the cut has no sound
 * of its own: a still, a held frame or volume 0, with no audio track over it.
 */
export function compareFrame(side, sec, { clipVolume, isSegmentMissing, isPlaybackFailed }) {
  const { index, within } = findSegmentAt(side.segments, sec);
  const segment = side.segments[index];
  if (segment.pastEnd) return { index, within, segment, note: 'After the end of this cut', silent: true };
  const missing = isSegmentMissing(segment);
  const failed = !missing && isPlaybackFailed(segment);
  const clipSilent = missing || failed || segment.type === 'still' || within >= playedDuration(segment)
    || (clipVolume ?? 1) * (segment.volume ?? 1) === 0;
  return {
    index, within, segment,
    note: missing ? 'Source missing' : failed ? 'Playback failed' : null,
    silent: clipSilent && !side.tracks.some((track) => (track.volume ?? 1) > 0 && audioTrackStateAt(track, sec).active),
  };
}

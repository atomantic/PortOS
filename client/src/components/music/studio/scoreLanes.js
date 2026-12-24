/**
 * Lane picture for a validated song score.
 *
 * Tracks keep source order. A track with no name is skipped so an unreadable score never grows invented lanes.
 * Intensity groups are the tracks that carry a numeric entry threshold.
 */

/** The player's default intensity. */
export const SCORE_DEFAULT_INTENSITY = 0.7;

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export function clampScoreIntensity(value) {
  return finite(value) === null ? SCORE_DEFAULT_INTENSITY : Math.min(1, Math.max(0, value));
}

/**
 * Read the transport timing and named lanes of a validated score.
 * Returns `readable: false` when tempo or length cannot be trusted; lanes
 * stay empty in that case.
 */
export function readScorePreview(score) {
  const empty = {
    readable: false,
    lanes: [],
    hasIntensity: false,
    bpm: null,
    bars: null,
    barCount: 0,
    seconds: null,
    barSeconds: null,
  };
  if (!score || typeof score !== 'object') return empty;

  const bpm = finite(score.bpm);
  const bars = finite(score.bars);
  const seconds = finite(score.seconds);
  const hasIntensity = Array.isArray(score.tracks)
    && score.tracks.some((track) => finite(track?.intensity) !== null);
  if (bpm === null || bpm <= 0 || bars === null || bars <= 0 || seconds === null || seconds <= 0) {
    return { ...empty, hasIntensity, bpm, bars, seconds };
  }

  const barCount = Math.max(1, Math.round(bars));
  const barSeconds = seconds / bars;
  const tracks = Array.isArray(score.tracks) ? score.tracks : [];
  const lanes = [];

  tracks.forEach((track, trackIndex) => {
    const name = typeof track?.name === 'string' ? track.name.trim() : '';
    if (!name) return;
    lanes.push({
      name,
      trackIndex,
      intensity: finite(track.intensity),
      // The bars the whole track plays in, when the score says so: what dragging a lane edits.
      windows: Array.isArray(track.windows) ? track.windows : null,
    });
  });

  return {
    readable: true,
    barTimes: score.barTimes,
    lanes,
    hasIntensity,
    bpm,
    bars,
    barCount,
    seconds,
    barSeconds,
  };
}

export function barTime(score, bar) {
  return score.barTimes?.[bar] ?? bar * score.barSeconds;
}

export function barIndex(times, seconds, time) {
  if (!times) return Math.floor(time / seconds);
  let lo = 0;
  let hi = times.length - 1;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (times[mid] <= time) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * A DAW timeline loop as the score's own bars, `[from, to)` counted from zero, or null.
 * A Synth lane plays from bar 1, so the loop's seconds are the song's.
 */
export function loopBars(score, loopRange) {
  if (!score || !loopRange || loopRange.startSec >= score.seconds) return null;
  // The loop's edges are computed bar lines, so look just inside them.
  const at = (seconds) => barIndex(score.barTimes, score.barSeconds, seconds);
  return [at(loopRange.startSec + 0.001), Math.min(score.bars, at(loopRange.endSec - 0.001) + 1)];
}

/** Bar index at `position` seconds, clamped inside the loop. */
export function scoreBarAt(preview, position) {
  if (!preview?.readable || !preview.barSeconds) return 0;
  const bar = barIndex(preview.barTimes, preview.barSeconds, finite(position) ?? 0);
  return Math.min(preview.barCount - 1, Math.max(0, bar));
}

/** Seek target for a pointer event on a lane or the ruler, in loop seconds. */
export function scoreSeekSeconds(preview, ratio) {
  if (!preview?.readable || !preview.seconds) return 0;
  const fraction = Math.min(1, Math.max(0, finite(ratio) ?? 0));
  return Math.min(preview.seconds * fraction, Math.max(0, preview.seconds - 0.001));
}

/** Membership is by index, so labels can be changed without rerouting audio. */
export function mixGroups(score) {
  const labels = score?.groupNames ?? score?.groups?.map((group, i) => group.name || 'Group ' + (i + 1)) ?? [];
  return labels.map((name, i) => ({
    name, index: i, members: score.tracks.filter((t) => t.group === i).map((t) => t.name),
  })).filter((g) => g.members.length);
}

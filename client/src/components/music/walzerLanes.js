/**
 * Lane picture for a validated Walzer score (#22109).
 *
 * Occupancy comes from the score's own events (which bars each named track
 * sounds in), not from a second render. Tracks keep source order. A track
 * with no name is skipped so an unreadable score never grows invented lanes.
 * Intensity groups are the tracks that carry a numeric entry threshold.
 */

/** Matches the pinned player's default intensity (walzerjs 0.2.0). */
export const WALZER_DEFAULT_INTENSITY = 0.7;

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * One hue per lane, shared by its name and the bars it occupies.
 * The step is coprime with 360 so neighboring parts stay distinct.
 */
export function walzerLaneColor(index) {
  const hue = (Math.max(0, index) * 47) % 360;
  return `hsl(${hue} 62% 52%)`;
}

export function clampWalzerIntensity(value) {
  return finite(value) === null ? WALZER_DEFAULT_INTENSITY : Math.min(1, Math.max(0, value));
}

/**
 * Read the transport timing and per-track occupancy of a validated score.
 * Returns `readable: false` when tempo or length cannot be trusted; lanes
 * stay empty in that case.
 */
export function readWalzerPreview(score) {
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
  const events = Array.isArray(score.events) ? score.events : [];
  const lanes = [];

  tracks.forEach((track, trackIndex) => {
    const name = typeof track?.name === 'string' ? track.name.trim() : '';
    if (!name) return;
    const occupied = Array(barCount).fill(false);
    for (const event of events) {
      if (event?.track !== trackIndex) continue;
      const start = finite(event.t);
      if (start === null) continue;
      const end = start + Math.max(0, finite(event.d) ?? 0);
      const first = Math.floor(start / barSeconds);
      const last = Math.floor(Math.max(start, end - 1e-6) / barSeconds);
      for (let bar = first; bar <= last; bar += 1) {
        if (bar >= 0 && bar < barCount) occupied[bar] = true;
      }
    }
    lanes.push({
      name,
      trackIndex,
      intensity: finite(track.intensity),
      occupied,
      color: walzerLaneColor(lanes.length),
    });
  });

  return {
    readable: true,
    lanes,
    hasIntensity,
    bpm,
    bars,
    barCount,
    seconds,
    barSeconds,
  };
}

/** Bar index at `position` seconds, clamped inside the loop. */
export function walzerBarAt(preview, position) {
  if (!preview?.readable || !preview.barSeconds) return 0;
  const bar = Math.floor((finite(position) ?? 0) / preview.barSeconds);
  return Math.min(preview.barCount - 1, Math.max(0, bar));
}

/** Seek target for a pointer event on a lane or the ruler, in loop seconds. */
export function walzerSeekSeconds(preview, ratio) {
  if (!preview?.readable || !preview.seconds) return 0;
  const fraction = Math.min(1, Math.max(0, finite(ratio) ?? 0));
  return Math.min(preview.seconds * fraction, Math.max(0, preview.seconds - 0.001));
}

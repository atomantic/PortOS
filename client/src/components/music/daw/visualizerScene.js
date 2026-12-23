/**
 * Pure helpers for the DAW visualizer: which Synth tracks get a singing head,
 * how loud a track is at a moment of its pass, and a stable colour per track.
 * Track loudness comes from the lane's offline per-track peaks (min/max pairs
 * over one pass, see `synthLanePeaks`), so every track can be drawn on its own
 * even though the live mix reaches the speakers as one signal.
 */

/** Every Synth track of the live lanes, in lane then score order, marking Chimera vocal tracks. */
export function visualizerTracks(session, live, sources, bufferKey) {
  const tracks = [];
  for (const lane of session?.lanes ?? []) {
    const entry = live?.[lane.id];
    const score = entry?.validated?.engineScore;
    if (!score?.tracks?.length || lane.muted) continue;
    const peaks = sources?.[bufferKey(lane.id)]?.trackPeaks ?? null;
    score.tracks.forEach((track, index) => {
      const sample = (track.layers ?? []).map((layer) => layer.sample).find((s) => s?.origin === 'chimera');
      tracks.push({
        key: `${lane.id}:${track.name ?? index}`,
        name: track.name ?? `track ${index + 1}`,
        voice: sample ? (sample.phrase?.body === 'female' ? 'high' : 'low') : null,
        peaks: peaks?.[index] ?? null,
        seconds: score.seconds || 0,
      });
    });
  }
  return tracks;
}

/** A track's level (0–1) at `position` seconds, read from its min/max peak pairs over one pass. */
export function envelopeAt(peaks, position, seconds) {
  if (!peaks?.length || !(seconds > 0) || !Number.isFinite(position)) return 0;
  const buckets = peaks.length / 2;
  const t = ((position % seconds) + seconds) % seconds;
  const i = Math.min(buckets - 1, Math.floor((t / seconds) * buckets)) * 2;
  return Math.min(1, Math.max(Math.abs(peaks[i]), Math.abs(peaks[i + 1])));
}

/** A stable hue (0–359) for a track name. */
export function hueOf(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) % 3600;
  return Math.round(h / 10) % 360;
}

/** Bar and beat (1-based) at `position` seconds. */
export function barBeatAt(position, bpm, beatsPerBar = 4) {
  const beats = Math.max(0, position) * (bpm || 120) / 60;
  return { bar: Math.floor(beats / beatsPerBar) + 1, beat: Math.floor(beats % beatsPerBar) + 1, phase: beats % 1 };
}

/**
 * The first MediaRecorder type this browser can write. H.264 + AAC MP4 comes
 * first because social sites (X among them) take it as is; WebM is the fallback.
 */
export function recorderMimeType(isSupported = (type) => globalThis.MediaRecorder?.isTypeSupported?.(type)) {
  return ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find((type) => isSupported(type)) ?? '';
}

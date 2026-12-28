/**
 * Pure helpers for the DAW visualizer: which Synth tracks get a singing head,
 * how loud a track is at a moment of its pass, and a stable colour per track.
 * Track loudness comes from the lane's offline per-track peaks (min/max pairs
 * over one pass, see `synthLanePeaks`), so every track can be drawn on its own
 * even though the live mix reaches the speakers as one signal. The mix's
 * mutes, solos and faders are applied on top, so the picture follows what plays.
 */

import { audibleLaneIds, dbToGain, synthTrackMixOf, synthTrackSilentNames } from './dawArrangement.js';

/**
 * Every Synth track of the lanes that sound, in lane then score order, marking
 * Chimera vocal tracks. `gain` is the track's share of the live mix: its own,
 * its lane's and its group's faders, or 0 when the track is silenced.
 */
export function visualizerTracks(session, live, sources, bufferKey) {
  if (!session || session.importedCodeInert) return [];
  const groups = session.groups ?? [];
  const audible = audibleLaneIds({ ...session, groups }, (id) => (
    live?.[id]?.validated?.engineScore?.tracks?.map((track) => track.name) ?? []
  ));
  const tracks = [];
  for (const lane of session.lanes) {
    const entry = live?.[lane.id];
    const score = entry?.validated?.engineScore;
    if (!score?.tracks?.length || !audible.has(lane.id)) continue;
    const peaks = sources?.[bufferKey(lane.id)]?.trackPeaks ?? null;
    const mix = synthTrackMixOf(lane);
    const silent = new Set(synthTrackSilentNames(lane, score.tracks.map((track) => track.name)));
    const group = groups.find((candidate) => candidate.id === lane.groupId);
    const laneGain = dbToGain(lane.gainDb ?? 0) * dbToGain(group?.gainDb ?? 0);
    score.tracks.forEach((track, index) => {
      const sample = (track.layers ?? []).map((layer) => layer.sample).find((s) => s?.origin === 'chimera');
      // The engine plays an intensity-group track only once the lane's intensity reaches it.
      const silenced = silent.has(track.name) || (typeof track.intensity === 'number' && mix.intensity < track.intensity);
      const level = Object.hasOwn(mix.levels, track.name) ? mix.levels[track.name] : 1;
      tracks.push({
        key: `${lane.id}:${track.name ?? index}`,
        name: track.name ?? `track ${index + 1}`,
        voice: sample ? (sample.phrase?.body === 'female' ? 'high' : 'low') : null,
        peaks: peaks?.[index] ?? null,
        seconds: score.seconds || 0,
        gain: silenced ? 0 : level * laneGain,
      });
    });
  }
  return tracks;
}

/**
 * A track's level (0–1) at `position` seconds, read from its min/max peak pairs.
 * A Synth lane plays one pass from bar 1, so it is silent outside that pass.
 */
export function envelopeAt(peaks, position, seconds) {
  if (!peaks?.length || !(seconds > 0) || !(position >= 0 && position < seconds)) return 0;
  const buckets = peaks.length / 2;
  const i = Math.min(buckets - 1, Math.floor((position / seconds) * buckets)) * 2;
  return Math.min(1, Math.max(Math.abs(peaks[i]), Math.abs(peaks[i + 1])));
}

/** How loud a track from `visualizerTracks` is in the mix right now (0–1); at rest unless the transport plays. */
export function trackLevelAt(track, position, playing) {
  return playing ? Math.min(1, envelopeAt(track.peaks, position, track.seconds) * track.gain) : 0;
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

/**
 * The strongest peak (Hz) in each formant band of a byte spectrum, or null where
 * the band is silent. Bands cover typical F1, F2 and F3 ranges of a singing voice.
 */
export function formantPeaks(freq, sampleRate, fftSize, bands = [[250, 950], [950, 2400], [2400, 3600]], floor = 40) {
  const binHz = sampleRate / fftSize;
  return bands.map(([lo, hi]) => {
    let best = -1;
    let bestValue = floor;
    for (let bin = Math.ceil(lo / binHz); bin <= Math.min(freq.length - 2, Math.floor(hi / binHz)); bin += 1) {
      const v = freq[bin];
      if (v > bestValue && v >= freq[bin - 1] && v >= freq[bin + 1]) { best = bin; bestValue = v; }
    }
    return best < 0 ? null : Math.round(best * binHz);
  });
}

/**
 * Mouth shape (each 0–1) for a singing head from its level and the mix's first two
 * formants: the jaw opens with level and a high F1, the tongue rises with a low F1 and
 * moves forward with a high F2, the lips round as F2 falls. Silence closes the mouth.
 */
export function articulation(level, [f1, f2] = []) {
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const open = clamp(level * 1.4);
  const height = f1 ? clamp((950 - f1) / 700) : 0.5;
  const front = f2 ? clamp((f2 - 900) / 1500) : 0.5;
  return {
    jaw: clamp(open * (0.45 + (1 - height) * 0.55)),
    tongueHeight: height * (0.4 + open * 0.6) + (1 - open) * 0.6 * 0.5,
    tongueFront: front,
    lips: clamp(open * (1 - front) * 1.2),
    velum: clamp(1 - open * 1.5),
  };
}

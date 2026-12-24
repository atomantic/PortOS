/** Offline song analysis for beat grids, sections, harmonic evidence and waveform envelopes. */

import { basename } from 'node:path';
import {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SEC,
  boundedAnalysisDuration,
  ONSET_HOP,
  FFT_SIZE,
  hannWindow,
  fftPlan,
  fftInPlace,
  decodeAudioToPcm,
  onsetEnvelope,
  estimateTempo,
  trackBeatGrid,
  pickDownbeats,
  stereoPhaseCancellation,
  decideBeatGrid,
  PHASE_PROBE_SEC,
} from './audioBeatDsp.js';
import { analyzeChroma } from './audioChroma.js';

// Re-exported so existing callers/tests keep one import point for the shared
// decode step and constants (the implementations live in lib/audioBeatDsp.js).
export { ANALYSIS_SAMPLE_RATE, MAX_ANALYSIS_SEC, ONSET_HOP, decodeAudioToPcm };

// Section segmentation: windows for the coarse energy profile, the minimum
// musical span we will call a "section", and a cap so a noisy track doesn't
// shatter into dozens of micro-sections.
const SECTION_WINDOW_SEC = 0.5;
const MIN_SECTION_SEC = 8;
const MAX_SECTIONS = 8;

const WAVEFORM_POINTS = 512;

/**
 * Coarse section map from energy novelty. Builds a windowed energy profile,
 * finds the largest jumps (novelty peaks) as candidate boundaries, enforces a
 * minimum section length and a section cap, then emits contiguous, generically
 * labeled sections spanning the whole track. Intentionally coarse — a spike
 * sanity guide for the autonomous planner, not a trained structure detector.
 */
function segmentSections(energy, fps, durationSec) {
  if (durationSec <= 0) return [];
  // A lone section carries the full (normalized) energy by definition.
  const single = [{ label: 'Section 1', startSec: 0, endSec: Number(durationSec.toFixed(3)), energy: 1 }];
  if (durationSec < MIN_SECTION_SEC * 2) return single;

  const winFrames = Math.max(1, Math.round(SECTION_WINDOW_SEC * fps));
  const winCount = Math.floor(energy.length / winFrames);
  if (winCount < 4) return single;
  const profile = new Float32Array(winCount);
  for (let w = 0; w < winCount; w++) {
    let sum = 0;
    for (let i = 0; i < winFrames; i++) sum += energy[w * winFrames + i] || 0;
    profile[w] = sum / winFrames;
  }
  // Novelty = |smoothed change| in the energy profile.
  const novelty = new Float32Array(winCount);
  for (let w = 1; w < winCount; w++) novelty[w] = Math.abs(profile[w] - profile[w - 1]);

  // A boundary must reflect a real energy change, not just be the highest of an
  // essentially-flat profile. Without this floor, silence / sustained drones /
  // an even click track (all near-zero novelty) still get carved into the
  // maximum evenly-spaced sections purely as a spacing artifact. Require the
  // jump to clear a small fraction of the track's mean window energy; flat
  // input then has no qualifying boundary and falls through to one section.
  let meanProfile = 0;
  for (let w = 0; w < winCount; w++) meanProfile += profile[w];
  meanProfile /= winCount;
  const noveltyFloor = Math.max(1e-9, meanProfile * 0.05);

  const minWin = Math.max(1, Math.round(MIN_SECTION_SEC / SECTION_WINDOW_SEC));
  // Rank candidate boundaries by novelty, greedily accept those that clear the
  // floor and respect the minimum-section spacing, up to MAX_SECTIONS - 1
  // internal boundaries.
  const ranked = Array.from({ length: winCount }, (_, w) => w)
    .filter((w) => w >= minWin && w <= winCount - minWin && novelty[w] >= noveltyFloor)
    .sort((a, b) => novelty[b] - novelty[a]);
  const boundaries = [];
  for (const w of ranked) {
    if (boundaries.length >= MAX_SECTIONS - 1) break;
    if (boundaries.every((b) => Math.abs(b - w) >= minWin)) boundaries.push(w);
  }
  boundaries.sort((a, b) => a - b);

  const cutTimes = boundaries.map((w) => (w * winFrames) / fps);
  const edges = [0, ...cutTimes, durationSec];

  // Per-section loudness: the mean windowed energy over each section's span,
  // normalized to the loudest section (0..1). This drives the energy-weighted
  // auto-arranger (#1915) — louder sections earn more, shorter scene cuts. It is
  // an ADDITIVE field on the section shape; older cached analyses simply omit it
  // and the arranger falls back to an even spread.
  const winSec = winFrames / fps;
  const sectionMeans = [];
  for (let i = 0; i < edges.length - 1; i++) {
    let sum = 0;
    let n = 0;
    for (let w = 0; w < winCount; w++) {
      const tw = w * winSec; // window start time
      if (tw >= edges[i] && tw < edges[i + 1]) { sum += profile[w]; n += 1; }
    }
    sectionMeans.push(n > 0 ? sum / n : 0);
  }
  const maxMean = Math.max(0, ...sectionMeans);

  const sections = [];
  for (let i = 0; i < edges.length - 1; i++) {
    sections.push({
      label: `Section ${i + 1}`,
      startSec: Number(edges[i].toFixed(3)),
      endSec: Number(edges[i + 1].toFixed(3)),
      energy: maxMean > 0 ? Number((sectionMeans[i] / maxMean).toFixed(3)) : 1,
    });
  }
  return sections;
}

// Persist a small normalized loudness envelope so the timeline can show the
// musical evidence behind its sections and beats without shipping raw PCM.
// Mean RMS energy per bin keeps song-shape dynamics visible; normalization to
// the 95th percentile prevents one transient from flattening the whole display.
function summarizeWaveform(energy, targetPoints = WAVEFORM_POINTS) {
  if (!energy?.length) return [];
  const count = Math.min(targetPoints, energy.length);
  const bins = new Array(count);
  for (let bin = 0; bin < count; bin++) {
    const start = Math.floor((bin * energy.length) / count);
    const end = Math.max(start + 1, Math.floor(((bin + 1) * energy.length) / count));
    let sum = 0;
    for (let i = start; i < end; i++) sum += energy[i] || 0;
    bins[bin] = sum / (end - start);
  }
  const ranked = bins.slice().sort((a, b) => a - b);
  const reference = ranked[Math.min(ranked.length - 1, Math.floor(ranked.length * 0.95))] || 0;
  if (reference <= 1e-9) return bins.map(() => 0);
  return bins.map((value) => Number(Math.min(1, value / reference).toFixed(3)));
}

/** Signed PCM extrema in uniformly spaced buckets at each DAW zoom level. */
export function summarizeWaveformPeaks(samples) {
  if (!samples?.length) return [];
  return [512, 2048, 8192].map(limit => {
    const count = Math.min(limit, samples.length);
    const min = [];
    const max = [];
    let start = 0;
    for (let bin = 0; bin < count; bin++) {
      const end = Math.floor((bin + 1) * samples.length / count);
      let low = samples[start];
      let high = low;
      for (let i = start + 1; i < end; i++) {
        low = Math.min(low, samples[i]);
        high = Math.max(high, samples[i]);
      }
      min.push(Math.round(low * 10000) / 10000);
      max.push(Math.round(high * 10000) / 10000);
      start = end;
    }
    return { min, max };
  });
}

// The too-short guard + onset-envelope + section-segmentation pass is shared
// by the auto-detector (analyzePcm) and the manual-tempo builder below — both
// need the same section map, differing only in how bpm/beats are derived from
// it. Returns `onset: null` for the too-short case so callers that need onset
// (only analyzePcm does) can branch on it without re-checking sample length.
function deriveSections(samples, sampleRate, hop) {
  const durationSec = samples?.length ? samples.length / sampleRate : 0;
  if (!samples || samples.length < hop * 4) {
    return {
      sections: segmentSections(new Float32Array(0), 1, durationSec),
      waveform: [],
      onset: null,
      fps: null,
    };
  }
  const { onset, energy, fps } = onsetEnvelope(samples, sampleRate, hop);
  const sections = segmentSections(energy, fps, durationSec);
  return { sections, waveform: summarizeWaveform(energy), onset, fps };
}

// --- Song feature track (#9073) ----------------------------------------------
//
// Per-band loudness envelopes plus per-band onset times, so a code-rendered
// scene can swell with the bass or flash on a snare-ish hit at any time `t`
// without analysing audio live (live analysis is neither deterministic nor
// available in an offline render). Computed once from the same decoded PCM.
//
// Bands are fixed FFT-bin splits, not stem separation: "low" is kick/bass-ish,
// "mid" is snare/body-ish and "high" is hat/air-ish.

// Persisted audioAnalysis shape version. A cached analysis without `version`
// predates the feature track (implicitly 1) and reads as "features not analyzed".
// 3 adds the beat-grid trust fields (beatContrast, beatSpread, phaseCancellation, gridDecision, gridReason).
// 4 tracks onsets through tempo drift and centres emitted beat timestamps.
// downbeatSource is additive; existing analyses change only on explicit reanalysis.
// 5 adds chroma-derived harmony and signed waveform peaks.
export const ANALYSIS_VERSION = 5;

export const FEATURE_ENVELOPE_FPS = 30;
export const FEATURE_BANDS = Object.freeze({
  low: [40, 250],
  mid: [250, 2000],
  high: [2000, 10000],
});
const FEATURE_ONSET_HOP = 256; // ~11.6ms: finer than the 30fps envelope so onset times stay tight
const FEATURE_CEILING_PERCENTILE = 0.95;
const ONSET_SMOOTH_SEC = 0.5; // rolling-mean floor subtracted from band flux
const ONSET_PEAK_RADIUS_SEC = 0.04; // a pick must be the local maximum within this span
const ONSET_MIN_GAP_SEC = 0.08;
const ONSET_STD_FACTOR = 1.5;
const ONSET_MAX_RELATIVE_FLOOR = 0.2; // ignore picks under this fraction of the band's strongest flux
const ONSET_ABS_FLOOR = 0.02; // mean log-magnitude rise per bin; below this is numerical noise

const bandBins = (sampleRate) => Object.entries(FEATURE_BANDS).map(([name, [loHz, hiHz]]) => ({
  name,
  lo: Math.max(1, Math.ceil((loHz * FFT_SIZE) / sampleRate)),
  hi: Math.min(FFT_SIZE / 2 - 1, Math.floor((hiHz * FFT_SIZE) / sampleRate)),
}));

/**
 * Windowed STFT driver. Frames are centred on `f * hop` (out-of-range samples
 * read as silence) so frame f describes time f*hop/rate. Calls
 * `onFrame(f, real, imaginary, sumSquares)` in frame order with the spectrum of
 * each windowed frame (bins 0..FFT_SIZE/2; buffers are reused) and the
 * time-domain energy of the unwindowed frame. Returns the frame count.
 *
 * Two real frames share one complex FFT (frame A in the real part, frame B in
 * the imaginary part, then split by conjugate symmetry), halving the FFT count.
 */
function stftFrames(samples, hop, onFrame) {
  const frameCount = Math.floor(samples.length / hop) + 1;
  const win = hannWindow(FFT_SIZE);
  const plan = fftPlan(FFT_SIZE);
  const real = new Float64Array(FFT_SIZE);
  const imaginary = new Float64Array(FFT_SIZE);
  const half = FFT_SIZE / 2;
  const spectra = [0, 1].map(() => ({ real: new Float64Array(half + 1), imaginary: new Float64Array(half + 1) }));
  const sums = [0, 0];
  // Load frame `f` windowed into `target` (real or imaginary part); out-of-range frames stay silent.
  const load = (f, target, slot) => {
    let sum = 0;
    if (f < frameCount) {
      const base = f * hop - half;
      for (let i = 0; i < FFT_SIZE; i++) {
        const idx = base + i;
        const sample = idx >= 0 && idx < samples.length ? samples[idx] : 0;
        sum += sample * sample;
        target[i] = sample * win[i];
      }
    } else {
      target.fill(0);
    }
    sums[slot] = sum;
  };
  for (let f = 0; f < frameCount; f += 2) {
    load(f, real, 0);
    load(f + 1, imaginary, 1);
    fftInPlace(real, imaginary, plan);
    const [a, b] = spectra;
    for (let k = 0; k <= half; k++) {
      const mirror = (FFT_SIZE - k) & (FFT_SIZE - 1);
      a.real[k] = (real[k] + real[mirror]) / 2;
      a.imaginary[k] = (imaginary[k] - imaginary[mirror]) / 2;
      b.real[k] = (imaginary[k] + imaginary[mirror]) / 2;
      b.imaginary[k] = (real[mirror] - real[k]) / 2;
    }
    onFrame(f, a.real, a.imaginary, sums[0]);
    if (f + 1 < frameCount) onFrame(f + 1, b.real, b.imaginary, sums[1]);
  }
  return frameCount;
}

const bandSeries = (bands, frameCount) => Object.fromEntries(bands.map(({ name }) => [name, new Float32Array(frameCount)]));

/**
 * Loudness envelopes for the envelope grid: per-frame `rms` (time-domain) and
 * per-band amplitude. Needs no log-magnitude/previous-frame state, which only
 * the flux pass uses.
 */
function bandEnvelopes(samples, sampleRate, hop) {
  const frameCount = Math.floor(samples.length / hop) + 1;
  const bands = bandBins(sampleRate);
  const rms = new Float32Array(frameCount);
  const amp = bandSeries(bands, frameCount);
  stftFrames(samples, hop, (f, real, imaginary, sum) => {
    rms[f] = Math.sqrt(sum / FFT_SIZE);
    for (const { name, lo, hi } of bands) {
      let power = 0;
      for (let bin = lo; bin <= hi; bin++) {
        const magnitude = Math.sqrt(real[bin] * real[bin] + imaginary[bin] * imaginary[bin]);
        power += magnitude * magnitude;
      }
      amp[name][f] = Math.sqrt(power / (hi - lo + 1)) / FFT_SIZE;
    }
  });
  return { rms, amp };
}

/**
 * Per-band spectral flux (mean positive rise of log-magnitude across the
 * band's bins) on the fine onset grid. Skips the rms/amplitude work the
 * envelope pass owns.
 */
function bandFlux(samples, sampleRate, hop) {
  const frameCount = Math.floor(samples.length / hop) + 1;
  const bands = bandBins(sampleRate);
  const flux = bandSeries(bands, frameCount);
  const previous = new Float64Array(FFT_SIZE / 2);
  stftFrames(samples, hop, (f, real, imaginary) => {
    for (const { name, lo, hi } of bands) {
      let rise = 0;
      for (let bin = lo; bin <= hi; bin++) {
        const logMag = Math.log1p(Math.sqrt(real[bin] * real[bin] + imaginary[bin] * imaginary[bin]));
        const delta = logMag - previous[bin];
        if (delta > 0) rise += delta;
        previous[bin] = logMag;
      }
      flux[name][f] = rise / (hi - lo + 1);
    }
  });
  return flux;
}

// Scale to 0..1 against a percentile ceiling (one loud peak must not flatten
// everything else). A silent series stays all zeros.
function normalizeToPercentile(values) {
  const ranked = Float32Array.from(values).sort();
  const ceiling = ranked.length ? ranked[Math.min(ranked.length - 1, Math.floor(ranked.length * FEATURE_CEILING_PERCENTILE))] : 0;
  return Array.from(values, (v) => (ceiling <= 1e-9 ? 0 : Number(Math.min(1, v / ceiling).toFixed(3))));
}

// Peak-pick one band's flux into onset times (seconds).
function pickBandOnsets(fluxSeries, hopSec) {
  const n = fluxSeries.length;
  if (n < 3) return [];
  // Subtract a rolling mean so sustained/noisy passages don't read as attacks.
  const radius = Math.max(1, Math.round(ONSET_SMOOTH_SEC / hopSec / 2));
  const onset = new Float32Array(n);
  let rolling = 0;
  let left = 0;
  let right = 0;
  for (let f = 0; f < n; f++) {
    while (right < n && right <= f + radius) { rolling += fluxSeries[right]; right += 1; }
    while (left < f - radius) { rolling -= fluxSeries[left]; left += 1; }
    onset[f] = Math.max(0, fluxSeries[f] - rolling / Math.max(1, right - left));
  }
  let mean = 0;
  let max = 0;
  for (let f = 0; f < n; f++) { mean += onset[f]; if (onset[f] > max) max = onset[f]; }
  mean /= n;
  let variance = 0;
  for (let f = 0; f < n; f++) variance += (onset[f] - mean) ** 2;
  const threshold = Math.max(ONSET_ABS_FLOOR, ONSET_MAX_RELATIVE_FLOOR * max, mean + ONSET_STD_FACTOR * Math.sqrt(variance / n));
  const peakRadius = Math.max(1, Math.round(ONSET_PEAK_RADIUS_SEC / hopSec));
  const minGap = Math.max(1, Math.round(ONSET_MIN_GAP_SEC / hopSec));
  const picks = [];
  for (let f = 0; f < n; f++) {
    const value = onset[f];
    if (value < threshold) continue;
    let isPeak = true;
    for (let k = Math.max(0, f - peakRadius); k <= Math.min(n - 1, f + peakRadius); k++) {
      // Strictly greater to the left, >= to the right: a plateau yields one pick.
      if (k < f ? onset[k] >= value : onset[k] > value) { isPeak = false; break; }
    }
    if (!isPeak) continue;
    const last = picks[picks.length - 1];
    if (last != null && f - last < minGap) {
      if (value > onset[last]) picks[picks.length - 1] = f;
      continue;
    }
    picks.push(f);
  }
  return picks.map((f) => Number((f * hopSec).toFixed(3)));
}

/**
 * Pure DSP: per-band loudness envelopes (~30fps grid, 0..1 per song with a
 * 95th-percentile ceiling) and per-band onset times. Returns `null` when the
 * audio is too short to analyse — never empty arrays, so "not analysed" and
 * "analysed, silent" cannot be confused. `envelopes.fps` is the exact frame
 * rate (sampleRate / integer hop); frame i is centred on i / fps seconds.
 *
 * @param {Float32Array} samples mono PCM
 * @param {number} sampleRate
 * @param {{ truncatedAtSec?: number|null }} [opts] set when the decode was cut short
 */
function computeSongFeatures(samples, sampleRate, { truncatedAtSec = null } = {}) {
  if (!samples || samples.length < FFT_SIZE) return null;
  const envHop = Math.round(sampleRate / FEATURE_ENVELOPE_FPS);
  const env = bandEnvelopes(samples, sampleRate, envHop);
  const flux = bandFlux(samples, sampleRate, FEATURE_ONSET_HOP);
  const onsetHopSec = FEATURE_ONSET_HOP / sampleRate;
  return {
    envelopes: {
      fps: Number((sampleRate / envHop).toFixed(4)),
      rms: normalizeToPercentile(env.rms),
      low: normalizeToPercentile(env.amp.low),
      mid: normalizeToPercentile(env.amp.mid),
      high: normalizeToPercentile(env.amp.high),
    },
    onsets: {
      low: pickBandOnsets(flux.low, onsetHopSec),
      mid: pickBandOnsets(flux.mid, onsetHopSec),
      high: pickBandOnsets(flux.high, onsetHopSec),
    },
    truncatedAtSec: truncatedAtSec == null ? null : Number(truncatedAtSec.toFixed(3)),
  };
}


// Beat-grid trust fields for an analysis with no automatic grid to judge.
const NO_GRID_TRUST = Object.freeze({
  beatContrast: null, beatSpread: null, phaseCancellation: false, gridDecision: null, gridReason: null,
});
// A director-set tempo is never second-guessed by the automatic gate.
const MANUAL_GRID_TRUST = Object.freeze({ ...NO_GRID_TRUST, gridDecision: 'use' });

/**
 * Pure DSP core: analyze a mono PCM buffer and return the `audioAnalysis`
 * shape. Deterministic and ffmpeg-free, so it is unit-tested directly.
 *
 * @param {Float32Array} samples mono PCM
 * @param {number} sampleRate
 * @param {{ hop?: number, truncatedAtSec?: number|null, phaseCancellation?: boolean }} [opts]
 *   `phaseCancellation` comes from the stereo probe (`analyzeAudioFile`); the mono buffer cannot reveal it.
 * @returns {{ version: number, features: object|null, bpm: number|null, beats: number[], downbeats: number[], waveform: number[],
 *   sections: Array<{label:string,startSec:number,endSec:number,energy:number}>,
 *   durationSec: number }}
 */
export function analyzePcm(samples, sampleRate, { hop = ONSET_HOP, truncatedAtSec = null, phaseCancellation = false } = {}) {
  const durationSec = samples?.length ? samples.length / sampleRate : 0;
  const roundedDuration = Number(durationSec.toFixed(3));
  const { sections, waveform, onset, fps } = deriveSections(samples, sampleRate, hop);
  const extra = { ...analyzeChroma(samples, sampleRate), waveformPeaks: summarizeWaveformPeaks(samples) };
  if (!onset) {
    return {
      version: ANALYSIS_VERSION,
      ...extra,
      features: null,
      bpm: null,
      beats: [],
      downbeats: [],
      waveform,
      sections,
      durationSec: roundedDuration,
      tempoSource: null,
      tempoConfidence: null,
      tempoWindow: null,
      ...NO_GRID_TRUST,
    };
  }

  const tempo = estimateTempo(onset, fps);
  const { source, confidence, window } = tempo;
  const { bpm, beats: frameBeats, ...quality } = trackBeatGrid(onset, fps, tempo);
  const roundedBpm = bpm == null ? null : Number(bpm.toFixed(2));
  const emit = (t) => Number(Math.min(durationSec, t + FFT_SIZE / 2 / sampleRate).toFixed(3));
  const beats = frameBeats.map(emit);
  const features = computeSongFeatures(samples, sampleRate, { truncatedAtSec });
  const selected = pickDownbeats(frameBeats, onset, fps, {
    sections, features, timeOffsetSec: FFT_SIZE / 2 / sampleRate,
  });
  const downbeats = selected.downbeats.map(emit);
  const tempoConfidence = confidence == null ? null : Number(Math.max(0, Math.min(1, confidence)).toFixed(3));
  const trust = {
    ...quality,
    phaseCancellation: !!phaseCancellation,
    ...decideBeatGrid({ tempoSource: source, hasBeats: beats.length > 0, tempoConfidence, ...quality, phaseCancellation }),
  };
  return {
    version: ANALYSIS_VERSION,
    ...extra,
    features,
    bpm: roundedBpm,
    beats,
    downbeats,
    downbeatSource: selected.source,
    waveform,
    sections,
    durationSec: roundedDuration,
    tempoSource: source,
    tempoConfidence,
    tempoWindow: window
      ? { startSec: Number(window.startSec.toFixed(3)), endSec: Number(Math.min(durationSec, window.endSec).toFixed(3)) }
      : null,
    ...trust,
  };
}

// The decode stops at its configured duration. A buffer that filled the cap may
// have been cut off (a track of exactly that length is indistinguishable), so
// the feature track says how far it covers instead of pretending to be complete.
const truncatedAtSecFor = ({ samples, sampleRate }, maxDurationSec) => {
  const durationSec = samples.length / sampleRate;
  return durationSec >= boundedAnalysisDuration(maxDurationSec) - 0.1 ? durationSec : null;
};

/**
 * Decode `audioPath` via ffmpeg and run the DSP analysis. Returns the
 * `audioAnalysis` shape, or `null` when the file can't be decoded (ffmpeg
 * missing, unsupported/corrupt input). Callers cache the result on the project.
 *
 * @param {string} audioPath absolute path to the source audio
 * @param {{ signal?: AbortSignal, maxDurationSec?: number, inputFormat?: string }} [opts]
 */
export async function analyzeAudioFile(audioPath, options = {}) {
  return (await analyzeAudioFileWithPcm(audioPath, options))?.analysis ?? null;
}

/** Also return the decoded samples for callers measuring additional features. */
export async function analyzeAudioFileWithPcm(audioPath, { signal, maxDurationSec, inputFormat, alignToInputTimeline } = {}) {
  const decoded = await decodeAudioToPcm(audioPath, { signal, maxDurationSec, inputFormat, alignToInputTimeline });
  if (!decoded) return null;
  // A short stereo probe, because the mono mix below cannot show cancellation.
  const probe = await decodeAudioToPcm(audioPath, { signal, inputFormat, alignToInputTimeline, maxDurationSec: Math.min(PHASE_PROBE_SEC, boundedAnalysisDuration(maxDurationSec)), channels: 2 });
  const analysis = {
    ...analyzePcm(decoded.samples, decoded.sampleRate, {
      truncatedAtSec: truncatedAtSecFor(decoded, maxDurationSec),
      phaseCancellation: probe ? stereoPhaseCancellation(probe.samples) : false,
    }),
    // Which file the beat grid came from, so a take replaced in place is noticed (#14793).
    masterFilename: basename(audioPath),
  };
  return { analysis, ...decoded };
}

// Manual-tempo fallback (see `estimateTempo`'s TEMPO_PEAK_MIN/MIN_BPM/MAX_BPM
// comments above for why bpm can come back null): lets a director supply a
// known BPM + first-downbeat offset by ear instead, producing the same shape
// the auto path does so every beat-grid consumer (BeatTimeline, auto-arrange,
// beatSnapClips) works off it identically.
function manualBeatTimes(bpm, offsetSec, durationSec) {
  const period = 60 / bpm;
  const beats = [];
  for (let t = offsetSec; t <= durationSec; t += period) beats.push(Number(t.toFixed(3)));
  return beats;
}

const manualDownbeats = (beats) => beats.filter((_, i) => i % 4 === 0);

/**
 * Build the manual-tempo `audioAnalysis` shape from an already-cached prior
 * analysis's `sections`/`durationSec` — pure arithmetic, no decode. The UI
 * only offers manual entry after a prior `/analyze` call has cached those
 * fields (even when it found no bpm, `analyzePcm` still returns them), so this
 * is the common path; it avoids re-decoding + re-segmenting audio the server
 * already has a section map for.
 *
 * @param {{ sections: Array, durationSec: number }} cached prior audioAnalysis
 * @param {{ bpm: number, offsetSec?: number }} tempo
 */
export function buildManualAnalysisFromCached({ sections, durationSec, waveform = [], features = null, masterFilename = null, key, chords, waveformPeaks }, { bpm, offsetSec = 0 }) {
  const beats = manualBeatTimes(bpm, offsetSec, durationSec);
  return {
    ...(key !== undefined && { key }),
    ...(chords && { chords }),
    ...(waveformPeaks && { waveformPeaks }),
    ...(masterFilename ? { masterFilename } : {}),
    // A prior analysis without a feature track stays "not analyzed" (null).
    version: ANALYSIS_VERSION,
    features,
    bpm: Number(bpm.toFixed(2)),
    beats,
    downbeats: manualDownbeats(beats),
    waveform,
    sections,
    durationSec,
    tempoSource: 'manual',
    tempoConfidence: null,
    tempoWindow: null,
    ...MANUAL_GRID_TRUST,
  };
}

/**
 * Build the manual-tempo `audioAnalysis` shape from raw PCM (no cached prior
 * analysis to reuse) — `beats` are an even grid from `offsetSec` at the given
 * BPM; `downbeats` assume 4/4 starting on the first beat; sections still come
 * from real energy-novelty segmentation via the shared `deriveSections` pass.
 *
 * @param {Float32Array} samples mono PCM
 * @param {number} sampleRate
 * @param {{ bpm: number, offsetSec?: number, hop?: number }} opts
 */
export function buildManualAnalysis(samples, sampleRate, { bpm, offsetSec = 0, hop = ONSET_HOP, truncatedAtSec = null }) {
  const durationSec = samples?.length ? samples.length / sampleRate : 0;
  const roundedDuration = Number(durationSec.toFixed(3));
  const beats = manualBeatTimes(bpm, offsetSec, durationSec);
  const { sections, waveform } = deriveSections(samples, sampleRate, hop);
  return {
    version: ANALYSIS_VERSION,
    ...analyzeChroma(samples, sampleRate),
    waveformPeaks: summarizeWaveformPeaks(samples),
    features: computeSongFeatures(samples, sampleRate, { truncatedAtSec }),
    bpm: Number(bpm.toFixed(2)),
    beats,
    downbeats: manualDownbeats(beats),
    waveform,
    sections,
    durationSec: roundedDuration,
    tempoSource: 'manual',
    tempoConfidence: null,
    tempoWindow: null,
    ...MANUAL_GRID_TRUST,
  };
}

/**
 * Decode `audioPath` via ffmpeg and build the manual-tempo analysis. Returns
 * `null` under the same conditions as `analyzeAudioFile` (decode failure).
 * Callers that already have a cached prior analysis should prefer
 * `buildManualAnalysisFromCached` to skip the decode entirely.
 *
 * @param {string} audioPath absolute path to the source audio
 * @param {{ bpm: number, offsetSec?: number }} tempo
 * @param {{ signal?: AbortSignal, maxDurationSec?: number, inputFormat?: string }} [opts]
 */
export async function analyzeAudioFileManual(audioPath, { bpm, offsetSec = 0 }, { signal, maxDurationSec, inputFormat } = {}) {
  const decoded = await decodeAudioToPcm(audioPath, { signal, maxDurationSec, inputFormat });
  if (!decoded) return null;
  return { ...buildManualAnalysis(decoded.samples, decoded.sampleRate, { bpm, offsetSec, truncatedAtSec: truncatedAtSecFor(decoded, maxDurationSec) }), masterFilename: basename(audioPath) };
}

// --- Section → beat-grid snapping (#4664) -----------------------------------
//
// `segmentSections` above cuts on energy-novelty WINDOW edges
// (`SECTION_WINDOW_SEC` multiples) — it never consults the beat grid the same
// analysis produces. The autonomous planner used to stamp `beatAligned: true`
// on those spans anyway, which `render.js#beatSnapClips` reads as "the director
// already snapped this, honor it exactly" — so the claim actively suppressed
// the live snap that would have fixed the cut. `snapSectionsToGrid` makes the
// flag earn itself: snap the section edges to the grid here, and report per
// section whether that section's own edges actually landed on it.

// Snap tolerance as a fraction of one beat period. Half a beat is the natural
// bound: no time can sit further than half a period from SOME beat, so a
// planned cut lands on the grid for essentially any edge (only one sitting
// exactly on the midpoint between two beats is ambiguous, and is left alone).
// Being tempo-relative is the point — ~0.43s at 70 BPM, ~0.17s at 180 BPM. A
// fixed constant (render.js uses 0.12s for its trim-only snap) would silently
// stop snapping at fast tempos and over-shoot at slow ones.
const SNAP_TOLERANCE_BEAT_FRACTION = 0.5;
// Used only when the grid is too sparse to measure a period (a single beat).
const SNAP_FALLBACK_TOLERANCE_SEC = 0.12;
// A snap is refused rather than squeezing a section below this. Real sections
// arrive at MIN_SECTION_SEC or longer and edges move by well under a beat, so
// this is a guard for hand-built/legacy analyses, not a normal path.
const MIN_SNAPPED_SECTION_SEC = 1;
// Two times closer than this are the same landmark — also the slack for calling
// an UNMOVED edge "already on the grid".
const GRID_EPS = 0.005;

const round3 = (t) => Number(t.toFixed(3));

/** Ascending, finite, non-negative times only. */
function sortedGrid(times) {
  return (Array.isArray(times) ? times : [])
    .filter((t) => typeof t === 'number' && Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b);
}

/** Median gap between consecutive grid times, or null when unmeasurable. */
function medianInterval(times) {
  if (times.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 === 1 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return median > 0 ? median : null;
}

/** Nearest grid time to `target`, or null when the nearest is beyond tolerance. */
function nearestWithin(grid, target, toleranceSec) {
  let best = null;
  let bestDist = Infinity;
  for (const t of grid) {
    const dist = Math.abs(t - target);
    if (dist < bestDist) { bestDist = dist; best = t; }
  }
  return best != null && bestDist <= toleranceSec ? best : null;
}

/**
 * Tempo-relative snap tolerance. Prefers the beat period; a downbeats-only
 * grid implies 4/4 bars, so its period is quartered back to a beat.
 */
function deriveTolerance(beatGrid, downbeatGrid) {
  const barPeriod = medianInterval(downbeatGrid);
  const beatPeriod = medianInterval(beatGrid) ?? (barPeriod == null ? null : barPeriod / 4);
  return beatPeriod == null
    ? SNAP_FALLBACK_TOLERANCE_SEC
    : beatPeriod * SNAP_TOLERANCE_BEAT_FRACTION;
}

/**
 * Pure: snap a contiguous section map's INTERNAL boundaries onto the analyzed
 * beat grid, and report which sections ended up genuinely aligned.
 *
 * Rules:
 * - Each internal boundary prefers the nearest **downbeat** within tolerance,
 *   falls back to the nearest **beat**, and stays put when neither qualifies.
 * - Boundaries are SHARED: moving section i's end moves section i+1's start, so
 *   the timeline stays contiguous and gap-free. A non-contiguous input (a gap
 *   between two sections — possible in a hand-built/legacy analysis) leaves that
 *   boundary alone rather than inventing a shared edge.
 * - The first start and the final end are ANCHORS and never move: they are the
 *   track's own edges, where no cut happens.
 * - A snap that would push either neighbouring section below `minSceneSec`, or
 *   that would reorder boundaries, is refused — the edge stays put.
 *
 * `beatAligned[i]` is true only when BOTH of section i's own edges sit on the
 * grid (snapped there, or already there) — anchors count, since there is no cut
 * to align. An edge that could not snap therefore reports false, handing that
 * span back to `beatSnapClips`'s live snapping instead of freezing a cut that
 * ignored the grid. A track with NO grid at all is the one exception, and is
 * explained inline below.
 *
 * @param {Array<{startSec:number,endSec:number}>} sections contiguous, ascending
 * @param {{ downbeats?: number[], beats?: number[], toleranceSec?: number, minSceneSec?: number }} [opts]
 * @returns {{ sections: Array<object>, beatAligned: boolean[] }}
 */
export function snapSectionsToGrid(sections, {
  downbeats = [], beats = [], toleranceSec = null, minSceneSec = MIN_SNAPPED_SECTION_SEC,
} = {}) {
  const out = (Array.isArray(sections) ? sections : []).map((s) => ({ ...s }));
  const beatGrid = sortedGrid(beats);
  const downbeatGrid = sortedGrid(downbeats);
  // No grid at all — `analyzePcm` found no usable tempo. Nothing to snap to,
  // and nothing being suppressed either: `beatSnapClips` has no beats to
  // live-snap against, so refusing the flag here would not hand the span back
  // for correction, it would simply DISCARD the planned timeline and render each
  // scene at its raw source-clip length (a 6s clip standing in for a 20s
  // section). The flag's render contract is "an authored span, do not re-derive
  // it", and with no grid there is nothing to re-derive from — so the planned
  // spans stay honored. The dishonesty this helper exists to fix is claiming
  // alignment while a grid EXISTS that the span never consulted.
  if (out.length === 0 || (beatGrid.length === 0 && downbeatGrid.length === 0)) {
    return { sections: out, beatAligned: out.map(() => true) };
  }

  const tolerance = typeof toleranceSec === 'number' && Number.isFinite(toleranceSec) && toleranceSec >= 0
    ? toleranceSec
    : deriveTolerance(beatGrid, downbeatGrid);
  const onGrid = (t) => nearestWithin(downbeatGrid, t, GRID_EPS) != null
    || nearestWithin(beatGrid, t, GRID_EPS) != null;

  // Candidate target for every internal boundary, computed up front so the
  // left-to-right application can bound each snap by where its RIGHT neighbour
  // could still move to (its candidate, or its original position — whichever is
  // further left). Without that bound, two snaps could converge and starve the
  // section between them.
  const original = out.map((s) => s.endSec);
  const shared = out.map((s, i) => i > 0 && Math.abs(s.startSec - out[i - 1].endSec) <= GRID_EPS);
  const candidates = out.map((_, i) => {
    if (i === 0 || !shared[i]) return null;
    const edge = out[i - 1].endSec;
    return nearestWithin(downbeatGrid, edge, tolerance) ?? nearestWithin(beatGrid, edge, tolerance);
  });

  const alignedStart = out.map(() => false);
  const alignedEnd = out.map(() => false);
  // Track anchors: the video starts when the song starts and ends when it ends.
  alignedStart[0] = true;
  alignedEnd[out.length - 1] = true;

  for (let i = 1; i < out.length; i++) {
    if (!shared[i]) {
      alignedEnd[i - 1] = onGrid(out[i - 1].endSec);
      alignedStart[i] = onGrid(out[i].startSec);
      continue;
    }
    const target = candidates[i];
    const prev = out[i - 1].startSec; // already finalized by an earlier pass
    const nextBound = i + 1 < out.length
      ? Math.min(original[i], candidates[i + 1] ?? original[i])
      : out[i].endSec; // final end is an anchor
    // A strictly-positive floor is what refuses a REORDERING snap as well as a
    // too-short one: a caller passing minSceneSec: 0 must still not be able to
    // collapse or invert a section.
    const floor = Math.max(GRID_EPS, minSceneSec);
    const accepted = target != null
      && target - prev >= floor
      && nextBound - target >= floor;
    if (accepted) {
      const snapped = round3(target);
      out[i - 1].endSec = snapped;
      out[i].startSec = snapped;
      alignedEnd[i - 1] = true;
      alignedStart[i] = true;
    } else {
      const aligned = onGrid(out[i - 1].endSec);
      alignedEnd[i - 1] = aligned;
      alignedStart[i] = aligned;
    }
  }

  return { sections: out, beatAligned: out.map((_, i) => alignedStart[i] && alignedEnd[i]) };
}

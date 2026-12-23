/**
 * Mix check: the measurements a mastering engineer reads off meters, from stereo PCM.
 *
 * Loudness follows ITU-R BS.1770-4 (K-weighting, 400 ms gated blocks) and EBU
 * Tech 3342 for loudness range. True peak is the Synth limiter's 4x
 * windowed-sinc estimate. The spectrum is an averaged Hann-windowed FFT of the mid
 * and side signals. `findings` turns the numbers into plain notes with the
 * thresholds that raised them, so an agent or a person who cannot listen can
 * still tell a dull, wide-bottomed or over-limited mix from a balanced one.
 *
 * Pure: no I/O, so it runs in tests and on any decoded audio.
 */

import { fftInPlace, fftPlan, hannWindow } from './audioBeatDsp.js';
import { interpolatedPeak } from './songSynth/songSynthEngine.js';

export const MIX_CHECK_BANDS = Object.freeze([
  ['sub', 20, 60], ['bass', 60, 150], ['upperBass', 150, 300], ['lowMids', 300, 600],
  ['mids', 600, 2000], ['presence', 2000, 5000], ['brilliance', 5000, 10000], ['air', 10000, 20000],
]);

const SPECTRUM_SIZE = 8192;
const MAX_SPECTRUM_FRAMES = 480;
const ABSOLUTE_GATE = -70;
const round1 = (value) => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
const round3 = (value) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null);
const db = (power) => 10 * Math.log10(power + 1e-20);

function biquad(b0, b1, b2, a1, a2) {
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  return (x) => {
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}

// The two BS.1770 K-weighting stages (a head-related high shelf, then a
// 38 Hz high-pass), derived for any sample rate as libebur128 does.
function kWeighting(sampleRate) {
  let K = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  const Vh = 10 ** (3.999843853973347 / 20);
  const Vb = Vh ** 0.4996667741545416;
  let Q = 0.7071752369554196;
  let a0 = 1 + K / Q + K * K;
  const shelf = biquad((Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0,
    2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  K = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  Q = 0.5003270373238773;
  a0 = 1 + K / Q + K * K;
  const highpass = biquad(1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  return (x) => highpass(shelf(x));
}

function lowpass(cutoff, sampleRate) {
  const w = Math.tan(Math.PI * cutoff / sampleRate);
  const q = Math.SQRT1_2;
  const a0 = 1 + w / q + w * w;
  return biquad(w * w / a0, 2 * w * w / a0, w * w / a0, 2 * (w * w - 1) / a0, (1 - w / q + w * w) / a0);
}

/** Mean-square K-weighted power, summed over both channels, per 100 ms step. */
function weightedSteps(left, right, sampleRate) {
  const step = Math.round(sampleRate / 10);
  const kl = kWeighting(sampleRate);
  const kr = kWeighting(sampleRate);
  const steps = new Float64Array(Math.floor(left.length / step));
  for (let s = 0; s < steps.length; s += 1) {
    let sum = 0;
    for (let i = s * step, end = i + step; i < end; i += 1) {
      const l = kl(left[i]);
      const r = kr(right[i]);
      sum += l * l + r * r;
    }
    steps[s] = sum / step;
  }
  return steps;
}

// Blocks of `size` steps, one step apart: 400 ms blocks are 4 steps, 3 s are 30.
function blocks(steps, size, from = 0, to = steps.length) {
  const out = [];
  let sum = 0;
  for (let i = from; i < to; i += 1) {
    sum += steps[i];
    if (i - from >= size) sum -= steps[i - size];
    if (i - from >= size - 1) out.push(sum / size);
  }
  return out;
}

const loudness = (power) => -0.691 + db(power);

function gatedLoudness(powers, relative) {
  const loud = powers.filter((p) => loudness(p) > ABSOLUTE_GATE);
  if (!loud.length) return { value: -Infinity, kept: [] };
  const gate = loudness(loud.reduce((a, b) => a + b, 0) / loud.length) + relative;
  const kept = loud.filter((p) => loudness(p) > gate);
  return { value: kept.length ? loudness(kept.reduce((a, b) => a + b, 0) / kept.length) : -Infinity, kept };
}

/** Integrated loudness (LUFS) of steps [from, to). */
const integrated = (steps, from, to) => gatedLoudness(blocks(steps, 4, from, to), -10).value;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const at = (sorted.length - 1) * p;
  const lo = Math.floor(at);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (at - lo);
}

// 4x oversampled peak: the Synth limiter's windowed-sinc estimate, read
// between every pair of samples where either one is near the sample peak.
function truePeak(channel, floor) {
  let peak = 0;
  for (let i = 0; i < channel.length; i += 1) {
    const size = Math.abs(channel[i]);
    if (size > peak) peak = size;
    if (size < floor && Math.abs(channel[i + 1] ?? 0) < floor) continue;
    const between = interpolatedPeak(channel, i - 11);
    if (between > peak) peak = between;
  }
  return peak;
}

function correlation(left, right) {
  let lr = 0; let ll = 0; let rr = 0;
  for (let i = 0; i < left.length; i += 1) { lr += left[i] * right[i]; ll += left[i] * left[i]; rr += right[i] * right[i]; }
  return ll > 0 && rr > 0 ? lr / Math.sqrt(ll * rr) : null;
}

function lowCorrelation(left, right, sampleRate) {
  const fl = lowpass(120, sampleRate);
  const fr = lowpass(120, sampleRate);
  let lr = 0; let ll = 0; let rr = 0;
  for (let i = 0; i < left.length; i += 1) {
    const l = fl(left[i]);
    const r = fr(right[i]);
    lr += l * r; ll += l * l; rr += r * r;
  }
  return ll > 1e-9 && rr > 1e-9 ? lr / Math.sqrt(ll * rr) : null;
}

/** Averaged power spectra of the mid and side signals, SPECTRUM_SIZE / 2 bins. */
function spectra(left, right) {
  const half = SPECTRUM_SIZE / 2;
  const mid = new Float64Array(half);
  const side = new Float64Array(half);
  const count = Math.floor(left.length / SPECTRUM_SIZE);
  if (!count) return null;
  const stride = Math.max(1, Math.floor(count / MAX_SPECTRUM_FRAMES));
  const window = hannWindow(SPECTRUM_SIZE);
  const plan = fftPlan(SPECTRUM_SIZE);
  const re = new Float64Array(SPECTRUM_SIZE);
  const im = new Float64Array(SPECTRUM_SIZE);
  let frames = 0;
  for (let f = 0; f < count; f += stride) {
    for (const [target, sign] of [[mid, 1], [side, -1]]) {
      const start = f * SPECTRUM_SIZE;
      for (let i = 0; i < SPECTRUM_SIZE; i += 1) { re[i] = (left[start + i] + sign * right[start + i]) * 0.5 * window[i]; im[i] = 0; }
      fftInPlace(re, im, plan);
      for (let k = 0; k < half; k += 1) target[k] += re[k] * re[k] + im[k] * im[k];
    }
    frames += 1;
  }
  return { mid, side, frames };
}

// Narrow peaks: the 1/6-octave average stands more than 5 dB over the
// 1.5-octave average around it, between 80 Hz and 8 kHz.
function resonances(power, binHz) {
  const n = power.length;
  const levels = new Float64Array(n);
  for (let k = 1; k < n; k += 1) levels[k] = db(power[k]);
  const prefix = new Float64Array(n + 1);
  for (let k = 1; k < n; k += 1) prefix[k + 1] = prefix[k] + levels[k];
  const average = (k, octaves) => {
    const lo = Math.max(1, Math.floor(k * 2 ** (-octaves / 2)));
    const hi = Math.min(n - 1, Math.ceil(k * 2 ** (octaves / 2)));
    return (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
  };
  const found = [];
  for (let k = Math.ceil(80 / binHz); k < Math.min(n - 1, 8000 / binHz); k += 1) {
    const excess = average(k, 1 / 6) - average(k, 1.5);
    if (excess <= 5) continue;
    const hz = k * binHz;
    const last = found[found.length - 1];
    if (last && hz / last.hz < 1.2) { if (excess > last.excessDb) { last.hz = hz; last.excessDb = excess; } } else found.push({ hz, excessDb: excess });
  }
  return found.sort((a, b) => b.excessDb - a.excessDb).slice(0, 8).map(({ hz, excessDb }) => ({ hz: Math.round(hz), excessDb: round1(excessDb) }));
}

/**
 * Measure stereo PCM. `left`/`right` are Float32Arrays at `sampleRate`.
 * With `bpm` (and `beats` per bar, default 4) the report adds the integrated
 * loudness of every `barsPerSection` bars, the arrangement's loudness contour.
 */
export function measureMix(left, right, sampleRate, { bpm = null, beats = 4, barsPerSection = 8 } = {}) {
  const seconds = left.length / sampleRate;
  const steps = weightedSteps(left, right, sampleRate);
  const integratedLufs = integrated(steps, 0, steps.length);
  const shortTerm = gatedLoudness(blocks(steps, 30), -20).kept.map(loudness).sort((a, b) => a - b);
  let samplePeak = 0;
  let dc = 0;
  let clipped = 0;
  for (const channel of [left, right]) {
    for (let i = 0; i < channel.length; i += 1) {
      const size = Math.abs(channel[i]);
      if (size > samplePeak) samplePeak = size;
      if (size >= 0.999) clipped += 1;
      dc += channel[i];
    }
  }
  dc /= left.length * 2 || 1;
  // Intersample overshoot between two samples stays well under 1.6x, so 0.6 of the sample peak loses nothing.
  const peak = Math.max(truePeak(left, samplePeak * 0.6), truePeak(right, samplePeak * 0.6));
  const truePeakDb = 20 * Math.log10(peak + 1e-12);

  const spectrum = spectra(left, right);
  const binHz = sampleRate / SPECTRUM_SIZE;
  let bands = null;
  let tiltDbPerOctave = null;
  let resonant = [];
  if (spectrum) {
    const { mid, side } = spectrum;
    let total = 0;
    for (let k = 0; k < mid.length; k += 1) if (k * binHz >= 20 && k * binHz < 20000) total += mid[k];
    bands = Object.fromEntries(MIX_CHECK_BANDS.map(([name, lo, hi]) => {
      let m = 0; let s = 0;
      for (let k = Math.ceil(lo / binHz); k < Math.min(mid.length, hi / binHz); k += 1) { m += mid[k]; s += side[k]; }
      return [name, { shareDb: round1(db(m / (total || 1))), sideToMidDb: round1(m > 0 ? db(s / m) : null) }];
    }));
    // Least-squares slope of level against octaves, 100 Hz to 10 kHz. Pink noise is -3.
    let n = 0; let sx = 0; let sy = 0; let sxx = 0; let sxy = 0;
    for (let k = Math.ceil(100 / binHz); k < 10000 / binHz; k += 1) {
      const x = Math.log2(k * binHz);
      const y = db(mid[k]);
      n += 1; sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    tiltDbPerOctave = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    resonant = resonances(mid, binHz);
  }

  let sections = null;
  if (Number.isFinite(bpm) && bpm > 0) {
    const sectionSteps = Math.round((barsPerSection * beats * 60 / bpm) * 10);
    sections = [];
    for (let from = 0, bar = 0; from < steps.length; from += sectionSteps, bar += barsPerSection) {
      const to = Math.min(steps.length, from + sectionSteps);
      if (to - from < 10) break;
      sections.push({ fromBar: bar, toBar: bar + barsPerSection, lufs: round1(integrated(steps, from, to)) });
    }
  }

  const report = {
    seconds: round1(seconds),
    integratedLufs: round1(integratedLufs),
    shortTermLufs: shortTerm.length ? { p10: round1(percentile(shortTerm, 0.1)), p95: round1(percentile(shortTerm, 0.95)), max: round1(shortTerm[shortTerm.length - 1]) } : null,
    loudnessRange: shortTerm.length ? round1(percentile(shortTerm, 0.95) - percentile(shortTerm, 0.1)) : null,
    truePeakDb: round1(truePeakDb),
    samplePeakDb: round1(20 * Math.log10(samplePeak + 1e-12)),
    peakToLoudnessDb: round1(truePeakDb - integratedLufs),
    dcOffset: Math.round(dc * 1e5) / 1e5,
    clippedSamples: clipped,
    correlation: round3(correlation(left, right)),
    lowCorrelation: round3(lowCorrelation(left, right, sampleRate)),
    tiltDbPerOctave: round1(tiltDbPerOctave),
    bands,
    resonances: resonant,
    sections,
  };
  return { ...report, findings: mixFindings(report) };
}

/**
 * Plain notes on a report, each `{ level: 'warn' | 'info', text }`. Every note
 * names its measurement and threshold: these are meter readings, not listening.
 */
export function mixFindings(report) {
  const notes = [];
  const warn = (text) => notes.push({ level: 'warn', text });
  const info = (text) => notes.push({ level: 'info', text });
  const { integratedLufs: lufs, truePeakDb: tp, loudnessRange: lra, peakToLoudnessDb: plr, bands, tiltDbPerOctave: tilt } = report;
  if (!Number.isFinite(lufs)) return [{ level: 'warn', text: 'No measurable audio: the take is silent.' }];
  if (tp > -1) warn(`True peak ${tp} dBTP is above −1 dBTP: lossy streaming encodes can clip. Lower the limiter ceiling.`);
  if (report.clippedSamples > 0) warn(`${report.clippedSamples} samples reach full scale: the mix clips.`);
  if (lufs < -18) info(`Integrated ${lufs} LUFS is quiet: streaming services play at about −14 LUFS and may not raise it all the way.`);
  else if (lufs > -9) warn(`Integrated ${lufs} LUFS is very loud: services turn it down to about −14 LUFS, so the limiting costs punch for nothing.`);
  if (Number.isFinite(plr) && plr < 8) warn(`Peak-to-loudness ${plr} dB is under 8 dB: the master is limited hard and transients are flattened.`);
  if (Number.isFinite(lra) && lra < 3) warn(`Loudness range ${lra} LU is under 3 LU: verse, chorus and breaks sit at nearly the same level.`);
  if (report.sections?.length >= 3) {
    const levels = report.sections.map((s) => s.lufs).filter(Number.isFinite);
    const top = Math.max(...levels);
    const body = levels.filter((v) => v > top - 8);
    if (body.length >= 3 && top - Math.min(...body) < 1.5) warn(`Sections differ by under 1.5 LU (${Math.min(...body)} to ${top} LUFS): the arrangement does not build. Thin the verses or lift the choruses.`);
  }
  if (Number.isFinite(report.lowCorrelation) && report.lowCorrelation < 0.9) warn(`Below 120 Hz the channels correlate at ${report.lowCorrelation}: the low end is stereo. Keep bass, kick and pad lows mono (lowwidth 0) for vinyl, clubs and phones.`);
  if (bands && bands.bass.sideToMidDb > -12) warn(`Bass (60–150 Hz) side energy is ${bands.bass.sideToMidDb} dB against the mid: a wide low end that collapses unevenly in mono.`);
  if (Number.isFinite(report.correlation) && report.correlation < 0.2) warn(`Stereo correlation ${report.correlation}: parts may cancel when summed to mono.`);
  else if (Number.isFinite(report.correlation) && report.correlation > 0.97) info(`Stereo correlation ${report.correlation}: the mix is close to mono. Pan or widen the pads and effects returns.`);
  if (Number.isFinite(tilt) && tilt < -6) warn(`Spectral tilt ${tilt} dB/octave (100 Hz–10 kHz) is steeper than −6: the mix reads dull. Open filters or lift above 5 kHz.`);
  else if (Number.isFinite(tilt) && tilt > -3) warn(`Spectral tilt ${tilt} dB/octave is flatter than pink noise (−3): the mix reads bright and may be harsh.`);
  if (bands && bands.lowMids.shareDb > bands.mids.shareDb + 3) warn(`Low mids (300–600 Hz) carry ${bands.lowMids.shareDb} dB against ${bands.mids.shareDb} dB in the mids: likely mud. Cut 300–500 Hz in pads or bass.`);
  if (bands && bands.sub.shareDb > -3) info(`Sub (20–60 Hz) holds ${bands.sub.shareDb} dB of the energy: check it translates on small speakers.`);
  for (const { hz, excessDb } of report.resonances.filter((r) => r.excessDb >= 8).slice(0, 3)) {
    warn(`A narrow peak at ${hz} Hz stands ${excessDb} dB over its neighbourhood: a ringing note or resonance. Try a narrow cut there.`);
  }
  if (Math.abs(report.dcOffset) > 0.005) warn(`DC offset ${report.dcOffset}: asymmetric waveform wastes headroom.`);
  if (!notes.length) info('No meter readings outside the usual ranges.');
  return notes;
}

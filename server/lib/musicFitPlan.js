/**
 * Choose where a score can lose its middle to fit a shorter cut: pure and deterministic, from decoded audio and its analysis.
 *
 * One seam only. The score plays up to a beat, then goes on from a later beat at the same place in the bar that sounds
 * alike, and everything inside the protected start and end stays. Nothing is stretched, pitched or repeated. When no pair
 * of beats gives the asked length or none sounds alike, the answer is a refusal with its reason, never a poor fit.
 */
import { fftInPlace, fftPlan } from './audioBeatDsp.js';
import { visitPitches } from './audioChroma.js';
import { MUSIC_FIT_EARLY_SEC, MUSIC_FIT_LATE_SEC } from './musicFitJoin.js';
import { clamp, cosineSimilarity } from './vectorMath.js';

/** The rate the fitted file is written at. Every planned time is a whole number of its samples. */
export const MUSIC_FIT_SAMPLE_RATE = 48_000;
const MAX_SEAMS = 5;
// Seams measured on the audio itself, after the cheaper envelope comparison has ranked every pair of beats.
const MEASURED_SEAMS = 24;
const MIN_CONFIDENCE = 0.65;
const STRONG_CONFIDENCE = 0.85;
const MIN_ENVELOPE_MATCH = 0.55;
const MIN_HARMONY_MATCH = 0.6;
const MAX_LEVEL_STEP_DB = 6;
// Two sides that correlate above √2−1 are nearer to one recording than to two: a straight crossfade then holds the level better.
const SAME_RECORDING = Math.SQRT2 - 1;
// A tracked beat is up to this far from its sound; the audio places the second side exactly.
const BEAT_SLACK_SEC = 0.035;
// The crossfade ends this long before the beat, so the first hit after the join is heard whole.
const BEFORE_BEAT_SEC = 0.01;
const SILENT_RMS = 1e-3;

const refuse = (code, message) => ({ refusal: { code: `MUSIC_FIT_${code}`, message } });
const snap = (sec) => Math.round(sec * MUSIC_FIT_SAMPLE_RATE) / MUSIC_FIT_SAMPLE_RATE;
const round = (value, digits = 3) => Number(value.toFixed(digits));
const seconds = (sec) => `${sec.toFixed(2)} s`;

const rmsOf = (samples, from, to) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
};

/** How alike two stretches of the loudness envelopes are, 0–1 (1 = the same shape at the same level in every band). */
function envelopeMatch({ fps, ...bands }, atA, atB, reachSec, range) {
  const back = Math.min(reachSec, atA - range.startSec);
  const on = Math.min(reachSec, range.endSec - atB);
  let apart = 0;
  let total = 0;
  for (const band of [bands.low, bands.mid, bands.high, bands.rms]) {
    for (let f = -Math.floor(back * fps); f <= Math.floor(on * fps); f++) {
      const a = band[Math.round(atA * fps) + f] ?? 0;
      const b = band[Math.round(atB * fps) + f] ?? 0;
      apart += Math.abs(a - b);
      total += a + b;
    }
  }
  return total > 0 ? 1 - apart / total : 0;
}

function pitchClasses(samples, sampleRate, from, to) {
  const weights = new Array(12).fill(0);
  visitPitches(samples, sampleRate, from, to, ({ midi, center }) => { weights[midi % 12] += center; });
  return weights;
}

/** Cosine of two pitch-class profiles, or null when a side holds no clear pitch to compare. */
const harmonyMatch = (a, b) => (a.some(Boolean) && b.some(Boolean) ? cosineSimilarity(a, b) : null);

/** Correlation of `half` samples either side of `a` and of `b + lag`. */
function correlationAt(samples, a, b, half) {
  let dot = 0;
  let powerA = 0;
  let powerB = 0;
  for (let i = -half; i < half; i++) {
    const x = samples[a + i] ?? 0;
    const y = samples[b + i] ?? 0;
    dot += x * y;
    powerA += x * x;
    powerB += y * y;
  }
  return powerA && powerB ? dot / Math.sqrt(powerA * powerB) : 0;
}

// Fall back to direct correlation when a window's energy is tiny relative to the search buffer
// (prevents Float64 prefix-sum cancellation and FFT dynamic-range leakage on quiet tails after loud audio).
const POWER_CANCEL_RATIO = 1e-4;
// Recompute any lag within this margin of the peak FFT estimate via exact correlationAt so
// periodic/constant ties preserve strict earliest-lag ordering and exact decision-threshold correlations.
const NEAR_TIE_EPS = 1e-6;

function ensureLagScratch(scratch, n) {
  if (scratch && scratch.size === n) return scratch;
  const buffers = {
    size: n,
    aReal: new Float64Array(n),
    aImag: new Float64Array(n),
    bReal: new Float64Array(n),
    bImag: new Float64Array(n),
    prefix: new Float64Array(n + 1),
    nonZero: new Int32Array(n + 1),
    corrEst: new Float64Array(n),
    exactFlags: new Uint8Array(n),
  };
  if (scratch) Object.assign(scratch, buffers);
  return buffers;
}

/** Best lag in `[-reach, +reach]` by normalized cross-correlation over `half` samples either side of `a` and `b + lag`. */
export function bestLag(samples, a, b, half, reach, scratch = null) {
  if (reach < 0) return { lag: 0, correlation: -1 };
  if (half <= 0) return { lag: -reach || 0, correlation: 0 };
  if (reach === 0) {
    const correlation = correlationAt(samples, a, b, half);
    return correlation > -1 ? { lag: 0, correlation } : { lag: 0, correlation: -1 };
  }

  const w = 2 * half;
  const m = w + 2 * reach;
  const aStart = a - half;
  const kStart = Math.max(0, -aStart);
  const kEnd = Math.min(w, samples.length - aStart);
  if (kStart >= kEnd) return { lag: -reach, correlation: 0 };

  const bStart = b - half - reach;
  const mStart = Math.max(0, -bStart);
  const mEnd = Math.min(m, samples.length - bStart);
  if (mStart >= mEnd) return { lag: -reach, correlation: 0 };

  let n = 2;
  const minLen = w + m - 1;
  while (n < minLen) n *= 2;

  const { aReal, aImag, bReal, bImag, prefix, nonZero, corrEst, exactFlags } = ensureLagScratch(scratch, n);

  let powerA = 0;
  if (kStart > 0) aReal.fill(0, 0, kStart);
  for (let k = kStart; k < kEnd; k++) {
    const x = samples[aStart + k];
    aReal[k] = x;
    powerA += x * x;
  }
  if (powerA === 0) return { lag: -reach, correlation: 0 };
  if (kEnd < n) aReal.fill(0, kEnd, n);
  aImag.fill(0, 0, n);

  let sumSq = 0;
  let nzCount = 0;
  if (mStart > 0) {
    bReal.fill(0, 0, mStart);
    prefix.fill(0, 0, mStart + 1);
    nonZero.fill(0, 0, mStart + 1);
  } else {
    prefix[0] = 0;
    nonZero[0] = 0;
  }
  for (let j = mStart; j < mEnd; j++) {
    const y = samples[bStart + j];
    bReal[j] = y;
    sumSq += y * y;
    if (y !== 0) nzCount++;
    prefix[j + 1] = sumSq;
    nonZero[j + 1] = nzCount;
  }
  if (sumSq === 0) return { lag: -reach, correlation: 0 };
  if (mEnd < m) {
    prefix.fill(sumSq, mEnd + 1, m + 1);
    nonZero.fill(nzCount, mEnd + 1, m + 1);
  }
  if (mEnd < n) bReal.fill(0, mEnd, n);
  bImag.fill(0, 0, n);

  const plan = fftPlan(n);
  fftInPlace(aReal, aImag, plan);
  fftInPlace(bReal, bImag, plan);

  // Conjugated cross-power spectrum conj(Y_hat * conj(X_hat)) = X_hat * conj(Y_hat)
  // so a forward FFT followed by 1 / n scaling yields the linear cross-correlation.
  for (let i = 0; i < n; i++) {
    const ar = aReal[i];
    const ai = aImag[i];
    const br = bReal[i];
    const bi = bImag[i];
    aReal[i] = ar * br + ai * bi;
    aImag[i] = ai * br - ar * bi;
  }
  fftInPlace(aReal, aImag, plan);

  const invN = 1 / n;
  const sqrtPowerA = Math.sqrt(powerA);
  const minPowerB = sumSq * Math.max(POWER_CANCEL_RATIO, m * 1e-9);
  let maxEst = -Infinity;
  for (let lag = -reach; lag <= reach; lag++) {
    const shift = lag + reach;
    let correlation;
    if (nonZero[shift + w] - nonZero[shift] === 0) {
      correlation = 0;
      exactFlags[shift] = 1;
    } else {
      const powerB = prefix[shift + w] - prefix[shift];
      if (powerB <= minPowerB) {
        correlation = correlationAt(samples, a, b + lag, half);
        exactFlags[shift] = 1;
      } else {
        correlation = (aReal[shift] * invN) / (sqrtPowerA * Math.sqrt(powerB));
        exactFlags[shift] = 0;
      }
    }
    corrEst[shift] = correlation;
    if (correlation > maxEst) maxEst = correlation;
  }

  const threshold = maxEst - NEAR_TIE_EPS;
  let best = { lag: 0, correlation: -1 };
  for (let lag = -reach; lag <= reach; lag++) {
    const shift = lag + reach;
    if (corrEst[shift] < threshold) continue;
    const correlation = exactFlags[shift] ? corrEst[shift] : correlationAt(samples, a, b + lag, half);
    if (correlation > best.correlation) best = { lag, correlation };
  }
  return best;
}

/** Every pair of beats that leaves the asked length and the protected ends, and the length nearest to it when none does. */
function beatPairs(beats, { range, needSec, firstSec, lastSec }) {
  const pairs = [];
  let nearest = null;
  for (let i = 0; i < beats.length; i++) {
    if (beats[i] < firstSec) continue;
    for (let j = i + 1; j < beats.length && beats[j] <= lastSec; j++) {
      const removed = beats[j] - beats[i];
      const lengthSec = range.endSec - range.startSec - removed;
      if (nearest == null || Math.abs(removed - needSec) < Math.abs(nearest - needSec)) nearest = removed;
      if (removed < needSec - MUSIC_FIT_LATE_SEC - BEAT_SLACK_SEC) continue;
      if (removed > needSec + MUSIC_FIT_EARLY_SEC + BEAT_SLACK_SEC) break;
      pairs.push({ a: beats[i], b: beats[j], beats: j - i, lengthSec });
    }
  }
  return { pairs, nearestSec: nearest == null ? null : range.endSec - range.startSec - nearest };
}

function checkRequest({ range, targetSec, protect, fadeSec }) {
  const lengthSec = range.endSec - range.startSec;
  if (![lengthSec, targetSec, protect.startSec, protect.endSec, fadeSec].every(Number.isFinite) || lengthSec <= 0 || targetSec <= 0
    || protect.startSec < 0 || protect.endSec < 0) return refuse('INVALID', 'The score range, its target length and the protected parts must be positive lengths.');
  if (lengthSec <= targetSec + MUSIC_FIT_LATE_SEC) return refuse('NOT_LONGER', `This score plays ${seconds(lengthSec)} from its source offset, which already fits ${seconds(targetSec)}. There is nothing to remove.`);
  if (protect.startSec + protect.endSec + fadeSec > targetSec) return refuse('PROTECTED', `The protected start and end leave no room for a join inside ${seconds(targetSec)}. Protect less of the score, or use a shorter fade.`);
  return null;
}

/** Judge one pair on the audio. Null when it does not sound alike, or its exact length falls outside the tolerance. */
function measureSeam(pair, { samples, sampleRate, range, targetSec, protect, fadeSec, barSec, lagScratch }) {
  const index = (sec) => Math.round(sec * sampleRate);
  const reach = Math.min(barSec, range.endSec - pair.b);
  const after = (sec) => [index(sec), Math.min(samples.length, index(sec + reach))];
  const levelA = rmsOf(samples, ...after(pair.a));
  const levelB = rmsOf(samples, ...after(pair.b));
  if (levelA < SILENT_RMS || levelB < SILENT_RMS) return null;
  const levelDb = 20 * Math.log10(levelB / levelA);
  const harmony = harmonyMatch(pitchClasses(samples, sampleRate, ...after(pair.a)), pitchClasses(samples, sampleRate, ...after(pair.b)));
  if (Math.abs(levelDb) > MAX_LEVEL_STEP_DB || (harmony != null && harmony < MIN_HARMONY_MATCH)) return null;

  const { lag, correlation } = bestLag(samples, index(pair.a), index(pair.b), index(0.2), index(BEAT_SLACK_SEC), lagScratch);
  const lead = fadeSec / 2 + BEFORE_BEAT_SEC;
  const outSec = snap(pair.a - lead);
  const inSec = snap(pair.b - lead + (correlation > SAME_RECORDING ? lag / sampleRate : 0));
  const durationSec = snap(outSec - range.startSec + range.endSec - inSec);
  const offBySec = durationSec - targetSec;
  if (offBySec > MUSIC_FIT_LATE_SEC || offBySec < -MUSIC_FIT_EARLY_SEC) return null;
  if (outSec - fadeSec / 2 < range.startSec + protect.startSec || inSec + fadeSec / 2 > range.endSec - protect.endSec) return null;

  const wholeBars = pair.beats % 4 === 0;
  const level = 1 - Math.abs(levelDb) / MAX_LEVEL_STEP_DB;
  const alike = harmony == null ? pair.envelope * 0.75 + level * 0.25 : pair.envelope * 0.45 + harmony * 0.35 + level * 0.2;
  // The same recording on both sides is the surest join. A join that shifts the bar is heard as a skipped beat.
  const confidence = (alike + (1 - alike) * Math.max(0, correlation) / 2) * (wholeBars ? 1 : 0.85);
  if (confidence < MIN_CONFIDENCE) return null;
  const fadeHalf = Math.max(1, index(fadeSec / 2));
  const curve = correlationAt(samples, index(outSec), index(inSec), fadeHalf) >= SAME_RECORDING ? 'tri' : 'qsin';
  return {
    id: `${Math.round(outSec * MUSIC_FIT_SAMPLE_RATE)}-${Math.round(inSec * MUSIC_FIT_SAMPLE_RATE)}`,
    outSec, inSec, fadeSec, curve, durationSec,
    removedSec: round(inSec - outSec), offBySec: round(offBySec), removedBeats: pair.beats, wholeBars,
    confidence: round(confidence, 2), rating: confidence >= STRONG_CONFIDENCE && wholeBars ? 'strong' : 'fair',
  };
}

/**
 * @param {object} request
 * @param {Float32Array} request.samples  the whole source as mono PCM, at `sampleRate`
 * @param {object} request.analysis       `analyzePcm`'s answer for those samples
 * @param {{ startSec:number, endSec:number }} request.range  the part of the source being fitted
 * @param {number} request.targetSec
 * @param {{ startSec:number, endSec:number }} request.protect  seconds kept whole at each end of `range`
 * @param {number} request.fadeSec
 * @returns {{ seams: object[] } | { refusal: { code: string, message: string } }} best seam first
 */
export function planMusicFit({ samples, sampleRate, analysis, range: asked, targetSec, protect, fadeSec: askedFade }) {
  const range = { startSec: snap(asked.startSec), endSec: Math.floor(asked.endSec * MUSIC_FIT_SAMPLE_RATE + 1e-6) / MUSIC_FIT_SAMPLE_RATE };
  // An even number of samples, so half of it is a whole number too.
  const fadeSec = 2 * snap(askedFade / 2);
  const wrong = checkRequest({ range, targetSec, protect, fadeSec });
  if (wrong) return wrong;
  if (rmsOf(samples, Math.round(range.startSec * sampleRate), Math.min(samples.length, Math.round(range.endSec * sampleRate))) < SILENT_RMS) {
    return refuse('SILENT', 'This part of the score is silent, so there is no beat to join it on.');
  }
  const { beats, bpm, gridDecision, gridReason, features } = analysis;
  if (!features || !(bpm > 0) || gridDecision !== 'use') {
    return refuse('NO_BEAT', `PortOS found no steady beat to join this score on${gridReason ? ` (${gridReason.toLowerCase()})` : ''}.`);
  }

  const needSec = range.endSec - range.startSec - targetSec;
  const lead = fadeSec + BEFORE_BEAT_SEC;
  const { pairs, nearestSec } = beatPairs(beats, {
    range, needSec, firstSec: range.startSec + protect.startSec + lead, lastSec: range.endSec - protect.endSec + BEFORE_BEAT_SEC,
  });
  if (!pairs.length) {
    return refuse('NO_LENGTH', nearestSec == null
      ? 'There are too few beats between the protected start and end to join. Protect less of the score.'
      : `No join on the beat comes within ${seconds(MUSIC_FIT_EARLY_SEC)} of ${seconds(targetSec)}. The nearest leaves ${seconds(nearestSec)}. Protect less of the score, or change the length.`);
  }

  const barSec = clamp(240 / bpm, 1, 4);
  const context = { samples, sampleRate, range, targetSec, protect, fadeSec, barSec, lagScratch: {} };
  const seams = pairs
    .map((pair) => ({ ...pair, envelope: envelopeMatch(features.envelopes, pair.a, pair.b, barSec, range) }))
    .filter((pair) => pair.envelope >= MIN_ENVELOPE_MATCH)
    .sort((x, y) => (y.beats % 4 === 0) - (x.beats % 4 === 0) || y.envelope - x.envelope || x.a - y.a || x.b - y.b)
    .slice(0, MEASURED_SEAMS)
    .map((pair) => measureSeam(pair, context))
    .filter(Boolean)
    .sort((x, y) => y.confidence - x.confidence || Math.abs(x.offBySec) - Math.abs(y.offBySec) || x.outSec - y.outSec)
    // Neighbouring beats of one repeat are the same choice to the ear, so each offered seam is about a bar from the others.
    .reduce((kept, seam) => (kept.length < MAX_SEAMS && kept.every((other) => Math.abs(other.outSec - seam.outSec) > barSec * 0.9) ? [...kept, seam] : kept), []);
  if (!seams.length) return refuse('NO_MATCH', 'No two places in the middle of this score sound alike enough to join. Protect less of the score, or change the length.');
  return { range, seams };
}

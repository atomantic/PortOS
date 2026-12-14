/** Stereo 48 kHz measurements for comparing takes and identifying potential masking. */
import { interpolatedPeak } from '../../../../../server/lib/songSynth/songSynthEngine.js';

const db = (power) => 10 * Math.log10(Math.max(1e-12, power));
const round = (v) => Math.round(v * 10) / 10;
const mean = (list) => list.reduce((sum, v) => sum + v, 0) / Math.max(1, list.length);

// BS.1770 K-weighting shelf and high-pass coefficients for 48 kHz PCM.
function weighting() {
  let a = 0, b = 0, c = 0, d = 0;
  return (x) => {
    const y = 1.53512485958697 * x + a;
    a = -2.69169618940638 * x + 1.69065929318241 * y + b;
    b = 1.19839281085285 * x - 0.73248077421585 * y;
    const z = y + c;
    c = -2 * y + 1.99004745483398 * z + d;
    d = y - 0.99007225036621 * z;
    return z;
  };
}

// Skip 24-tap sinc evaluation where adjacent samples cannot exceed the current peak.
// Bandlimited intersample overshoot between two samples stays well below 1.6x, so 0.6 is exact and ~50x faster.
function truePeak(samples) {
  let peak = 0;
  const len = samples.length;
  for (let i = 0; i < len; i += 1) {
    const a = samples[i] < 0 ? -samples[i] : samples[i];
    if (a > peak) peak = a;
  }
  const threshold = peak * 0.6;
  for (let i = 0; i < len; i += 1) {
    const a = samples[i] < 0 ? -samples[i] : samples[i];
    const b = i + 1 < len ? (samples[i + 1] < 0 ? -samples[i + 1] : samples[i + 1]) : 0;
    if (a > threshold || b > threshold) {
      const interp = interpolatedPeak(samples, i - 11);
      if (interp > peak) peak = interp;
    }
  }
  return peak;
}

// Six-band crossover poles at 48 kHz: 60, 180, 500, 2000, 6000 Hz.
const SUB_BAND_POLES = [60, 180, 500, 2000, 6000].map((hz) => 1 - Math.exp(-2 * Math.PI * hz / 48000));
function sixBands() {
  const states = [0, 0, 0, 0, 0];
  const energy = [0, 0, 0, 0, 0, 0];
  return {
    energy,
    push(x) {
      let prev = 0;
      for (let b = 0; b < 5; b += 1) {
        states[b] += SUB_BAND_POLES[b] * (x - states[b]);
        const band = states[b] - prev;
        energy[b] += band * band;
        prev = states[b];
      }
      const air = x - prev;
      energy[5] += air * air;
    },
  };
}

function bands() {
  let bass = 0;
  let body = 0;
  const energy = [0, 0, 0];
  return {
    energy,
    push(x) {
      bass += 0.02073 * (x - bass);
      body += 0.32477 * (x - body);
      energy[0] += bass * bass;
      energy[1] += (body - bass) ** 2;
      energy[2] += (x - body) ** 2;
    },
  };
}

// Estimate the 10th to 95th percentile span of three-second loudness.
// Use the absolute and relative gates so silence cannot widen the span.
function loudnessRange(windows) {
  const powers = [];
  for (let i = 30; i <= windows.length; i += 10) {
    const power = mean(windows.slice(i - 30, i));
    if (db(power) - 0.691 >= -70) powers.push(power);
  }
  const gate = mean(powers) * 0.01;
  const sorted = powers.filter((power) => power >= gate).sort((a, b) => a - b);
  if (sorted.length < 2) return null;
  const level = (fraction) => db(sorted[Math.round((sorted.length - 1) * fraction)]);
  return round(level(0.95) - level(0.1));
}

export function describeDifference(a, b) {
  if (a?.lufs == null || b?.lufs == null) return null;
  const delta = a.relativeBands.map((v, i) => round(v - b.relativeBands[i]));
  const range = a.range == null || b.range == null ? '' : ' · loudness range difference ' + round(a.range - b.range) + ' LU';
  return 'A minus B at matched loudness · bass/mid/high ' + delta.join('/') + ' dB' + range;
}

export function measureMix(left, right, spectrumOnly = false) {
  const l = weighting();
  const r = weighting();
  const low = bands();
  const high = bands();
  const detailL = spectrumOnly ? null : sixBands();
  const detailR = spectrumOnly ? null : sixBands();
  let ll = 0, lr = 0, rr = 0, sum = 0;
  const windows = [];
  const blocks = [];
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    low.push(a);
    high.push(b);
    if (spectrumOnly) continue;
    detailL.push(a);
    detailR.push(b);
    ll += a * a; rr += b * b; lr += a * b;
    sum += l(a) ** 2 + r(b) ** 2;
    if ((i + 1) % 4800 === 0) {
      windows.push(sum / 4800);
      sum = 0;
      if (windows.length >= 4) blocks.push(mean(windows.slice(-4)));
    }
  }
  const bandsDb = low.energy.map((v, i) => db((v + high.energy[i]) / (2 * left.length)));
  const spectrum = bandsDb.map(round);
  if (spectrumOnly) return spectrum;
  if (!blocks.length) blocks.push((sum + mean(windows) * 4800 * windows.length) / Math.max(1, left.length));
  const loudness = (v) => db(v) - 0.691;
  const audible = blocks.filter((v) => loudness(v) >= -70);
  const threshold = mean(audible) * 0.1;
  const gated = audible.filter((v) => v >= threshold);
  const integrated = gated.length ? loudness(mean(gated)) : null;
  const peak = Math.max(truePeak(left), truePeak(right));
  const peakDb = round(db(peak * peak));
  const rmsDb = db((ll + rr) / Math.max(1, 2 * left.length));
  const subBands = detailL.energy.map((v, i) => round(db((v + detailR.energy[i]) / Math.max(1, 2 * left.length))));
  const contour = [];
  const stride = Math.ceil(blocks.length / 8);
  for (let i = 0; i < blocks.length; i += stride) contour.push(round(loudness(mean(blocks.slice(i, i + stride)))));
  return {
    range: loudnessRange(windows),
    lufs: integrated === null ? null : round(integrated),
    relativeBands: integrated === null ? null : bandsDb.map((level) => level - integrated),
    peak: peakDb, crest: integrated === null ? null : round(peakDb - rmsDb),
    correlation: ll && rr ? Math.round(lr / Math.sqrt(ll * rr) * 100) / 100 : null,
    spectrum, subBands, contour, seconds: round(left.length / 48000),
  };
}

/** Measure each named section of an arranged score at 48 kHz. */
export function measureSections(left, right, score, sampleRate = 48000) {
  if (!score?.sections?.length || !score?.barTimes?.length) return [];
  return score.sections.map((section) => {
    const startFrame = Math.max(0, Math.min(left.length, Math.round(score.barTimes[section.start] * sampleRate)));
    const endBar = Math.min(score.barTimes.length - 1, section.start + (section.to - section.from));
    const endFrame = Math.max(startFrame, Math.min(left.length, Math.round(score.barTimes[endBar] * sampleRate)));
    const report = endFrame > startFrame
      ? measureMix(left.subarray(startFrame, endFrame), right.subarray(startFrame, endFrame))
      : { lufs: null, peak: -120, correlation: null, spectrum: [-120, -120, -120], seconds: 0 };
    return { name: section.name, start: section.start, bars: section.to - section.from, ...report };
  });
}

export function maskingHints(stems) {
  return ['bass', 'mid', 'high'].flatMap((band, i) => {
    const [a, b] = stems.filter((stem) => stem.spectrum[i] > -55).sort((a, b) => b.spectrum[i] - a.spectrum[i]);
    return b && a.spectrum[i] - b.spectrum[i] < 4 ? [band + ' overlap in lanes ' + a.number + ' and ' + b.number] : [];
  });
}

export function describeMix(m) {
  return m.lufs === null ? 'Below loudness gate' : [
    m.seconds + 's', m.lufs + ' LUFS', ...(m.range == null ? [] : [m.range + ' LU estimated range']), m.peak + ' dBTP estimated', 'L/R correlation ' + (m.correlation ?? 'unavailable'),
    'bass/mid/high RMS ' + m.spectrum.join('/') + ' dB', 'section loudness ' + m.contour.join(' → '),
  ].join(' · ');
}

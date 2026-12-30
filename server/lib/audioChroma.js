/** Estimate a global key and one-second chord windows from pitched FFT peaks in mono PCM. */
import { fftInPlace, fftPlan, hannWindow } from './audioBeatDsp.js';
import { keyFromChroma } from './harmony/chromaKeyEstimate.js';
import { nameChord } from './harmony/midiChords.js';

const SIZE = 4096;

/** Strong, narrow peaks distinguish sustained pitches from broadband percussion. */
function framePitches(real, imag, hzPerBin) {
  const first = Math.max(1, Math.floor(65.406 / hzPerBin));
  const last = Math.min(SIZE / 2 - 2, Math.ceil(2093.005 / hzPerBin));
  const magnitude = bin => Math.hypot(real[bin], imag[bin]);
  const peaks = [];
  let totalPower = 0;
  for (let bin = first; bin <= last; bin++) {
    const center = magnitude(bin);
    totalPower += center * center;
    const left = magnitude(bin - 1);
    const right = magnitude(bin + 1);
    if (center < 0.05 || center <= left || center <= right) continue;
    const hz = (bin + 0.5 * (left - right) / (left - 2 * center + right)) * hzPerBin;
    const midi = Math.round(69 + 12 * Math.log2(hz / 440));
    if (midi >= 36 && midi <= 96) peaks.push({ midi, center });
  }
  peaks.sort((a, b) => b.center - a.center);
  const strong = peaks.slice(0, 6).filter(p => p.center >= peaks[0].center * 0.22);
  const tonalPower = strong.reduce((sum, p) => sum + p.center * p.center, 0);
  return tonalPower > 0.25 * totalPower ? strong : [];
}

/** Visit every strong pitch in `samples[from, to)`, a quarter second apart: `visit({ midi, center })`, `center` being its magnitude. */
export function visitPitches(samples, sampleRate, from, to, visit) {
  const window = hannWindow(SIZE);
  const plan = fftPlan(SIZE);
  const real = new Float64Array(SIZE);
  const imag = new Float64Array(SIZE);
  for (let offset = from; offset + SIZE <= to; offset += Math.max(1, Math.round(sampleRate / 4))) {
    for (let i = 0; i < SIZE; i++) real[i] = samples[offset + i] * window[i];
    imag.fill(0);
    fftInPlace(real, imag, plan);
    for (const pitch of framePitches(real, imag, sampleRate / SIZE)) visit(pitch);
  }
}

export function analyzeChroma(samples, sampleRate) {
  const histogram = new Array(12).fill(0);
  const chords = [];
  for (let start = 0; start + SIZE <= (samples?.length ?? 0); start += sampleRate) {
    const end = Math.min(start + sampleRate, samples.length);
    const weights = new Array(12).fill(0);
    let bass = Infinity;
    visitPitches(samples, sampleRate, start, end, ({ midi, center }) => {
      weights[midi % 12] += center;
      histogram[midi % 12] += center;
      bass = Math.min(bass, midi);
    });
    const maximum = Math.max(...weights);
    const pcs = weights.flatMap((w, pc) => w > maximum * 0.25 ? [pc] : []);
    const label = nameChord(pcs, pcs.includes(bass % 12) ? bass % 12 : pcs[0]);
    if (label) chords.push({ startSec: start / sampleRate, endSec: end / sampleRate, label });
  }
  // A single pitched kick or drone provides no harmonic evidence for a key.
  const significant = Math.max(...histogram) * 0.1;
  const key = histogram.filter(w => w > significant).length >= 3 ? keyFromChroma(histogram) : null;
  return { key, chords };
}

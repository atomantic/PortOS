// Shift a voice's spectral envelope independently of its fundamental, with tone shaping, comms bandpass and dynamic sibilance reduction.

import { SAMPLE_RATE } from '../../../server/lib/voice/sampleControls.js';
import { fftInPlace } from './referenceAnalysis.js';

const SIZE = 2048;
const HALF = SIZE / 2;
const HOP = SIZE / 4;
const HANN = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));

function toneGain(hz, { warmth, presence, air, lowCut, bandLimit = 0 }) {
  const safeHz = Math.max(1, hz);
  const bass = warmth / (1 + (safeHz / 300) ** 4);
  const mid = presence * Math.exp(-0.5 * (Math.log2(safeHz / 3100) / 0.75) ** 2);
  const treble = air / (1 + (7500 / safeHz) ** 4);
  const cut = lowCut ? 1 / Math.sqrt(1 + (lowCut / safeHz) ** 4) : 1;
  if (!bandLimit) return 10 ** ((bass + mid + treble) / 20) * cut;
  const radio = bandLimit / 100;
  const hpHz = 120 + 360 * radio;
  const lpHz = 14000 * (2500 / 14000) ** radio;
  const commsMid = 3.5 * radio * Math.exp(-0.5 * (Math.log2(safeHz / 1350) / 0.65) ** 2);
  const bandpass = 1 / Math.sqrt((1 + (hpHz / safeHz) ** 8) * (1 + (safeHz / lpHz) ** 8));
  return 10 ** ((bass + mid + treble + commsMid) / 20) * cut * bandpass;
}

// Smooth over several harmonics. Two moving averages give a triangular
// kernel and keep the fine spacing of the harmonics out of the envelope.
function smooth(input, target, prefix) {
  for (let k = 0; k <= HALF; k++) prefix[k + 1] = prefix[k] + input[k];
  for (let k = 0; k <= HALF; k++) {
    const lo = Math.max(0, k - 7);
    const hi = Math.min(HALF + 1, k + 8);
    target[k] = (prefix[hi] - prefix[lo]) / (hi - lo);
  }
}

function envelopeGain(envelope, k, ratio) {
  const index = Math.min(HALF, k / ratio);
  const lo = Math.floor(index);
  const weight = index - lo;
  const desired = envelope[lo] * (1 - weight) + envelope[Math.ceil(index)] * weight;
  const gain = clamp((desired + 1e-7) / (envelope[k] + 1e-7), 0.25, 4);
  // Leave high, unvoiced consonants intact.
  return 1 + (gain - 1) * clamp((8000 - k * SAMPLE_RATE / SIZE) / 3000, 0, 1);
}

function shapeSpectrum(frame, settings) {
  const { re, im, magnitude, envelope, prefix, gains, ess, ratio } = frame;
  let high = 0;
  let total = 0;
  for (let k = 0; k <= HALF; k++) {
    const energy = re[k] ** 2 + im[k] ** 2;
    total += energy;
    high += energy * ess[k];
    magnitude[k] = Math.sqrt(energy);
  }
  if (ratio !== 1) {
    smooth(magnitude, envelope, prefix);
    smooth(envelope, envelope, prefix);
  }
  const sibilance = settings.deEss / 100 * clamp((high / (total + 1e-8) - 0.08) * 2, 0, 0.8);
  for (let k = 0; k <= HALF; k++) {
    const formant = ratio === 1 ? 1 : envelopeGain(envelope, k, ratio);
    const gain = formant * gains[k] * (1 - sibilance * ess[k]);
    re[k] *= gain;
    im[k] *= -gain;
    if (k && k < HALF) {
      re[SIZE - k] = re[k];
      im[SIZE - k] = -im[k];
    }
  }
}

export function shapeVoiceTimbre(input, settings, pitch) {
  const { warmth, presence, air, lowCut, deEss, formant, bandLimit = 0 } = settings;
  // Resampling will move every frequency, including formants. Pre-compensate
  // by the pitch ratio and place EQ bands at their final audible frequencies.
  const ratio = 2 ** (formant / 12) / pitch;
  if (ratio === 1 && !(warmth || presence || air || lowCut || deEss || bandLimit) && pitch <= 1) return input;
  const output = new Float32Array(input.length);
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  const bins = () => new Float64Array(HALF + 1);
  const frame = { re, im, ratio, magnitude: bins(), envelope: bins(), prefix: new Float64Array(HALF + 2), gains: bins(), ess: bins() };
  for (let k = 0; k <= HALF; k++) {
    const hz = k * SAMPLE_RATE / SIZE * pitch;
    const antialias = pitch > 1 ? clamp((SAMPLE_RATE / 2 - hz) / 3000, 0, 1) : 1;
    frame.gains[k] = toneGain(hz, settings) * antialias;
    frame.ess[k] = clamp((hz - 4000) / 1500, 0, 1) * clamp((12000 - hz) / 2500, 0, 1);
  }
  for (let offset = HOP - SIZE; offset < input.length; offset += HOP) {
    for (let i = 0; i < SIZE; i++) re[i] = (input[offset + i] ?? 0) * HANN[i];
    im.fill(0);
    fftInPlace(re, im);
    shapeSpectrum(frame, settings);
    // FFT of the conjugate is the unscaled inverse on the real channel.
    // Four overlapping squared Hann windows sum to 1.5, even at the ends.
    fftInPlace(re, im);
    for (let i = Math.max(0, -offset); i < Math.min(SIZE, input.length - offset); i++) {
      output[offset + i] += re[i] * HANN[i] / (1.5 * SIZE);
    }
  }
  return output;
}

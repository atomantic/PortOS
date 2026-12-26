// Render a mono voice selection with independent pitch, duration, timbre, modulation and output dynamics.

import { SAMPLE_RATE } from '../../../server/lib/voice/sampleControls.js';
import { shapeVoiceTimbre } from './voiceTimbre.js';
import { modulateVoiceSample } from './voiceModulation.js';

const HOP = SAMPLE_RATE / 50;
const SEARCH = HOP / 2;
const FADE = Float32Array.from({ length: HOP }, (_, i) => 0.5 - 0.5 * Math.cos(Math.PI * i / HOP));

// Coarse then fine waveform alignment. The nearest matching period wins over
// a distant match, and silence stays on the nominal source clock.
function bestOverlap(source, expected, result, dest) {
  let best = expected;
  let score = 0;
  const search = (center, radius, step) => {
    const end = Math.min(source.length - HOP, center + radius);
    for (let pos = Math.max(0, center - radius); pos <= end; pos += step) {
      let dot = 0;
      let energy = 1e-9;
      for (let i = 0; i < HOP; i += 5) {
        const a = source[pos + i];
        const b = result[dest + i];
        dot += a * b;
        energy += a * a + b * b;
      }
      const similarity = 2 * dot / energy - 0.025 * Math.abs(pos - expected) / SEARCH;
      if (similarity > score) { best = pos; score = similarity; }
    }
  };
  search(expected, SEARCH, 5);
  search(best, 5, 1);
  return best;
}

// Waveform similarity overlap-add (WSOLA). Each grain starts near its
// absolute source time, so alignment corrections cannot accumulate drift.
function stretch(input, length) {
  if (input.length === length) return input;
  const result = new Float32Array(length + 2 * HOP);
  result.set(input.subarray(0, 2 * HOP));
  for (let dest = HOP; dest < length; dest += HOP) {
    const expected = Math.round(dest * input.length / length);
    const pos = bestOverlap(input, expected, result, dest);
    for (let i = 0; i < HOP; i++) {
      result[dest + i] += ((input[pos + i] ?? 0) - result[dest + i]) * FADE[i];
      result[dest + HOP + i] = input[pos + HOP + i] ?? 0;
    }
  }
  return result.subarray(0, length);
}

// Cubic interpolation after spectral band limiting.
function resample(input, ratio) {
  if (ratio === 1) return input;
  const result = new Float32Array(Math.round(input.length / ratio));
  for (let i = 0; i < result.length; i++) {
    const at = i * ratio;
    const k = Math.floor(at);
    const t = at - k;
    const a = input[k - 1] ?? input[0];
    const b = input[k];
    const c = input[k + 1] ?? b;
    const d = input[k + 2] ?? c;
    result[i] = b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  }
  return result;
}

function finish(samples, { compression, drive, gain }, trimmed) {
  const amount = compression / 100;
  const color = drive / 100;
  const level = 10 ** (gain / 20);
  const attack = 1 - Math.exp(-1 / (0.005 * SAMPLE_RATE));
  const release = 1 - Math.exp(-1 / (0.1 * SAMPLE_RATE));
  let envelope = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    let value = samples[i];
    if (amount) {
      const delta = Math.abs(value) - envelope;
      envelope += delta * (delta > 0 ? attack : release);
      value *= (1 + amount) * Math.max(1, envelope / 0.16) ** (-0.75 * amount);
    }
    if (color) value += color * (Math.tanh(value * (1 + 5 * color)) * 0.72 - value);
    if (trimmed) value *= Math.min(1, i / 144, (samples.length - i - 1) / 144);
    samples[i] = value * level;
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (!Number.isFinite(peak) || peak < 1 / 32767) throw new Error('This selection is silent. Choose a louder section or increase gain.');
  const scale = peak > 1 ? 10 ** (-1 / 20) / peak : 1;
  if (scale < 1) for (let i = 0; i < samples.length; i++) samples[i] *= scale;
  return { samples, peak: peak * scale, attenuation: -20 * Math.log10(scale) };
}

export function renderVoiceSample({ samples, settings, start, end }) {
  const pitch = 2 ** (settings.pitch / 12);
  const selected = samples.slice(start, end);
  const colored = shapeVoiceTimbre(selected, settings, pitch);
  const pitched = resample(colored, pitch);
  const stretched = stretch(pitched, Math.round(selected.length / settings.pace));
  const modulated = modulateVoiceSample(stretched, settings);
  return finish(modulated, settings, start > 0 || end < samples.length);
}

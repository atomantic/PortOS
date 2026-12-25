import { describe, expect, it } from 'vitest';
import { NEUTRAL_VOICE, SAMPLE_RATE } from '../../../server/lib/voice/sampleControls.js';
import { renderVoiceSample } from './voiceSampleDsp.js';

const probe = hz => Float32Array.from({ length: SAMPLE_RATE }, (_, i) => 0.3 * Math.sin(i * 2 * Math.PI * hz / SAMPLE_RATE));
const render = (samples, changes, start = 0, end = samples.length) =>
  renderVoiceSample({ samples, settings: { ...NEUTRAL_VOICE, ...changes }, start, end });
const rms = data => Math.sqrt(data.reduce((sum, x) => sum + x * x, 0) / data.length);
function frequency(data) {
  let crossings = 0;
  for (let i = 1; i < data.length; i++) if (data[i] > 0 && data[i - 1] <= 0) crossings++;
  return crossings * SAMPLE_RATE / data.length;
}
function goertzelEnergy(data, hz) {
  const omega = 2 * Math.PI * hz / SAMPLE_RATE;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < data.length; i++) {
    const s = data[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

describe('voice sample rendering', () => {
  it('preserves unedited PCM and the source while rendering trimmed, peak-protected variants', () => {
    const source = probe(180);
    const original = source.slice();
    const { samples, attenuation, peak } = render(source, { gain: 18 }, 2311, 31877);
    expect(samples).toHaveLength(29566);
    expect(Math.abs(samples[0])).toEqual(0);
    expect(Math.abs(samples.at(-1))).toEqual(0);
    expect(peak).toBeCloseTo(0.891, 3);
    expect(attenuation).toBeGreaterThan(8);
    expect(render(source, {}).samples.every((x, i) => x === original[i])).toBe(true);
    expect(source.every((x, i) => x === original[i])).toBe(true);
    expect(() => render(new Float32Array(4800), {})).toThrow(/silent/);
  });
  it.each([[-12, 1], [0, 0.6], [4, 1.28], [12, 1]])('separates %i semitones from pace %f', (pitch, pace) => {
    const { samples } = render(probe(187), { pace, pitch });
    expect(samples.length).toBe(Math.round(SAMPLE_RATE / pace));
    expect(Math.abs(frequency(samples) - 187 * 2 ** (pitch / 12))).toBeLessThan(2);
  });
  it('moves a vowel resonance while retaining the harmonic spacing', () => {
    const partials = Array.from({ length: 28 }, (_, i) => probe((i + 1) * 125));
    const vowel = Float32Array.from(partials[0], (_, i) =>
      partials.reduce((sum, part, n) => sum + part[i] * (0.02 + Math.exp(-(((n - 11) / 2.5) ** 2))), 0) / 3);
    const dominant = samples => {
      const amplitudes = partials.map(part => samples.reduce((sum, x, i) => sum + x * part[i], 0));
      return amplitudes.indexOf(Math.max(...amplitudes));
    };
    expect(dominant(vowel)).toBe(11);
    expect(dominant(render(vowel, { formant: -4 }).samples)).toBeLessThan(11);
    expect(dominant(render(vowel, { formant: 4 }).samples)).toBeGreaterThan(11);
  });
  it.each([['warmth', 140], ['presence', 3100], ['air', 11000]])('boosts the %s band', (key, hz) => {
    const input = probe(hz);
    expect(rms(render(input, { [key]: 6 }).samples)).toBeGreaterThan(rms(input) * 1.6);
  });
  it('reduces rumble and sibilance and applies dynamics and saturation', () => {
    expect(rms(render(probe(40), { lowCut: 150 }).samples)).toBeLessThan(0.04);
    expect(rms(render(probe(6900), { deEss: 90 }).samples)).toBeLessThan(0.08);
    const quiet = probe(180).map(x => x / 4);
    for (const key of ['compression', 'drive']) {
      expect(rms(render(quiet, { [key]: 80 }).samples)).toBeGreaterThan(rms(quiet) * 1.5);
    }
  });
  it('adds sub-octave energy at half the fundamental while keeping exact frame length', () => {
    const source = probe(200);
    const { samples } = render(source, { subOctave: 75 });
    expect(samples).toHaveLength(source.length);
    expect(goertzelEnergy(samples, 100)).toBeGreaterThan(goertzelEnergy(source, 100) * 50);
  });
  it('modulates vibrato, tremolo, chorus, ring-mod, bitcrush, radio filter and ambience cleanly', () => {
    const source = probe(220);

    // Vibrato frequency-modulates the carrier, creating FM sidebands at f0 ± vibratoRate without altering duration
    const vib = render(source, { vibrato: 80, vibratoRate: 5 }).samples;
    expect(vib).toHaveLength(source.length);
    expect(goertzelEnergy(vib, 225)).toBeGreaterThan(goertzelEnergy(source, 225) * 50);
    expect(goertzelEnergy(vib, 215)).toBeGreaterThan(goertzelEnergy(source, 215) * 50);

    // Tremolo modulates amplitude envelope periodically
    const trem = render(source, { tremolo: 90, vibratoRate: 4 }).samples;
    expect(trem).toHaveLength(source.length);
    const peakWindow = rms(trem.subarray(0, 2000));
    const troughWindow = rms(trem.subarray(5000, 7000));
    expect(peakWindow).toBeGreaterThan(troughWindow * 3);

    // Chorus thickens and alters phase/harmonics while preserving energy and length
    const chorused = render(source, { chorus: 70 }).samples;
    expect(chorused).toHaveLength(source.length);
    expect(chorused.some((v, i) => Math.abs(v - source[i]) > 0.02)).toBe(true);

    // Ring modulation introduces sum and difference sidebands (220 ± 110 Hz = 110 & 330 Hz)
    const ringed = render(source, { ringMod: 85, ringHz: 110 }).samples;
    expect(ringed).toHaveLength(source.length);
    expect(goertzelEnergy(ringed, 330)).toBeGreaterThan(goertzelEnergy(source, 330) * 100);

    // Bitcrush quantizes amplitude into stepped levels
    const crushed = render(source, { bitcrush: 90 }).samples;
    expect(crushed).toHaveLength(source.length);
    const uniqueValues = new Set(Array.from(crushed.subarray(0, 4800), v => v.toFixed(4)));
    expect(uniqueValues.size).toBeLessThan(80);

    // Radio / comms bandpass attenuates sub-bass and high-air while boosting midrange speech
    expect(rms(render(probe(75), { bandLimit: 90 }).samples)).toBeLessThan(0.05);
    expect(rms(render(probe(9500), { bandLimit: 90 }).samples)).toBeLessThan(0.04);
    expect(rms(render(probe(1350), { bandLimit: 90 }).samples)).toBeGreaterThan(rms(probe(1350)) * 1.3);

    // Ambience carries reflected room tail into a trailing quiet span while keeping exact length
    const burst = Float32Array.from({ length: SAMPLE_RATE }, (_, i) =>
      (i < SAMPLE_RATE / 4 ? 0.35 * Math.sin(i * 2 * Math.PI * 240 / SAMPLE_RATE) : 0));
    const ambient = render(burst, { ambience: 80 }).samples;
    expect(ambient).toHaveLength(burst.length);
    expect(rms(ambient.subarray(SAMPLE_RATE / 3, SAMPLE_RATE / 2))).toBeGreaterThan(0.005);
  });
});

// @vitest-environment node
import { expect, it } from 'vitest';
import { measureMix } from '../components/music/studio/mixMeasurements.js';
import { processVoiceover } from './voiceoverAudio.js';

const tone = (amplitude, hz = 440) => Float32Array.from({ length: 48000 }, (_, i) => amplitude * Math.sin(i * Math.PI * hz / 24000));
const readChannel = (wav, channel = 0) => {
  const samples = new DataView(wav);
  const stride = samples.getUint16(22, true) * 2;
  return Float32Array.from({ length: (wav.byteLength - 44) / stride }, (_, i) => samples.getInt16(44 + stride * i + channel * 2, true) / 32768);
};
const rms = samples => Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);

it('raises a quiet take to the speech target in the actual WAV, preserving timing, stereo balance and the original', () => {
  const left = tone(0.01);
  const right = tone(0.005);
  const { wav } = processVoiceover({ channels: [left, right], normalize: true });
  const a = readChannel(wav);
  const b = readChannel(wav, 1);
  expect(a.length).toBe(left.length);
  expect(new DataView(wav).getUint32(24, true)).toBe(48000);
  expect(measureMix(a, b).lufs).toBeCloseTo(-16, 0);
  expect(rms(a) / rms(b)).toBeCloseTo(2, 2);
  expect(left.every((sample, i) => sample === right[i] * 2)).toBe(true);
  expect(rms(left)).toBeCloseTo(0.00707, 5);
});

it('leaves room for peaks, bounds the boost and refuses to normalize silence', () => {
  const quiet = tone(0.004);
  quiet[24000] = 0.95;
  const { wav } = processVoiceover({ channels: [quiet], normalize: true });
  const samples = readChannel(wav);
  expect(samples.length).toBe(quiet.length);
  expect(measureMix(samples, samples).peak).toBeCloseTo(-2, 1);
  expect(processVoiceover({ channels: [tone(0.002)], normalize: true }).gainDb).toBe(36);
  expect(() => processVoiceover({ channels: [tone(0)], normalize: true })).toThrow(/signal/);
});

it('cuts rumble and sibilance, and evens out a soft phrase independently of normalization', () => {
  // A pure sub-bass tone needs enough energy to stay above the silence gate after filtering.
  const clean = hz => rms(readChannel(processVoiceover({ channels: [tone(0.2, hz)], clean: true }).wav));
  expect(clean(25)).toBeLessThan(clean(440) / 4);
  expect(clean(6800)).toBeLessThan(clean(440) * 0.8);
  const speech = tone(0.02);
  speech.set(tone(0.002).subarray(0, 24000), 24000);
  const result = readChannel(processVoiceover({ channels: [speech], level: true }).wav);
  expect(rms(result.subarray(42000))).toBeGreaterThan(1.6 * rms(speech.subarray(42000)));
  expect(rms(result.subarray(10000, 20000))).toBeLessThan(1.2 * rms(speech.subarray(10000, 20000)));
});

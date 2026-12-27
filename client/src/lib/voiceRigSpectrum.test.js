import { expect, it } from 'vitest';
import { createVoiceRigSpectrum } from './voiceRigSpectrum.js';
import { NEUTRAL_RIG_POSE, weightsForViseme } from './voiceRigMotion.js';

function clip(rate, samples, at = 0) {
  return {
    at,
    buffer: {
      numberOfChannels: 1, length: samples.length, duration: samples.length / rate,
      copyFromChannel: (dest, _channel, first) => dest.set(samples.subarray(first, first + dest.length)),
    },
  };
}

it.each([16000, 24000, 44100, 48000])('keeps rounding, spread and contact separate at %i Hz', rate => {
  const sample = createVoiceRigSpectrum(rate);
  const tone = hz => sample([clip(rate, Float32Array.from({ length: rate / 10 }, (_, i) =>
    .2 * Math.sin(2 * Math.PI * hz * i / rate)))], .015, weightsForViseme(0));
  const rounded = tone(460);
  const spread = tone(2400);
  const closed = tone(200);
  expect(rounded.lip_pucker_l).toBeGreaterThan(.4);
  expect(rounded.lip_corner_puller_l).toBeLessThan(.05);
  expect(spread.lip_corner_puller_l).toBeGreaterThan(.15);
  expect(spread.lip_pucker_l).toBeLessThan(.05);
  expect(closed.lip_pressor_l).toBeGreaterThan(.15);
  expect(closed.jaw_drop).toBe(0);
  expect(tone(6000).jaw_drop).toBeLessThan(.12);
});

it('matches a full buffer across uneven packet boundaries and leaves actual gaps silent', () => {
  const rate = 24000;
  const sample = createVoiceRigSpectrum(rate);
  const wave = Float32Array.from({ length: 2400 }, (_, i) =>
    .12 * Math.sin(2 * Math.PI * i * (i < 900 ? 400 : 2200) / rate));
  const packets = [0, 730, 961, 1256, 1583].map((start, i, starts) =>
    clip(rate, wave.subarray(start, starts[i + 1]), start / rate));
  const whole = sample([clip(rate, wave)], .02);
  expect(sample(packets, .02)).toEqual(whole);
  expect(sample([packets[0], { ...packets[1], at: .2 }], .08, weightsForViseme(0))).toBe(NEUTRAL_RIG_POSE);
});

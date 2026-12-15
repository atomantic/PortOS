// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createFrameMeter } from './frameMeter';
import { audioBufferPeaks } from './useAudioDeck';

const report = (time, over = {}) => ({ bins: new Uint8Array(1024).fill(200), lo: -0.5, hi: 0.25, time, sampleRate: 44100, ...over });

describe('createFrameMeter', () => {
  it('draws the output swing into a looping lane and keeps a clock between reports', () => {
    let clock = 0;
    const meter = createFrameMeter({ buckets: 100, now: () => clock });
    meter.reset(10);
    expect(meter.position()).toBe(0);
    expect(meter.accept(report(5))).toBe(true);
    expect(meter.accept(report(6))).toBe(true);
    // One second of a ten second lane is ten buckets, all written, with a blank gap ahead.
    expect([...meter.peaks.slice(0, 22)].filter((value, index) => index % 2 === 0 && value === -0.5)).toHaveLength(11);
    expect(meter.peaks[21]).toBe(0.25);
    expect(meter.peaks[22]).toBe(0);
    clock = 100;
    expect(meter.position()).toBeCloseTo(1.1);
    clock = 5000;
    expect(meter.position()).toBeCloseTo(1.25);

    meter.accept(report(26.5));
    expect(meter.loops()).toBe(2);
    expect(meter.position()).toBeCloseTo(1.5);
  });

  it('serves the spectrum and output level in an analyser shape the deck can read', () => {
    const meter = createFrameMeter();
    meter.accept(report(1, { hi: 7 }));
    const bins = new Uint8Array(meter.analyser.frequencyBinCount);
    meter.analyser.getByteFrequencyData(bins);
    expect(bins[0]).toBe(200);
    expect(meter.analyser.context.sampleRate).toBe(44100);
    const wave = new Float32Array(8);
    meter.analyser.getFloatTimeDomainData(wave);
    expect([...wave.slice(0, 3)]).toEqual([-0.5, 1, 0]);
  });

  it('refuses malformed reports and starts over on reset', () => {
    const meter = createFrameMeter();
    expect(meter.accept(null)).toBe(false);
    expect(meter.accept({ bins: [1, 2], lo: 0, hi: 0, time: 1 })).toBe(false);
    expect(meter.accept(report(Number.NaN))).toBe(false);
    expect(meter.accept(report(1, { sampleRate: 5 }))).toBe(true);
    expect(meter.analyser.context.sampleRate).toBe(48000);
    meter.reset(20);
    expect(meter.position()).toBe(0);
    expect(meter.peaks.every((value) => value === 0)).toBe(true);
  });
});

describe('audioBufferPeaks', () => {
  it('folds every channel of a rendered file into one lane of min/max pairs', () => {
    const left = Float32Array.from([0.5, -0.25, 0, 0]);
    const right = Float32Array.from([0, -0.75, 0.1, 0]);
    const buffer = { length: 4, numberOfChannels: 2, getChannelData: (channel) => (channel ? right : left) };
    expect([...audioBufferPeaks(buffer, 2)]).toEqual([-0.75, 0.5, 0, Math.fround(0.1)]);
  });
});

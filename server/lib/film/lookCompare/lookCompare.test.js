import { describe, expect, it } from 'vitest';
import { averageColorStats, measureRgbStats } from '../../shotColorMatch.js';
import {
  compareToTarget, hueOfCast, hueShiftOf, lookObservations, measureLookFrame, summarizeSamples,
} from './lookCompare.js';

const frame = (r, g, b, n = 16) => Uint8Array.from({ length: n * 3 }, (_, i) => [r, g, b][i % 3]);
const sample = (atSec, rgb, segment = 0) => ({ atSec, segment, stats: measureLookFrame(frame(...rgb), 16, 1, 3), palette: null });
const gray = (v) => [v, v, v];

describe('measureLookFrame', () => {
  it('reports no hue for a neutral frame and a hue for a cast', () => {
    expect(measureLookFrame(frame(128, 128, 128), 16, 1).hueDeg).toBeNull();
    expect(measureLookFrame(frame(160, 100, 100), 16, 1).hueDeg).not.toBeNull();
  });

  it('counts endpoint clipping', () => {
    const data = Uint8Array.from([255, 255, 255, 0, 0, 0, 100, 100, 100, 100, 100, 100]);
    const stats = measureLookFrame(data, 4, 1);
    expect(stats.clipHighShare).toBe(0.25);
    expect(stats.clipLowShare).toBe(0.25);
  });
});

describe('hue helpers', () => {
  it('turns the short way round and ignores neutral', () => {
    expect(hueShiftOf(350, 10)).toBe(20);
    expect(hueShiftOf(null, 10)).toBeNull();
    expect(hueOfCast(0, 0)).toBeNull();
  });
});

describe('the issue example', () => {
  const average = (levels) => averageColorStats(levels.map((x) => measureRgbStats(Uint8Array.of(x, x, x), 1, 1)));
  it('has equal averages but a different exposure spread', () => {
    const a = average([128, 128, 128]);
    const b = average([48, 128, 208]);
    for (const key of Object.keys(a)) expect(Math.abs(a[key] - b[key])).toBeLessThan(1e-9);
    const flat = summarizeSamples([128, 128, 128].map((v, i) => sample(i, gray(v))));
    const ramp = summarizeSamples([48, 128, 208].map((v, i) => sample(i, gray(v))));
    expect(flat.spread.lumaMean).toBe(0);
    expect(ramp.spread.lumaMean).toBeGreaterThan(0.5);
    expect(flat.mean.lumaMean).toBeCloseTo(ramp.mean.lumaMean, 3);
  });
});

describe('compareToTarget', () => {
  it('marks a window that crosses a cut instead of blending it silently', () => {
    const summary = summarizeSamples([sample(0, gray(40)), sample(1, gray(50), 1), sample(2, gray(200), 1)]);
    expect(summary.acrossCut).toBe(true);
    expect(summary.segments.map((s) => s.count)).toEqual([1, 2]);
  });

  it('gives opposing color shifts opposite-signed hue turns and a jump target', () => {
    const target = summarizeSamples([sample(0, [128, 128, 128])]);
    const warm = compareToTarget([sample(0, [170, 128, 100]), sample(1, [200, 128, 90])], target);
    const cool = compareToTarget([sample(0, [100, 128, 170])], target);
    expect(warm.mean.chromaV).toBeGreaterThan(0);
    expect(cool.mean.chromaV).toBeLessThan(0);
    expect(warm.mean.hueShiftDeg).toBeNull(); // the neutral target has no hue to turn from
    expect(warm.largest.atSec).toBe(1);
  });

  it('flags a clipped highlight in a single frame and lifted shadows', () => {
    const target = summarizeSamples([sample(0, gray(60))]);
    const samples = [sample(0, gray(60)), sample(1, [255, 255, 255]), sample(2, gray(60))];
    const cmp = compareToTarget(samples, target);
    const codes = lookObservations(cmp, summarizeSamples(samples), samples).map((o) => o.code);
    expect(codes).toContain('clipped-highlights');
    const lifted = [sample(0, gray(90)), sample(1, gray(95))];
    const liftedCmp = compareToTarget(lifted, summarizeSamples([sample(0, gray(20))]));
    expect(lookObservations(liftedCmp, summarizeSamples(lifted), lifted).map((o) => o.code)).toContain('lifted-shadows');
  });
});

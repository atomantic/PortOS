import { describe, expect, it } from 'vitest';
import { assessDepthMap, depthMapStageReadiness, depthModelInputSize, normalizeDepthMapSource } from './depthMap.js';

const goodStats = { width: 1024, height: 768, channelMeans: [120, 121, 119], stdev: 50, min: 10, max: 240, clippedFraction: 0.02 };

describe('depthModelInputSize', () => {
  it('scales a large image so its short side reaches 518, on 14 px patches', () => {
    expect(depthModelInputSize(1024, 768)).toEqual({ width: 686, height: 518 });
    expect(depthModelInputSize(768, 1024)).toEqual({ width: 518, height: 686 });
    expect(depthModelInputSize(512, 512)).toEqual({ width: 518, height: 518 });
  });

  it('keeps the scale closer to 1, so a small image grows only until its long side reaches 518', () => {
    expect(depthModelInputSize(400, 300)).toEqual({ width: 518, height: 392 });
  });

  it('refuses an empty image', () => {
    expect(() => depthModelInputSize(0, 10)).toThrow(RangeError);
  });
});

describe('assessDepthMap', () => {
  it('accepts a grayscale map with the image aspect ratio, even at another size', () => {
    expect(assessDepthMap({ imageWidth: 2048, imageHeight: 1536, stats: goodStats })).toEqual({ ok: true, reasons: [] });
  });

  it('rejects a map whose aspect ratio does not match the image', () => {
    const result = assessDepthMap({ imageWidth: 1024, imageHeight: 1024, stats: goodStats });
    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toMatch(/1024x768 but the image is 1024x1024/);
  });

  it('rejects a colored map, a flat map and a clipped map, naming each', () => {
    const result = assessDepthMap({
      imageWidth: 1024, imageHeight: 768,
      stats: { ...goodStats, channelMeans: [200, 90, 60], stdev: 3, min: 100, max: 110, clippedFraction: 0.9 },
    });
    expect(result.ok).toBe(false);
    expect(result.reasons).toHaveLength(3);
    expect(result.reasons.join(' ')).toMatch(/in color.*nearly flat.*clipped/);
  });

  it('rejects an unreadable map', () => {
    expect(assessDepthMap({ imageWidth: 10, imageHeight: 10, stats: null }).ok).toBe(false);
  });
});

describe('depth source and readiness', () => {
  it('falls back to the image model source for an unknown value', () => {
    expect(normalizeDepthMapSource('local')).toBe('local');
    expect(normalizeDepthMapSource('cloud')).toBe('image-model');
    expect(normalizeDepthMapSource(undefined)).toBe('image-model');
  });

  it('is ready only with importable packages and a cached model', () => {
    expect(depthMapStageReadiness({ pythonAvailable: true, venvReady: true, runtimeReady: true, modelCached: false }).ready).toBe(false);
    const { ready, stages } = depthMapStageReadiness({ pythonAvailable: true, venvReady: true, runtimeReady: true, modelCached: true });
    expect(ready).toBe(true);
    expect(stages.map((stage) => stage.ready)).toEqual([true, true, true, true]);
  });
});

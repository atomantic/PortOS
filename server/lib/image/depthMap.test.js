import { describe, expect, it } from 'vitest';
import {
  assessDepthMap, depthMapStageReadiness, depthModelInputSize, detailCorrelation, normalizeDepthMapSource,
} from './depthMap.js';

const goodStats = { width: 1024, height: 768, colorFraction: 0.01, stdev: 50, min: 10, max: 240, clippedFraction: 0.02 };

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
      stats: { ...goodStats, colorFraction: 0.4, stdev: 3, min: 100, max: 110, clippedFraction: 0.9 },
    });
    expect(result.ok).toBe(false);
    expect(result.reasons).toHaveLength(3);
    expect(result.reasons.join(' ')).toMatch(/in color.*nearly flat.*clipped/);
  });

  it('rejects an unreadable map', () => {
    expect(assessDepthMap({ imageWidth: 10, imageHeight: 10, stats: null }).ok).toBe(false);
  });
});

describe('assessDepthMap content comparison', () => {
  // A portrait frame at the comparison size: a head above a torso, over a
  // light background. `part` says which surface a pixel is on.
  const width = 96;
  const height = 128;
  const inside = (x, y, cx, cy, rx, ry) => 1 - ((x - cx) / rx) ** 2 - ((y - cy) / ry) ** 2;
  const part = (x, y) => (inside(x, y, 48, 35, 18, 21) > 0 ? 1 : inside(x, y, 48, 90, 31, 37) > 0 ? 2 : 0);
  const grain = (x, y) => (((x * 73856093) ^ (y * 19349663)) >>> 3) % 61 - 30;
  const plane = (value) => Uint8Array.from({ length: width * height }, (_, i) => {
    const x = i % width;
    return Math.max(0, Math.min(255, Math.round(value(x, (i - x) / width))));
  });
  const flatTone = (x, y) => [190, 120, 70][part(x, y)];
  const textured = plane((x, y) => flatTone(x, y) + grain(x, y));
  const flatShaded = plane(flatTone);
  // Flat shading with a few drawn features.
  const lineArt = plane((x, y) => (part(x, y) === 1 && y % 9 === 0 ? 40 : part(x, y) === 2 && x % 11 === 0 ? 190 : flatTone(x, y)));
  const featureless = plane(() => 128);
  const depthMaps = {
    smooth: plane((x, y) => (part(x, y) === 1 ? 190 + 50 * Math.sqrt(inside(x, y, 48, 35, 18, 21))
      : part(x, y) === 2 ? 160 + 60 * Math.sqrt(inside(x, y, 48, 90, 31, 37)) : 20 + y / 5)),
    // Planes and silhouettes that share the outlines, nearer lighter and darker.
    planes: plane((x, y) => [20, 230, 180][part(x, y)]),
    silhouette: plane((x, y) => (part(x, y) ? 220 : 15)),
    inverseSilhouette: plane((x, y) => (part(x, y) ? 15 : 220)),
    gradient: plane((_, y) => 40 + y * 1.5),
  };
  const assess = (image, map) => assessDepthMap({
    imageWidth: width, imageHeight: height, stats: { ...goodStats, width, height }, luma: { width, height, image, map },
  });
  const copyReason = /copies the image's surface detail/;

  it.each([
    ['exact', (v) => v],
    ['inverted', (v) => 255 - v],
    ['contrast-changed', (v) => v * 1.4 - 40],
    ['washed-out', (v) => v * 0.4 + 120],
  ])('rejects an %s grayscale copy', (_, change) => {
    for (const source of [textured, lineArt]) {
      const result = assess(source, Uint8Array.from(source, (v) => Math.max(0, Math.min(255, Math.round(change(v))))));
      expect(result.ok).toBe(false);
      expect(result.reasons).toEqual([expect.stringMatching(copyReason)]);
    }
  });

  it.each(Object.keys(depthMaps))('accepts a %s depth map of textured, flat-shaded and line-art images', (name) => {
    for (const source of [textured, flatShaded, lineArt]) {
      expect(assess(source, depthMaps[name])).toEqual({ ok: true, reasons: [] });
    }
  });

  it('decides nothing where the correlation is undefined', () => {
    for (const [image, map] of [[featureless, featureless], [featureless, textured], [textured, featureless]]) {
      expect(detailCorrelation({ width, height, image, map })).toBeNull();
    }
    expect(assess(featureless, depthMaps.smooth)).toEqual({ ok: true, reasons: [] });
    expect(detailCorrelation({ width: 1, height: 1, image: [0], map: [0] })).toBeNull();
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

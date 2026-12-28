import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { findFfmpeg } from '../ffmpeg/discovery.js';
import { sceneFinishFilters } from './musicVideoSceneFinish.js';
import {
  glitchFrameParams, mergeGlitchFrames, musicVideoTransitionFilter, sceneShotGlitchFrames, sceneTransitionSections, transitionFrameAt, transitionGlitchFrames,
} from './musicVideoTransitions.js';

const ffmpeg = await findFfmpeg();
const styles = ['sync-fold', 'field-stack', 'raster-contour', 'chroma-unlock', 'beam-slit'];
const fps = 24;

describe('analog signal failures', () => {
  it.each(styles)('places %s at the cut and stacks a stretched in-shot event over it', (style) => {
    const shots = [
      { sceneId: 'a', startSec: 0, endSec: 1, transitionOut: style },
      { sceneId: 'b', startSec: 1, endSec: 2, glitches: [
        { style, atSec: 0, lengthSec: 0.5, strength: 0.5, count: 2, everySec: 0.75 },
        { style, atSec: 0.5, strength: 0 },
      ] },
    ];
    const cuts = transitionGlitchFrames(sceneTransitionSections(shots, fps));
    const events = sceneShotGlitchFrames(shots, fps);
    expect(events.map(g => g.frame)).toEqual([24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 42, 43, 44, 45, 46, 47]);
    expect(transitionFrameAt(mergeGlitchFrames(cuts, events), 24).params.layers).toEqual([
      transitionFrameAt(cuts, 24).params, glitchFrameParams({ style, index: 0, strength: 0.5 }),
    ]);
  });

  it('keeps the held row attached to the gap as the roll changes strength in either direction', () => {
    for (const index of [1, 2, 4]) {
      for (const strength of [0.1, 0.5, 0.9, 1]) {
        const { roll, stretch, blocks: [gap] } = glitchFrameParams({ style: 'field-stack', index, strength });
        const seam = roll < 0 ? 1 + roll : roll;
        expect(gap.y).toBeLessThan(seam);
        expect(gap.y + gap.h).toBeGreaterThan(seam);
        expect(stretch.y).toBeCloseTo(gap.y + gap.h);
      }
    }
  });

  it.skipIf(!ffmpeg)('preserves layer order when a later stack reuses a style seen earlier by itself', () => {
    const early = { frame: 0, style: 'field-stack', index: 3 };
    const stack = [{ frame: 2, style: 'beam-slit', index: 3 }, { ...early, frame: 2 }];
    const lastFrame = (events) => execFileSync(ffmpeg, [
      '-nostdin', '-v', 'error', '-filter_threads', '1', '-threads', '1', '-f', 'lavfi', '-i', 'testsrc2=s=120x120:r=24:d=0.125',
      '-vf', musicVideoTransitionFilter(events, { width: 120, height: 120 }), '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-',
    ], { timeout: 10000, killSignal: 'SIGKILL' }).subarray(120 * 120 * 3);
    const expected = lastFrame(stack);
    expect(expected.length).toBe(120 * 120 * 1.5);
    expect(lastFrame([early, ...stack]).equals(expected)).toBe(true);
    expect(lastFrame([...stack].reverse()).equals(expected)).toBe(false);
  });

  it.skipIf(!ffmpeg)('keeps the picture clock and localizes each effect to its rows and frames in the joined footage', () => {
    // A two-tone vertical step, sloping down the frame and brightening over time.
    const width = 120, height = 120;
    const glitches = styles.map((style, i) => ({ style, atSec: (2 + 9 * i) / fps }));
    const filters = sceneFinishFilters([{ sceneId: 'a', startSec: 0, endSec: 2, glitches }], { width, height, fps, endSec: 2 });
    const raw = execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-filter_threads', '1', '-threads', '1',
      '-f', 'lavfi', '-i', `color=s=${width}x${height}:r=${fps}:d=2,geq=lum='36+Y/2+96*gte(X,60)+N/4':cb=128:cr=128:interpolation=nearest`,
      '-vf', filters.join(','), '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-',
    ], { maxBuffer: 2 * 1024 * 1024, timeout: 10000, killSignal: 'SIGKILL' });
    const stride = width * height * 3 / 2;
    const luma = (f, x, y) => raw[f * stride + y * width + x];
    const cb = (f, x, y) => raw[f * stride + width * height + (y >> 1) * width / 2 + (x >> 1)];
    expect(raw.length).toBe(48 * stride);
    for (const f of [0, 9, 18, 28, 36, 47]) expect(luma(f, 40, 20)).toBe(46 + Math.floor(f / 4));
    // The center folds in opposite directions, then exposes the black edge.
    expect(luma(4, 70, 53)).toBeLessThan(90);
    expect(luma(4, 48, 69)).toBeGreaterThan(150);
    expect(luma(5, 84, 93)).toBe(16);
    // The bottom wraps above the gap, with a repeated scanline just below it.
    expect(luma(13, 28, 9)).toBeGreaterThan(luma(13, 28, 91));
    expect(luma(13, 28, 50)).toBe(16);
    expect(luma(13, 28, 55)).toBe(luma(13, 28, 65));
    // The peak raster's dark gap steps by one row at the luma boundary.
    expect(luma(24, 28, 33)).toBeGreaterThan(luma(24, 28, 34));
    expect(luma(24, 84, 33)).toBeLessThan(luma(24, 84, 34));
    // Chromatic bands give way to a cyan negative above a field of RF snow.
    expect(Math.abs(cb(31, 12, 55) - cb(31, 28, 55))).toBeGreaterThan(40);
    expect(luma(32, 28, 55)).toBeGreaterThan(luma(32, 84, 55));
    expect(cb(32, 28, 55)).toBeGreaterThan(140);
    const snow = Array.from({ length: width }, (_, x) => luma(32, x, 101));
    expect(new Set(snow).size).toBeGreaterThan(45);
    // Only the narrow off-axis cobalt slit remains.
    expect([luma(41, 12, 31), luma(41, 36, 31)]).toEqual([16, 16]);
    expect(luma(41, 28, 31)).toBeGreaterThan(40);
    expect(cb(41, 28, 31)).toBeGreaterThan(140);
  });
});

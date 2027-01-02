import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { findFfmpeg } from '../ffmpeg/discovery.js';
import { musicVideoGlitchRuntime } from './musicVideoGlitchCanvas.js';
import { sceneFinishFilters } from './musicVideoSceneFinish.js';
import { groupedEffectFrames, sceneShotGlitchFrames } from './musicVideoTransitions.js';
import { SIGNAL_PRESETS } from './signalTuning.js';

const ffmpeg = await findFfmpeg();
const width = 120, height = 120, fps = 24;
const bytes = width * height * 4;
const preset = id => SIGNAL_PRESETS.find(p => p.id === id).tuning;
const effect = (tuning, timing = {}) => ({ style: 'signal-tune', atSec: 0, tuning, ...timing });
const scenes = glitches => [{ sceneId: 'a', startSec: 0, endSec: 1, glitches }];
const finish = (shots, startSec, endSec) => sceneFinishFilters(shots, { width, height, fps, startSec, endSec }).join(',') || 'null';

// Luma rises twice as fast across the test card as down it. At the center of
// each band's movement that distinguishes displacement by rows from columns.
function render(shots, first, count, card = '26+X+Y/2') {
  const filter = finish(shots, first / fps, (first + count) / fps);
  return execFileSync(ffmpeg, [
    '-nostdin', '-v', 'error', '-filter_threads', '1', '-threads', '1',
    '-f', 'lavfi', '-i', `color=s=${width}x${height}:r=${fps},geq=lum='${card}':cb=128:cr=128:interpolation=nearest`,
    '-vf', `${filter},scale=in_color_matrix=bt709:out_color_matrix=bt709`,
    '-frames:v', String(count), '-threads', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-',
  ], { maxBuffer: bytes * count + 1024, timeout: 10000, killSignal: 'SIGKILL' });
}

function rgb(raw, f, x, y) {
  const at = f * bytes + 4 * (y * width + x);
  return [...raw.subarray(at, at + 3)];
}

describe('Signal tuning', () => {
  it('tracks the full shot once across a fractional cut and restarts timed accents on the editor frame grid', () => {
    const shots = [
      { sceneId: 'a', startSec: 0, endSec: 1.2, glitches: [
        effect({ travel: 80 }, { atSec: 0.7, lengthSec: 0.125, count: 3, everySec: 0.25, wholeShot: true }),
        effect({ mix: 90 }, { atSec: 0.083, lengthSec: 0.042, count: 2, everySec: 0.25 }),
        effect({}, { wholeShot: true, strength: 0 }),
      ] },
      { sceneId: 'b', startSec: 1.2, endSec: 2 },
    ];
    const frames = groupedEffectFrames(sceneShotGlitchFrames(shots, fps));
    expect(frames).toHaveLength(29);
    const tail = scenes([effect({}, { atSec: 0.999, lengthSec: 0.042 })]);
    expect(sceneShotGlitchFrames(tail, fps).map(g => g.frame)).toEqual([23]);
    const last = frames.at(-1).params.treatment;
    expect(last.age).toBe(28);
    expect(last.age * last.step).toBeCloseTo(0.8, 12);
    const accents = frames.filter(f => f.params.layers);
    expect(accents.map(f => f.frame)).toEqual([2, 8]);
    for (const { frame, params } of accents) {
      expect(params.layers.map(p => p.treatment.age)).toEqual([frame, 0]);
    }
  });

  it.skipIf(!ffmpeg)('keeps tape damage local, repeatable on seek and aligned with the document preview', () => {
    const sandbox = {};
    runInNewContext(musicVideoGlitchRuntime(), sandbox);
    const clean = render(scenes([]), 0, 1);
    for (const name of ['row', 'slices', 'blocks', 'dropouts']) {
      const settings = { ...preset(name), width: 60, position: 50, travel: 0, mix: 0, cadence: 2 };
      const shots = scenes([effect(settings, { lengthSec: 0.5 })]);
      const pixels = render(shots, 0, 5);
      expect(render(shots, 2, 3).equals(pixels.subarray(bytes * 2))).toBe(true);
      expect(pixels.subarray(0, bytes).equals(pixels.subarray(bytes, bytes * 2))).toBe(true);
      const [{ params }] = groupedEffectFrames(sceneShotGlitchFrames(shots, fps));
      const data = new Uint8ClampedArray(clean);
      sandbox.__portosMusicVideoGlitch({ width, height, getContext: () => ({ getImageData: () => ({ data }), putImageData() {} }) }, params, 0);
      let changed = 0, mismatched = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          if (Math.abs(pixels[i] - clean[i]) > 4) changed++;
          if (Math.abs(pixels[i] - data[i]) > 4) mismatched++;
        }
      }
      expect(pixels.subarray(0, 20 * width * 4).equals(clean.subarray(0, 20 * width * 4))).toBe(true);
      expect(changed, name).toBeGreaterThan(100);
      expect(mismatched, name).toBeLessThan(0.01 * width * height);
    }
  });

  it.skipIf(!ffmpeg)('clips shifted windows, stacks effects, and preserves untouched pixels and timing', () => {
    const red = { ...preset('green'), color: '#ff0000' };
    const shots = scenes([
      effect(red, { atSec: 0, lengthSec: 0.125, placement: { x: -50, y: -50 } }),
      effect(red, { atSec: 0.25, lengthSec: 0.125, placement: { x: 25, y: 25, width: 50, height: 50 } }),
      effect(preset('green'), { atSec: 0.25, lengthSec: 0.125, placement: { x: 25, y: 25, width: 25, height: 25 } }),
    ]);
    const output = render(shots, 0, 10);
    const original = render(scenes([]), 0, 10);
    const top = rgb(output, 0, 30, 30);
    expect(top[0]).toBeGreaterThan(top[1] + 20);
    expect(rgb(output, 0, 90, 90)).toEqual(rgb(original, 0, 90, 90));
    expect(rgb(output, 6, 30, 30)).toEqual(rgb(original, 6, 30, 30));
    expect(rgb(output, 6, 68, 68)[0]).toBeGreaterThan(rgb(output, 6, 68, 68)[1]);
    expect(rgb(output, 6, 90, 90)[1]).toBeGreaterThan(rgb(output, 6, 90, 90)[0]);
    for (const f of [3, 4, 5, 9]) expect(output.subarray(f * bytes, (f + 1) * bytes).equals(original.subarray(f * bytes, (f + 1) * bytes))).toBe(true);
    expect(render(shots, 6, 3).equals(output.subarray(6 * bytes, 9 * bytes))).toBe(true);
  });

  it('compiles one moving pass per layer even for a long shot', () => {
    const shots = [{ ...scenes([effect({}, { wholeShot: true }), effect(preset('green'), { wholeShot: true })])[0], endSec: 60 }];
    expect(finish(shots, 0, 60).match(/geq=/g)).toHaveLength(2);
  });

  it.skipIf(!ffmpeg)('restarts a repeated band without stacking copies and lets the final pass finish', () => {
    const pulse = effect(preset('vertical'), { lengthSec: 2, count: 64, everySec: 0.25 });
    const shots = [{ ...scenes([pulse])[0], endSec: 20 }];
    const hits = sceneShotGlitchFrames(shots, fps);
    expect(hits).toHaveLength(63 * 6 + 48);
    expect(hits.at(-1).tick).toBe(47);
    expect(finish(shots, 0, 20).match(/geq=/g)).toHaveLength(2);
    const raw = render(shots, 1, 12);
    expect(raw.subarray(0, 6 * bytes).equals(raw.subarray(6 * bytes))).toBe(true);
    expect(raw.subarray(0, bytes).equals(raw.subarray(5 * bytes, 6 * bytes))).toBe(false);
  });

  it.skipIf(!ffmpeg)('switches the bend axis, leaves the edges alone and keeps the phase when rendering an excerpt', () => {
    const bend = { ...preset('bend'), width: 40, position: 50, travel: 0, phase: 90, speed: 1, amount: 50 };
    const shots = scenes([
      effect({ ...bend, axis: 'vertical' }, { atSec: 0.083, lengthSec: 0.25 }),
      effect(bend, { atSec: 0.333, lengthSec: 0.25 }),
    ]);
    const full = render(shots, 0, 15);
    const red = (f, x, y) => rgb(full, f, x, y)[0];
    const center = red(0, 60, 60);
    expect(red(2, 60, 60) - center).toBeGreaterThan(8);
    expect(red(8, 60, 60) - center).toBeGreaterThan(20);
    expect(red(2, 12, 60)).toBe(red(0, 12, 60));
    expect(red(8, 60, 12)).toBe(red(0, 60, 12));
    expect(red(6, 60, 60)).not.toBe(red(2, 60, 60));
    expect(red(14, 60, 60)).toBe(center);
    expect(render(shots, 5, 6).equals(full.subarray(5 * bytes, 11 * bytes))).toBe(true);
  });

  it.skipIf(!ffmpeg)('moves green over held blue and matches the sandbox preview on a BT.709 export', () => {
    const shots = scenes([
      effect(preset('cobalt'), { wholeShot: true }),
      effect({ ...preset('green'), color: '#16ed83', mix: 100, zone: 'band', position: 20, width: 30, travel: 60 },
        { atSec: 0.125, lengthSec: 0.25 }),
    ]);
    const output = render(shots, 0, 10, '147');
    const sandbox = {};
    runInNewContext(musicVideoGlitchRuntime(), sandbox);
    for (const { frame, params } of groupedEffectFrames(sceneShotGlitchFrames(shots, fps)).slice(0, 10)) {
      const data = new Uint8ClampedArray(bytes).fill(153);
      const canvas = { width, height, getContext: () => ({ getImageData: () => ({ data }), putImageData() {} }) };
      expect(sandbox.__portosMusicVideoGlitch(canvas, params, frame)).toBe(true);
      for (const x of [24, 60, 96]) {
        const preview = rgb(data, 0, x, 60);
        const actual = rgb(output, frame, x, 60);
        expect(Math.max(...preview.map((v, i) => Math.abs(v - actual[i])))).toBeLessThan(7);
      }
    }
    const dominant = (frame, x) => {
      const pixel = rgb(output, frame, x, 60);
      return pixel.indexOf(Math.max(...pixel));
    };
    expect([0, 3, 8, 9].map(f => [dominant(f, 24), dominant(f, 96)])).toEqual([[2, 2], [1, 2], [2, 1], [2, 2]]);
  });

  it.skipIf(!ffmpeg)('moves fine ripples independently of the bend on a uniformly lit picture', () => {
    const tuning = { ...preset('vertical'), amount: 0, width: 50, lines: 0, mix: 0, carrier: 95 };
    const output = render(scenes([effect(tuning)]), 0, 2, '120');
    const row = (f, y) => Array.from({ length: 32 }, (_, i) => rgb(output, f, 44 + i, y)[2]);
    expect(new Set(row(0, 10)).size).toBeGreaterThan(8);
    expect(row(0, 10)).not.toEqual(row(0, 14));
    expect(row(0, 10)).not.toEqual(row(1, 10));
    expect(rgb(output, 0, 2, 10)).toEqual(rgb(output, 1, 2, 14));
  });
});

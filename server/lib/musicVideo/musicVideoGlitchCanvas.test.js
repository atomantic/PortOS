import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { musicVideoGlitchRuntime } from './musicVideoGlitchCanvas.js';
import { glitchFrameParams } from './musicVideoTransitions.js';

it.each([
  ['chroma-unlock', 1], ['sync-fold', 3], ['field-stack', 3], ['beam-slit', 3],
])('keeps white edges neutral while shifting color in the sandboxed %s preview', (style, index) => {
  // Supply one row after the picture geometry. Record the color pass before
  // later overlays, such as a beam mask, could cover an incorrect fringe.
  const width = 640;
  const data = new Uint8ClampedArray(4 * width).fill(255);
  for (let x = 200; x < 440; x++) data.set([100, 100, 100, 255], x * 4);
  data.set([180, 100, 100, 255], 320 * 4);
  let painted;
  const canvas = () => {
    let options;
    const ctx = {
      drawImage() { expect(this.globalCompositeOperation).not.toBe('lighter'); },
      fillRect() {},
      getImageData: () => {
        expect(options.willReadFrequently).toBe(true);
        return { data };
      },
      putImageData(image) { painted = image.data; },
    };
    return { width, height: 1, getContext: (_type, init) => {
      options ??= init ?? {};
      return ctx;
    } };
  };
  const sandbox = { document: { createElement: canvas } };
  runInNewContext(musicVideoGlitchRuntime(), sandbox);
  const params = glitchFrameParams({ style, index });
  sandbox.__portosMusicVideoGlitch(canvas(), params, index);
  const sample = x => [...painted.slice(4 * x, 4 * x + 3)];
  expect(sample(0)).toEqual([255, 255, 255]);
  expect(sample(width - 1)).toEqual([255, 255, 255]);
  const offset = 2 * Math.round(params.chroma * width / 2);
  expect(sample(320 - offset)[0]).toBeGreaterThan(150);
  expect(sample(320 + offset)[2]).toBeLessThan(90);
  expect(sample(320)).toEqual([124, 124, 124]);
});

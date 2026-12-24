/**
 * Clip travel (#25030). The estimator reads synthetic frames everywhere; the
 * real-ffmpeg cases cut clips from a wide `testsrc` by a crop window that pans
 * across it, so the camera's way is known, and skip where ffmpeg is absent.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg, runFfmpegProcess } from '../ffmpeg.js';
import { estimateClipTravel, measureClipTravel } from './clipTravel.js';

const ffmpeg = await findFfmpeg();
const ROOT = mkdtempSync(join(tmpdir(), 'clip-travel-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// A 5 s 320×180 clip whose window's left edge sits at `x` (an ffmpeg expression in t) over a 960 px wide source.
async function clip(name, x, filter = '') {
  const out = join(ROOT, `${name}.mp4`);
  const made = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=960x180:rate=24:duration=5',
      '-vf', `crop=320:180:${x}:0${filter}`, '-pix_fmt', 'yuv420p', out],
  });
  expect(made.ok, made.reason).toBe(true);
  return out;
}

describe.skipIf(!ffmpeg)('measureClipTravel on real clips', () => {
  it('reads a pan left as left, its mirror as right and a locked-off clip as still', async () => {
    const panLeft = await clip('pan-left', "'600-t*80'");
    const left = await measureClipTravel(panLeft);
    expect(left).toMatchObject({ direction: 'left', flipAtSec: null });
    expect(left.confidence).toBeGreaterThanOrEqual(0.9);

    const mirrored = await measureClipTravel(await clip('pan-left-mirrored', "'600-t*80'", ',hflip'));
    expect(mirrored).toMatchObject({ direction: 'right', flipAtSec: null });
    expect(mirrored.confidence).toBeGreaterThanOrEqual(0.9);

    const locked = await measureClipTravel(await clip('locked', '320'));
    expect(locked.direction).toBe('still');
    expect(locked.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it('reports where a clip that reverses part-way turns', async () => {
    const turning = await measureClipTravel(await clip('turn', "'if(lt(t,2.4),t*80,192-(t-2.4)*80)'"));
    expect(turning).toMatchObject({ direction: 'mixed', from: 'right', to: 'left' });
    expect(turning.flipAtSec).toBeGreaterThan(2.1);
    expect(turning.flipAtSec).toBeLessThan(2.7);
  });

});

describe('measureClipTravel', () => {
  it('does not measure a file it cannot decode', async () => {
    expect(await measureClipTravel(join(ROOT, 'missing.mp4'))).toBeNull();
  });
});

// 160×90 frames cut from a 600 px wide textured strip, the window's left edge at `edges[i]`.
function panFrames(edges) {
  const W = 600;
  let seed = 7;
  const strip = Array.from({ length: 90 * W }, () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % 256; });
  return edges.map((edge) => {
    const frame = new Uint8Array(160 * 90);
    for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) frame[y * 160 + x] = strip[y * W + edge + x];
    return frame;
  });
}
const steps = (from, perFrame, count) => Array.from({ length: count }, (_, i) => from + i * perFrame);

describe('estimateClipTravel', () => {
  it('reads a window moving right as right, moving left as left and a fixed one as still', () => {
    expect(estimateClipTravel(panFrames(steps(10, 4, 18)))).toMatchObject({ direction: 'right', confidence: 1, flipAtSec: null });
    expect(estimateClipTravel(panFrames(steps(400, -4, 18)))).toMatchObject({ direction: 'left', confidence: 1, flipAtSec: null });
    expect(estimateClipTravel(panFrames(steps(200, 0, 18)))).toMatchObject({ direction: 'still', flipAtSec: null });
  });

  it('places a turn at the sample where the window reverses', () => {
    // The window peaks at sample 14 (156 px), which is 14 / 6 = 2.33 s in.
    const edges = [...steps(100, 4, 15), ...steps(152, -4, 15)];
    expect(estimateClipTravel(panFrames(edges), { fps: 6 })).toMatchObject({ direction: 'mixed', from: 'right', to: 'left', flipAtSec: 2.33 });
  });

  it('reads nothing from blank frames', () => {
    const blank = Array.from({ length: 12 }, () => new Uint8Array(160 * 90).fill(128));
    expect(estimateClipTravel(blank)).toBeNull();
  });
});

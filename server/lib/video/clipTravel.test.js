/**
 * Clip travel against real ffmpeg (#25030): synthetic clips cut from a wide
 * `testsrc` by a crop window that pans across it, so the camera's way is known.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { findFfmpeg, runFfmpegProcess } from '../ffmpeg.js';
import { estimateClipTravel, measureClipTravel } from './clipTravel.js';

const ROOT = mkdtempSync(join(tmpdir(), 'clip-travel-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

// A 5 s 320×180 clip whose window's left edge sits at `x` (an ffmpeg expression in t) over a 960 px wide source.
async function clip(name, x, filter = '') {
  const out = join(ROOT, `${name}.mp4`);
  const made = await runFfmpegProcess({
    bin: await findFfmpeg(),
    args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=960x180:rate=24:duration=5',
      '-vf', `crop=320:180:${x}:0${filter}`, '-pix_fmt', 'yuv420p', out],
  });
  expect(made.ok).toBe(true);
  return out;
}

describe('measureClipTravel', () => {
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

  it('does not measure a file it cannot decode', async () => {
    expect(await measureClipTravel(join(ROOT, 'missing.mp4'))).toBeNull();
  });
});

describe('estimateClipTravel', () => {
  it('reads nothing from blank frames', () => {
    const blank = Array.from({ length: 12 }, () => new Uint8Array(160 * 90).fill(128));
    expect(estimateClipTravel(blank)).toBeNull();
  });
});

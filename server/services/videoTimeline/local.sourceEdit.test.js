import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import fixture from '../../lib/video/fixtures/timelineSourceEdits.json' with { type: 'json' };

// The export half of the source monitor's parity fixture. client/src/lib/videoTimelineSourceEdit.test.js plans the same
// edits and reads the same frames from the preview, so the two agree within the one frame allowed here.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-source-edit-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

const [BAR, HEIGHT, BITS] = [8, 16, 12];
const WIDTH = BAR * BITS;
const takes = Object.entries(fixture.takes).map(([id, { numFrames }]) => ({
  id, filename: `${id}.mp4`, width: WIDTH, height: HEIGHT, fps: fixture.fps, numFrames,
}));
vi.mock('../videoGen/history.js', () => ({ loadHistory: async () => takes, mutateVideoHistory: async (fn) => fn([]) }));

const { findFfmpeg } = await import('../../lib/ffmpeg.js');
const { buildFfmpegArgs, resolveTimeline } = await import('./local.js');
const ffmpeg = await findFfmpeg();
afterAll(cleanup);

describe.skipIf(!ffmpeg)('source monitor edits as the export renders them', () => {
  // Every frame carries its take and number as black and white bars: `take * 512 + frame`, lowest bit left.
  beforeAll(() => {
    mkdirSync(join(tempRoot, 'videos'), { recursive: true });
    takes.forEach(({ filename, numFrames }, take) => execFileSync(ffmpeg, ['-v', 'error',
      '-f', 'lavfi', '-i', `color=black:s=${WIDTH}x${HEIGHT}:r=${fixture.fps}`,
      '-vf', `geq=lum='if(mod(floor((${take * 512}+N)/pow(2,floor(X/${BAR}))),2),235,16)':cb=128:cr=128`,
      '-frames:v', String(numFrames), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv420p',
      '-y', join(tempRoot, 'videos', filename)]));
  });

  const renderedFrames = async (segments, name) => {
    const timeline = await resolveTimeline({ id: 'p1', schemaVersion: 2, segments, overlays: [], audio: { clipVolume: 1, tracks: [] } });
    const output = join(tempRoot, `${name.replaceAll(' ', '-')}.mp4`);
    execFileSync(ffmpeg, ['-v', 'error', ...buildFfmpegArgs(timeline, output).args], { stdio: ['ignore', 'ignore', 'pipe'] });
    const pixels = execFileSync(ffmpeg, ['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    return Array.from({ length: pixels.length / (WIDTH * HEIGHT) }, (_, frame) => {
      const row = (frame * HEIGHT + HEIGHT / 2) * WIDTH;
      let code = 0;
      for (let bit = 0; bit < BITS; bit++) if (pixels[row + bit * BAR + BAR / 2] > 128) code += 2 ** bit;
      return { clipId: takes[Math.floor(code / 512)]?.id, frame: code % 512 };
    });
  };

  it.each(fixture.cases)('$name', async ({ name, after, frames }) => {
    const expected = frames.flatMap(({ clipId, from, step, count }) => Array.from({ length: count }, (_, i) => ({ clipId, frame: from + i * step })));
    const rendered = await renderedFrames(after, name);
    expect(rendered).toHaveLength(expected.length);
    const off = rendered.flatMap((shown, i) => (
      shown.clipId !== expected[i].clipId || Math.abs(shown.frame - expected[i].frame) > 1 ? [{ output: i, shown, expected: expected[i] }] : []));
    expect(off).toEqual([]);
  });
});

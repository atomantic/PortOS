/**
 * The picture a slip or roll preview shows at an edge is the one the export plays there: a synthetic clip that
 * shows its own frame numbers goes through `resolveTimeline` and a real ffmpeg render.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { edgeSourceSec } from '../../lib/video/videoTimelineCutFrames.js';
import { timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-cut-edit-' });

vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

const FPS = 24;
const [W, H] = [64, 36];
const CLIP = '11111111-1111-4111-8111-111111111111';

vi.mock('../videoGen/history.js', () => ({
  loadHistory: async () => [{ id: CLIP, filename: 'ramp.mp4', width: W, height: H, fps: FPS, numFrames: 96 }],
  mutateVideoHistory: async (fn) => fn([]),
}));

const { resolveTimeline, buildFfmpegArgs } = await import('./local.js');
const { bt709TagFilter, findFfmpeg, vfrSyncArgs } = await import('../../lib/ffmpeg.js');
const ffmpeg = await findFfmpeg();
const decodeSync = ffmpeg ? await vfrSyncArgs(ffmpeg) : [];

afterAll(() => cleanup());

describe.skipIf(!ffmpeg)('cut edit edge pictures against the rendered cut', () => {
  const videos = join(tempRoot, 'videos');
  beforeAll(() => {
    mkdirSync(videos, { recursive: true });
    // Each 8-pixel column is one bit of the frame number, bright or dark, so a small change of level in the encode
    // or in a colour conversion cannot read as another frame.
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=4,format=yuv420p,geq=lum='if(mod(floor(N/pow(2,floor(X/8))),2),200,40)':cb=128:cr=128`,
      '-c:v', 'libx264', '-qp', '0', '-y', join(videos, 'ramp.mp4')]);
  });

  // Each cut as a roll or slip can leave it: moved trims, retimed, reversed and held sides.
  it.each([
    ['rolled +12 frames', [{ inSec: 0.5, outSec: 2 }, { inSec: 1.5, outSec: 3 }]],
    ['slipped and reversed', [{ inSec: 0.25, outSec: 1.75, reverse: true }, { inSec: 2, outSec: 3, holdSec: 0.5 }]],
    ['retimed both ways', [{ inSec: 1, outSec: 2.5, speedFps: 24 }, { inSec: 0.5, outSec: 1.5, speedFps: -12, reverse: true }]],
    ['off the frame grid', [{ inSec: 0.26, outSec: 1.76, speedFps: 6 }, { inSec: 1.01, outSec: 2.99, speedFps: 2, reverse: true }]],
    ['ended a frame early by the plan', [{ inSec: 0.3, outSec: 2.2 }, { inSec: 0.3, outSec: 2.2 }]],
  ])('%s', async (_name, trims) => {
    const timeline = await resolveTimeline({
      id: 'p1', schemaVersion: 2, overlays: [], audio: { clipVolume: 1, tracks: [] }, clips: [],
      segments: trims.map((trim) => ({ type: 'clip', clipId: CLIP, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...trim })),
    });
    const out = join(tempRoot, 'out.mp4');
    const { args } = buildFfmpegArgs(timeline, out, { colorTagFilter: await bt709TagFilter() });
    execFileSync(ffmpeg, ['-v', 'error', '-nostdin', ...args.filter((arg) => arg !== '-progress' && arg !== 'pipe:2')], { timeout: 60_000 });
    const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', out, ...decodeSync, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    const sourceFrameAt = (frame) => Array.from({ length: W / 8 }, (_, bit) => (
      raw[frame * W * H + (H / 2) * W + bit * 8 + 4] > 128 ? 2 ** bit : 0
    )).reduce((sum, value) => sum + value, 0);

    const bounds = timelineFrameBoundaries(timeline.segments.map((segment) => segment.duration), FPS);
    for (const [index, segment] of timeline.segments.entries()) {
      const [start, end] = [bounds[index], bounds[index + 1]];
      const shown = (edge) => Math.floor(edgeSourceSec(segment, edge, FPS, end - start) * FPS);
      expect(sourceFrameAt(start)).toBe(shown('first'));
      // A held tail repeats the last picture to the segment's end.
      expect(sourceFrameAt(end - 1)).toBe(shown('last'));
    }
    expect(raw.length / (W * H)).toBe(bounds.at(-1));
  });
});

import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import fixture from '../../lib/video/fixtures/timelineAttachedEntries.json' with { type: 'json' };

// The export half of the attachment parity fixture. client/src/lib/videoTimelineAttachments.test.js makes the same edit and
// reads the same span from the preview, so the two agree within the one frame allowed here.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-attached-render-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
vi.mock('../settings.js', () => ({ getSettings: async () => ({}) }));
const [FPS, SIZE, RATE] = [fixture.fps, 32, 8000];
const takes = Object.entries(fixture.takes).map(([id, numFrames]) => ({ id, filename: `${id}.mp4`, width: SIZE, height: SIZE, fps: FPS, numFrames }));
vi.mock('../videoGen/history.js', () => ({ loadHistory: async () => takes, mutateVideoHistory: async (fn) => fn([]) }));

const { findFfmpeg } = await import('../../lib/ffmpeg.js');
const { buildFfmpegArgs, createProject, getProject, resolveTimeline, updateProject } = await import('./local.js');
const ffmpeg = await findFfmpeg();
afterAll(cleanup);

// The first and last second in which `on` holds, over samples `rate` times a second.
const span = (length, rate, on) => {
  const hits = Array.from({ length }, (_, index) => index).filter(on);
  return [hits[0] / rate, (hits.at(-1) + 1) / rate];
};

describe.skipIf(!ffmpeg)('attached entries as the export renders them', () => {
  it('sound and show at the new place of their clip', async () => {
    const make = (dir, name, ...args) => {
      mkdirSync(join(tempRoot, dir), { recursive: true });
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', ...args, '-y', join(tempRoot, dir, name)]);
    };
    for (const { filename } of takes) make('videos', filename, '-i', `color=black:s=${SIZE}x${SIZE}:r=${FPS}:d=4`, '-pix_fmt', 'yuv420p');
    make('images', 'white.png', '-i', `color=white:s=${SIZE}x${SIZE}`, '-frames:v', '1');
    make('music', 'tone.wav', '-i', `sine=frequency=440:sample_rate=${RATE}:duration=2`);

    const { id } = await createProject('Cut', { segments: fixture.before });
    const { segments: [a, b] } = await getProject(id);
    const attachment = { parentId: b.placementId, offsetSec: 1 };
    await updateProject(id, {
      overlays: [{ assetKind: 'images', assetFile: 'white.png', ...fixture.entry, x: 0, y: 0, width: 1, attachment }],
      audio: { tracks: [{ assetKind: 'music', assetFile: 'tone.wav', ...fixture.entry, attachment }] },
      supportsAttachments: true,
    });
    const { trimInSec, totalSec, spanSec } = fixture.moved;
    // B goes first and loses its head.
    await updateProject(id, { segments: [{ ...b, inSec: trimInSec }, a] });
    const project = await getProject(id);
    expect([project.overlays[0].startSec, project.audio.tracks[0].startSec]).toEqual([spanSec[0], spanSec[0]]);

    const output = join(tempRoot, 'cut.mp4');
    execFileSync(ffmpeg, ['-v', 'error', ...buildFfmpegArgs(await resolveTimeline(project), output).args], { stdio: ['ignore', 'ignore', 'pipe'] });
    const read = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-i', output, ...args, '-'], { maxBuffer: 64 * 1024 * 1024 });
    const pixels = read('-f', 'rawvideo', '-pix_fmt', 'gray');
    const pcm = read('-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le');
    const frames = pixels.length / SIZE ** 2;
    expect(frames).toBe(totalSec * FPS);

    const shown = span(frames, FPS, (frame) => pixels[(frame + 0.5) * SIZE ** 2] > 128);
    const heard = span(pcm.length / 2, RATE, (sample) => Math.abs(pcm.readInt16LE(sample * 2)) > 500);
    for (const rendered of [shown, heard]) {
      rendered.forEach((at, edge) => expect(Math.abs(at - spanSec[edge])).toBeLessThanOrEqual(1 / FPS + 1e-6));
    }
  });
});

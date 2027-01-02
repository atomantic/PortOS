import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import fixture from '../../lib/video/fixtures/timelineEffects.json' with { type: 'json' };
import { planTimelineScenes, timelineFinishing } from '../../lib/video/videoTimelineScenes.js';
import { timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';
import { planTimelineFinish } from './finish.js';

// The export half of the effects parity fixture. client/src/lib/timelineEffectsPlan.test.js plans the same cut for the player,
// so an effect starts on the same frame in the two.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'timeline-effects-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
vi.mock('../../lib/ffmpeg.js', async () => ({ ...(await vi.importActual('../../lib/ffmpeg.js')), hasAudioStream: async () => false }));
const takes = Object.entries(fixture.takes).map(([id, numFrames]) => ({ id, filename: `${id}.mp4`, width: 64, height: 36, fps: fixture.fps, numFrames }));
vi.mock('../videoGen/history.js', () => ({ loadHistory: async () => takes, mutateVideoHistory: async (fn) => fn([]) }));

const { resolveTimeline } = await import('./local.js');
beforeAll(() => {
  for (const dir of ['videos', 'images']) mkdirSync(join(tempRoot, dir), { recursive: true });
  for (const { filename } of takes) writeFileSync(join(tempRoot, 'videos', filename), 'x');
  writeFileSync(join(tempRoot, 'images', 'plate.png'), 'x');
});
afterAll(cleanup);

it('plans the effects of a cut on the frames the player draws them', async () => {
  const project = { id: 'cut', schemaVersion: 2, segments: fixture.segments, overlays: [], audio: { clipVolume: 1, tracks: [] }, finishing: fixture.finishing };
  const { segments, fps, canonW, canonH } = await resolveTimeline(project);
  const bounds = timelineFrameBoundaries(segments.map(({ duration }) => duration), fps);
  const inFrames = ({ startSec, endSec, ...entry }) => ({ ...entry, frames: [Math.round(startSec * fps), Math.round(endSec * fps)] });

  const { scenes, dissolves, plainCuts } = planTimelineScenes(segments, { bounds, fps });
  expect(scenes.map(inFrames)).toEqual(fixture.scenes);
  expect(dissolves).toEqual(fixture.dissolves);
  expect(plainCuts).toEqual(fixture.plainCuts);
  expect(timelineFinishing(project, segments, bounds.map((frame) => frame / fps))).toEqual({
    filmLook: fixture.finishing.filmLook, scenes: fixture.windows.map(({ frames: [from, to], ...window }) => ({ ...window, startSec: from / fps, endSec: to / fps })),
  });

  // What ffmpeg is told comes from those scenes.
  const finish = planTimelineFinish(segments, { bounds, fps, width: canonW, height: canonH });
  expect(finish.dissolves).toMatchObject(fixture.dissolves.map(({ cutFrame, beforeFrames, afterFrames }) => (
    { cutFrame, before: { frames: beforeFrames }, after: { frames: afterFrames } })));
  // A side without footage to spare holds its picture at the cut, and is still a dissolve.
  expect(finish.dissolves.map(({ before, after }) => [before.hold === true, after.hold === true])).toEqual([[false, false], [false, true], [true, true]]);
  expect(finish.filters.filter((filter) => filter.startsWith('fade='))).toEqual(fixture.fades.flatMap(({ cutFrame, outFrames, inFrames }) => [
    expect.stringContaining(`fade=t=out:s=${cutFrame - outFrames}:n=${outFrames}:`), expect.stringContaining(`fade=t=in:s=${cutFrame}:n=${inFrames}:`),
  ]));
  expect(finish.wipes).toMatchObject(fixture.wipes);
  // Each glitch is composited over its window on the frames it is on.
  const runs = finish.filters.flatMap((filter) => [...filter.matchAll(/overlay=[^;,]*:enable='between\(n,(\d+),(\d+)\)'/g)]);
  expect(runs.map(([, from, last]) => [Number(from), Number(last) + 1])).toEqual(fixture.glitches.map(({ frames }) => frames));
  expect(finish.notes).toEqual([]);
});

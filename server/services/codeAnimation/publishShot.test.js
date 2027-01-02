/** One published shot is a real video file of that shot alone: its own frames, at the film's frame rate. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { execFile } from '../../lib/childProcess.js';
import { findFfmpeg, probeVideoGeometry } from '../../lib/ffmpeg.js';
import { createFakeBlender, exampleManifest } from '../musicVideo/blender/__blenderFixture.js';
import { listBlenderJobs, __resetBlenderJobsForTests } from '../film/jobs.js';
import { enqueueBlenderRenders } from '../film/queue.js';
import { scaffoldBlenderWorkspace } from '../film/sources.js';
import { startBlenderSync } from '../film/sync.js';
import { loadHistory } from '../videoGen/history.js';
import { codeAnimationFilmOwner } from './films.js';
import { publishFilmShot } from './publishShot.js';

function ROOT() { return lazyTempDataRoot('film-shot-publish-'); }
const runtime = vi.hoisted(() => ({ blender: null, project: null }));
vi.mock('../../lib/paths.js', async load => makePathsProxy(await load(), { dataRoot: ROOT }));
vi.mock('./execution.js', () => ({
  getCodeAnimationExecution: (...args) => runtime.blender.getCodeAnimationExecution(...args),
  resolveBlenderTool: (...args) => runtime.blender.resolveBlenderTool(...args),
}));
vi.mock('./projectStore.js', () => ({
  getProjectRecord: async () => structuredClone(runtime.project),
  mutateFilmProject: async (_id, change) => {
    runtime.project = { ...runtime.project, ...await change(structuredClone(runtime.project)) };
    return structuredClone(runtime.project);
  },
}));
vi.mock('./events.js', () => ({ emitCodeAnimationChanged: () => {}, emitCodeAnimationFilm: () => {} }));
vi.mock('../mediaCollectionRules.js', () => ({ fileCompositionVideos: async () => {} }));

const ffmpeg = await findFfmpeg();
const execFileAsync = promisify(execFile);
afterAll(() => { __resetBlenderJobsForTests(); cleanupTempDataRoots(); });

const grayOf = frame => 16 + frame * 2;
const settled = (owner, jobs) => vi.waitFor(() => {
  const ended = listBlenderJobs(owner).filter(job => jobs.some(({ id }) => id === job.id));
  expect(ended.map(job => [job.status, job.error ?? null])).toEqual(jobs.map(() => ['done', null]));
}, { timeout: 30_000, interval: 50 });

describe.skipIf(!ffmpeg)('a published film shot with real ffmpeg', () => {
  it('holds the frames of its own range, without the handles around it, at the film frame rate', async () => {
    runtime.blender = createFakeBlender();
    const manifest = exampleManifest();
    // The middle shot renders half a second past both of its cuts for a dissolve.
    manifest.shots[1].handles = { in: 0.5, out: 0.5 };
    Object.assign(runtime.blender.control, { manifest,
      imageFrames: frame => `rgb(${grayOf(frame)}, ${grayOf(frame)}, ${grayOf(frame)})` });
    runtime.project = { id: 'example-film', kind: 'film', title: 'Example film', film: {
      timeline: { durationSec: 6, fps: 24 }, audio: { filename: null }, settings: { width: 320, height: 180, fps: 24, finalSamples: 1 } } };
    const owner = await codeAnimationFilmOwner('example-film');
    await scaffoldBlenderWorkspace(owner);
    for (const shot of manifest.shots) writeFileSync(join(owner.workspaceDir, 'src', 'shots', `${shot.id}.py`), '# example shot');
    await settled(owner, [(await startBlenderSync(owner)).job]);
    await settled(owner, (await enqueueBlenderRenders(owner, { quality: 'final', shotIds: ['s020'] })).jobs);

    const row = await publishFilmShot(owner, 's020');

    expect(row).toMatchObject({ prompt: 'Example film · Verse', numFrames: 48, fps: 24, durationSec: 2, width: 320, height: 180,
      codeAnimation: { projectId: 'example-film', kind: 'shot', shotId: 's020' } });
    expect(await loadHistory()).toEqual([expect.objectContaining({ id: row.id, filename: `${row.id}.mp4` })]);
    const file = join(ROOT(), 'videos', row.filename);
    expect(await probeVideoGeometry(file)).toMatchObject({ width: 320, height: 180, fps: 24, numFrames: 48, durationSec: 2 });
    const { stdout: pixels } = await execFileAsync(ffmpeg,
      ['-nostdin', '-v', 'error', '-i', file, '-vf', 'scale=1:1,format=rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer', timeout: 30_000 });
    expect(pixels.length).toBe(48 * 3);
    // Each frame's gray names its film frame: the shot runs from frame 48 to 95.
    for (const [index, frame] of [[0, 48], [47, 95]]) expect(Math.abs(pixels[index * 3] - grayOf(frame))).toBeLessThanOrEqual(3);
  }, 60_000);
});

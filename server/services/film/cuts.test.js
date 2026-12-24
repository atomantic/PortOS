/** Cut admission refuses a second concurrent cut and cut ids never collide within the same millisecond. */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { createFakeBlender, exampleManifest } from '../musicVideo/blender/__blenderFixture.js';
import { scaffoldBlenderWorkspace } from './sources.js';
import { startBlenderSync } from './sync.js';
import { startBlenderCut } from './cuts.js';
import { getBlenderState } from './state.js';
import { blenderRenderFile, blenderShotVideo } from './renderIndex.js';
import { listBlenderJobs, __resetBlenderJobsForTests } from './jobs.js';

function ROOT() { return lazyTempDataRoot('film-cuts-test-'); }
const runtime = vi.hoisted(() => ({ blender: null, ffmpeg: [] }));
vi.mock('../../lib/paths.js', async (load) => makePathsProxy(await load(), { dataRoot: ROOT }));
vi.mock('../codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: (...args) => runtime.blender.getCodeAnimationExecution(...args),
  resolveBlenderTool: (...args) => runtime.blender.resolveBlenderTool(...args),
}));
vi.mock('../../lib/ffmpeg.js', async (load) => ({
  ...await load(), findFfmpeg: vi.fn(async () => '/opt/example/ffmpeg'), bt709TagFilter: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(async ({ args }) => {
    runtime.ffmpeg.push(args);
    writeFileSync(args.at(-1), 'video');
    return { ok: true };
  }),
}));
afterAll(() => { __resetBlenderJobsForTests(); cleanupTempDataRoots(); });
beforeEach(() => {
  __resetBlenderJobsForTests(); cleanupTempDataRoots();
  runtime.ffmpeg.length = 0;
  runtime.blender = createFakeBlender();
  runtime.blender.control.manifest = exampleManifest();
});

function createOwner() {
  let record = normalizeBlenderRecord({});
  return { owner: {
    kind: 'standalone-test', id: 'example-cuts', workspaceDir: join(ROOT(), 'standalone', 'example-cuts'),
    timeline: async () => ({ durationSec: 6, fps: record.settings.fps }),
    song: async () => null,
    readRecord: async () => record,
    writeRecord: async (change) => { record = { ...record, ...change(record) }; return record; },
    emit: () => {},
  } };
}

const settled = (owner, ids) => vi.waitFor(() => {
  const jobs = listBlenderJobs({ ...owner }).filter((job) => ids.includes(job.id));
  expect(jobs.map((job) => job.status)).toEqual(ids.map(() => 'done'));
}, { timeout: 20_000, interval: 20 });

async function syncedOwner() {
  const { owner } = createOwner();
  await scaffoldBlenderWorkspace(owner);
  for (const shot of runtime.blender.control.manifest.shots) {
    writeFileSync(join(owner.workspaceDir, 'src', 'shots', `${shot.id}.py`), '# example shot');
  }
  await settled(owner, [(await startBlenderSync(owner)).job.id]);
  return owner;
}

it('admits one of two concurrent cuts for a project and refuses the other with 409', async () => {
  const owner = await syncedOwner();
  const results = await Promise.allSettled([
    startBlenderCut(owner, { quality: 'preview' }),
    startBlenderCut(owner, { quality: 'preview' }),
  ]);
  const admitted = results.filter((result) => result.status === 'fulfilled');
  const refused = results.filter((result) => result.status === 'rejected');
  expect(admitted).toHaveLength(1);
  expect(refused).toHaveLength(1);
  expect(refused[0].reason).toMatchObject({ code: 'MUSIC_VIDEO_BLENDER_CUT_IN_PROGRESS', status: 409 });
  await settled(owner, [admitted[0].value.job.id]);
  expect((await getBlenderState(owner)).cuts).toHaveLength(1);
});

it('keeps both cuts and distinct ids when two cuts are minted in the same millisecond', async () => {
  const owner = await syncedOwner();
  const frozen = '2026-01-01T00:00:00.000Z';
  const spy = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(frozen);
  try {
    await settled(owner, [(await startBlenderCut(owner, { quality: 'preview' })).job.id]);
    await settled(owner, [(await startBlenderCut(owner, { quality: 'preview' })).job.id]);
  } finally {
    spy.mockRestore();
  }
  const { cuts } = await getBlenderState(owner);
  expect(cuts).toHaveLength(2);
  expect(new Set(cuts.map((cut) => cut.id)).size).toBe(2);
  expect(new Set(cuts.map((cut) => cut.file)).size).toBe(2);
  for (const cut of cuts) expect(cut.file).toMatch(/^cuts\/preview-[0-9A-Za-z-]+\.mp4$/);
});

it('lists a shot whose render finishes during assembly as rerendered', async () => {
  const owner = await syncedOwner();
  const { job } = await startBlenderCut(owner, {
    quality: 'preview',
    finish: async ({ assemble }) => {
      await assemble();
      // s020's preview render finishes while the cut is still being assembled, so the cut does not contain it.
      const video = blenderShotVideo(owner, 's020', 'preview');
      mkdirSync(dirname(video), { recursive: true });
      writeFileSync(video, 'video');
      writeFileSync(blenderRenderFile(owner, 's020', 'preview'), JSON.stringify({ complete: true, finishedAt: new Date(Date.now() + 1).toISOString() }));
      return { durationSec: 6 };
    },
  });
  await settled(owner, [job.id]);
  const { cuts } = await getBlenderState(owner);
  expect(cuts).toHaveLength(1);
  expect(cuts[0].rerendered).toEqual(['s020']);
});

/** Cut admission refuses a second concurrent cut, cut ids never collide within the same millisecond, and a cut names the shots it is missing. */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';
import { createFakeBlender, exampleManifest } from '../musicVideo/blender/__blenderFixture.js';
import { scaffoldBlenderWorkspace } from './sources.js';
import { startBlenderSync } from './sync.js';
import { startBlenderCut } from './cuts.js';
import { enqueueBlenderRenders } from './queue.js';
import { getBlenderState } from './state.js';
import { listBlenderJobs, __resetBlenderJobsForTests } from './jobs.js';

function ROOT() { return lazyTempDataRoot('film-cuts-test-'); }
const runtime = vi.hoisted(() => ({ blender: null, ffmpeg: [], assembling: null, failure: null }));
vi.mock('../../lib/paths.js', async (load) => makePathsProxy(await load(), { dataRoot: ROOT }));
vi.mock('../codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: (...args) => runtime.blender.getCodeAnimationExecution(...args),
  resolveBlenderTool: (...args) => runtime.blender.resolveBlenderTool(...args),
}));
vi.mock('../../lib/ffmpeg.js', async (load) => ({
  ...await load(), findFfmpeg: vi.fn(async () => '/opt/example/ffmpeg'), bt709TagFilter: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(async ({ args }) => {
    runtime.ffmpeg.push(args);
    // Only a cut waits: a shot's own video and poster are encoded beside it.
    if (!/[\\/]preview[\\/]/.test(args.at(-1))) await runtime.assembling;
    if (runtime.failure) throw new Error(runtime.failure);
    writeFileSync(args.at(-1), 'video');
    return { ok: true };
  }),
}));
afterAll(() => { __resetBlenderJobsForTests(); cleanupTempDataRoots(); });
beforeEach(() => {
  __resetBlenderJobsForTests(); cleanupTempDataRoots();
  runtime.ffmpeg.length = 0;
  runtime.assembling = null;
  runtime.failure = null;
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

it('names a shot whose render finished while the cut was assembled, until a new cut has it', async () => {
  const owner = await syncedOwner();
  const render = async (shotId) => settled(owner, (await enqueueBlenderRenders(owner, { quality: 'preview', shotIds: [shotId] })).jobs.map((job) => job.id));
  await render('s010');
  let assembled;
  runtime.assembling = new Promise((resolve) => { assembled = resolve; });
  runtime.ffmpeg.length = 0;
  const { job } = await startBlenderCut(owner, { quality: 'preview' });
  await vi.waitFor(() => expect(runtime.ffmpeg.length).toBeGreaterThan(0));
  await render('s020');
  assembled();
  await settled(owner, [job.id]);
  expect((await getBlenderState(owner)).cuts[0]).toMatchObject({ missing: ['s020', 's030'], rerendered: ['s020'] });

  await settled(owner, [(await startBlenderCut(owner, { quality: 'preview' })).job.id]);
  expect((await getBlenderState(owner)).cuts[0]).toMatchObject({ missing: ['s030'], rerendered: [] });
});

it('removes only the oldest cut of the same quality once eight are kept', async () => {
  const owner = await syncedOwner();
  const folder = join(owner.workspaceDir, 'renders', 'cuts');
  const listed = ['preview', 'final'].flatMap((quality) => Array.from({ length: 8 }, (_, age) => ({
    id: `${quality}-${age}`, quality, file: `${quality}-${age}.mp4`, createdAt: `2026-01-0${8 - age}T00:00:00.000Z`,
  })));
  mkdirSync(folder, { recursive: true });
  for (const { file } of listed) writeFileSync(join(folder, file), 'video');
  writeFileSync(join(folder, 'cuts.json'), JSON.stringify(listed));

  await settled(owner, [(await startBlenderCut(owner, { quality: 'preview' })).job.id]);
  const { cuts } = await getBlenderState(owner);
  const older = cuts.map(({ id }) => id).filter((id) => listed.some((cut) => cut.id === id));
  expect(older.sort()).toEqual(listed.map(({ id }) => id).filter((id) => id !== 'preview-7').sort());
  expect(readdirSync(folder)).toHaveLength(17);
  expect(readdirSync(folder)).not.toContain('preview-7.mp4');
});

it('ends the log of a failed cut with the reason in the job list', async () => {
  const owner = await syncedOwner();
  runtime.failure = 'The video of s010 is damaged';
  const { job } = await startBlenderCut(owner, { quality: 'preview' });
  const failed = await vi.waitFor(() => {
    const listed = listBlenderJobs(owner).find((entry) => entry.id === job.id);
    expect(listed.status).toBe('error');
    return listed;
  });
  expect(failed.error).toContain('The video of s010 is damaged');
  expect(readFileSync(join(owner.workspaceDir, 'renders', failed.logFile), 'utf8').trim().split('\n').at(-1)).toBe(`PortOS: ${failed.error}`);
});

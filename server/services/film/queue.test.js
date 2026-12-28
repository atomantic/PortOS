import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { runBlenderDriver } from './driver.js';
import { __resetBlenderJobsForTests, activeBlenderJobs, listBlenderJobs, reserveBlenderSync, updateBlenderJob } from './jobs.js';
import { writeBlenderManifest } from './manifest.js';
import * as pending from './pending.js';
import { cancelBlenderJob, cancelBlenderProjectJobs, enqueueBlenderLooks, enqueueBlenderRenders, resumePendingBlenderRenders } from './queue.js';
import { runBlenderShotRender } from './renderJob.js';

// The real journal, in a temporary folder.
const gate = vi.hoisted(() => ({ root: null, admission: null, renders: {} }));
vi.mock('../../lib/maintenanceAdmission.js', async (load) => {
  const actual = await load();
  const { mkdtempSync } = await import('node:fs');
  const { join: at } = await import('node:path');
  const { tmpdir: temp } = await import('node:os');
  gate.root = mkdtempSync(at(temp(), 'portos-film-queue-maintenance-'));
  gate.admission = actual.createMaintenanceAdmission(gate.root);
  return { ...actual, maintenance: gate.admission };
});
vi.mock('./renderIndex.js', async (load) => ({ ...await load(), readBlenderRenders: vi.fn(async () => gate.renders) }));
vi.mock('./encode.js', async (load) => ({ ...await load(), requireFfmpeg: vi.fn(async () => {}) }));
vi.mock('./renderJob.js', async (load) => ({ ...await load(), runBlenderShotRender: vi.fn(async () => {}) }));
vi.mock('./driver.js', async (load) => ({ ...await load(), requireBlenderFilmTool: vi.fn(async () => ({ version: '5.0-fixture' })), runBlenderDriver: vi.fn() }));

const fps = 24;
let owner;

beforeEach(async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'portos-film-queue-'));
  owner = {
    kind: 'standalone-test', id: basename(workspaceDir), workspaceDir,
    readRecord: vi.fn(async () => ({ settings: { fps, concurrency: 1 } })),
    song: async () => null,
    timeline: async () => ({ durationSec: 3 }),
    emit: vi.fn(),
  };
  await mkdir(join(workspaceDir, 'src'));
  await writeBlenderManifest(owner, {
    fps, syncedAt: '2026-01-01T00:00:00.000Z',
    shots: ['a', 'b', 'c'].map((id, index) => ({
      id, start: index, end: index + 1, renderer: 'code', entry: 'shot.js',
    })),
  });
});

const beginHold = () => gate.admission.begin({ reason: 'Fixture update', owner: 'Fixture' });
const endHold = () => {
  const { hold } = gate.admission.status();
  if (hold) gate.admission.resume({ id: hold.id, revision: hold.revision });
};

afterAll(() => rm(gate.root, { recursive: true, force: true }));

afterEach(async () => {
  vi.restoreAllMocks();
  resetHostShutdownFlagForTests();
  gate.renders = {};
  if (owner) {
    await cancelBlenderProjectJobs(owner);
    await vi.waitFor(() => expect(activeBlenderJobs(owner)).toEqual([]));
    await rm(owner.workspaceDir, { recursive: true, force: true });
  }
  __resetBlenderJobsForTests();
  runBlenderShotRender.mockReset();
  endHold();
});

const enqueue = (quality, ...shotIds) => enqueueBlenderRenders(owner, { quality, shotIds });
const dispatchOrder = () => runBlenderShotRender.mock.calls.map(([, { shotId, quality }]) => [shotId, quality]);
const statuses = () => listBlenderJobs(owner).map(({ shotId, status }) => [shotId, status]);
const settled = (...expected) => vi.waitFor(() => expect(statuses()).toEqual(expected));
/** Every admission asked for so far has been answered, and its answer handled. */
const admissionsAnswered = async () => {
  await gate.admission.run('fixture', 'after the queued admissions', async () => {}).catch(() => {});
  await cancelBlenderJob(owner, 'no-such-job');
};

/** The film queue as a restarted server loads it: nothing in memory, the same workspace and journal. The old one has stopped. */
async function restart() {
  markHostShuttingDown();
  vi.resetModules();
  const [queue, jobs] = await Promise.all([import('./queue.js'), import('./jobs.js')]);
  return { ...queue, listBlenderJobs: jobs.listBlenderJobs };
}

function holdFirstRender() {
  const { promise, resolve, reject } = Promise.withResolvers();
  runBlenderShotRender.mockImplementationOnce((entry) => {
    const { signal } = entry.abort;
    const abort = () => reject(new Error('Fixture render canceled'));
    signal.addEventListener('abort', abort, { once: true });
    updateBlenderJob(entry, { status: 'running' });
    return promise.finally(() => signal.removeEventListener('abort', abort));
  });
  return resolve;
}

it('prioritizes waiting stills and sheets over previews and finals, with FIFO within a priority', async () => {
  const release = holdFirstRender();
  await enqueue('final', 'a');
  await enqueue('final', 'b');
  await enqueue('preview', 'b', 'a');
  await enqueue('sheet', 'a');
  await enqueue('still', 'b');
  await vi.waitFor(() => expect(dispatchOrder()).toEqual([['a', 'final']]));
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([
    { quality: 'final', shotIds: ['a', 'b'], attempt: 0 },
    { quality: 'preview', shotIds: ['b', 'a'], attempt: 0 },
  ]);

  release();
  await vi.waitFor(() => expect(listBlenderJobs(owner).map(({ status }) => status)).toEqual(Array(6).fill('done')));

  expect(dispatchOrder()).toEqual([
    ['a', 'final'], ['a', 'sheet'], ['b', 'still'], ['b', 'preview'], ['a', 'preview'], ['b', 'final'],
  ]);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
});

it('takes pictures of the action in one job, ahead of the renders that wait, and says where each will be', async () => {
  const release = holdFirstRender();
  await enqueue('final', 'a', 'b');
  const dir = join(owner.workspaceDir, 'looks');
  const looks = [
    { id: 'look-1', watch: { framing: 'wide' }, start: 0, end: 2, times: [0, 1, 1.95] },
    { id: 'look-2', watch: { framing: 'close_up', subject: 'reader' }, start: 1, end: 1.5, times: [1, 1.25] },
  ];
  runBlenderDriver.mockImplementationOnce(async () => ({ ok: true, events: {} }))
    .mockImplementationOnce(async () => ({ ok: false, error: 'The film script failed: no such asset', traceback: 'Traceback', events: {} }));
  const { files } = await enqueueBlenderLooks(owner, { looks, dir });
  expect(files).toEqual([
    ['t000000000.png', 't000001000.png', 't000001958.png'].map((name) => join(dir, 'look-1', 'stills', name)),
    ['t000001000.png', 't000001250.png'].map((name) => join(dir, 'look-2', 'stills', name)),
  ]);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { job: failing } = await enqueueBlenderLooks(owner, { looks: looks.slice(1), dir });
  const { job: canceled } = await enqueueBlenderLooks(owner, { looks, dir });
  await cancelBlenderJob(owner, canceled.id);

  release();
  await vi.waitFor(() => expect(listBlenderJobs(owner).map(({ status }) => status)).toEqual(['done', 'done', 'done', 'error', 'canceled']));
  // Ended jobs are refused as terminal; an id the queue never had is simply unknown.
  await expect(cancelBlenderJob(owner, canceled.id)).resolves.toBe(CANCEL_ALREADY_TERMINAL);
  await expect(cancelBlenderJob(owner, 'no-such-job')).resolves.toBe(false);
  const [{ job: sent }] = runBlenderDriver.mock.calls[0];
  expect(sent).toMatchObject({ mode: 'render', quality: 'still', out: dir, fps });
  expect(sent.shots).toEqual([
    { id: 'look-1', watch: { framing: 'wide' }, start: 0, end: 2, frames: [0, 24, 47] },
    { id: 'look-2', watch: { framing: 'close_up', subject: 'reader' }, start: 1, end: 1.5, frames: [24, 30] },
  ]);
  // Its own failure is what the job says, and the two that ran came before the shot that waited.
  expect(listBlenderJobs(owner).find(({ id }) => id === failing.id).error).toBe('The film script failed: no such asset');
  expect(errors).toHaveBeenCalledWith('❌ Blender film looks failed: The film script failed: no such asset');
  expect(runBlenderDriver).toHaveBeenCalledTimes(2);
  expect(runBlenderDriver.mock.invocationCallOrder[1]).toBeLessThan(runBlenderShotRender.mock.invocationCallOrder[1]);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
});

it('keeps a queued job intact if cancellation cannot remove its persisted intent', async () => {
  const release = holdFirstRender();
  await enqueue('final', 'a');
  const { jobs: [canceled, surviving] } = await enqueue('final', 'b', 'c');
  vi.spyOn(pending, 'removePendingBlenderShots').mockRejectedValueOnce(new Error('Fixture pending write failed'));

  await expect(cancelBlenderJob(owner, canceled.id)).rejects.toThrow('Fixture pending write failed');
  expect(activeBlenderJobs(owner).find(({ job }) => job.id === canceled.id)).toMatchObject({
    job: { status: 'queued' }, abort: { signal: { aborted: false } },
  });
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'b', 'c'], attempt: 0 }]);

  await expect(cancelBlenderJob(owner, canceled.id)).resolves.toBe(true);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'c'], attempt: 0 }]);
  release();
  await vi.waitFor(() => expect(listBlenderJobs(owner)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: canceled.id, status: 'canceled' }),
    expect.objectContaining({ id: surviving.id, status: 'done' }),
  ])));
  expect(dispatchOrder()).toEqual([['a', 'final'], ['c', 'final']]);
});

it('restores previous pending intent when sync wins during an admission write', async () => {
  const previous = [{ quality: 'preview', shotIds: ['b'], attempt: 1 }];
  await pending.writePendingBlenderRenders(owner, previous);
  const persist = pending.writePendingBlenderRenders;
  let releaseSync;
  vi.spyOn(pending, 'writePendingBlenderRenders').mockImplementationOnce(async (...args) => {
    await persist(...args);
    releaseSync = reserveBlenderSync(owner);
  });

  try {
    await expect(enqueue('final', 'a')).rejects.toMatchObject({ code: 'MUSIC_VIDEO_BLENDER_SYNC_IN_PROGRESS' });
    expect(await pending.readPendingBlenderRenders(owner)).toEqual(previous);
    expect(listBlenderJobs(owner)).toEqual([]);
    expect(runBlenderShotRender).not.toHaveBeenCalled();
  } finally {
    releaseSync?.();
  }
});

it('counts a failed boot recovery against the retry cap and drops only exhausted work', async () => {
  await pending.writePendingBlenderRenders(owner, [
    { quality: 'final', shotIds: ['a'], attempt: 1 },
    { quality: 'preview', shotIds: ['b'], attempt: 2 },
  ]);
  owner.readRecord.mockRejectedValueOnce(new Error('Fixture store unavailable'));
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

  await resumePendingBlenderRenders([owner], 2);

  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a'], attempt: 2 }]);
  expect(errors).toHaveBeenCalledOnce();
  expect(errors).toHaveBeenCalledWith(expect.stringContaining('retained 1 final shot(s) after an unexpected failure'));

  await resumePendingBlenderRenders([owner], 2);

  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
  expect(owner.readRecord).toHaveBeenCalledOnce();
  expect(runBlenderShotRender).not.toHaveBeenCalled();
});

it('keeps waiting shots through a hold that begins during a render, and renders each once when it ends', async () => {
  const release = holdFirstRender();
  await enqueue('final', 'a', 'b', 'c');
  await vi.waitFor(() => expect(dispatchOrder()).toEqual([['a', 'final']]));

  beginHold();
  release();
  await settled(['a', 'done'], ['b', 'queued'], ['c', 'queued']);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['b', 'c'], attempt: 0 }]);

  // Work asked for during the hold waits as well, in its usual order.
  await enqueue('preview', 'a');
  await admissionsAnswered();
  expect(dispatchOrder()).toEqual([['a', 'final']]);

  endHold();
  await settled(['a', 'done'], ['b', 'done'], ['c', 'done'], ['a', 'done']);
  expect(dispatchOrder()).toEqual([['a', 'final'], ['a', 'preview'], ['b', 'final'], ['c', 'final']]);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
});

it('returns a shot to its place when a hold begins while it is being admitted', async () => {
  await enqueue('final', 'a', 'b');
  beginHold();
  await admissionsAnswered();
  expect(statuses()).toEqual([['a', 'queued'], ['b', 'queued']]);
  expect(runBlenderShotRender).not.toHaveBeenCalled();
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'b'], attempt: 0 }]);

  endHold();
  await settled(['a', 'done'], ['b', 'done']);
  expect(dispatchOrder()).toEqual([['a', 'final'], ['b', 'final']]);
});

it('cancels waiting shots during a hold, also one whose admission is being refused, and never renders them', async () => {
  await enqueue('final', 'a', 'b');
  beginHold();
  await expect(cancelBlenderProjectJobs(owner)).resolves.toBe(true);
  await settled(['a', 'canceled'], ['b', 'canceled']);
  await enqueue('preview', 'c');
  await expect(cancelBlenderProjectJobs(owner)).resolves.toBe(true);
  await settled(['a', 'canceled'], ['b', 'canceled'], ['c', 'canceled']);

  endHold();
  await enqueue('final', 'b');
  await settled(['a', 'canceled'], ['b', 'canceled'], ['c', 'canceled'], ['b', 'done']);
  expect(dispatchOrder()).toEqual([['b', 'final']]);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
});

it('resumes a batch that waited through a restart during a hold, without counting that restart', async () => {
  await pending.writePendingBlenderRenders(owner, [{ quality: 'final', shotIds: ['a', 'b'], attempt: 1 }]);
  beginHold();
  const booted = await restart();
  await booted.resumePendingBlenderRenders([owner], 2);
  expect(booted.listBlenderJobs(owner).map(({ status }) => status)).toEqual(['queued', 'queued']);
  expect(runBlenderShotRender).not.toHaveBeenCalled();
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'b'], attempt: 1 }]);

  endHold();
  await vi.waitFor(() => expect(booted.listBlenderJobs(owner).map(({ status }) => status)).toEqual(['done', 'done']));
  expect(dispatchOrder()).toEqual([['a', 'final'], ['b', 'final']]);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([]);
});

it('still renders the shots a running operation waits for: the hold waits for that operation', async () => {
  await gate.admission.run('render:fixture', 'example', async () => {
    beginHold();
    await enqueue('still', 'a');
    await settled(['a', 'done']);
  });
  await enqueue('still', 'b');
  await admissionsAnswered();
  expect(statuses()).toEqual([['a', 'done'], ['b', 'queued']]);
});

it('keeps the saved batch when PortOS stops during a render, and starts nothing more', async () => {
  const { promise, reject } = Promise.withResolvers();
  runBlenderShotRender.mockImplementationOnce(() => promise);
  await enqueue('final', 'a', 'b');
  await vi.waitFor(() => expect(runBlenderShotRender).toHaveBeenCalledOnce());
  markHostShuttingDown();
  reject(new Error('Blender stopped with exit 2'));
  await admissionsAnswered();
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'b'], attempt: 0 }]);
  expect(runBlenderShotRender).toHaveBeenCalledOnce();

  // The stopped process never settles its job.
  await cancelBlenderProjectJobs(owner);
  __resetBlenderJobsForTests();
});

it('counts restarts since a shot last finished, so a long batch survives more of them', async () => {
  await pending.writePendingBlenderRenders(owner, [{ quality: 'final', shotIds: ['a', 'b'], attempt: 1 }]);
  const { promise, resolve } = Promise.withResolvers();
  runBlenderShotRender.mockImplementationOnce(async () => {}).mockImplementationOnce(() => promise);
  await resumePendingBlenderRenders([owner], 2);
  expect((await pending.readPendingBlenderRenders(owner))[0]).toMatchObject({ shotIds: ['a', 'b'], attempt: 2 });
  await settled(['a', 'done'], ['b', 'queued']);
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['b'], attempt: 0 }]);
  resolve();
  await settled(['a', 'done'], ['b', 'done']);
});

it('renders again after a restart the current shots of a forced batch, and keeps the frames of a started one', async () => {
  const current = { final: { complete: true, stale: false } };
  gate.renders = { a: current, b: current, c: current };
  beginHold();
  await enqueueBlenderRenders(owner, { quality: 'final', shotIds: ['a', 'b'], force: true });
  expect(await pending.readPendingBlenderRenders(owner)).toEqual([{ quality: 'final', shotIds: ['a', 'b'], attempt: 0, forced: ['a', 'b'] }]);

  // Shot a had started before the restart: its earlier render no longer counts as complete.
  gate.renders = { a: { final: { complete: false, stale: false } }, b: current };
  const booted = await restart();
  await booted.resumePendingBlenderRenders([owner], 2);
  endHold();
  await vi.waitFor(() => expect(booted.listBlenderJobs(owner).map(({ status }) => status)).toEqual(['done', 'done']));
  expect(runBlenderShotRender.mock.calls.map(([, { shotId, force }]) => [shotId, force])).toEqual([['a', false], ['b', true]]);
});

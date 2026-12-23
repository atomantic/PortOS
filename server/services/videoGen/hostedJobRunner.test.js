import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireBackupSnapshotCut, holdsBackupAssetPublication, _backupSnapshotWaitersForTests } from '../../lib/backupSnapshotBoundary.js';
import * as files from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/paths.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { cleanupTempDataRoots, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { SSE_CLEANUP_DELAY_MS } from '../../lib/sseUtils.js';
import { videoGenEvents } from './events.js';
import { loadHistory, saveHistory } from './history.js';
import { createHostedVideoJobRunner } from './hostedJobRunner.js';

const media = vi.hoisted(() => ({
  probe: vi.fn(),
  optimize: vi.fn(),
  thumbnail: vi.fn(),
}));
vi.mock('../../lib/paths.js', async (load) => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await load(), {
    dataRoot: () => lazyTempDataRoot('portos-hosted-video-runner-'),
  });
});
vi.mock('../../lib/ffmpeg.js', () => ({
  probeVideoGeometry: media.probe,
  optimizeForStreaming: media.optimize,
  generateThumbnail: media.thumbnail,
  probeFrameCount: vi.fn(),
  probeVideoDuration: vi.fn(),
}));
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../peer/peerSyncEventBus.js', () => ({ announceLocalVideoRows: () => {} }));

const bytes = Buffer.from('fixture video');
const geometry = { durationSec: 5, width: 1280, height: 720 };
const missing = { code: 'ENOENT' };

let runner;
let cancelRemote;
let abandonRemote;
let failed;
let completed;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  media.probe.mockReset().mockResolvedValue(geometry);
  media.optimize.mockReset().mockResolvedValue(undefined);
  media.thumbnail.mockReset().mockResolvedValue(null);
  cancelRemote = vi.fn(async () => {});
  abandonRemote = vi.fn(async () => {});
  runner = createHostedVideoJobRunner({ mode: 'example', provider: 'Example', cancelRemote, abandonRemote });
  failed = vi.fn();
  completed = vi.fn();
  videoGenEvents.on('failed', failed);
  videoGenEvents.on('completed', completed);
  await mkdir(PATHS.videos, { recursive: true });
  await mkdir(PATHS.uploads, { recursive: true });
  await saveHistory([]);
});

afterEach(() => {
  videoGenEvents.off('failed', failed);
  videoGenEvents.off('completed', completed);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
afterAll(cleanupTempDataRoots);

function start(jobId, work, inputs = []) {
  const meta = { id: jobId, filename: `${jobId}.mp4`, prompt: 'A lighthouse at dusk' };
  const entry = { controller: new AbortController() };
  const outputPath = join(PATHS.videos, meta.filename);
  let settled;
  const descriptor = runner.start({
    meta,
    renderStartedAtMs: Date.now(),
    logDetail: 'fixture',
    run: (job) => {
      const lifecycle = runner.begin(job, entry, { inputs });
      settled = Promise.resolve().then(() => work({
        ...lifecycle,
        outputPath,
        publish: (options) => lifecycle.publish({ buffer: bytes, meta, ...options }),
      })).catch(lifecycle.fail);
      return settled;
    },
  });
  return { descriptor, entry, outputPath, settled };
}

function attach(jobId) {
  const frames = [];
  const client = {
    writeHead: vi.fn(),
    write: (frame) => frames.push(JSON.parse(frame.slice('data: '.length))),
    end: vi.fn(),
    on: vi.fn(),
  };
  expect(runner.attachSseClient(jobId, client)).toBe(true);
  expect(client.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'text/event-stream' }));
  return { client, frames };
}

function expectFailed(jobId, error, extras = {}) {
  expect(failed).toHaveBeenCalledExactlyOnceWith({ generationId: jobId, error, ...extras });
  expect(completed).not.toHaveBeenCalled();
  expect(runner.getActiveJobs()).toEqual([]);
  expect(runner.cancel(jobId)).toBe(false);
  expect(attach(jobId).frames).toEqual([{ type: 'error', error, ...extras }]);
}

describe('hosted video runner contract', () => {
  it('hands preparation cancellation to the render without submitting or canceling remotely', async () => {
    const jobId = 'prepare-cancel';
    const prepare = Promise.withResolvers();
    const submit = vi.fn();
    const pending = runner.prepare({ jobId }, async ({ jobId: preparedId }) => {
      await prepare.promise;
      return start(preparedId, ({ entry, finishFailure }) => {
        if (entry.aborted) return finishFailure('Canceled');
        return submit();
      });
    });
    expect(runner.cancel(jobId)).toBe('pending');
    prepare.resolve();
    const job = await pending;
    // The render's controller is aborted at the handoff, so inputs still being read or uploaded stop at their first signal check.
    expect(job.entry.aborted).toBe(true);
    expect(job.entry.controller.signal.aborted).toBe(true);
    await job.settled;
    expect(submit).not.toHaveBeenCalled();
    expect(cancelRemote).not.toHaveBeenCalled();
    expectFailed(jobId, 'Canceled');
    expect(runner.cancelAll()).toBe(false);
  });

  it('stamps remoteSubmittedAt on a failure or cancel after the provider accepted the request, and on none before (#24697)', async () => {
    const before = start('fails-before-submit', ({ finishFailure }) => finishFailure('Provider rejected the inputs'));
    await before.settled;
    expect(failed).toHaveBeenLastCalledWith({ generationId: 'fails-before-submit', error: 'Provider rejected the inputs' });

    const after = start('fails-after-submit', ({ markSubmitted, finishFailure }) => {
      markSubmitted();
      return finishFailure('Render failed at the provider');
    });
    await after.settled;
    expect(failed).toHaveBeenLastCalledWith({
      generationId: 'fails-after-submit', error: 'Render failed at the provider', remoteSubmittedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });

    const canceled = start('canceled-after-submit', async ({ entry, markSubmitted, finishFailure }) => {
      markSubmitted();
      entry.aborted = true;
      return finishFailure('Canceled');
    });
    await canceled.settled;
    expect(failed).toHaveBeenLastCalledWith({
      generationId: 'canceled-after-submit', error: 'Canceled', remoteSubmittedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('tells the queue once, before the job ends, that the provider accepted the request', async () => {
    const jobId = 'accepted';
    const submitted = vi.fn(() => { expect(completed).not.toHaveBeenCalled(); });
    videoGenEvents.on('submitted', submitted);
    try {
      await start(jobId, ({ markSubmitted, publish }) => {
        markSubmitted();
        return publish();
      }).settled;
    } finally {
      videoGenEvents.off('submitted', submitted);
    }
    expect(submitted).toHaveBeenCalledExactlyOnceWith({ generationId: jobId, remoteSubmittedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(completed).toHaveBeenCalledOnce();
  });

  it.each([
    ['task', { taskId: 'task-7' }, 'task-7'],
    ['operation', { operationName: 'models/example-video/operations/op-9' }, 'op-9'],
  ])('names the %s of a finished render that could not be saved', async (kind, ids, shown) => {
    const jobId = `unsaved-${kind}`;
    await start(jobId, ({ entry }) => {
      Object.assign(entry, ids, { remoteTerminal: true });
      throw new Error('download failed: HTTP 503');
    }).settled;
    expectFailed(jobId, `Example video generation failed: download failed: HTTP 503. This render may be billed: look for ${shown} in your Example account before you render it again`);
  });

  it('refuses anonymous cancellation while two requests remain active', async () => {
    const finish = Promise.withResolvers();
    const work = async ({ finishFailure }) => {
      await finish.promise;
      return finishFailure('Canceled');
    };
    const first = start('first', work);
    const second = start('second', work);
    try {
      expect(() => runner.cancel()).toThrow('cancel requires a jobId');
      expect(first.entry.controller.signal.aborted).toBe(false);
      expect(second.entry.controller.signal.aborted).toBe(false);
      expect(cancelRemote).not.toHaveBeenCalled();
      expect(runner.getActiveJobs().map((job) => job.generationId)).toEqual(['first', 'second']);
      expect(runner.cancel('first')).toBe(true);
      expect(first.entry.controller.signal.aborted).toBe(true);
      expect(second.entry.controller.signal.aborted).toBe(false);
      expect(cancelRemote).toHaveBeenCalledExactlyOnceWith(first.entry);
    } finally {
      finish.resolve();
      await Promise.all([first.settled, second.settled]);
    }
    expect(runner.getActiveJobs()).toEqual([]);
    expect(runner.cancelAll()).toBe(false);
  });

  // #24585: the measured size overwrites width/height in the saved entry; the request survives beside it.
  it('keeps what was asked beside the measured clip and flags a clip delivered under it', async () => {
    media.probe.mockResolvedValue({ durationSec: 6, width: 720, height: 416, fps: 24, numFrames: 144 });
    const jobId = 'short-clip';
    const job = start(jobId, ({ publish }) => publish({
      meta: { id: jobId, filename: `${jobId}.mp4`, prompt: 'A lighthouse at dusk', duration: 10, resolution: '720p' },
    }));
    expect(await job.settled).toBe(true);
    const [entry] = await loadHistory();
    expect(entry).toMatchObject({
      width: 720, height: 416, requested: { seconds: 10, resolution: '720p' },
      deliveryShortfall: { resolution: { asked: '720p', width: 720, height: 416 }, seconds: { asked: 10, delivered: 6 } },
    });
  });

  it('saves no shortfall for a clean delivery', async () => {
    const jobId = 'clean-clip';
    const job = start(jobId, ({ publish }) => publish({
      meta: { id: jobId, filename: `${jobId}.mp4`, prompt: 'A lighthouse at dusk', duration: 5, resolution: '720p' },
    }));
    expect(await job.settled).toBe(true);
    const [entry] = await loadHistory();
    expect(entry.requested).toEqual({ seconds: 5, resolution: '720p' });
    expect('deliveryShortfall' in entry).toBe(false);
  });

  it('discards a canceled write before probing the output', async () => {
    const jobId = 'cancel-write';
    const job = start(jobId, async ({ publish }) => {
      const writing = publish();
      runner.cancel(jobId);
      return writing;
    });
    const { frames } = attach(jobId);
    expect(frames).toEqual([{ type: 'status', phase: 'submit', message: 'Submitting to Example…' }]);
    expect(await job.settled).toBe(false);
    expect(job.entry.controller.signal.aborted).toBe(true);
    expect(cancelRemote).toHaveBeenCalledExactlyOnceWith(job.entry);
    expect(media.probe).not.toHaveBeenCalled();
    await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
    expect(await loadHistory()).toEqual([]);
    expectFailed(jobId, 'Canceled');
    expect(frames.at(-1)).toEqual({ type: 'error', error: 'Canceled' });
  });

  it('discards an output when cancellation arrives during geometry probing', async () => {
    const jobId = 'cancel-probe';
    const probing = Promise.withResolvers();
    const geometryReady = Promise.withResolvers();
    media.probe.mockImplementation((path) => {
      probing.resolve(path);
      return geometryReady.promise;
    });
    const job = start(jobId, ({ publish }) => publish());
    try {
      const stagedPath = await probing.promise;
      expect(stagedPath.startsWith(PATHS.videos + sep)).toBe(false);
      await expect(readFile(stagedPath)).resolves.toEqual(bytes);
      await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
      expect(runner.cancel(jobId)).toBe(true);
    } finally {
      geometryReady.resolve(geometry);
      await job.settled;
    }
    expect(await job.settled).toBe(false);
    await expect(readFile(await probing.promise)).rejects.toMatchObject(missing);
    expect(cancelRemote).toHaveBeenCalledExactlyOnceWith(job.entry);
    await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
    expect(await loadHistory()).toEqual([]);
    expectFailed(jobId, 'Canceled');
  });

  it('rechecks cancellation during staged-input cleanup and preserves paths outside the uploads root', async () => {
    const jobId = 'cancel-cleanup';
    const nested = join(PATHS.uploads, 'nested');
    const staged = join(nested, 'staged.png');
    const another = join(PATHS.uploads, 'another.png');
    const gallery = join(PATHS.data, 'gallery.png');
    const siblingDir = `${PATHS.uploads}-archive`;
    const sibling = join(siblingDir, 'archived.png');
    await mkdir(nested, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await Promise.all([
      writeFile(staged, 'staged'), writeFile(another, 'another'),
      writeFile(gallery, 'keep gallery'), writeFile(sibling, 'keep archive'),
    ]);
    const traverse = `${PATHS.uploads}${sep}..${sep}${basename(gallery)}`;
    const canceled = vi.fn(() => runner.cancel(jobId));
    const job = start(jobId, ({ publish }) => publish({
      // The next statement in publish starts the real unlink. This microtask
      // runs during that await, before the filesystem completion can resume it.
      onMeasured: () => queueMicrotask(canceled),
    }), [staged, PATHS.uploads, another, staged, traverse, sibling, join(PATHS.uploads, 'missing.png')]);

    expect(await job.settled).toBe(false);
    expect(canceled).toHaveReturnedWith(true);
    expect(cancelRemote).toHaveBeenCalledExactlyOnceWith(job.entry);
    await expect(readFile(staged)).rejects.toMatchObject(missing);
    await expect(readFile(another)).rejects.toMatchObject(missing);
    await expect(readFile(gallery, 'utf8')).resolves.toBe('keep gallery');
    await expect(readFile(sibling, 'utf8')).resolves.toBe('keep archive');
    await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
    expect(await loadHistory()).toEqual([]);
    expectFailed(jobId, 'Canceled');
  });

  it('abandons a pre-commit failure and removes the unpublished output and staged input', async () => {
    const jobId = 'pre-commit';
    const staged = join(PATHS.uploads, 'pre-commit.png');
    await writeFile(staged, 'staged');
    media.probe.mockRejectedValueOnce(new ServerError('measurement failed', { code: 'PROBE_FAILED' }));
    const job = start(jobId, ({ publish }) => publish(), [staged]);

    await job.settled;
    expect(abandonRemote).toHaveBeenCalledExactlyOnceWith(job.entry);
    expect(cancelRemote).not.toHaveBeenCalled();
    await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
    await expect(readFile(staged)).rejects.toMatchObject(missing);
    expect(await loadHistory()).toEqual([]);
    expectFailed(jobId, 'Example video generation failed: measurement failed', { code: 'PROBE_FAILED' });
  });

  it('keeps faststart bytes private through a backup cut and installs them with history', async () => {
    const optimized = Buffer.from('faststart');
    media.optimize.mockImplementationOnce(path => writeFile(path, optimized));
    const release = await acquireBackupSnapshotCut();
    const job = start('waiting', ({ publish }) => publish());
    try {
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBe(1));
      const stagedPath = media.optimize.mock.calls[0][0];
      expect(stagedPath).toBe(media.probe.mock.calls[0][0]);
      await expect(readFile(stagedPath)).resolves.toEqual(optimized);
      await expect(readFile(job.outputPath)).rejects.toMatchObject(missing);
      expect(media.thumbnail).not.toHaveBeenCalled();
      expect(await loadHistory()).toEqual([]);
    } finally {
      release();
      await job.settled;
    }
    await expect(readFile(job.outputPath)).resolves.toEqual(optimized);
    expect(await loadHistory()).toMatchObject([{ id: 'waiting' }]);
  });

  it('uses a temporary sibling when crossing volumes and rolls back inside admission on failure', async () => {
    const rename = vi.spyOn(files, 'renameGuarded').mockRejectedValueOnce(Object.assign(new Error('cross-device'), { code: 'EXDEV' }));
    const unlink = files.unlinkGuarded;
    const remove = vi.spyOn(files, 'unlinkGuarded');
    const admitted = [];
    remove.mockImplementation(async path => {
      admitted.push(holdsBackupAssetPublication());
      return unlink(path);
    });
    const poster = join(PATHS.videoThumbnails, 'rollback.jpg');
    media.thumbnail.mockImplementationOnce(async path => {
      await mkdir(PATHS.videoThumbnails, { recursive: true });
      await writeFile(poster, 'partial');
      await expect(readFile(path)).resolves.toEqual(bytes);
      throw new Error('thumbnail failed');
    });
    const job = start('rollback', ({ publish }) => publish());
    await job.settled;
    expectFailed('rollback', 'Example video generation failed: thumbnail failed');
    const [temp, destination] = rename.mock.calls[1];
    expect(basename(temp)).toMatch(/^\.media-copy-.*\.tmp$/);
    expect(destination).toBe(job.outputPath);
    expect(remove).toHaveBeenCalledWith(job.outputPath);
    expect(admitted.every(Boolean)).toBe(true);
    for (const path of [temp, job.outputPath, poster]) await expect(readFile(path)).rejects.toMatchObject(missing);
    expect(await loadHistory()).toEqual([]);
  });

  it('retains committed output and history when publication notification throws', async () => {
    const jobId = 'post-commit';
    const emit = videoGenEvents.emit.bind(videoGenEvents);
    vi.spyOn(videoGenEvents, 'emit').mockImplementation((type, ...args) => {
      if (type === 'completed') throw new Error('notification failed');
      return emit(type, ...args);
    });
    const job = start(jobId, ({ publish }) => publish());

    await job.settled;
    expect(abandonRemote).toHaveBeenCalledExactlyOnceWith(job.entry);
    await expect(readFile(job.outputPath)).resolves.toEqual(bytes);
    expect(await loadHistory()).toEqual([expect.objectContaining({ id: jobId, ...geometry })]);
    expectFailed(jobId, 'Example video generation failed: notification failed');
  });

  it.each(['output', 'staged input'])('marks the media reservation and current operation unsettled when %s cleanup fails', async (stage) => {
    const jobId = `cleanup-refused-${stage.replace(' ', '-')}`;
    const staged = join(PATHS.uploads, jobId);
    const outputCleanup = stage === 'output';
    // Refuse the private stage removal or make the staged input a directory that unlink rejects.
    if (outputCleanup) {
      vi.spyOn(files, 'rmGuarded').mockRejectedValueOnce(Object.assign(new Error('cleanup denied'), { code: 'EACCES' }));
    } else await mkdir(staged);
    const mediaPermit = maintenance.admit('media', jobId);
    const currentPermit = maintenance.admit('app-operation', 'fixture');
    const otherPermit = maintenance.admit('media', 'unrelated');
    const job = currentPermit.run(() => start(jobId, async ({ stageOutput, finishFailure, fail }) => {
      if (!outputCleanup) return finishFailure('Provider rejected the render');
      await stageOutput();
      return fail(new Error('provider rejected the render'));
    }, [staged]));

    try {
      await job.settled;
      const rows = maintenance.operations();
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: mediaPermit.id, unsettled: true, uncertaintyStamp: expect.any(String) }),
        expect.objectContaining({ id: currentPermit.id, unsettled: true, uncertaintyStamp: expect.any(String) }),
      ]));
      expect(rows.find((row) => row.id === otherPermit.id)).not.toHaveProperty('unsettled');
      expectFailed(jobId, outputCleanup ? 'Example video generation failed: provider rejected the render' : 'Provider rejected the render');
    } finally {
      if (outputCleanup) await files.rmGuarded(...files.rmGuarded.mock.calls[0]);
      await Promise.all([mediaPermit.finish(), currentPermit.finish(), otherPermit.finish()]);
    }
  });

  it('publishes measured history, clears active requests and replays completion until SSE cleanup', async () => {
    const jobId = 'complete';
    const job = start(jobId, ({ publish }) => publish({ actualSeed: 7 }));
    expect(job.descriptor).toEqual({
      jobId, filename: `${jobId}.mp4`, path: `/data/videos/${jobId}.mp4`,
      generationId: jobId, mode: 'example', status: 'running',
    });
    expect(runner.getActiveJobs()).toMatchObject([{ generationId: jobId }]);
    const live = attach(jobId);
    expect(await job.settled).toBe(true);
    const result = { filename: job.descriptor.filename, path: job.descriptor.path, thumbnail: null };
    expect(completed).toHaveBeenCalledExactlyOnceWith({ generationId: jobId, ...result });
    expect(failed).not.toHaveBeenCalled();
    expect(runner.getActiveJobs()).toEqual([]);
    expect(runner.cancel(jobId)).toBe(false);
    expect(abandonRemote).not.toHaveBeenCalled();
    await expect(readFile(job.outputPath)).resolves.toEqual(bytes);
    expect(await loadHistory()).toEqual([expect.objectContaining({ id: jobId, ...geometry })]);

    const late = attach(jobId);
    const terminal = { type: 'complete', result: { ...result, seed: 7 } };
    expect(live.frames.at(-1)).toEqual(terminal);
    expect(late.frames).toEqual([terminal]);
    await vi.advanceTimersByTimeAsync(SSE_CLEANUP_DELAY_MS);
    expect(live.client.end).toHaveBeenCalledOnce();
    expect(late.client.end).toHaveBeenCalledOnce();
    expect(runner.attachSseClient(jobId, late.client)).toBe(false);
  });
});

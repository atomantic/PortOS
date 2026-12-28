import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-fal-upscale-'),
}));

const mocks = vi.hoisted(() => ({
  enqueueJob: vi.fn(),
  getSettings: vi.fn(),
  getHistoryItem: vi.fn(),
  mutateVideoHistory: vi.fn(),
  planUpscaleHistoryItem: vi.fn(),
  hostFalDataUri: vi.fn(),
  submitFalRequest: vi.fn(),
  awaitFalCompletion: vi.fn(),
  readCompletedFalResult: vi.fn(),
  cancelFalRequest: vi.fn(),
  deleteFalRequestPayloads: vi.fn(),
  finalizeUpscaleOutput: vi.fn(),
  probeVideoStreamInfo: vi.fn(),
  probeVideoDuration: vi.fn(),
  generateThumbnail: vi.fn(),
  stripMediaContainerMetadata: vi.fn(async (src, dst) => { await copyFile(src, dst); await chmod(dst, 0o600); return dst; }),
}));

vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock('../settings.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('./history.js', () => ({ getHistoryItem: mocks.getHistoryItem, mutateVideoHistory: mocks.mutateVideoHistory }));
vi.mock('./upscaleVideo.js', () => ({ planUpscaleHistoryItem: mocks.planUpscaleHistoryItem }));
vi.mock('./upscaleFfmpeg.js', () => ({ finalizeUpscaleOutput: mocks.finalizeUpscaleOutput }));
vi.mock('../falQueue.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    hostFalDataUri: mocks.hostFalDataUri,
    submitFalRequest: mocks.submitFalRequest,
    awaitFalCompletion: mocks.awaitFalCompletion,
    readCompletedFalResult: mocks.readCompletedFalResult,
    cancelFalRequest: mocks.cancelFalRequest,
    deleteFalRequestPayloads: mocks.deleteFalRequestPayloads,
  };
});
vi.mock('../../lib/ffmpeg.js', async (importOriginal) => ({
  ...(await importOriginal()),
  probeVideoStreamInfo: mocks.probeVideoStreamInfo,
  probeVideoDuration: mocks.probeVideoDuration,
  generateThumbnail: mocks.generateThumbnail,
  stripMediaContainerMetadata: mocks.stripMediaContainerMetadata,
}));

const { PATHS } = await import('../../lib/paths.js');
const { videoGenEvents } = await import('./events.js');
const { makeGenDispatcher, ensureSseEntry, resetSseForTests } = await import('../mediaJobQueue/sse.js');
const { createJobHandlers } = await import('../mediaJobQueue/jobLifecycle.js');
const { enqueueFalSeedvr2Upscale, runVideoUpscale, cancel } = await import('./falUpscaleJob.js');
const { planFalSeedvr2Target, estimateFalSeedvr2CostUsd, FAL_SEEDVR2_HISTORY_MODEL_ID } = await import('./upscalePlan.js');
const { renderSpendEntry } = await import('../../lib/musicVideo/musicVideoSpend.js');
const { isMeteredProjectRender } = await import('../musicVideo/render/renderSpend.js');
const { mediaJobExecutionLane } = await import('../../lib/generationModes.js');

const SOURCE_ID = '11111111-2222-4333-8444-555555555555';
const BASE_ITEM = {
  id: SOURCE_ID,
  filename: `${SOURCE_ID}.mp4`,
  prompt: 'Example clip',
  width: 854,
  height: 480,
  fps: 24,
  numFrames: 121,
  musicVideo: { projectId: 'mv-old', sceneId: 'mvs-old' },
};

const READY_PLAN = {
  id: SOURCE_ID,
  method: 'fal-seedvr2',
  alreadyUpscaled: false,
  source: { width: 854, height: 480, fps: 24, frameCount: 121, durationSeconds: 5.04, hasAudio: false },
  target: { width: 1920, height: 1088, frameCount: 121 },
  runtime: { id: 'fal-seedvr2', label: 'fal.ai SeedVR2', supported: true, installed: true, reason: null },
  estimatedCostUsd: 0.2528,
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetSseForTests();
  await mkdir(PATHS.videos, { recursive: true });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  await writeFile(join(PATHS.videos, `${SOURCE_ID}.mp4`), Buffer.from('source-mp4'));
  mocks.getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'fal-test-key' } } });
  mocks.getHistoryItem.mockResolvedValue(BASE_ITEM);
  mocks.planUpscaleHistoryItem.mockResolvedValue(READY_PLAN);
  mocks.enqueueJob.mockResolvedValue({ jobId: 'job-upscale-1', position: 1, status: 'queued' });
});

afterAll(() => cleanupTempDataRoots());

describe('fal SeedVR2 pricing & lane classification', () => {
  it('computes 1080p aspect-preserving dimensions, $0.001/MP cost, and cloud lane routing', () => {
    const target = planFalSeedvr2Target({ width: 854, height: 480, frameCount: 121, targetResolution: '1080p' });
    expect(target).toEqual({ width: 1920, height: 1088, frameCount: 121 });
    expect(estimateFalSeedvr2CostUsd(target)).toBe(0.2528);
    expect(mediaJobExecutionLane({ kind: 'video-upscale', mode: 'fal' })).toBe('cloud');
  });
});

describe('enqueueFalSeedvr2Upscale', () => {
  it('refuses already-upscaled clips, a missing FAL_KEY and a shot without a price before queueing', async () => {
    mocks.planUpscaleHistoryItem.mockResolvedValueOnce({ ...READY_PLAN, alreadyUpscaled: true });
    await expect(enqueueFalSeedvr2Upscale(SOURCE_ID)).rejects.toMatchObject({ code: 'ALREADY_UPSCALED', status: 400 });

    mocks.planUpscaleHistoryItem.mockResolvedValueOnce({
      ...READY_PLAN,
      runtime: { ...READY_PLAN.runtime, installed: false, reason: 'Missing FAL_KEY' },
    });
    await expect(enqueueFalSeedvr2Upscale(SOURCE_ID)).rejects.toMatchObject({ code: 'FAL_KEY_MISSING', status: 400 });

    // A shot upscale counts against the project's spend, so it needs a price.
    mocks.planUpscaleHistoryItem.mockResolvedValueOnce({ ...READY_PLAN, estimatedCostUsd: null });
    await expect(enqueueFalSeedvr2Upscale(SOURCE_ID, { musicVideo: { projectId: 'mv-1', sceneId: 'shot-1' } })).rejects.toMatchObject({ code: 'UPSCALE_GEOMETRY_UNKNOWN', status: 422 });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it('queues on the cloud fal lane with estimated cost and explicit Music Video attribution', async () => {
    const res = await enqueueFalSeedvr2Upscale(SOURCE_ID, {
      targetResolution: '1080p',
      musicVideoProjectId: 'mv-v2',
      sceneId: 'mvs-75',
    });
    expect(res.jobId).toBe('job-upscale-1');
    expect(mocks.enqueueJob).toHaveBeenCalledWith({
      kind: 'video-upscale',
      params: expect.objectContaining({
        mode: 'fal',
        upscaleMethod: 'fal-seedvr2',
        historyId: SOURCE_ID,
        sourceFilename: BASE_ITEM.filename,
        targetResolution: '1080p',
        estimatedCostUsd: 0.2528,
        musicVideoCostUsd: 0.2528,
        musicVideoCostModelId: FAL_SEEDVR2_HISTORY_MODEL_ID,
        musicVideoProjectId: 'mv-v2',
        musicVideo: { projectId: 'mv-v2', sceneId: 'mvs-75', tier: 'final' },
      }),
    });
  });

  it('inherits source Music Video attribution without leaking its scene to another explicit project', async () => {
    await enqueueFalSeedvr2Upscale(SOURCE_ID, { targetResolution: '1080p' });
    expect(mocks.enqueueJob).toHaveBeenLastCalledWith({
      kind: 'video-upscale',
      params: expect.objectContaining({
        musicVideoProjectId: 'mv-old',
        musicVideo: { projectId: 'mv-old', sceneId: 'mvs-old', tier: 'final' },
      }),
    });

    await enqueueFalSeedvr2Upscale(SOURCE_ID, { targetResolution: '1080p', musicVideoProjectId: 'mv-new' });
    expect(mocks.enqueueJob).toHaveBeenLastCalledWith({
      kind: 'video-upscale',
      params: expect.objectContaining({
        musicVideoProjectId: 'mv-new',
        musicVideo: { projectId: 'mv-new', tier: 'final' },
      }),
    });
  });
});

describe('runVideoUpscale & spend accounting', () => {
  it('refuses cancel once the history write has begun, so a published row never reports canceling', async () => {
    mocks.probeVideoStreamInfo
      .mockResolvedValueOnce({ width: 854, height: 480, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1936, height: 1088, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1936, height: 1088, fps: 24, frameCount: 121 });
    mocks.probeVideoDuration.mockResolvedValue(5.041667);
    mocks.generateThumbnail.mockResolvedValue('thumb.jpg');
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-publish',
      status_url: 'https://queue.fal.run/status/publish',
      response_url: 'https://queue.fal.run/response/publish',
      cancel_url: 'https://queue.fal.run/cancel/publish',
    });
    mocks.awaitFalCompletion.mockResolvedValueOnce({ outcome: 'completed' });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('upscaled-mp4').buffer);
    mocks.finalizeUpscaleOutput.mockImplementation(async (_raw, dest) => {
      await writeFile(dest, Buffer.from('final-mp4'));
      return { ok: true };
    });
    // Attempt a cancel from inside the history write, the window the publish boundary must close.
    let cancelDuringWrite;
    mocks.mutateVideoHistory.mockImplementation(async (fn) => {
      cancelDuringWrite = cancel('job-publish-window');
      fn([]);
    });

    const entry = await runVideoUpscale({ jobId: 'job-publish-window', historyId: SOURCE_ID, targetResolution: '1080p' });

    expect(cancelDuringWrite).toBe(false);
    expect(entry).toMatchObject({ upscaledFrom: SOURCE_ID, upscaleMethod: 'fal-seedvr2' });
  });

  it('uploads, upscales via SeedVR2, records history + cost + Music Video tag, and counts in renderSpend', async () => {
    mocks.probeVideoStreamInfo
      .mockResolvedValueOnce({ width: 854, height: 480, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1936, height: 1088, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1936, height: 1088, fps: 24, frameCount: 121 });
    mocks.probeVideoDuration.mockResolvedValue(5.041667);
    mocks.generateThumbnail.mockResolvedValue('thumb.jpg');
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-1',
      status_url: 'https://queue.fal.run/status/1',
      response_url: 'https://queue.fal.run/response/1',
      cancel_url: 'https://queue.fal.run/cancel/1',
    });
    mocks.awaitFalCompletion.mockImplementationOnce(async ({ onStatus }) => {
      onStatus?.('IN_QUEUE');
      onStatus?.('IN_PROGRESS');
      return { outcome: 'completed' };
    });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('upscaled-mp4').buffer);
    mocks.finalizeUpscaleOutput.mockImplementation(async (_raw, dest) => {
      await writeFile(dest, Buffer.from('final-mp4'));
      return { ok: true };
    });
    let history = [];
    mocks.mutateVideoHistory.mockImplementation(async (fn) => { history = fn(history); });

    const job = { id: 'job-upscale-1', kind: 'video-upscale', status: 'running', progress: 0, statusMsg: 'Starting' };
    const sseEntry = ensureSseEntry(job.id);
    const sseFrames = [];
    sseEntry.clients.push({ write: (chunk) => sseFrames.push(JSON.parse(chunk.slice(6))), end: () => {} });
    const statusMsgs = [];
    const handlers = createJobHandlers(job, {
      sseEntry, permit: {}, terminate: async () => {}, enqueueJob: vi.fn(), stopWatchdog: () => {},
    });
    const dispatcher = makeGenDispatcher(videoGenEvents, job, {
      ...handlers,
      progress: (payload) => {
        handlers.progress(payload);
        statusMsgs.push(job.statusMsg);
      },
    }, 'Upscaling');
    dispatcher.attach();
    const completed = [];
    const onCompleted = (payload) => completed.push(payload);
    videoGenEvents.on('completed', onCompleted);
    try {
      const entry = await runVideoUpscale({
        jobId: 'job-upscale-1',
        historyId: SOURCE_ID,
        targetResolution: '1080p',
        musicVideo: { projectId: 'mv-v2', sceneId: 'mvs-75', tier: 'final' },
      });

      const expectedMessages = [
        'Uploading clip to fal.ai…',
        'Queued on fal.ai SeedVR2…',
        'Upscaling on fal.ai SeedVR2…',
        'Downloading upscaled clip…',
      ];
      expect(statusMsgs).toEqual(expectedMessages);
      expect(job.statusMsg).toBe('Downloading upscaled clip…');
      expect(sseFrames.map((f) => f.message)).toEqual(expectedMessages);

      expect(mocks.submitFalRequest).toHaveBeenCalledWith({
        apiKey: 'fal-test-key',
        modelId: 'fal-ai/seedvr/upscale/video',
        body: {
          video_url: 'https://fal.media/example-input.mp4',
          upscale_mode: 'target',
          target_resolution: '1080p',
          noise_scale: 0.1,
        },
        signal: expect.any(AbortSignal),
      });
      expect(mocks.awaitFalCompletion).toHaveBeenCalledWith(expect.objectContaining({
        queueTimeoutMs: 30 * 60_000,
        timeoutMs: 15 * 60_000,
      }));
      expect(entry).toMatchObject({
        upscaledFrom: SOURCE_ID,
        upscaleMethod: 'fal-seedvr2',
        upscaleRuntime: 'fal-seedvr2',
        modelId: FAL_SEEDVR2_HISTORY_MODEL_ID,
        width: 1936,
        height: 1088,
        numFrames: 121,
        estimatedCostUsd: 0.2549,
        falRequestId: 'fal-req-1',
        musicVideo: { projectId: 'mv-v2', sceneId: 'mvs-75' },
      });
      expect(history).toHaveLength(1);
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ generationId: 'job-upscale-1', id: entry.id });
      expect(cancel('job-upscale-1')).toBe(false);

      // Verify the completed job feeds Music Video spend accounting under the fal lane.
      const completedJob = {
        id: 'job-upscale-1',
        kind: 'video-upscale',
        params: { mode: 'fal', musicVideoProjectId: 'mv-v2', musicVideo: { projectId: 'mv-v2', sceneId: 'mvs-75' } },
        result: completed[0],
      };
      expect(isMeteredProjectRender(completedJob)).toBe(true);
      expect(renderSpendEntry({
        job: completedJob,
        estimatedUsd: entry.estimatedCostUsd,
        modelId: entry.modelId,
        assetId: entry.id,
        at: '2026-01-01T00:00:00.000Z',
      })).toMatchObject({
        projectId: 'mv-v2',
        lane: 'fal',
        mediaKind: 'video',
        assetId: entry.id,
        usd: 0.2549,
        modelId: FAL_SEEDVR2_HISTORY_MODEL_ID,
      });
    } finally {
      dispatcher.detach();
      videoGenEvents.off('completed', onCompleted);
    }
  });

  it.each([
    [{ filename: 'replacement.mp4' }, /replaced/],
    [{ upscaledFrom: 'another-clip' }, /already-upscaled/],
  ])('refuses a changed queued source (%j) before contacting fal.ai', async (change, message) => {
    await enqueueFalSeedvr2Upscale(SOURCE_ID);
    const params = mocks.enqueueJob.mock.lastCall[0].params;
    mocks.getHistoryItem.mockResolvedValueOnce({ ...BASE_ITEM, ...change });
    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    try {
      await expect(runVideoUpscale({ ...params, jobId: 'queued-upscale' })).resolves.toBeNull();
      expect(failed).toHaveBeenCalledWith({ generationId: 'queued-upscale', error: expect.stringMatching(message) });
      expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
    } finally {
      videoGenEvents.off('failed', failed);
    }
  });

  it('returns synchronous false when absent or already terminal', () => {
    expect(cancel('nonexistent-upscale-job')).toBe(false);
  });

  it('cancels synchronously during getSettings() before upload or submission', async () => {
    const settingsGate = Promise.withResolvers();
    mocks.getSettings.mockReturnValueOnce(settingsGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const log = vi.spyOn(console, 'log');
    const errorLog = vi.spyOn(console, 'error');
    try {
      const pending = runVideoUpscale({ jobId: 'job-cancel-settings', historyId: SOURCE_ID });
      expect(cancel('job-cancel-settings')).toBe(true);
      settingsGate.resolve({ videoGen: { fal: { apiKey: 'fal-test-key' } } });

      expect(await pending).toBeNull();
      expect(mocks.getHistoryItem).not.toHaveBeenCalled();
      expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-cancel-settings', error: 'Canceled while running' });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🛑 .*canceled/));
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-cancel-settings')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      log.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('cancels before submitFalRequest when aborted during upload', async () => {
    const uploadGate = Promise.withResolvers();
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 121 });
    mocks.hostFalDataUri.mockReturnValueOnce(uploadGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const errorLog = vi.spyOn(console, 'error');
    try {
      const pending = runVideoUpscale({ jobId: 'job-cancel-upload', historyId: SOURCE_ID });
      await vi.waitFor(() => expect(mocks.hostFalDataUri).toHaveBeenCalledOnce());
      expect(cancel('job-cancel-upload')).toBe(true);
      // Even if the upload resolves instead of rejecting on abort, entry.aborted blocks submission.
      uploadGate.resolve('https://fal.media/example-input.mp4');

      expect(await pending).toBeNull();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-cancel-upload', error: 'Canceled while running' });
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-cancel-upload')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      errorLog.mockRestore();
    }
  });

  it('cancels remotely if aborted while submitFalRequest resolves a receipt', async () => {
    const submitGate = Promise.withResolvers();
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 121 });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockReturnValueOnce(submitGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    try {
      const pending = runVideoUpscale({ jobId: 'job-cancel-submit-race', historyId: SOURCE_ID });
      await vi.waitFor(() => expect(mocks.submitFalRequest).toHaveBeenCalledOnce());
      expect(cancel('job-cancel-submit-race')).toBe(true);
      mocks.cancelFalRequest.mockClear();
      submitGate.resolve({
        request_id: 'fal-req-race',
        status_url: 'https://queue.fal.run/status/race',
        response_url: 'https://queue.fal.run/response/race',
        cancel_url: 'https://queue.fal.run/cancel/race',
      });

      expect(await pending).toBeNull();
      expect(mocks.awaitFalCompletion).not.toHaveBeenCalled();
      expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
      expect(mocks.cancelFalRequest).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'fal-test-key',
        cancelUrl: 'https://queue.fal.run/cancel/race',
        aborted: true,
      }));
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-cancel-submit-race', error: 'Canceled while running' });
    } finally {
      videoGenEvents.off('failed', failed);
    }
  });

  it('cancels an active in-flight upscale locally and remotely', async () => {
    let resolvePoll;
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 121 });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-2',
      status_url: 'https://queue.fal.run/status/2',
      response_url: 'https://queue.fal.run/response/2',
      cancel_url: 'https://queue.fal.run/cancel/2',
    });
    mocks.awaitFalCompletion.mockImplementation(() => new Promise((resolve) => { resolvePoll = resolve; }));

    const pending = runVideoUpscale({ jobId: 'job-cancel-1', historyId: SOURCE_ID });
    await vi.waitFor(() => expect(mocks.awaitFalCompletion).toHaveBeenCalledOnce());
    expect(cancel('job-cancel-1')).toBe(true);
    expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
    const log = vi.spyOn(console, 'log');
    const errorLog = vi.spyOn(console, 'error');
    try {
      resolvePoll({ outcome: 'canceled' });
      expect(await pending).toBeNull();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🛑 .*canceled/));
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-cancel-1')).toBe(false);
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('cancels remotely once on post-submit error when remoteTerminal is false', async () => {
    const events = [];
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 121 });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-err',
      status_url: 'https://queue.fal.run/status/err',
      response_url: 'https://queue.fal.run/response/err',
      cancel_url: 'https://queue.fal.run/cancel/err',
    });
    mocks.awaitFalCompletion.mockRejectedValueOnce(new Error('unexpected poll boom'));
    mocks.cancelFalRequest.mockImplementationOnce(async () => { events.push('cancelFalRequest'); });

    const onFailed = (payload) => events.push(['failed', payload]);
    videoGenEvents.once('failed', onFailed);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runVideoUpscale({ jobId: 'job-post-err', historyId: SOURCE_ID })).toBeNull();
      expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
      expect(mocks.cancelFalRequest).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'fal-test-key',
        cancelUrl: 'https://queue.fal.run/cancel/err',
        remoteTerminal: false,
      }));
      expect(events).toEqual([
        'cancelFalRequest',
        ['failed', { generationId: 'job-post-err', error: 'unexpected poll boom' }],
      ]);
      expect(cancel('job-post-err')).toBe(false);
    } finally {
      videoGenEvents.off('failed', onFailed);
      errorLog.mockRestore();
    }
  });

  it('skips remote cancel on post-submit error once remoteTerminal is true', async () => {
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 121 });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-done-err',
      status_url: 'https://queue.fal.run/status/done-err',
      response_url: 'https://queue.fal.run/response/done-err',
      cancel_url: 'https://queue.fal.run/cancel/done-err',
    });
    mocks.awaitFalCompletion.mockImplementationOnce(async ({ entry }) => {
      entry.remoteTerminal = true;
      return { outcome: 'completed' };
    });
    mocks.readCompletedFalResult.mockRejectedValueOnce(new Error('CDN download failed'));

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runVideoUpscale({ jobId: 'job-terminal-err', historyId: SOURCE_ID })).toBeNull();
      expect(mocks.cancelFalRequest).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith({
        generationId: 'job-terminal-err', remoteRequestOpen: true, error: expect.stringMatching(/^CDN download failed\. This render may be billed: look for fal-req-done-err in your fal\.ai account/),
      });
      expect(cancel('job-terminal-err')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      errorLog.mockRestore();
    }
  });
});

describe('falUpscaleJob deleteAfterDownload', () => {
  async function runCompletedUpscale(deleteAfterDownload) {
    let history = [];
    mocks.getSettings.mockResolvedValue({
      videoGen: { fal: { apiKey: 'fal-test-key' } },
      imageGen: { fal: { deleteAfterDownload } },
    });
    mocks.mutateVideoHistory.mockImplementation(async (fn) => { history = fn(history); });
    mocks.getHistoryItem.mockImplementation(async (id) => (id === SOURCE_ID ? BASE_ITEM : history.find((h) => h.id === id) ?? null));
    mocks.probeVideoStreamInfo
      .mockResolvedValueOnce({ width: 854, height: 480, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1920, height: 1088, fps: 24, frameCount: 121 })
      .mockResolvedValueOnce({ width: 1920, height: 1088, fps: 24, frameCount: 121 });
    mocks.probeVideoDuration.mockResolvedValue(5.0);
    mocks.generateThumbnail.mockResolvedValue('thumb.jpg');
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-del',
      status_url: 'https://queue.fal.run/status/del',
      response_url: 'https://queue.fal.run/response/del',
      cancel_url: 'https://queue.fal.run/cancel/del',
    });
    mocks.awaitFalCompletion.mockResolvedValueOnce({ outcome: 'completed' });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('upscaled-mp4').buffer);
    mocks.finalizeUpscaleOutput.mockImplementationOnce(async (_raw, dest) => {
      await writeFile(dest, Buffer.from('final-mp4'));
      return { ok: true };
    });

    const completed = vi.fn();
    videoGenEvents.once('completed', completed);
    try {
      const entry = await runVideoUpscale({ jobId: 'job-upscale-del', historyId: SOURCE_ID });
      return { entry, history, completed };
    } finally {
      videoGenEvents.off('completed', completed);
    }
  }

  it('skips remote deletion when imageGen.fal.deleteAfterDownload is disabled', async () => {
    const { entry, history } = await runCompletedUpscale(false);
    expect(entry).toMatchObject({ falRequestId: 'fal-req-del' });
    await vi.waitFor(() => expect(mocks.getSettings).toHaveBeenCalledTimes(2));
    expect(mocks.deleteFalRequestPayloads).not.toHaveBeenCalled();
    expect(history[0].falDeletedAt).toBeUndefined();
  });

  it('triggers remote deletion when imageGen.fal.deleteAfterDownload is enabled', async () => {
    mocks.deleteFalRequestPayloads.mockResolvedValueOnce({ deleted: true });
    const { entry, history } = await runCompletedUpscale(true);
    expect(entry).toMatchObject({ falRequestId: 'fal-req-del' });
    await vi.waitFor(() => expect(history[0]?.falDeletedAt).toEqual(expect.any(String)));
    expect(mocks.deleteFalRequestPayloads).toHaveBeenCalledExactlyOnceWith({
      apiKey: 'fal-test-key',
      requestId: 'fal-req-del',
    });
  });

  it('completes locally without throwing when remote deletion fails', async () => {
    mocks.deleteFalRequestPayloads.mockRejectedValueOnce(new Error('fal delete failed'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { entry, history, completed } = await runCompletedUpscale(true);
      expect(entry).toMatchObject({ falRequestId: 'fal-req-del' });
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ generationId: 'job-upscale-del', id: entry.id }));
      await vi.waitFor(() => expect(mocks.deleteFalRequestPayloads).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('fal delete-after-download failed')));
      expect(history[0].falDeletedAt).toBeUndefined();
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe('falUpscaleJob temp file permissions', () => {
  it('writes downloaded MP4 inside a 0700 mkdtemp directory at 0600 and removes it in finally', async () => {
    let rawDir = null;
    let rawDirMode = null;
    let rawFileMode = null;

    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 1920, height: 1088, fps: 24, frameCount: 121 });
    mocks.probeVideoDuration.mockResolvedValue(5.04);
    mocks.generateThumbnail.mockResolvedValue('upscale-thumb.jpg');
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-req-perm',
      status_url: 'https://queue.fal.run/status/perm',
      response_url: 'https://queue.fal.run/response/perm',
      cancel_url: 'https://queue.fal.run/cancel/perm',
    });
    mocks.awaitFalCompletion.mockResolvedValueOnce({ outcome: 'completed' });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('upscaled-mp4').buffer);
    mocks.finalizeUpscaleOutput.mockImplementationOnce(async (rawPath, dest) => {
      rawDir = dirname(rawPath);
      rawDirMode = (await stat(rawDir)).mode & 0o777;
      rawFileMode = (await stat(rawPath)).mode & 0o777;
      await writeFile(dest, Buffer.from('final-mp4'));
      return { ok: true };
    });
    mocks.mutateVideoHistory.mockImplementationOnce(async (fn) => fn([]));

    const entry = await runVideoUpscale({ jobId: 'job-upscale-tmp-perm', historyId: SOURCE_ID });

    expect(entry).toBeTruthy();
    expect(rawDir).not.toBe(tmpdir());
    expect(rawDir.startsWith(join(tmpdir(), 'portos-fal-upscale-'))).toBe(true);
    if (process.platform !== 'win32') {
      expect(rawDirMode).toBe(0o700);
      expect(rawFileMode).toBe(0o600);
    }
    expect(existsSync(rawDir)).toBe(false);
  });
});

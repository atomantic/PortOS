import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { HOUSE_RULES_ADDITION_ID } from '../../lib/productionRules/houseRules.js';
import { CHECK_AGAIN } from '../../lib/provider/remoteMediaJobPoll.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-fal-erase-'),
}));

const mocks = vi.hoisted(() => ({
  enqueueJob: vi.fn(),
  getSettings: vi.fn(),
  getHistoryItem: vi.fn(),
  mutateVideoHistory: vi.fn(),
  hostFalDataUri: vi.fn(),
  submitFalRequest: vi.fn(),
  awaitFalCompletion: vi.fn(),
  readCompletedFalResult: vi.fn(),
  cancelFalRequest: vi.fn(),
  deleteFalRequestPayloads: vi.fn(),
  extractSegmentVideo: vi.fn(),
  renderMaskVideo: vi.fn(),
  finalizeEraseOutput: vi.fn(),
  probeVideoStreamInfo: vi.fn(),
  probeVideoDuration: vi.fn(),
  generateThumbnail: vi.fn(),
  stripMediaContainerMetadata: vi.fn(async (src, dst) => { await copyFile(src, dst); await chmod(dst, 0o600); return dst; }),
}));

vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob: mocks.enqueueJob }));
vi.mock('../settings.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('./history.js', () => ({ getHistoryItem: mocks.getHistoryItem, mutateVideoHistory: mocks.mutateVideoHistory }));
vi.mock('./eraseFfmpeg.js', () => ({
  extractSegmentVideo: mocks.extractSegmentVideo,
  renderMaskVideo: mocks.renderMaskVideo,
  finalizeEraseOutput: mocks.finalizeEraseOutput,
}));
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
const { enqueueFalVideoErase, runVideoErase, cancel } = await import('./falEraseJob.js');

const SOURCE_ID = '22222222-3333-4444-8555-666666666666';
const BASE_ITEM = {
  id: SOURCE_ID,
  filename: `${SOURCE_ID}.mp4`,
  prompt: 'Example street scene',
  width: 854,
  height: 480,
  fps: 24,
  numFrames: 96,
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetSseForTests();
  await mkdir(PATHS.videos, { recursive: true });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  await writeFile(join(PATHS.videos, `${SOURCE_ID}.mp4`), Buffer.from('source-mp4'));
  mocks.getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'fal-test-key' } } });
  mocks.getHistoryItem.mockResolvedValue(BASE_ITEM);
  mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 96 });
  mocks.probeVideoDuration.mockResolvedValue(4.0);
  mocks.generateThumbnail.mockResolvedValue('erase-thumb.jpg');
});

afterAll(() => cleanupTempDataRoots());

describe('falEraseJob cancel contract and lifecycle', () => {
  it('returns synchronous false when absent or already terminal', () => {
    expect(cancel('nonexistent-erase-job')).toBe(false);
  });

  it('passes abort signal to submitFalRequest, publishes erased output, and clears active registry', async () => {
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-1',
      status_url: 'https://queue.fal.run/status/erase-1',
      response_url: 'https://queue.fal.run/response/erase-1',
      cancel_url: 'https://queue.fal.run/cancel/erase-1',
    });
    mocks.awaitFalCompletion.mockImplementationOnce(async ({ entry }) => {
      entry.remoteTerminal = true;
      return { outcome: 'completed' };
    });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-erase-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('erased-mp4').buffer);
    mocks.finalizeEraseOutput.mockImplementationOnce(async ({ outPath }) => {
      await writeFile(outPath, Buffer.from('final-erased-mp4'));
      return { ok: true };
    });
    let history = [];
    mocks.mutateVideoHistory.mockImplementationOnce(async (fn) => { history = fn(history); });

    const completed = vi.fn();
    videoGenEvents.once('completed', completed);
    try {
      const entry = await runVideoErase({
        jobId: 'job-erase-ok',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'boom mic',
      });

      expect(mocks.submitFalRequest).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'fal-test-key',
        modelId: 'fal-ai/void-video-inpainting',
        signal: expect.any(AbortSignal),
      }));
      expect(entry).toMatchObject({ erasedFrom: SOURCE_ID, falRequestId: 'fal-erase-1' });
      expect(history).toHaveLength(1);
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ generationId: 'job-erase-ok', id: entry.id }));
      expect(cancel('job-erase-ok')).toBe(false);
    } finally {
      videoGenEvents.off('completed', completed);
    }
  });

  it('fails closed before any fal.ai call when the staged mask is gone', async () => {
    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    try {
      expect(await runVideoErase({
        jobId: 'job-erase-mask-missing',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-bria',
        maskFilename: 'already-deleted-mask.png',
      })).toBeNull();
      expect(failed).toHaveBeenCalledWith({
        generationId: 'job-erase-mask-missing',
        error: expect.stringContaining('staged erase mask is no longer available'),
      });
      expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
    } finally {
      videoGenEvents.off('failed', failed);
    }
  });

  it('refuses to submit when no mask, keypoints or prompt names what to erase', async () => {
    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    try {
      expect(await runVideoErase({
        jobId: 'job-erase-no-target',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
      })).toBeNull();
      expect(failed).toHaveBeenCalledWith({
        generationId: 'job-erase-no-target',
        error: expect.stringContaining('Select a mask, keypoints or a prompt'),
      });
      expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
    } finally {
      videoGenEvents.off('failed', failed);
    }
  });

  it('cancels synchronously during getSettings() before upload or submission and cleans up staged mask', async () => {
    const stagingDir = join(PATHS.videos, '.erase-staging');
    await mkdir(stagingDir, { recursive: true });
    const stagedMask = join(stagingDir, 'staged-mask.png');
    await writeFile(stagedMask, Buffer.from('fake-mask'));

    const settingsGate = Promise.withResolvers();
    mocks.getSettings.mockReturnValueOnce(settingsGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const log = vi.spyOn(console, 'log');
    const errorLog = vi.spyOn(console, 'error');
    try {
      const pending = runVideoErase({
        jobId: 'job-erase-cancel-settings',
        historyId: SOURCE_ID,
        maskFilename: 'staged-mask.png',
      });
      expect(cancel('job-erase-cancel-settings')).toBe(true);
      settingsGate.resolve({ videoGen: { fal: { apiKey: 'fal-test-key' } } });

      expect(await pending).toBeNull();
      expect(mocks.getHistoryItem).not.toHaveBeenCalled();
      expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
      expect(existsSync(stagedMask)).toBe(false);
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-erase-cancel-settings', error: 'Canceled while running' });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🛑 .*canceled/));
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-erase-cancel-settings')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      log.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('cancels before submitFalRequest when aborted during upload', async () => {
    const uploadGate = Promise.withResolvers();
    mocks.hostFalDataUri.mockReturnValueOnce(uploadGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const errorLog = vi.spyOn(console, 'error');
    try {
      const pending = runVideoErase({
        jobId: 'job-erase-cancel-upload',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'tripod',
      });
      await vi.waitFor(() => expect(mocks.hostFalDataUri).toHaveBeenCalledOnce());
      expect(cancel('job-erase-cancel-upload')).toBe(true);
      uploadGate.resolve('https://fal.media/example-erase-input.mp4');

      expect(await pending).toBeNull();
      expect(mocks.submitFalRequest).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-erase-cancel-upload', error: 'Canceled while running' });
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-erase-cancel-upload')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      errorLog.mockRestore();
    }
  });

  it('cancels remotely if aborted while submitFalRequest resolves a receipt', async () => {
    const submitGate = Promise.withResolvers();
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockReturnValueOnce(submitGate.promise);

    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    try {
      const pending = runVideoErase({
        jobId: 'job-erase-cancel-submit-race',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'cable',
      });
      await vi.waitFor(() => expect(mocks.submitFalRequest).toHaveBeenCalledOnce());
      expect(cancel('job-erase-cancel-submit-race')).toBe(true);
      mocks.cancelFalRequest.mockClear();
      submitGate.resolve({
        request_id: 'fal-erase-race',
        status_url: 'https://queue.fal.run/status/erase-race',
        response_url: 'https://queue.fal.run/response/erase-race',
        cancel_url: 'https://queue.fal.run/cancel/erase-race',
      });

      expect(await pending).toBeNull();
      expect(mocks.awaitFalCompletion).not.toHaveBeenCalled();
      expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
      expect(mocks.cancelFalRequest).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'fal-test-key',
        cancelUrl: 'https://queue.fal.run/cancel/erase-race',
        aborted: true,
      }));
      expect(failed).toHaveBeenCalledWith({ generationId: 'job-erase-cancel-submit-race', error: 'Canceled while running' });
    } finally {
      videoGenEvents.off('failed', failed);
    }
  });

  it('cancels an active in-flight erase synchronously and triggers remote cancellation', async () => {
    let resolvePoll;
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-2',
      status_url: 'https://queue.fal.run/status/erase-2',
      response_url: 'https://queue.fal.run/response/erase-2',
      cancel_url: 'https://queue.fal.run/cancel/erase-2',
    });
    mocks.awaitFalCompletion.mockImplementationOnce(() => new Promise((resolve) => { resolvePoll = resolve; }));

    const pending = runVideoErase({
      jobId: 'job-erase-cancel-poll',
      historyId: SOURCE_ID,
      eraseMethod: 'fal-void',
      maskPrompt: 'sign',
    });
    await vi.waitFor(() => expect(mocks.awaitFalCompletion).toHaveBeenCalledOnce());
    expect(cancel('job-erase-cancel-poll')).toBe(true);
    expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
    const log = vi.spyOn(console, 'log');
    const errorLog = vi.spyOn(console, 'error');
    try {
      resolvePoll({ outcome: 'canceled' });
      expect(await pending).toBeNull();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🛑 .*canceled/));
      expect(errorLog).not.toHaveBeenCalled();
      expect(cancel('job-erase-cancel-poll')).toBe(false);
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('cancels remotely once on post-submit error when remoteTerminal is false', async () => {
    const events = [];
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-err',
      status_url: 'https://queue.fal.run/status/erase-err',
      response_url: 'https://queue.fal.run/response/erase-err',
      cancel_url: 'https://queue.fal.run/cancel/erase-err',
    });
    mocks.awaitFalCompletion.mockRejectedValueOnce(new Error('poll socket crashed'));
    mocks.cancelFalRequest.mockImplementationOnce(async () => { events.push('cancelFalRequest'); });

    const onFailed = (payload) => events.push(['failed', payload]);
    videoGenEvents.once('failed', onFailed);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runVideoErase({
        jobId: 'job-erase-post-err',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'cone',
      })).toBeNull();
      expect(mocks.cancelFalRequest).toHaveBeenCalledOnce();
      expect(mocks.cancelFalRequest).toHaveBeenCalledWith(expect.objectContaining({
        apiKey: 'fal-test-key',
        cancelUrl: 'https://queue.fal.run/cancel/erase-err',
        remoteTerminal: false,
      }));
      expect(events).toEqual([
        'cancelFalRequest',
        ['failed', { generationId: 'job-erase-post-err', error: 'poll socket crashed' }],
      ]);
      expect(cancel('job-erase-post-err')).toBe(false);
    } finally {
      videoGenEvents.off('failed', onFailed);
      errorLog.mockRestore();
    }
  });

  it('skips remote cancel on post-submit error once remoteTerminal is true', async () => {
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-done-err',
      status_url: 'https://queue.fal.run/status/erase-done-err',
      response_url: 'https://queue.fal.run/response/erase-done-err',
      cancel_url: 'https://queue.fal.run/cancel/erase-done-err',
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
      expect(await runVideoErase({
        jobId: 'job-erase-terminal-err',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'cone',
      })).toBeNull();
      expect(mocks.cancelFalRequest).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledWith({
        generationId: 'job-erase-terminal-err', remoteRequestOpen: true, error: expect.stringMatching(/^CDN download failed\. This render may be billed: look for fal-erase-done-err in your fal\.ai account/),
      });
      expect(cancel('job-erase-terminal-err')).toBe(false);
    } finally {
      videoGenEvents.off('failed', failed);
      errorLog.mockRestore();
    }
  });

  it('forwards phase messages through makeGenDispatcher into job.statusMsg and SSE frames', async () => {
    const stagingDir = join(PATHS.videos, '.erase-staging');
    await mkdir(stagingDir, { recursive: true });
    await writeFile(join(stagingDir, 'phase-mask.png'), Buffer.from('fake-mask'));
    mocks.extractSegmentVideo.mockImplementationOnce(async (_src, outPath) => {
      await writeFile(outPath, Buffer.from('seg-mp4'));
      return { ok: true };
    });
    mocks.renderMaskVideo.mockImplementationOnce(async (_mask, outPath) => {
      await writeFile(outPath, Buffer.from('mask-mp4'));
      return { ok: true };
    });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-phases',
      status_url: 'https://queue.fal.run/status/erase-phases',
      response_url: 'https://queue.fal.run/response/erase-phases',
      cancel_url: 'https://queue.fal.run/cancel/erase-phases',
    });
    mocks.awaitFalCompletion.mockImplementationOnce(async ({ entry, onStatus }) => {
      onStatus?.('IN_QUEUE');
      onStatus?.('IN_PROGRESS');
      entry.remoteTerminal = true;
      return { outcome: 'completed' };
    });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-erase-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('erased-mp4').buffer);
    mocks.finalizeEraseOutput.mockImplementationOnce(async ({ outPath }) => {
      await writeFile(outPath, Buffer.from('final-erased-mp4'));
      return { ok: true };
    });
    mocks.mutateVideoHistory.mockImplementationOnce(async (fn) => fn([]));

    const jobId = 'job-erase-phases';
    const job = { id: jobId, kind: 'video-erase', status: 'running', progress: 0, statusMsg: 'Starting' };
    const sseEntry = ensureSseEntry(jobId);
    const sseFrames = [];
    sseEntry.clients.push({ write: (chunk) => sseFrames.push(JSON.parse(chunk.slice(6))), end: () => {} });
    const statusMsgs = [];
    const handlers = createJobHandlers(job, {
      sseEntry, permit: {}, terminate: async () => {}, enqueueJob: vi.fn(), stopWatchdog: () => {},
    });
    const trackedHandlers = {
      ...handlers,
      progress: (payload) => {
        handlers.progress(payload);
        statusMsgs.push(job.statusMsg);
      },
    };
    const dispatcher = makeGenDispatcher(videoGenEvents, job, trackedHandlers, 'Erasing');
    dispatcher.attach();
    try {
      await runVideoErase({
        jobId,
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskFilename: 'phase-mask.png',
        startSec: 0,
        endSec: 2,
      });
    } finally {
      dispatcher.detach();
    }

    const expectedMessages = [
      'Extracting selected clip window…',
      'Rendering mask video…',
      'Uploading clip to fal.ai…',
      'Queued on fal.ai VOID Video Inpainting…',
      'Erasing on fal.ai VOID Video Inpainting…',
      'Downloading erased clip…',
      'Compositing and finalizing clip…',
    ];
    expect(statusMsgs).toEqual(expectedMessages);
    expect(job.statusMsg).toBe('Compositing and finalizing clip…');
    expect(sseFrames.map((f) => f.message)).toEqual(expectedMessages);
  });
});

describe('falEraseJob deleteAfterDownload', () => {
  async function runCompletedErase(deleteAfterDownload) {
    let history = [];
    mocks.getSettings.mockResolvedValue({
      videoGen: { fal: { apiKey: 'fal-test-key' } },
      imageGen: { fal: { deleteAfterDownload } },
    });
    mocks.mutateVideoHistory.mockImplementation(async (fn) => { history = fn(history); });
    mocks.getHistoryItem.mockImplementation(async (id) => (id === SOURCE_ID ? BASE_ITEM : history.find((h) => h.id === id) ?? null));
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-del',
      status_url: 'https://queue.fal.run/status/erase-del',
      response_url: 'https://queue.fal.run/response/erase-del',
      cancel_url: 'https://queue.fal.run/cancel/erase-del',
    });
    mocks.awaitFalCompletion.mockResolvedValueOnce({ outcome: 'completed' });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-erase-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('erased-mp4').buffer);
    mocks.finalizeEraseOutput.mockImplementationOnce(async ({ outPath }) => {
      await writeFile(outPath, Buffer.from('final-erased-mp4'));
      return { ok: true };
    });

    const completed = vi.fn();
    videoGenEvents.once('completed', completed);
    try {
      const entry = await runVideoErase({
        jobId: 'job-erase-del',
        historyId: SOURCE_ID,
        eraseMethod: 'fal-void',
        maskPrompt: 'boom mic',
      });
      return { entry, history, completed };
    } finally {
      videoGenEvents.off('completed', completed);
    }
  }

  it('skips remote deletion when imageGen.fal.deleteAfterDownload is disabled', async () => {
    const { entry, history } = await runCompletedErase(false);
    expect(entry).toMatchObject({ falRequestId: 'fal-erase-del' });
    await vi.waitFor(() => expect(mocks.getSettings).toHaveBeenCalledTimes(2));
    expect(mocks.deleteFalRequestPayloads).not.toHaveBeenCalled();
    expect(history[0].falDeletedAt).toBeUndefined();
  });

  it('triggers remote deletion when imageGen.fal.deleteAfterDownload is enabled', async () => {
    mocks.deleteFalRequestPayloads.mockResolvedValueOnce({ deleted: true });
    const { entry, history } = await runCompletedErase(true);
    expect(entry).toMatchObject({ falRequestId: 'fal-erase-del' });
    await vi.waitFor(() => expect(history[0]?.falDeletedAt).toEqual(expect.any(String)));
    expect(mocks.deleteFalRequestPayloads).toHaveBeenCalledExactlyOnceWith({
      apiKey: 'fal-test-key',
      requestId: 'fal-erase-del',
    });
  });

  it('completes locally without throwing when remote deletion fails', async () => {
    mocks.deleteFalRequestPayloads.mockRejectedValueOnce(new Error('fal delete failed'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { entry, history, completed } = await runCompletedErase(true);
      expect(entry).toMatchObject({ falRequestId: 'fal-erase-del' });
      expect(completed).toHaveBeenCalledWith(expect.objectContaining({ generationId: 'job-erase-del', id: entry.id }));
      await vi.waitFor(() => expect(mocks.deleteFalRequestPayloads).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('fal delete-after-download failed')));
      expect(history[0].falDeletedAt).toBeUndefined();
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe('falEraseJob staging and temp file permissions', () => {
  const VALID_MASK_DATA_URL = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64')}`;

  it('creates .erase-staging at 0700 and writes staged mask PNG at 0600', async () => {
    mocks.enqueueJob.mockResolvedValueOnce({ jobId: 'job-erase-perm', position: 1, status: 'queued' });
    await enqueueFalVideoErase(SOURCE_ID, {
      method: 'fal-void',
      maskDataUrl: VALID_MASK_DATA_URL,
    });

    const maskFilename = mocks.enqueueJob.mock.calls[0][0].params.maskFilename;
    expect(maskFilename).toMatch(/\.png$/);
    const stagingDir = join(PATHS.videos, '.erase-staging');
    const maskPath = join(stagingDir, maskFilename);
    if (process.platform !== 'win32') {
      expect((await stat(stagingDir)).mode & 0o777).toBe(0o700);
      expect((await stat(maskPath)).mode & 0o777).toBe(0o600);
    }
  });

  it('stores transient erase MP4s inside a 0700 mkdtemp directory with 0600 downloaded output and removes it in finally', async () => {
    const stagingDir = join(PATHS.videos, '.erase-staging');
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    const maskFilename = 'mask-perm-test.png';
    await writeFile(join(stagingDir, maskFilename), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { mode: 0o600 });

    let segDir = null;
    let maskDir = null;
    let rawDir = null;
    let rawDirMode = null;
    let rawFileMode = null;

    mocks.extractSegmentVideo.mockImplementationOnce(async (_src, dst) => {
      segDir = dirname(dst);
      await writeFile(dst, Buffer.from('seg-mp4'));
      return { ok: true };
    });
    mocks.renderMaskVideo.mockImplementationOnce(async (_src, dst) => {
      maskDir = dirname(dst);
      await writeFile(dst, Buffer.from('mask-mp4'));
      return { ok: true };
    });
    mocks.hostFalDataUri.mockResolvedValue('https://fal.media/example-erase-input.mp4');
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-perm',
      status_url: 'https://queue.fal.run/status/perm',
      response_url: 'https://queue.fal.run/response/perm',
      cancel_url: 'https://queue.fal.run/cancel/perm',
    });
    mocks.awaitFalCompletion.mockResolvedValueOnce({ outcome: 'completed' });
    mocks.readCompletedFalResult
      .mockResolvedValueOnce({ video: { url: 'https://fal.media/example-erase-output.mp4' } })
      .mockResolvedValueOnce(Buffer.from('erased-mp4').buffer);
    mocks.finalizeEraseOutput.mockImplementationOnce(async ({ erasedPath, outPath }) => {
      rawDir = dirname(erasedPath);
      rawDirMode = (await stat(rawDir)).mode & 0o777;
      rawFileMode = (await stat(erasedPath)).mode & 0o777;
      await writeFile(outPath, Buffer.from('final-erased-mp4'));
      return { ok: true };
    });
    mocks.mutateVideoHistory.mockImplementationOnce(async (fn) => fn([]));

    const entry = await runVideoErase({
      jobId: 'job-erase-tmp-perm',
      historyId: SOURCE_ID,
      eraseMethod: 'fal-void',
      maskFilename,
      startSec: 0,
      endSec: 2,
    });

    expect(entry).toBeTruthy();
    expect(segDir).toBe(maskDir);
    expect(rawDir).toBe(segDir);
    expect(rawDir).not.toBe(tmpdir());
    expect(rawDir.startsWith(join(tmpdir(), 'portos-fal-erase-'))).toBe(true);
    if (process.platform !== 'win32') {
      expect(rawDirMode).toBe(0o700);
      expect(rawFileMode).toBe(0o600);
    }
    expect(existsSync(rawDir)).toBe(false);
  });
});

// Each case queues the erase and runs the queued params, so a field that either half drops shows up.
describe('falEraseJob from the queued request to the saved clip', () => {
  const MASK_PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64')}`;
  const VOID = 'fal-ai/void-video-inpainting';
  const stagingDir = () => join(PATHS.videos, '.erase-staging');
  const hosted = (content) => `https://fal.media/${content}`;
  let history;
  let queued;

  const makeClip = (content) => async (_src, outPath) => { await writeFile(outPath, content); return { ok: true }; };

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('FAL_KEY', '');
    await rm(stagingDir(), { recursive: true, force: true });
    history = [];
    queued = null;
    mocks.getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'fal-test-key' } } });
    mocks.getHistoryItem.mockResolvedValue(BASE_ITEM);
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 96 });
    mocks.probeVideoDuration.mockResolvedValue(4);
    mocks.enqueueJob.mockImplementation(async ({ params }) => { queued = params; return { jobId: 'job-erase', status: 'queued' }; });
    mocks.extractSegmentVideo.mockImplementation(makeClip('trimmed-source'));
    mocks.renderMaskVideo.mockImplementation(makeClip('mask-video'));
    // The hosted URL names the uploaded bytes, so a swapped, missing or untrimmed upload changes the request.
    mocks.hostFalDataUri.mockImplementation(async ({ dataUri }) => hosted(Buffer.from(dataUri.split(',')[1], 'base64')));
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'fal-erase-req',
      status_url: 'https://queue.fal.run/status/req',
      response_url: 'https://queue.fal.run/response/req',
      cancel_url: 'https://queue.fal.run/cancel/req',
    });
    mocks.awaitFalCompletion.mockImplementation(async ({ entry }) => { entry.remoteTerminal = true; return { outcome: 'completed' }; });
    mocks.readCompletedFalResult.mockImplementation(async (url) => (url.includes('/response/')
      ? { video: { url: 'https://fal.media/erased' } } : Buffer.from('erased-mp4')));
    mocks.finalizeEraseOutput.mockImplementation(async ({ outPath }) => makeClip('final-erased')(null, outPath));
    mocks.mutateVideoHistory.mockImplementation(async (fn) => { history = fn(history); });
  });
  afterEach(() => vi.unstubAllEnvs());

  /** Run the queued erase; resolves to the saved row, or to the reason it failed. */
  const runQueued = async () => {
    const failed = vi.fn();
    videoGenEvents.once('failed', failed);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const row = await runVideoErase({ jobId: 'job-erase', ...queued });
      return { row, error: failed.mock.calls[0]?.[0].error };
    } finally {
      videoGenEvents.off('failed', failed);
      errorLog.mockRestore();
    }
  };

  const bria = { video_url: hosted('source-mp4'), auto_trim: false, preserve_audio: false };
  const DEFAULT_BACKGROUND = 'Clean natural background continuing the surrounding scene seamlessly';
  it.each([
    ['Bria a painted mask', { method: 'fal-bria', maskDataUrl: MASK_PNG }, 'bria/bria_video_eraser/erase/mask', false,
      { ...bria, mask_video_url: hosted('mask-video') }, {}],
    ['Bria the placed points', { method: 'fal-bria', keypoints: [{ x: 10.4, y: 20.6, type: 'positive' }, { x: 3, y: 4, type: 'negative' }] },
      'bria/bria_video_eraser/erase/keypoints', null,
      { ...bria, keypoints: ["{'x': 10, 'y': 21, 'type': 'positive'}", "{'x': 3, 'y': 4, 'type': 'negative'}"] }, {}],
    ['Bria an object name', { method: 'fal-bria', prompt: 'red car' }, 'bria/bria_video_eraser/erase/prompt', null,
      { ...bria, prompt: 'red car' }, { sentPrompt: 'red car' }],
    // VOID reads 0 as "remove", so its mask is inverted.
    ['VOID a painted mask', { method: 'fal-void', maskDataUrl: MASK_PNG, prompt: 'empty street' }, VOID, true,
      { video_url: hosted('source-mp4'), prompt: 'empty street', quad_mask_video_url: hosted('mask-video'), enable_pass2_refinement: true, num_frames: 101 },
      { sentPrompt: 'empty street' }],
    ['VOID a mask prompt', { method: 'fal-void', maskPrompt: 'boom mic', prompt: 'empty street', enablePass2Refinement: false }, VOID, null,
      { video_url: hosted('source-mp4'), prompt: 'empty street', mask_prompt: 'boom mic', enable_pass2_refinement: false, num_frames: 101 },
      { sentPrompt: 'empty street' }],
    ['VOID its default background when the user describes none', { method: 'fal-void', maskPrompt: 'boom mic' }, VOID, null,
      { video_url: hosted('source-mp4'), prompt: DEFAULT_BACKGROUND, mask_prompt: 'boom mic', enable_pass2_refinement: true, num_frames: 101 },
      { sentPrompt: DEFAULT_BACKGROUND, promptAdditions: [{ id: 'default-background', label: 'Default background description', text: DEFAULT_BACKGROUND }] }],
  ])('sends %s and records that text, not the source clip\'s', async (_label, options, modelId, invert, body, record) => {
    mocks.getHistoryItem.mockResolvedValue({
      ...BASE_ITEM, prompt: 'A walk\n\nNo captions', sentPrompt: 'A walk\n\nNo captions', sentNegativePrompt: 'blur',
      promptAdditions: [{ id: HOUSE_RULES_ADDITION_ID, label: 'House rules', text: 'No captions' }],
    });
    await enqueueFalVideoErase(SOURCE_ID, options);
    const { row } = await runQueued();
    expect(row).toMatchObject({ erasedFrom: SOURCE_ID, modelId: `fal:${modelId}`, falRequestId: 'fal-erase-req' });
    const { sentPrompt, sentNegativePrompt, promptAdditions } = row;
    expect({ sentPrompt, sentNegativePrompt, promptAdditions }).toEqual(record);
    // A remix can only take house rules out of a prompt whose record names them.
    expect(row.prompt).toMatch(/^A walk \((VOID|Bria) erase/);
    expect(mocks.submitFalRequest).toHaveBeenCalledOnce();
    const [request] = mocks.submitFalRequest.mock.calls[0];
    expect(request.modelId).toBe(modelId);
    expect(request.body).toEqual(body);
    expect(mocks.renderMaskVideo.mock.calls.map(([, , mask]) => mask.invert)).toEqual(invert === null ? [] : [invert]);
  });

  it('charges a masked part of a clip to its shot, composites it with the mask and records the time range', async () => {
    await enqueueFalVideoErase(SOURCE_ID, {
      method: 'fal-bria', maskDataUrl: MASK_PNG, startSec: 1, endSec: 3,
      musicVideoProjectId: 'mv-1', sceneId: 'shot-1', selectOnComplete: true,
    });
    const model = 'fal:bria/bria_video_eraser/erase/mask';
    expect(queued).toMatchObject({
      musicVideo: { projectId: 'mv-1', sceneId: 'shot-1', tier: 'final', selectOnComplete: true },
      musicVideoProjectId: 'mv-1',
      estimatedCostUsd: 0.28, musicVideoCostUsd: 0.28, musicVideoCostModelId: model,
    });

    const maskPath = join(stagingDir(), queued.maskFilename);
    let maskPresent = false;
    mocks.finalizeEraseOutput.mockImplementation(async ({ outPath }) => { maskPresent = existsSync(maskPath); return makeClip('final-erased')(null, outPath); });
    const { row } = await runQueued();

    expect(mocks.submitFalRequest.mock.calls[0][0].body).toMatchObject({ video_url: hosted('trimmed-source'), mask_video_url: hosted('mask-video') });
    expect(mocks.finalizeEraseOutput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sourcePath: join(PATHS.videos, BASE_ITEM.filename), maskPngPath: maskPath, compositeMaskOnly: true,
      startFrame: 24, segmentFrames: 48, totalFrames: 96,
    }));
    expect(maskPresent).toBe(true);
    expect(existsSync(maskPath)).toBe(false);
    expect(history).toEqual([row]);
    expect(row).toMatchObject({
      erasedFrom: SOURCE_ID, eraseMethod: 'fal-bria', modelId: model, estimatedCostUsd: 0.28,
      eraseRange: { startSec: 1, endSec: 3 }, eraseCompositeMaskOnly: true,
      musicVideo: { projectId: 'mv-1', sceneId: 'shot-1' },
    });
  });

  it('queues nothing for a clip the model cannot take', async () => {
    mocks.probeVideoDuration.mockResolvedValue(6);
    mocks.probeVideoStreamInfo.mockResolvedValue({ width: 854, height: 480, fps: 24, frameCount: 144 });
    await expect(enqueueFalVideoErase(SOURCE_ID, { method: 'fal-bria', maskDataUrl: MASK_PNG })).rejects.toMatchObject({ status: 400, code: 'ERASE_SEGMENT_TOO_LONG' });
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
    expect(existsSync(stagingDir())).toBe(false);
  });

  it('removes the staged mask when the queue refuses the job', async () => {
    let staged;
    mocks.enqueueJob.mockImplementation(async () => { staged = await readdir(stagingDir()); throw new Error('queue is closed'); });
    await expect(enqueueFalVideoErase(SOURCE_ID, { maskDataUrl: MASK_PNG })).rejects.toThrow('queue is closed');
    expect(staged).toHaveLength(1);
    expect(await readdir(stagingDir())).toEqual([]);
  });

  it.each([
    ['the source clip was replaced while the job was queued', 'The source clip was replaced while this erase job was queued.',
      async () => {
        await writeFile(join(PATHS.videos, 'replacement.mp4'), 'another-clip');
        mocks.getHistoryItem.mockResolvedValue({ ...BASE_ITEM, filename: 'replacement.mp4' });
      }],
    ['the trim fails', 'Failed to extract clip window: ffmpeg exited 1',
      () => mocks.extractSegmentVideo.mockImplementation(async (_src, outPath) => { await writeFile(outPath, 'half a clip'); return { ok: false, reason: 'ffmpeg exited 1' }; })],
    ['the mask video fails', 'Failed to render mask video: ffmpeg exited 1',
      () => mocks.renderMaskVideo.mockImplementation(async (_src, outPath) => { await writeFile(outPath, 'half a mask'); return { ok: false, reason: 'ffmpeg exited 1' }; })],
    ['the fal.ai key was removed', 'Configure FAL_KEY in Settings → Credentials to use fal.ai video object removal.',
      () => mocks.getSettings.mockResolvedValue({})],
  ])('stops before it uploads or buys anything when %s', async (_label, reason, change) => {
    await enqueueFalVideoErase(SOURCE_ID, { maskDataUrl: MASK_PNG, startSec: 1, endSec: 3 });
    await change();
    expect(await runQueued()).toEqual({ row: null, error: reason });
    expect(mocks.hostFalDataUri).not.toHaveBeenCalled();
    expect(mocks.submitFalRequest).not.toHaveBeenCalled();
    expect(history).toEqual([]);
  });

  const MAY_BE_BILLED = '. This render may be billed: look for fal-erase-req in your fal.ai account before you render it again';
  // fal.ai has the result, so the queue keeps the request.
  const KEPT = `${MAY_BE_BILLED}. ${CHECK_AGAIN}`;
  it.each([
    ['the final step fails', `Failed to finish the erased clip: no space left${KEPT}`,
      () => mocks.finalizeEraseOutput.mockImplementation(async ({ outPath }) => { await writeFile(outPath, 'half a clip'); return { ok: false, reason: 'no space left' }; })],
    ['the result has no video', `fal.ai VOID Video Inpainting returned no output video URL${MAY_BE_BILLED}`,
      () => mocks.readCompletedFalResult.mockResolvedValue({ video: {} })],
    ['the history cannot be saved', `disk full${KEPT}`, () => mocks.mutateVideoHistory.mockRejectedValue(new Error('disk full'))],
    ['fal.ai reports that the render failed', 'fal.ai render failed: out of memory',
      () => mocks.awaitFalCompletion.mockImplementation(async ({ entry }) => { entry.remoteTerminal = true; return { outcome: 'failed', reason: 'fal.ai render failed: out of memory' }; })],
    ['fal.ai could not make the render, which it does not bill', 'fal.ai render failed: no object found',
      () => mocks.readCompletedFalResult.mockRejectedValue(Object.assign(new Error('fal.ai render failed: no object found'), { renderFailed: true }))],
  ])('saves no clip and says where a paid result is when %s', async (_label, reason, change) => {
    await enqueueFalVideoErase(SOURCE_ID, { maskPrompt: 'boom mic' });
    change();
    const files = await readdir(PATHS.videos);
    expect(await runQueued()).toEqual({ row: null, error: reason });
    expect(mocks.submitFalRequest).toHaveBeenCalledOnce();
    expect(history).toEqual([]);
    expect(await readdir(PATHS.videos)).toEqual(files);
  });
});

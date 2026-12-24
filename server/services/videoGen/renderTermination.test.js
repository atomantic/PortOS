import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from '../../lib/childProcess.js';
import { alignLipsyncLead } from '../../lib/lipsyncAlign.js';
import { pinPlatform } from '../../lib/testHelper.js';
import { videoGenEvents } from './events.js';
import { recordVideoExecutionDiagnostics } from './executionRecorder.js';
import { spliceExtendSource } from './extendSplice.js';
import { finalizeGeneratedVideo } from './generateVideoHelpers.js';
import { videoJobState } from './jobState.js';
import { wireSpawnedChild } from './renderTermination.js';
import { invalidateByovReadyCache } from './runtimes.js';

vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal(), platform: () => process.platform }));
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: vi.fn() }));
vi.mock('../../lib/lipsyncAlign.js', () => ({ alignLipsyncLead: vi.fn() }));
vi.mock('./executionRecorder.js', () => ({ recordVideoExecutionDiagnostics: vi.fn() }));
vi.mock('./extendSplice.js', () => ({ spliceExtendSource: vi.fn() }));
vi.mock('./generateVideoHelpers.js', async (importOriginal) => ({
  ...await importOriginal(), finalizeGeneratedVideo: vi.fn(),
}));
vi.mock('./history.js', () => ({ mutateVideoHistory: vi.fn() }));
vi.mock('./runtimes.js', async (importOriginal) => ({
  ...await importOriginal(), invalidateByovReadyCache: vi.fn(),
}));

const outputPath = join(tmpdir(), 'example-render.mp4');
let restorePlatform;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  spawn.mockImplementation(() => new EventEmitter());
  recordVideoExecutionDiagnostics.mockResolvedValue(undefined);
});

afterEach(() => {
  restorePlatform?.();
  restorePlatform = undefined;
  videoJobState.activeProcess = null;
  videoJobState.jobs.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
});

function connect({ exit, options: overrides } = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const job = { status: 'running', clients: new Set() };
  const options = {
    job, jobId: 'video-job-1', meta: {}, bin: 'python', model: { runtime: 'ltx2' }, outputPath,
    filename: 'example-render.mp4', cleanupTempFiles: vi.fn().mockResolvedValue(undefined), ...overrides,
  };
  const lifecycle = {
    expectedOutputPaths: [outputPath], publications: new Map(), cancelEpochAtStart: videoJobState.cancelEpoch,
    collectMemoryEvidence: () => false, discardFailedOutputs: vi.fn(), retainOwnership: vi.fn(),
    persistTermination: vi.fn(), releaseHeavyClaim: vi.fn(), cleanupStepwisePreview: vi.fn(),
    cleanupFailedRender: vi.fn().mockResolvedValue(undefined),
    maybeRelaunchForMetalWatchdog: vi.fn().mockResolvedValue(false), learnReactiveMetalProfile: vi.fn(),
  };
  videoJobState.jobs.set(options.jobId, job);
  videoJobState.activeProcess = child;
  const replay = wireSpawnedChild(child, () => exit, options, lifecycle);
  return { child, options, job, lifecycle, replay };
}

it('replays an unterminated missing-module traceback, invalidates the runtime cache, and settles only once', async () => {
  restorePlatform = pinPlatform('linux');
  const exit = {
    type: 'close', code: 1, signal: null, output: [
      { stream: 'stderr', chunk: Buffer.from("ModuleNotFoundError: No module named 'example_dependency'") },
    ],
  };
  const { child, job, lifecycle, replay } = connect({ exit });
  const failed = vi.fn();
  videoGenEvents.on('failed', failed);
  try {
    await replay();
    child.emit('close', 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidateByovReadyCache).toHaveBeenCalledExactlyOnceWith('ltx2');
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      generationId: 'video-job-1', error: expect.stringMatching(/example_dependency.*LTX-2 MLX.*Install \/ Repair/),
    }));
    expect(job.lastPayload).toMatchObject({ type: 'error' });
    expect(lifecycle.discardFailedOutputs).toHaveBeenCalledOnce();
    expect(lifecycle.releaseHeavyClaim).toHaveBeenCalledOnce();
    expect(lifecycle.persistTermination).toHaveBeenCalledExactlyOnceWith(1, null, 'failed');
    expect(videoJobState.activeProcess).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    videoGenEvents.off('failed', failed);
  }
});

it.each([
  ['ltx2', ['-is', '-w', '4242'], true],
  ['ltx2_cuda', ['-dis', '-w', '4242'], false],
])('holds the appropriate macOS sleep lock and reports the dying %s worker fingerprint', async (runtime, args, sleepsDisplay) => {
  restorePlatform = pinPlatform('darwin');
  const { child, lifecycle } = connect({ options: { model: { runtime }, videoGenSettings: { displaySleep: true } } });
  expect(spawn).toHaveBeenNthCalledWith(1, 'caffeinate', args, { stdio: 'ignore', detached: false });
  if (sleepsDisplay) expect(spawn).toHaveBeenNthCalledWith(2, 'pmset', ['displaysleepnow'], { stdio: 'ignore' });
  expect(spawn).toHaveBeenCalledTimes(sleepsDisplay ? 2 : 1);

  child.stderr.emit('data', Buffer.from(`RUNTIME:${JSON.stringify({ runtime, versions: { engine: '1.2.3' } })}\n`));
  const failed = once(videoGenEvents, 'failed');
  child.emit('close', null, 'SIGBUS');
  const [event] = await failed;

  expect(event.error).toContain('SIGBUS');
  expect(event.error).toContain(`[runtime: ${runtime} | engine 1.2.3]`);
  expect(lifecycle.persistTermination).toHaveBeenCalledExactlyOnceWith(null, 'SIGBUS', 'failed');
  expect(spawn).toHaveBeenCalledTimes(sleepsDisplay ? 3 : 1);
  if (sleepsDisplay) expect(spawn).toHaveBeenLastCalledWith('caffeinate', ['-u', '-t', '5'], { stdio: 'ignore' });
});

it.each([true, false])('aligns the final clip and records the splice outcome (applied: %s) before publication', async (applied) => {
  restorePlatform = pinPlatform('linux');
  const evidence = { applied: true, lagSec: 0.1 };
  const executionParent = { id: 'parent-render' };
  const execute = [];
  spliceExtendSource.mockImplementation(async () => {
    execute.push('splice');
    return { applied };
  });
  alignLipsyncLead.mockImplementation(async () => {
    execute.push('align');
    return evidence;
  });
  finalizeGeneratedVideo.mockImplementation(async () => {
    execute.push('publish');
    return 'example-render.jpg';
  });
  const extendSplice = { sourcePath: join(tmpdir(), 'earlier-render.mp4') };
  const { child, job, lifecycle } = connect({ options: { executionParent, extendSplice, lipsyncAlign: true } });
  const publication = { id: 'render-publication' };
  lifecycle.publications.set(outputPath, publication);
  const completed = once(videoGenEvents, 'completed');
  child.emit('close', 0, null);

  expect((await completed)[0]).toMatchObject({
    generationId: 'video-job-1', filename: 'example-render.mp4', thumbnail: 'example-render.jpg',
  });
  expect(execute).toEqual(['splice', 'align', 'publish']);
  expect(spliceExtendSource).toHaveBeenCalledExactlyOnceWith({ ...extendSplice, outputPath });
  expect(alignLipsyncLead).toHaveBeenCalledExactlyOnceWith({ videoPath: outputPath, label: 'video-jo' });
  expect(recordVideoExecutionDiagnostics).toHaveBeenCalledExactlyOnceWith('video-job-1', { lipsyncAlign: evidence }, executionParent);
  const [published] = finalizeGeneratedVideo.mock.lastCall;
  expect(published).toMatchObject({ outputPath, publication, meta: { lipsyncAlign: evidence } });
  expect(published.meta.extendSourceOriginal).toBe(applied ? true : undefined);
  expect(job.lastPayload).toMatchObject({ type: 'complete' });
  expect(lifecycle.persistTermination).toHaveBeenCalledExactlyOnceWith(0, null, 'completed');
});

it('reports publication errors as a terminal render failure after a clean exit', async () => {
  restorePlatform = pinPlatform('linux');
  finalizeGeneratedVideo.mockRejectedValue(new Error('History write failed'));
  const { child, job, lifecycle } = connect();
  const failed = once(videoGenEvents, 'failed');
  child.emit('close', 0, null);

  expect((await failed)[0]).toMatchObject({ generationId: 'video-job-1', error: 'History write failed' });
  expect(job.status).toBe('error');
  expect(job.lastPayload).toEqual({ type: 'error', error: 'Generation failed: History write failed' });
  expect(lifecycle.discardFailedOutputs).toHaveBeenCalledOnce();
  expect(lifecycle.persistTermination).toHaveBeenCalledExactlyOnceWith(0, null, 'failed');
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamResumableDownload } from '../../lib/downloadPreflight.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { mtplxPulls, slotstreamDownloads, specDownloads, withCheckpointMetadata } from './localCheckpointDownloads.js';

vi.mock('../../lib/downloadPreflight.js', async (importOriginal) => ({
  ...(await importOriginal()),
  streamResumableDownload: vi.fn(),
}));
vi.mock('../../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  slotstreamDownloads.reset();
  specDownloads.reset();
});

describe('withCheckpointMetadata', () => {
  const untilAborted = (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  const lookup = (signal) => withCheckpointMetadata(
    { repo: 'example-org/example-model', signal, timeoutMs: 1000, code: 'EXAMPLE_METADATA_TIMEOUT' }, untilAborted,
  );

  it('reports an expired metadata budget as a 504', async () => {
    vi.useFakeTimers();
    const assertion = expect(lookup()).rejects.toMatchObject({ status: 504, code: 'EXAMPLE_METADATA_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it('passes a caller abort through instead of calling it a timeout', async () => {
    const controller = new AbortController();
    const pending = lookup(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('prefers the caller abort when the budget also expired before the lookup settled', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const settle = Promise.withResolvers();
    const failure = new Error('request dropped');
    const pending = withCheckpointMetadata(
      { repo: 'example', signal: controller.signal, timeoutMs: 1000 }, () => settle.promise,
    );
    const assertion = expect(pending).rejects.toBe(failure);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1000);
    settle.reject(failure);
    await assertion;
  });

  it('passes a lookup failure through unchanged', async () => {
    const failure = new Error('lookup failed');
    await expect(withCheckpointMetadata({ repo: 'example', timeoutMs: 1000 }, async () => { throw failure; })).rejects.toBe(failure);
  });
});

describe.each([
  ['Slotstream', slotstreamDownloads, 'SLOTSTREAM_REMOVAL_IN_PROGRESS', true],
  ['speculative weight', specDownloads, 'SPEC_REMOVAL_IN_PROGRESS', false],
])('%s download and removal exclusion', (_label, downloads, code, exclusive) => {
  const busy = () => Object.assign(new Error('busy'), { code: 'BUSY' });
  const start = (key, work) => downloads.download(key, { onProgress: () => {} }, work);

  it('refuses a download and a second removal while removing, then releases', async () => {
    const removal = Promise.withResolvers();
    const removing = downloads.remove('a', busy, () => removal.promise);
    const work = vi.fn();

    await expect(start('a', work)).rejects.toMatchObject({ status: 409, code });
    await expect(downloads.remove('a', busy, work)).rejects.toMatchObject({ status: 409, code });
    expect(work).not.toHaveBeenCalled();

    removal.reject(new Error('unlink failed'));
    await expect(removing).rejects.toThrow('unlink failed');
    await expect(start('a', async () => 'downloaded')).resolves.toBe('downloaded');
  });

  it(`refuses removal during a download and ${exclusive ? 'blocks' : 'allows'} other keys`, async () => {
    const transfer = Promise.withResolvers();
    const downloading = start('a', () => transfer.promise);

    await expect(downloads.remove('a', busy, vi.fn())).rejects.toMatchObject({ code: 'BUSY' });
    const other = downloads.remove('b', busy, async () => 'removed');
    if (exclusive) await expect(other).rejects.toMatchObject({ code: 'BUSY' });
    else await expect(other).resolves.toBe('removed');

    transfer.resolve();
    await downloading;
    await expect(downloads.remove('a', busy, async () => 'removed')).resolves.toBe('removed');
  });
});

describe('multi-shard progress', () => {
  it('adds earlier shards, discounts resumed bytes and clamps to the checkpoint total', async () => {
    vi.useFakeTimers({ now: 10_000 });
    streamResumableDownload.mockImplementation(async ({ onBytes }) => {
      // A resumed shard reports its prefix (100), which the completed count already includes.
      for (const received of [50, 100, 150, 5000]) {
        vi.advanceTimersByTime(1000);
        onBytes(received, 200);
      }
    });
    const frames = [];
    await slotstreamDownloads.download('a', { fields: { model: 'example' }, onProgress: (frame) => frames.push(frame) },
      async ({ stream }) => {
        await stream({ file: 'shard-2', completedBytes: 300, resumedFrom: 100, totalBytes: 600 });
        expect(slotstreamDownloads.get('a')).toMatchObject({ received: 600, total: 600 });
      });

    expect(frames.map(({ received }) => received)).toEqual([300, 300, 350, 600]);
    expect(frames[0]).toEqual({ model: 'example', event: 'progress', received: 300, total: 600, message: 'Downloading shard-2' });
  });
});

describe('mtplxPulls', () => {
  const model = 'example-org/example-model';
  const pull = (onProgress, onSuccess = vi.fn()) => mtplxPulls.pull({
    binary: 'mtplx', args: ['pull'], timeoutMs: 0, model, label: model, message: 'Pulling', onProgress,
    parse: (line) => ({ event: line, model: `${line}-model` }),
    isValidModel: () => true,
  }, onSuccess);

  it('drops the child\'s terminal frames and reports the resolved checkpoint once', async () => {
    runStreamingCommand.mockImplementation(async (_binary, _args, onLine) => {
      for (const line of ['progress', 'result', 'error', 'complete']) onLine(line);
      return { success: true };
    });
    const frames = [];
    const onSuccess = vi.fn(() => ({ success: true }));
    await pull((frame) => frames.push(frame), onSuccess);

    expect(frames.map(({ event }) => event)).toEqual(['start', 'progress']);
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith('result-model', expect.any(Function));
  });

  it('cancels only a running child and ignores its later output', async () => {
    const command = Promise.withResolvers();
    runStreamingCommand.mockReturnValue(command.promise);
    const frames = [];
    expect(mtplxPulls.cancel()).toBe(false);
    const pulling = pull((frame) => frames.push(frame));
    const [, , onLine, options] = runStreamingCommand.mock.calls[0];

    await expect(mtplxPulls.remove(vi.fn())).rejects.toMatchObject({ status: 409, code: 'MTPLX_PULL_BUSY' });
    expect(mtplxPulls.cancel()).toBe(true);
    expect(options.isCancelled()).toBe(true);
    expect(mtplxPulls.cancel()).toBe(false);
    onLine('progress');
    command.resolve({ success: false, error: 'cancelled' });

    await expect(pulling).resolves.toEqual({ success: false, cancelled: true, model });
    expect(frames.map(({ event }) => event)).toEqual(['start', 'cancelled']);
  });

  it('emits a terminal error frame when registration throws after a successful child', async () => {
    runStreamingCommand.mockResolvedValue({ success: true });
    const frames = [];
    await expect(pull((frame) => frames.push(frame), () => { throw new Error('registry offline'); })).rejects.toThrow('registry offline');
    expect(frames.map(({ event }) => event)).toEqual(['start', 'error']);
    expect(frames.at(-1)).toMatchObject({ message: 'registry offline' });
  });

  it('refuses cancellation once the child has exited, while registration still holds the claim', async () => {
    runStreamingCommand.mockResolvedValue({ success: true });
    const registration = Promise.withResolvers();
    const registering = Promise.withResolvers();
    const pulling = pull(() => {}, () => { registering.resolve(); return registration.promise; });
    await registering.promise;

    expect(mtplxPulls.cancel()).toBe(false);
    await expect(pull(() => {})).rejects.toMatchObject({ status: 409, code: 'MTPLX_PULL_BUSY' });
    registration.resolve({ success: true });
    await expect(pulling).resolves.toEqual({ success: true });
  });

  it('refuses a pull during a removal', async () => {
    const removal = Promise.withResolvers();
    const removing = mtplxPulls.remove(() => removal.promise);
    await expect(pull(() => {})).rejects.toMatchObject({ status: 409, code: 'MTPLX_REMOVAL_IN_PROGRESS' });
    expect(runStreamingCommand).not.toHaveBeenCalled();
    removal.resolve();
    await removing;
  });
});

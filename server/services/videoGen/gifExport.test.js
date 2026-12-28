import { beforeEach, describe, it, expect, vi } from 'vitest';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isClientDisconnect } from '../../lib/requestAbort.js';

const mocks = vi.hoisted(() => ({
  findFfmpeg: vi.fn(async () => null),
  runFfmpegProcess: vi.fn(),
}));
vi.mock('../../lib/ffmpeg/discovery.js', () => ({ findFfmpeg: mocks.findFfmpeg }));
vi.mock('../../lib/ffmpeg/process.js', () => ({ runFfmpegProcess: mocks.runFfmpegProcess }));

import { createTemporaryVideoGif, encodeVideoGif } from './gifExport.js';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('encodeVideoGif', () => {
  it('names Settings → Software when FFmpeg is missing', async () => {
    mocks.findFfmpeg.mockResolvedValueOnce(null);
    const err = await encodeVideoGif('/tmp/in.mp4', '/tmp/out.gif', { startSec: 0, durationSec: 1, width: 320, fps: 10 }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
    expect(err.message).toContain('Settings → Software');
  });

  it('rejects with AbortError and removes temp dir when aborted mid-encode', async () => {
    const controller = new AbortController();
    let tempDir;
    mocks.findFfmpeg.mockResolvedValueOnce('/usr/bin/ffmpeg');
    mocks.runFfmpegProcess.mockImplementationOnce(async ({ args }) => {
      tempDir = dirname(args.at(-1));
      controller.abort();
      return { ok: false, reason: 'cancelled (SIGTERM)' };
    });

    const err = await createTemporaryVideoGif('/tmp/in.mp4', { signal: controller.signal }).catch((e) => e);
    expect(err.name).toBe('AbortError');
    expect(isClientDisconnect(err, { destroyed: true, writableFinished: false, errored: null })).toBe(true);
    await expect(stat(tempDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('still rejects with 422 on non-aborted encode failure and removes temp dir', async () => {
    let tempDir;
    mocks.findFfmpeg.mockResolvedValueOnce('/usr/bin/ffmpeg');
    mocks.runFfmpegProcess.mockImplementationOnce(async ({ args }) => {
      tempDir = dirname(args.at(-1));
      return { ok: false, reason: 'ffmpeg exit 1' };
    });

    const err = await createTemporaryVideoGif('/tmp/in.mp4', { signal: new AbortController().signal }).catch((e) => e);
    expect(err).toMatchObject({
      status: 422,
      message: 'Could not make a GIF from this clip. Check the start time and try again.',
    });
    await expect(stat(tempDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

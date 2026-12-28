import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import express from '../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import * as ffmpegDiscovery from '../lib/ffmpeg/discovery.js';
import { findFfmpeg } from '../lib/ffmpeg/discovery.js';
import * as ffmpegProcess from '../lib/ffmpeg/process.js';
import { runFfmpegProcess } from '../lib/ffmpeg/process.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';
import gifRoutes from './videoGenGif.js';

let videoDir;
vi.mock('../lib/paths.js', async (original) => ({
  ...await original(),
  PATHS: { ...(await original()).PATHS, get videos() { return videoDir; } },
}));
vi.mock('../services/videoGen/history.js', () => ({
  getHistoryItem: async (id) => {
    if (id === 'decoupled-history-id') return { id, filename: 'short-clip.fixture.mp4' };
    if (id === 'anamorphic-history-id') return { id, filename: 'anamorphic.mp4' };
    return null;
  },
}));

const apiPath = '/api/video-gen/history/decoupled-history-id/gif';
const fixture = join(import.meta.dirname, '../../client/src/components/musicVideo/short-clip.fixture.mp4');

beforeAll(async () => {
  videoDir = await mkdtemp(join(tmpdir(), 'portos-gif-test-'));
  await copyFile(fixture, join(videoDir, 'short-clip.fixture.mp4'));
});

afterAll(async () => {
  if (videoDir) await rm(videoDir, { recursive: true, force: true });
});

function appFor(io) {
  const app = express();
  if (io) app.set('io', io);
  app.use(express.json());
  app.use('/api/video-gen', gifRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('Video History GIF export', () => {
  it('requires host control, like the sharing encode', () => {
    expect(isHostControlRoute('POST', apiPath)).toBe(true);
  });

  it('rejects invalid render controls and missing local history', async () => {
    const app = appFor();
    expect((await request(app).post(apiPath).send({ width: 999 })).status).toBe(400);
    expect((await request(app).post(`${apiPath}?width=128`).send({})).status).toBe(400);
    expect((await request(app).post(apiPath.replace('decoupled-history-id', 'not-here')).send({})).status).toBe(404);
  });

  it.for([
    { id: 'decoupled-history-id', sourceAspect: 'square', expectedWidth: 64 },
    { id: 'anamorphic-history-id', sourceAspect: 'non-square', expectedWidth: 96 },
  ])('returns an animated GIF with the display aspect ratio of a $sourceAspect-pixel video', async ({ id, sourceAspect, expectedWidth }, { skip }) => {
    const bin = await findFfmpeg();
    if (!bin) skip();
    if (sourceAspect === 'non-square') {
      const result = await runFfmpegProcess({ bin, args: [
        '-i', fixture, '-vf', 'setsar=3/2', '-c:v', 'mpeg4', join(videoDir, 'anamorphic.mp4'),
      ] });
      expect(result.ok, result.stderr).toBe(true);
    }
    const http = await startLoopbackServer(appFor());
    try {
      const response = await fetch(`http://127.0.0.1:${http.address().port}/api/video-gen/history/${id}/gif`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0.25, durationSec: 0.5, fps: 12 }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/gif');
      expect(response.headers.get('content-disposition')).toContain(`clip-${id}.gif`);
      const asset = Buffer.from(await response.arrayBuffer());
      const info = await sharp(asset, { animated: true }).metadata();
      expect(info).toMatchObject({ format: 'gif', pages: 6, loop: 0, width: expectedWidth, pageHeight: 36 });
      expect(info.delay.reduce((sum, delay) => sum + delay, 0)).toBeCloseTo(500, -2);
    } finally {
      await closeLoopbackServer(http);
    }
  });

  it('suppresses error:occurred and 422 refusal log when the client disconnects mid-encode', async () => {
    const started = Promise.withResolvers();
    const findSpy = vi.spyOn(ffmpegDiscovery, 'findFfmpeg').mockResolvedValueOnce('/usr/bin/ffmpeg');
    const runSpy = vi.spyOn(ffmpegProcess, 'runFfmpegProcess').mockImplementationOnce(({ signal }) => new Promise((resolve) => {
      started.resolve();
      if (signal?.aborted) return resolve({ ok: false, reason: 'cancelled' });
      signal?.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled (SIGTERM)' }), { once: true });
    }));
    const ioEmit = vi.fn();
    const io = { to: vi.fn(() => ({ emit: ioEmit })), emit: ioEmit };
    const onError = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    errorEvents.on('error', onError);
    const http = await startLoopbackServer(appFor(io));
    try {
      const client = new AbortController();
      const pending = fetch(`http://127.0.0.1:${http.address().port}${apiPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal: client.signal,
      }).catch(() => {});
      await started.promise;
      client.abort();
      await pending;
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`🛑 Request canceled [POST ${apiPath}]: the client disconnected`));
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Route refused'));
      expect(errorLog).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(ioEmit).not.toHaveBeenCalled();
    } finally {
      errorEvents.off('error', onError);
      log.mockRestore();
      errorLog.mockRestore();
      findSpy.mockRestore();
      runSpy.mockRestore();
      await closeLoopbackServer(http);
    }
  });
});

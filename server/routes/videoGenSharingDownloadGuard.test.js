import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';

// The sharing download re-encodes the video with ffmpeg on every request and
// keeps no cached copy (#13156), so a caller without host control must not
// reach the encoder.
const auth = vi.hoisted(() => ({ enabled: false }));
const createSharingCopy = vi.hoisted(() => vi.fn());
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  getSettings: vi.fn(async () => ({})),
  updateSettingsWith: vi.fn(async (mutate) => mutate({})),
}));
vi.mock('../services/videoGen/poster.js', () => ({ updateVideoPoster: vi.fn(), createSharingCopy }));

import { authGate, hostControlRouteGate } from '../services/authGate.js';
import videoGenRoutes from './videoGen.js';

const PATH = '/api/video-gen/history/11111111-1111-4111-8111-111111111111/sharing-download';
const appFor = (address, io) => {
  const app = express();
  if (io) app.set('io', io);
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: address });
    next();
  });
  app.use(authGate, hostControlRouteGate, express.json());
  app.use('/api/video-gen', videoGenRoutes);
  app.use(errorMiddleware);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('GET /api/video-gen/history/:id/sharing-download host control (#13156)', () => {
  it('refuses a remote password-free caller before the ffmpeg encode', async () => {
    const response = await request(appFor('192.0.2.10')).get(PATH);
    expect([response.status, response.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    expect(createSharingCopy).not.toHaveBeenCalled();
  });

  it('still encodes for a local caller', async () => {
    createSharingCopy.mockRejectedValue(Object.assign(new Error('Set a poster before downloading for sharing'), { status: 422 }));
    const response = await request(appFor('127.0.0.1')).get(PATH);
    expect(response.status).toBe(422);
    expect(createSharingCopy).toHaveBeenCalledTimes(1);
  });

  it('suppresses error:occurred and 422 refusal log when the client disconnects mid-encode', async () => {
    const started = Promise.withResolvers();
    const cleanup = vi.fn(async () => {});
    createSharingCopy.mockImplementationOnce(async (_id, { signal }) => {
      started.resolve();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
      await cleanup();
      signal.throwIfAborted();
    });
    const ioEmit = vi.fn();
    const io = { to: vi.fn(() => ({ emit: ioEmit })), emit: ioEmit };
    const onError = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    errorEvents.on('error', onError);
    const http = await startLoopbackServer(appFor('127.0.0.1', io));
    try {
      const client = new AbortController();
      const pending = fetch(`http://127.0.0.1:${http.address().port}${PATH}`, { signal: client.signal }).catch(() => {});
      await started.promise;
      client.abort();
      await pending;
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`🛑 Request canceled [GET ${PATH}]: the client disconnected`));
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Route refused'));
      expect(errorLog).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(ioEmit).not.toHaveBeenCalled();
    } finally {
      errorEvents.off('error', onError);
      log.mockRestore();
      errorLog.mockRestore();
      await closeLoopbackServer(http);
    }
  });

  it('returns the standard JSON error envelope on pre-header download errors and cleans up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-share-route-err-'));
    const cleanup = vi.fn(async () => { await rm(dir, { recursive: true, force: true }); });
    createSharingCopy.mockResolvedValueOnce({ path: join(dir, 'missing.mp4'), filename: 'sharing.mp4', cleanup });
    const response = await request(appFor('127.0.0.1')).get(PATH);
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: expect.any(String),
      code: 'ENOENT',
      timestamp: expect.any(Number),
    });
    expect(cleanup).toHaveBeenCalledTimes(1);
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('streams the sharing copy and cleans up its temp directory once finished', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-share-route-ok-'));
    const path = join(dir, 'sharing.mp4');
    await writeFile(path, 'mp4-bytes');
    const cleanup = vi.fn(async () => { await rm(dir, { recursive: true, force: true }); });
    createSharingCopy.mockResolvedValueOnce({ path, filename: 'sharing-clip.mp4', cleanup });
    const response = await request(appFor('127.0.0.1')).get(PATH);
    expect(response.status).toBe(200);
    expect(response.text).toBe('mp4-bytes');
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' }));
  });
});

import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-history-read-') }));
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-history-read-') }));
afterAll(cleanupTempDataRoots);

const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));

const probeVideoGeometry = vi.hoisted(() => vi.fn());
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoGeometry,
}));

const publishKitEffects = vi.hoisted(() => ({
  getPublishKitCropPreview: vi.fn(async () => ({ renderHistoryId: 'render-1', filename: 'final.mp4', width: 1920, height: 1080, startSec: 0, endSec: 10 })),
  describePublishFrameSource: vi.fn(async () => ({ kind: 'final', src: '/api/music-video/mv-test-1/publish-kit/video?render=render-1', durationSec: 20, fps: 24, mirrored: false })),
}));
vi.mock('../services/musicVideo/publishKit.js', async (importOriginal) => ({
  ...await importOriginal(),
  getPublishKitCropPreview: publishKitEffects.getPublishKitCropPreview,
  describePublishFrameSource: publishKitEffects.describePublishFrameSource,
}));

import { PATHS } from '../lib/fileUtils.js';
import { remoteRequestHandler } from '../lib/requestOrigin.js';
import { authGate, hostControlRouteGate, publicActionRouteGate } from '../services/authGate.js';
import musicVideoPublishRouter from './musicVideoPublish.js';
import { createVideoHistoryItemRead } from './videoHistoryRead.js';

const REMOTE_IP = '198.51.100.10';

const buildRemoteApp = (getHistoryItem) => {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: REMOTE_IP });
    next();
  });
  app.use(authGate, hostControlRouteGate, express.json(), publicActionRouteGate);
  app.use('/api/music-video', musicVideoPublishRouter);
  const videoRouter = Router();
  videoRouter.get('/history/:id', createVideoHistoryItemRead(getHistoryItem));
  app.use('/api/video-gen', videoRouter);
  app.use(errorMiddleware);
  return remoteRequestHandler(app);
};

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('remote unauthenticated probe protection on publish-kit and video history geometry', () => {
  it('refuses publish-kit crop-preview and frame-source with 403 HOST_CONTROL_FORBIDDEN for a remote caller', async () => {
    const app = buildRemoteApp(async () => null);
    for (const path of [
      '/api/music-video/mv-test-1/publish-kit/crop-preview',
      '/api/music-video/mv-test-1/publish-kit/frame-source',
    ]) {
      const pass1 = await request(app).get(path).set('X-Forwarded-For', REMOTE_IP);
      const pass2 = await request(app).get(path).set('X-Forwarded-For', REMOTE_IP);
      expect([pass1.status, pass1.body.code], `${path} pass1`).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
      expect([pass2.status, pass2.body.code], `${path} pass2`).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    }
    expect(publishKitEffects.getPublishKitCropPreview).not.toHaveBeenCalled();
    expect(publishKitEffects.describePublishFrameSource).not.toHaveBeenCalled();
  });

  it('caches video geometry by file stat across consecutive and concurrent remote reads, and invalidates on file change', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const filename = 'seeded-clip-cache.mp4';
    const filePath = join(PATHS.videos, filename);
    await writeFile(filePath, 'revision-1');
    const entry = Object.freeze({ id: 'vid-test-1', filename });
    const app = buildRemoteApp(async (id) => (id === entry.id ? entry : null));

    let resolveProbe;
    probeVideoGeometry.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));

    const [concurrent1, concurrent2] = await Promise.all([
      request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP),
      (async () => {
        await expect.poll(() => probeVideoGeometry.mock.calls.length).toBe(1);
        const pending = request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
        resolveProbe({ width: 1280, height: 720, fps: 24, numFrames: 48, durationSec: 2 });
        return pending;
      })(),
    ]);
    expect(concurrent1.status).toBe(200);
    expect(concurrent2.status).toBe(200);
    expect(concurrent1.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(concurrent2.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(probeVideoGeometry).toHaveBeenCalledTimes(1);

    // Consecutive read hits the stat-keyed cache with zero additional probes.
    const pass2 = await request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(pass2.status).toBe(200);
    expect(pass2.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(probeVideoGeometry).toHaveBeenCalledTimes(1);

    // Replacing the file updates size/mtime and invalidates the cached geometry.
    await writeFile(filePath, 'revision-2-longer');
    const future = new Date(Date.now() + 5000);
    await utimes(filePath, future, future);
    probeVideoGeometry.mockResolvedValueOnce({ width: 1920, height: 1080, fps: 30, numFrames: 90, durationSec: 3 });

    const afterReplace = await request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(afterReplace.status).toBe(200);
    expect(afterReplace.body).toMatchObject({ id: 'vid-test-1', width: 1920, height: 1080, fps: 30, numFrames: 90 });
    expect(probeVideoGeometry).toHaveBeenCalledTimes(2);
  });

  it('caches null geometry for unreadable files and refuses missing files without probing for remote callers', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'corrupt.mp4'), 'not-a-video');
    const records = new Map([
      ['corrupt-1', { id: 'corrupt-1', filename: 'corrupt.mp4' }],
      ['missing-1', { id: 'missing-1', filename: 'missing.mp4' }],
    ]);
    const app = buildRemoteApp(async (id) => records.get(id) ?? null);

    // Unreadable file probes once, then serves cached unavailability on pass 2.
    probeVideoGeometry.mockResolvedValue(null);
    const bad1 = await request(app).get('/api/video-gen/history/corrupt-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    const bad2 = await request(app).get('/api/video-gen/history/corrupt-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([bad1.status, bad1.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect([bad2.status, bad2.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometry).toHaveBeenCalledTimes(1);

    // Missing file on disk never spawns ffprobe for a remote caller.
    const missing = await request(app).get('/api/video-gen/history/missing-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([missing.status, missing.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometry).toHaveBeenCalledTimes(1);

    // Plain read without ?geometry=true remains open to remote callers.
    const plain = await request(app).get('/api/video-gen/history/missing-1').set('X-Forwarded-For', REMOTE_IP);
    expect(plain.status).toBe(200);
    expect(plain.body).toEqual({ id: 'missing-1', filename: 'missing.mp4' });
  });
});

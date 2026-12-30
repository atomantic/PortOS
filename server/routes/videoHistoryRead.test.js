import { mkdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-history-read-') }));
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-history-read-') }));
afterAll(cleanupTempDataRoots);

const auth = vi.hoisted(() => ({ enabled: false, session: null }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
  verifyRequestSessionIdentity: vi.fn(async (req) => (
    req.headers?.authorization === 'Bearer operator-session-token' ? auth.session : null
  )),
}));

const probeVideoGeometryResult = vi.hoisted(() => vi.fn());
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({
  ...await importOriginal(),
  probeVideoGeometryResult,
  probeVideoGeometry: vi.fn(async (...args) => (await probeVideoGeometryResult(...args))?.geometry ?? null),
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
import { createVideoHistoryItemRead, resetVideoGeometryProbeCache } from './videoHistoryRead.js';

const REMOTE_IP = '198.51.100.10';

const buildLocalApp = (getHistoryItem) => {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '127.0.0.1' });
    next();
  });
  app.use(authGate, hostControlRouteGate, express.json(), publicActionRouteGate);
  app.use('/api/music-video', musicVideoPublishRouter);
  const videoRouter = Router();
  videoRouter.get('/history/:id', createVideoHistoryItemRead(getHistoryItem));
  app.use('/api/video-gen', videoRouter);
  app.use(errorMiddleware);
  return app;
};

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
  resetVideoGeometryProbeCache();
  auth.enabled = false;
  auth.session = null;
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it('returns the exact history filename and current local file size on the plain history route for a release draft', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const filename = 'timeline-fictional final.mp4';
    const path = join(PATHS.videos, filename);
    const entry = { id: 'render-fictional', filename, fileSizeBytes: 123456 };
    await writeFile(path, 'actual bytes');
    const app = buildLocalApp(async id => id === entry.id ? entry : null);
    const present = await request(app).get('/api/video-gen/history/render-fictional');
    expect(present.status).toBe(200);
    expect(present.body).toMatchObject({ id: entry.id, filename, fileSizeBytes: 12 });
    await unlink(path);
    const missing = await request(app).get('/api/video-gen/history/render-fictional');
    expect(missing.status).toBe(200);
    expect(missing.body).toMatchObject({ id: entry.id, filename });
    expect(missing.body).not.toHaveProperty('fileSizeBytes');
    expect(probeVideoGeometryResult).not.toHaveBeenCalled();
  });

  it('caches video geometry by file stat across consecutive and concurrent remote reads, and invalidates on file change', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const filename = 'seeded-clip-cache.mp4';
    const filePath = join(PATHS.videos, filename);
    await writeFile(filePath, 'revision-1');
    const entry = Object.freeze({ id: 'vid-test-1', filename });
    const app = buildRemoteApp(async (id) => (id === entry.id ? entry : null));

    let resolveProbe;
    probeVideoGeometryResult.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));

    const [concurrent1, concurrent2] = await Promise.all([
      request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP),
      (async () => {
        await expect.poll(() => probeVideoGeometryResult.mock.calls.length).toBe(1);
        const pending = request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
        resolveProbe({ status: 'ok', geometry: { width: 1280, height: 720, fps: 24, numFrames: 48, durationSec: 2 } });
        return pending;
      })(),
    ]);
    expect(concurrent1.status).toBe(200);
    expect(concurrent2.status).toBe(200);
    expect(concurrent1.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(concurrent2.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(1);

    // Consecutive read hits the stat-keyed cache with zero additional probes.
    const pass2 = await request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(pass2.status).toBe(200);
    expect(pass2.body).toMatchObject({ id: 'vid-test-1', width: 1280, height: 720, fps: 24, numFrames: 48 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(1);

    // Replacing the file updates size/mtime and invalidates the cached geometry.
    await writeFile(filePath, 'revision-2-longer');
    const future = new Date(Date.now() + 5000);
    await utimes(filePath, future, future);
    probeVideoGeometryResult.mockResolvedValueOnce({ status: 'ok', geometry: { width: 1920, height: 1080, fps: 30, numFrames: 90, durationSec: 3 } });

    const afterReplace = await request(app).get('/api/video-gen/history/vid-test-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(afterReplace.status).toBe(200);
    expect(afterReplace.body).toMatchObject({ id: 'vid-test-1', width: 1920, height: 1080, fps: 30, numFrames: 90 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);
  });

  it('caps concurrent cold probes across distinct files without poisoning rejected entries', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const records = new Map();
    for (let i = 1; i <= 4; i += 1) {
      const filename = `distinct-concurrent-${i}.mp4`;
      await writeFile(join(PATHS.videos, filename), `payload-${i}`);
      records.set(`cold-${i}`, { id: `cold-${i}`, filename });
    }
    const app = buildRemoteApp(async (id) => records.get(id) ?? null);

    let active = 0;
    let peakActive = 0;
    const resolvers = [];
    probeVideoGeometryResult.mockImplementation(() => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      return new Promise((resolve) => {
        resolvers.push((result) => {
          active -= 1;
          resolve(result);
        });
      });
    });

    const firstTwo = Promise.all([
      request(app).get('/api/video-gen/history/cold-1?geometry=true').set('X-Forwarded-For', REMOTE_IP),
      request(app).get('/api/video-gen/history/cold-2?geometry=true').set('X-Forwarded-For', REMOTE_IP),
    ]);
    await expect.poll(() => probeVideoGeometryResult.mock.calls.length).toBe(2);

    // Distinct cold files beyond the anonymous concurrency cap are shed with retryable 429 without spawning ffprobe.
    const [shed3, shed4] = await Promise.all([
      request(app).get('/api/video-gen/history/cold-3?geometry=true').set('X-Forwarded-For', REMOTE_IP),
      request(app).get('/api/video-gen/history/cold-4?geometry=true').set('X-Forwarded-For', REMOTE_IP),
    ]);
    expect([shed3.status, shed3.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);
    expect([shed4.status, shed4.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);
    expect(Number(shed3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(shed3.body.context?.retryAfterMs).toBeGreaterThan(0);
    expect(peakActive).toBe(2);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);

    const geometry = { width: 1280, height: 720, fps: 24, numFrames: 48, durationSec: 2 };
    for (const resolve of resolvers) resolve({ status: 'ok', geometry });
    const [res1, res2] = await firstTwo;
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // A shed file was not poisoned in the cache and probes normally once capacity frees up.
    probeVideoGeometryResult.mockResolvedValueOnce({ status: 'ok', geometry });
    const retry3 = await request(app).get('/api/video-gen/history/cold-3?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(retry3.status).toBe(200);
    expect(retry3.body).toMatchObject({ id: 'cold-3', width: 1280, height: 720 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(3);
  });

  it('bounds cold probes across many distinct files within a window while preserving cached playback and post-cooldown admission', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const records = new Map();
    for (let i = 0; i < 18; i += 1) {
      const filename = `distinct-window-${i}.mp4`;
      await writeFile(join(PATHS.videos, filename), `window-payload-${i}`);
      records.set(`win-${i}`, { id: `win-${i}`, filename });
    }
    const app = buildRemoteApp(async (id) => records.get(id) ?? null);
    const geometry = { width: 1280, height: 720, fps: 24, numFrames: 48, durationSec: 2 };
    probeVideoGeometryResult.mockResolvedValue({ status: 'ok', geometry });

    for (let i = 0; i < 16; i += 1) {
      const res = await request(app).get(`/api/video-gen/history/win-${i}?geometry=true`).set('X-Forwarded-For', REMOTE_IP);
      expect(res.status, `win-${i}`).toBe(200);
    }
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(16);

    // Further distinct cold files within the window are refused with retryable 429 without spawning ffprobe.
    const capped16 = await request(app).get('/api/video-gen/history/win-16?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    const capped17 = await request(app).get('/api/video-gen/history/win-17?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([capped16.status, capped16.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);
    expect([capped17.status, capped17.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);
    expect(Number(capped16.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(16);

    // Already-cached clips keep serving ordinary playback with zero additional probes.
    const cachedHit = await request(app).get('/api/video-gen/history/win-0?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(cachedHit.status).toBe(200);
    expect(cachedHit.body).toMatchObject({ id: 'win-0', width: 1280, height: 720 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(16);

    // After the admission window elapses, cold probing resumes.
    fakeNow += 60_001;
    const recovered = await request(app).get('/api/video-gen/history/win-16?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ id: 'win-16', width: 1280, height: 720 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(17);
  });

  it('caches stable invalid results per revision, retries transient unavailable results after cooldown on an unchanged file, and refuses missing files without probing', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    await writeFile(join(PATHS.videos, 'corrupt.mp4'), 'not-a-video');
    await writeFile(join(PATHS.videos, 'transient.mp4'), 'valid-video-bytes');
    const records = new Map([
      ['corrupt-1', { id: 'corrupt-1', filename: 'corrupt.mp4' }],
      ['transient-1', { id: 'transient-1', filename: 'transient.mp4' }],
      ['missing-1', { id: 'missing-1', filename: 'missing.mp4' }],
    ]);
    const app = buildRemoteApp(async (id) => records.get(id) ?? null);

    // Stable invalid file probes once and stays cached even after cooldown time passes.
    probeVideoGeometryResult.mockResolvedValueOnce({ status: 'invalid' });
    const bad1 = await request(app).get('/api/video-gen/history/corrupt-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    fakeNow += 30_000;
    const bad2 = await request(app).get('/api/video-gen/history/corrupt-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([bad1.status, bad1.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect([bad2.status, bad2.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(1);

    // Transient ffprobe unavailability (timeout, EMFILE, missing binary) is held only for bounded cooldown,
    // then recovers on the exact same unchanged file once ffprobe succeeds.
    probeVideoGeometryResult.mockResolvedValueOnce({ status: 'unavailable' });
    const fail1 = await request(app).get('/api/video-gen/history/transient-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([fail1.status, fail1.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);

    fakeNow += 1000;
    const duringCooldown = await request(app).get('/api/video-gen/history/transient-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([duringCooldown.status, duringCooldown.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(2);

    fakeNow += 10_000;
    probeVideoGeometryResult.mockResolvedValueOnce({
      status: 'ok',
      geometry: { width: 1920, height: 1080, fps: 24, numFrames: 72, durationSec: 3 },
    });
    const recovered = await request(app).get('/api/video-gen/history/transient-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ id: 'transient-1', width: 1920, height: 1080, fps: 24, numFrames: 72 });
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(3);

    // Once recovered, the positive geometry is cached per revision.
    const cachedAfterRecovery = await request(app).get('/api/video-gen/history/transient-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect(cachedAfterRecovery.status).toBe(200);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(3);

    // Missing file on disk never spawns ffprobe for a remote caller.
    const missing = await request(app).get('/api/video-gen/history/missing-1?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([missing.status, missing.body.code]).toEqual([422, 'VIDEO_GEOMETRY_UNAVAILABLE']);
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(3);

    // Plain read without ?geometry=true remains open to remote callers.
    const plain = await request(app).get('/api/video-gen/history/missing-1').set('X-Forwarded-For', REMOTE_IP);
    expect(plain.status).toBe(200);
    expect(plain.body).toEqual({ id: 'missing-1', filename: 'missing.mp4' });
  });

  it('queues four-pane operator compare (A/B + previous/next) within the concurrency bound without dropping panes', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const records = new Map();
    for (const id of ['take-a', 'take-b', 'prev-cut', 'next-cut']) {
      const filename = `compare-${id}.mp4`;
      await writeFile(join(PATHS.videos, filename), `payload-${id}`);
      records.set(id, { id, filename });
    }
    const localApp = buildLocalApp(async (id) => records.get(id) ?? null);
    const geometry = { width: 1280, height: 720, fps: 24, numFrames: 48, durationSec: 2 };

    let active = 0;
    let peakActive = 0;
    const resolvers = [];
    probeVideoGeometryResult.mockImplementation(() => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({ status: 'ok', geometry });
        });
      });
    });

    const fourPanes = Promise.all(
      ['take-a', 'take-b', 'prev-cut', 'next-cut'].map((id) =>
        request(localApp).get(`/api/video-gen/history/${id}?geometry=true`)),
    );

    // First two probes run immediately; remaining two wait in the bounded operator queue.
    await expect.poll(() => probeVideoGeometryResult.mock.calls.length).toBe(2);
    expect(peakActive).toBe(2);
    resolvers.shift()();
    resolvers.shift()();

    // Queued third and fourth probes drain as slots free up without ever exceeding concurrency 2.
    await expect.poll(() => probeVideoGeometryResult.mock.calls.length).toBe(4);
    expect(peakActive).toBe(2);
    resolvers.shift()();
    resolvers.shift()();

    const responses = await fourPanes;
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ width: 1280, height: 720, fps: 24, numFrames: 48 });
    }
    expect(probeVideoGeometryResult).toHaveBeenCalledTimes(4);
  });

  it('prevents anonymous cold-probe saturation from starving authorized operator playback (local and session)', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const records = new Map();
    for (let i = 0; i < 23; i += 1) {
      const filename = `saturation-${i}.mp4`;
      await writeFile(join(PATHS.videos, filename), `sat-payload-${i}`);
      records.set(`sat-${i}`, { id: `sat-${i}`, filename });
    }
    const getItem = async (id) => records.get(id) ?? null;
    const remoteApp = buildRemoteApp(getItem);
    const localApp = buildLocalApp(getItem);
    const geometry = { width: 1920, height: 1080, fps: 24, numFrames: 72, durationSec: 3 };
    probeVideoGeometryResult.mockResolvedValue({ status: 'ok', geometry });

    // Anonymous remote caller holds both anonymous in-flight slots; operator lane stays unblocked.
    const anonResolvers = [];
    probeVideoGeometryResult.mockImplementation((filePath) => {
      if (filePath.includes('saturation-0') || filePath.includes('saturation-1')) {
        return new Promise((resolve) => {
          anonResolvers.push(() => resolve({ status: 'ok', geometry }));
        });
      }
      return Promise.resolve({ status: 'ok', geometry });
    });

    const anonInFlight = Promise.all([
      request(remoteApp).get('/api/video-gen/history/sat-0?geometry=true').set('X-Forwarded-For', REMOTE_IP),
      request(remoteApp).get('/api/video-gen/history/sat-1?geometry=true').set('X-Forwarded-For', REMOTE_IP),
    ]);
    await expect.poll(() => anonResolvers.length).toBe(2);

    const anonThirdInFlight = await request(remoteApp).get('/api/video-gen/history/sat-2?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([anonThirdInFlight.status, anonThirdInFlight.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);

    // While both anonymous slots are occupied, local operator still resolves a cold clip immediately.
    const localDuringAnonInFlight = await request(localApp).get('/api/video-gen/history/sat-21?geometry=true');
    expect(localDuringAnonInFlight.status).toBe(200);
    expect(localDuringAnonInFlight.body).toMatchObject({ id: 'sat-21', width: 1920, height: 1080, fps: 24 });

    for (const resolve of anonResolvers) resolve();
    const [anon0, anon1] = await anonInFlight;
    expect(anon0.status).toBe(200);
    expect(anon1.status).toBe(200);

    // Anonymous remote caller exhausts the remaining 14 probes of its 16/min rolling budget.
    probeVideoGeometryResult.mockResolvedValue({ status: 'ok', geometry });
    for (let i = 2; i < 16; i += 1) {
      const res = await request(remoteApp).get(`/api/video-gen/history/sat-${i}?geometry=true`).set('X-Forwarded-For', REMOTE_IP);
      expect(res.status).toBe(200);
    }
    const anonBlocked = await request(remoteApp).get('/api/video-gen/history/sat-16?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([anonBlocked.status, anonBlocked.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);

    // Local password-free operator is isolated from the anonymous budget and resolves cold clips cleanly.
    const localOperatorRes = await request(localApp).get('/api/video-gen/history/sat-16?geometry=true');
    expect(localOperatorRes.status).toBe(200);
    expect(localOperatorRes.body).toMatchObject({ id: 'sat-16', width: 1920, height: 1080, fps: 24 });

    // Authenticated remote operator session (when auth is enabled) also uses the trusted operator lane.
    auth.enabled = true;
    auth.session = { kind: 'session', sessionId: 'sess-op-1', label: null };
    const sessionFourPane = await Promise.all(
      ['sat-17', 'sat-18', 'sat-19', 'sat-20'].map((id) =>
        request(remoteApp)
          .get(`/api/video-gen/history/${id}?geometry=true`)
          .set('X-Forwarded-For', REMOTE_IP)
          .set('Authorization', 'Bearer operator-session-token')),
    );
    for (const res of sessionFourPane) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ width: 1920, height: 1080, fps: 24 });
    }

    // Back in password-free mode, anonymous caller is still capped until the window elapses.
    auth.enabled = false;
    const stillAnonBlocked = await request(remoteApp).get('/api/video-gen/history/sat-22?geometry=true').set('X-Forwarded-For', REMOTE_IP);
    expect([stillAnonBlocked.status, stillAnonBlocked.body.code]).toEqual([429, 'VIDEO_GEOMETRY_BUSY']);
  });
});

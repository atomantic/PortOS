import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { CANCEL_ALREADY_TERMINAL } from '../lib/cancelResponse.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp, REMOTE_ADDRESS } from '../test/helpers/hostControlTestHarness.js';

const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-timeline-host-') }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-video-timeline-host-') }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
afterAll(cleanupTempDataRoots);

vi.mock('../services/videoTimeline/local.js', () => ({
  listProjects: vi.fn(),
  listProjectSummaries: vi.fn(),
  getProject: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  retireEarlierFilmRenders: vi.fn(),
  renderProject: vi.fn(),
  projectRenderState: vi.fn(async () => ({ activeRenderJobId: 'job-1' })),
  withTimelineFrame: vi.fn(async (project) => project),
  attachSseClient: vi.fn(() => false),
  cancelRender: vi.fn(() => true),
}));
vi.mock('../services/mediaWaveform.js', () => ({ readWaveform: vi.fn(async () => ({ status: 'no-audio' })) }));

import * as svc from '../services/videoTimeline/local.js';
import { validateSegments } from '../services/videoTimeline/segments.js';
import videoTimelineRoutes from './videoTimeline.js';
import { filmLookPreset } from '../lib/film/filmLook.js';
import { readWaveform } from '../services/mediaWaveform.js';

describe('videoTimeline routes', () => {
  let app;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/video-timeline', videoTimelineRoutes);
    app.use(errorMiddleware);
    vi.clearAllMocks();
  });

  it('requires an exact validated preview token before retiring earlier Film renders', async () => {
    svc.retireEarlierFilmRenders.mockResolvedValue({ ok: true });
    const path = '/api/video-timeline/projects/film/storage/earlier';
    expect((await request(app).post(path).send({})).status).toBe(400);
    expect((await request(app).post(path).send({ preview: 'stale' })).status).toBe(400);
    expect((await request(app).post(path).send({ preview: 'a'.repeat(64), arbitrary: true })).status).toBe(400);
    expect(svc.retireEarlierFilmRenders).not.toHaveBeenCalled();
    expect((await request(app).post(path).send({ preview: 'a'.repeat(64) })).body).toEqual({ ok: true });
    expect(svc.retireEarlierFilmRenders).toHaveBeenCalledWith('film', 'a'.repeat(64));
  });

  describe('GET /projects', () => {
  it('rejects a repeated query key with 400 (projects, #16428)', async () => {
    const res = await request(app).get('/api/video-timeline/projects?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

    it('returns the project list', async () => {
      svc.listProjects.mockResolvedValue([{ id: 'a', name: 'A' }]);
      const r = await request(app).get('/api/video-timeline/projects');
      expect(r.status).toBe(200);
      expect(r.body).toHaveLength(1);
    });

    it('returns a bounded envelope when pagination is requested', async () => {
      svc.listProjects.mockResolvedValueOnce(
        Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, name: `P${i}` }))
      );
      const r = await request(app).get('/api/video-timeline/projects?limit=2&offset=1');
      expect(r.status).toBe(200);
      expect(r.body.items).toHaveLength(2);
      expect(r.body.items[0].id).toBe('p1');
      expect(r.body.total).toBe(5);
      expect(r.body.limit).toBe(2);
      expect(r.body.offset).toBe(1);
    });

    it('returns project summaries when view=summary is requested', async () => {
      const summary = [{ id: 'a', name: 'A', blockCount: 2, totalSec: 5, firstClipId: 'c1', firstStill: null }];
      svc.listProjectSummaries.mockResolvedValueOnce(summary);
      const r = await request(app).get('/api/video-timeline/projects?view=summary');
      expect(r.status).toBe(200);
      expect(r.body).toEqual(summary);
      expect(svc.listProjectSummaries).toHaveBeenCalledTimes(1);
      expect(svc.listProjects).not.toHaveBeenCalled();
    });

    it('paginates summary rows when view=summary is combined with limit and offset', async () => {
      svc.listProjectSummaries.mockResolvedValueOnce(
        Array.from({ length: 4 }, (_, i) => ({
          id: `p${i}`, name: `P${i}`, blockCount: 1, totalSec: 3, firstClipId: `c${i}`, firstStill: null,
        }))
      );
      const r = await request(app).get('/api/video-timeline/projects?view=summary&limit=2&offset=1');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        items: [
          { id: 'p1', name: 'P1', blockCount: 1, totalSec: 3, firstClipId: 'c1', firstStill: null },
          { id: 'p2', name: 'P2', blockCount: 1, totalSec: 3, firstClipId: 'c2', firstStill: null },
        ],
        total: 4,
        limit: 2,
        offset: 1,
      });
      expect(svc.listProjectSummaries).toHaveBeenCalledTimes(1);
      expect(svc.listProjects).not.toHaveBeenCalled();
    });

    it('uses full project list when view=full is explicitly passed', async () => {
      svc.listProjects.mockResolvedValueOnce([{ id: 'a', name: 'A', segments: [] }]);
      const r = await request(app).get('/api/video-timeline/projects?view=full');
      expect(r.status).toBe(200);
      expect(svc.listProjects).toHaveBeenCalledTimes(1);
      expect(svc.listProjectSummaries).not.toHaveBeenCalled();
    });

    it('rejects an invalid view parameter with 400', async () => {
      const r = await request(app).get('/api/video-timeline/projects?view=invalid');
      expect(r.status).toBe(400);
      expect(svc.listProjects).not.toHaveBeenCalled();
      expect(svc.listProjectSummaries).not.toHaveBeenCalled();
    });
  });

  describe('POST /projects', () => {
    it('rejects empty name', async () => {
      const r = await request(app).post('/api/video-timeline/projects').send({ name: '' });
      expect(r.status).toBe(400);
    });

    it('creates a project and returns it', async () => {
      svc.createProject.mockResolvedValue({ id: 'p1', name: 'My Edit', clips: [] });
      const r = await request(app).post('/api/video-timeline/projects').send({ name: 'My Edit' });
      expect(r.status).toBe(201);
      expect(r.body.id).toBe('p1');
      expect(svc.createProject).toHaveBeenCalledWith('My Edit');
    });
  });

  describe('GET /projects/:id', () => {
    it('returns 404 when project missing', async () => {
      svc.getProject.mockResolvedValue(null);
      const r = await request(app).get('/api/video-timeline/projects/nope');
      expect(r.status).toBe(404);
    });

    it('returns the project when found', async () => {
      svc.getProject.mockResolvedValue({ id: 'p1', name: 'A', clips: [] });
      const r = await request(app).get('/api/video-timeline/projects/p1');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ name: 'A', activeRenderJobId: 'job-1' });
      expect(svc.projectRenderState).toHaveBeenCalledExactlyOnceWith('p1', { id: 'p1', name: 'A', clips: [] });
    });
  });

  describe('PATCH /projects/:id', () => {
    it('fills a film look sent by preset name from the preset (#28422)', async () => {
      const look = { preset: 'vhs' };
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({
        segments: [
          { type: 'clip', clipId: '11111111-1111-4111-8111-111111111111', inSec: 0, outSec: 1, filmLook: look },
          { type: 'still', assetKind: 'images', assetFile: 'a.png', durationSec: 1, filmLook: look },
        ],
        finishing: { filmLook: look, scenes: [{ startSec: 0, endSec: 1, filmLook: look }] },
      });
      expect(r.status).toBe(200);
      const saved = svc.updateProject.mock.calls.at(-1)[1];
      const filled = filmLookPreset('vhs');
      expect(saved.segments.map((segment) => segment.filmLook)).toEqual([filled, filled]);
      expect(saved.finishing).toEqual({ filmLook: filled, scenes: [{ startSec: 0, endSec: 1, filmLook: filled }] });
    });

    it('rejects clip with negative inSec', async () => {
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({
        clips: [{ clipId: '11111111-1111-4111-8111-111111111111', inSec: -1, outSec: 2 }],
      });
      expect(r.status).toBe(400);
    });

    it('rejects empty patch body', async () => {
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({});
      expect(r.status).toBe(400);
    });

    it('forwards expectedUpdatedAt to the service', async () => {
      svc.updateProject.mockResolvedValue({ id: 'p1', name: 'X', clips: [] });
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({
        name: 'X',
        expectedUpdatedAt: '2026-01-01T00:00:00Z',
      });
      expect(r.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('p1', { name: 'X' }, '2026-01-01T00:00:00Z');
    });

    it('keeps speed and reverse on every segment when one clip changes volume', async () => {
      const base = { type: 'clip', inSec: 0, outSec: 6, fadeInSec: 0, fadeOutSec: 0, volume: 1 };
      const segments = [
        { ...base, clipId: '11111111-1111-4111-8111-111111111111', speedFps: 24, reverse: true },
        { ...base, clipId: '22222222-2222-4222-8222-222222222222', speedFps: -12 },
      ];
      svc.updateProject.mockImplementation(async (_id, patch) => ({ id: 'p1', segments: validateSegments(patch.segments) }));
      const edited = [segments[0], { ...segments[1], volume: 0.5 }];
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({ segments: edited });
      expect(r.status).toBe(200);
      expect(r.body.segments).toEqual(edited);
    });

    it('forwards a multi-clip update', async () => {
      svc.updateProject.mockResolvedValue({ id: 'p1', clips: [] });
      const clips = [
        { clipId: '11111111-1111-4111-8111-111111111111', inSec: 0, outSec: 4 },
        { clipId: '22222222-2222-4222-8222-222222222222', inSec: 1.5, outSec: 3.5 },
      ];
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({ clips });
      expect(r.status).toBe(200);
      expect(svc.updateProject).toHaveBeenCalledWith('p1', { clips }, undefined);
    });

    it('rejects a path-like clipId', async () => {
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({
        clips: [{ clipId: '../video-projects', inSec: 0, outSec: 1 }],
      });
      expect(r.status).toBe(400);
      expect(svc.updateProject).not.toHaveBeenCalled();
    });

    it('rejects outSec <= inSec', async () => {
      const r = await request(app).patch('/api/video-timeline/projects/p1').send({
        clips: [{ clipId: '11111111-1111-4111-8111-111111111111', inSec: 2, outSec: 2 }],
      });
      expect(r.status).toBe(400);
    });
  });

  describe('DELETE /projects/:id', () => {
    it('proxies to the service', async () => {
      svc.deleteProject.mockResolvedValue({ ok: true });
      const r = await request(app).delete('/api/video-timeline/projects/p1');
      expect(r.status).toBe(200);
      expect(svc.deleteProject).toHaveBeenCalledWith('p1');
    });
  });

  describe('POST /projects/:id/render', () => {
    it('proxies to the service and returns the jobId', async () => {
      svc.renderProject.mockResolvedValue({ jobId: 'job-123' });
      const r = await request(app).post('/api/video-timeline/projects/p1/render').send({});
      expect(r.status).toBe(200);
      expect(svc.renderProject).toHaveBeenLastCalledWith('p1', { refuseUnchanged: true });
      await request(app).post('/api/video-timeline/projects/p1/render').send({ again: true });
      expect(svc.renderProject).toHaveBeenLastCalledWith('p1', { refuseUnchanged: false });
    });
  });

  describe('POST /:jobId/cancel', () => {
    it('accepts cancellation for an active render', async () => {
      const r = await request(app).post('/api/video-timeline/job-123/cancel');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true });
      expect(svc.cancelRender).toHaveBeenCalledWith('job-123');
    });

    it.each([
      [false, 404, 'NOT_FOUND'],
      [CANCEL_ALREADY_TERMINAL, 409, 'ALREADY_TERMINAL'],
    ])('maps %j to HTTP %i', async (result, status, code) => {
      svc.cancelRender.mockReturnValueOnce(result);
      const r = await request(app).post('/api/video-timeline/job-123/cancel');
      expect(r.status).toBe(status);
      expect(r.body.code).toBe(code);
    });
  });

  describe('GET /:jobId/events', () => {
    it('returns 404 when job is unknown', async () => {
      svc.attachSseClient.mockReturnValue(false);
      const r = await request(app).get('/api/video-timeline/unknown/events');
      expect(r.status).toBe(404);
      expect(r.body.error).toMatch(/not found/i);
      expect(r.body.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /waveform', () => {
    it('reads one bounded window of a named asset with a cancel signal', async () => {
      const r = await request(app).get('/api/video-timeline/waveform?kind=music&ref=example.wav&window=2');
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'no-audio' });
      expect(readWaveform).toHaveBeenCalledWith({ kind: 'music', ref: 'example.wav', window: 2 }, { signal: expect.any(AbortSignal) });
    });

    it.each([
      'kind=images&ref=a.png',
      'kind=music',
      'kind=music&ref=a.wav&window=-1',
      'kind=music&ref=a.wav&window=100000',
      'kind=music&ref=a.wav&stream=1',
      'kind=video&ref=..%2Fsecret',
    ])('refuses %s', async (query) => {
      const r = await request(app).get(`/api/video-timeline/waveform?${query}`);
      expect(r.status).toBe(400);
      expect(readWaveform).not.toHaveBeenCalled();
    });
  });

  describe('GET /waveform host-control authorization', () => {
    const mounts = [['/api/video-timeline', videoTimelineRoutes]];
    const waveformPath = '/api/video-timeline/waveform?kind=music&ref=example.wav&window=0';

    beforeEach(() => {
      auth.enabled = false;
    });

    it('refuses remote password-free GET and HEAD requests without invoking readWaveform', async () => {
      await expectRemoteRefusal(mounts, ['get', waveformPath, undefined, readWaveform]);
      await expectRemoteRefusal(mounts, ['get', '/api/video-timeline/waveform/?kind=music&ref=example.wav&window=0', undefined, readWaveform]);

      const head = await callRoute(await hostControlApp(REMOTE_ADDRESS, mounts), ['head', waveformPath]);
      expect(head.status).toBe(403);
      expect(readWaveform).not.toHaveBeenCalled();
    });

    it('allows local loopback operators, signed-in operator sessions, and delegated agent sessions', async () => {
      await expectAuthorizedWorkflows({
        auth,
        mounts,
        workflows: [['get', waveformPath, undefined, readWaveform, 200]],
      });

      const { createSession } = await import('../services/auth.js');
      auth.enabled = true;
      const operator = await createSession();
      const before = readWaveform.mock.calls.length;
      const response = await callRoute(
        await hostControlApp(REMOTE_ADDRESS, mounts),
        ['get', waveformPath],
        { Authorization: `Bearer ${operator.token}` },
      );
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'no-audio' });
      expect(readWaveform).toHaveBeenCalledTimes(before + 1);
    });
  });
});

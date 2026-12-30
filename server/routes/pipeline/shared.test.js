import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { Router } from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { z } from '../../lib/schema/index.js';

const getSeriesMock = vi.fn(async (id) => {
  if (id === 'missing') throw Object.assign(new Error('Series not found'), { code: 'PIPELINE_SERIES_NOT_FOUND' });
  return { id };
});

vi.mock('../../services/pipeline/series.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSeries: (...args) => getSeriesMock(...args),
}));

const { mountSeriesSseRoutes } = await import('./shared.js');

const sampleSchema = z.object({
  mode: z.enum(['fresh', 'resume']).optional(),
  providerId: z.string().optional(),
});

const buildApp = (config) => {
  const router = Router();
  mountSeriesSseRoutes(router, config);
  const app = express();
  app.use(express.json());
  app.use('/api/pipeline', router);
  app.use(errorMiddleware);
  return app;
};

describe('mountSeriesSseRoutes', () => {
  beforeEach(() => {
    getSeriesMock.mockClear();
  });

  it('mounts start, progress, status, and cancel routes under basePath', async () => {
    const start = vi.fn(() => ({ runId: 'run-1', alreadyRunning: false }));
    const attach = vi.fn((_id, res) => {
      res.status(200).json({ attached: true });
      return true;
    });
    const isActive = vi.fn(() => true);
    const cancel = vi.fn(() => true);

    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      start,
      attach,
      isActive,
      cancel,
      notActiveMessage: 'No active sample run for this series',
    });

    const started = await request(app).post('/api/pipeline/series/ser-1/sample/run').send({ mode: 'fresh' });
    expect(started.status).toBe(200);
    expect(started.body).toEqual({
      runId: 'run-1',
      alreadyRunning: false,
      sseUrl: '/api/pipeline/series/ser-1/sample/run/progress',
    });
    expect(start).toHaveBeenCalledWith('ser-1', { mode: 'fresh' });

    const progress = await request(app).get('/api/pipeline/series/ser-1/sample/run/progress');
    expect(progress.status).toBe(200);
    expect(progress.body).toEqual({ attached: true });
    expect(attach).toHaveBeenCalledWith('ser-1', expect.any(Object));

    const status = await request(app).get('/api/pipeline/series/ser-1/sample/run/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ active: true });
    expect(isActive).toHaveBeenCalledWith('ser-1');

    const canceled = await request(app).post('/api/pipeline/series/ser-1/sample/run/cancel').send({});
    expect(canceled.status).toBe(200);
    expect(canceled.body).toEqual({ canceled: true });
    expect(cancel).toHaveBeenCalledWith('ser-1');
  });

  it('returns 404 with notActiveMessage when attach returns false', async () => {
    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      start: vi.fn(),
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'No active sample run for this series',
    });

    const res = await request(app).get('/api/pipeline/series/ser-1/sample/run/progress');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('No active sample run for this series');
  });

  it('supports startPath override while keeping progress, status, cancel, and sseUrl under basePath', async () => {
    const start = vi.fn(async () => ({ runId: 'stream-1', alreadyRunning: false }));
    const app = buildApp({
      basePath: '/series/:id/sample',
      startPath: '/series/:id/sample/stream',
      schema: sampleSchema,
      start,
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      cancel: vi.fn(() => true),
      notActiveMessage: 'Not active',
    });

    const started = await request(app).post('/api/pipeline/series/ser-2/sample/stream').send({ mode: 'resume' });
    expect(started.status).toBe(200);
    expect(started.body).toEqual({
      runId: 'stream-1',
      alreadyRunning: false,
      sseUrl: '/api/pipeline/series/ser-2/sample/progress',
    });

    const status = await request(app).get('/api/pipeline/series/ser-2/sample/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ active: false });

    const canceled = await request(app).post('/api/pipeline/series/ser-2/sample/cancel').send({});
    expect(canceled.status).toBe(200);
    expect(canceled.body).toEqual({ canceled: true });
  });

  it('validates before series lookup by default (400 before getSeries on missing series)', async () => {
    const start = vi.fn();
    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      start,
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'Not active',
    });

    const res = await request(app).post('/api/pipeline/series/missing/sample/run').send({ mode: 'invalid' });
    expect(res.status).toBe(400);
    expect(getSeriesMock).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('looks up series before validating when validateBeforeLookup is false (404 before validation)', async () => {
    const start = vi.fn();
    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      validateBeforeLookup: false,
      start,
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'Not active',
    });

    const missingRes = await request(app).post('/api/pipeline/series/missing/sample/run').send({ mode: 'invalid' });
    expect(missingRes.status).toBe(404);
    expect(getSeriesMock).toHaveBeenCalledWith('missing');
    expect(start).not.toHaveBeenCalled();

    const invalidRes = await request(app).post('/api/pipeline/series/ser-1/sample/run').send({ mode: 'invalid' });
    expect(invalidRes.status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it('runs async beforeLookup hook before series lookup', async () => {
    const start = vi.fn();
    const beforeLookup = vi.fn(async (body) => {
      if (body.providerId === 'bad') {
        throw new ServerError('Bad provider', { status: 400 });
      }
    });
    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      beforeLookup,
      start,
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'Not active',
    });

    const res = await request(app).post('/api/pipeline/series/missing/sample/run').send({ providerId: 'bad' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad provider');
    expect(beforeLookup).toHaveBeenCalledWith({ providerId: 'bad' }, expect.any(Object));
    expect(getSeriesMock).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('applies mapBody and spreads runner result verbatim (including conflict flags)', async () => {
    const start = vi.fn(async () => ({ runId: 'live-1', alreadyRunning: true, conflict: true }));
    const app = buildApp({
      basePath: '/series/:id/sample/run',
      schema: sampleSchema,
      mapBody: (body) => ({ providerOverride: body.providerId, mode: body.mode }),
      start,
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'Not active',
    });

    const res = await request(app)
      .post('/api/pipeline/series/ser-1/sample/run')
      .send({ providerId: 'openai', mode: 'fresh' });
    expect(res.status).toBe(200);
    expect(start).toHaveBeenCalledWith('ser-1', { providerOverride: 'openai', mode: 'fresh' });
    expect(res.body).toEqual({
      runId: 'live-1',
      alreadyRunning: true,
      conflict: true,
      sseUrl: '/api/pipeline/series/ser-1/sample/run/progress',
    });
  });

  it('omits POST .../cancel when cancel handler is not provided', async () => {
    const app = buildApp({
      basePath: '/series/:id/sample/fix',
      schema: sampleSchema,
      start: vi.fn(() => ({ runId: 'fix-1', alreadyRunning: false })),
      attach: vi.fn(() => false),
      isActive: vi.fn(() => false),
      notActiveMessage: 'Not active',
    });

    const res = await request(app).post('/api/pipeline/series/ser-1/sample/fix/cancel').send({});
    expect(res.status).toBe(404);
  });
});

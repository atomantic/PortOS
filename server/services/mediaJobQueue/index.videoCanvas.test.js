import { mediaJobQueue, persistedJobs, stubs, tempDataDir, videoGenEvents } from './index.test.fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../lib/testHelper.js';

vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn(async () => {}) }));
vi.mock('../videoGen/modelCache.js', async importOriginal => ({
  ...await importOriginal(),
  requirePinnedVideoModelCache: vi.fn(async () => {}),
}));

describe('Video Gen local canvas API', () => {
  let app;
  beforeEach(async () => {
    writeFileSync(join(tempDataDir, 'settings.json'), JSON.stringify({
      imageGen: { local: { pythonPath: '/example/python3' } },
    }));
    const { getVideoModels } = await import('../../lib/mediaModels.js');
    vi.mocked(getVideoModels).mockReturnValue([
      { id: 'example-mlx', runtime: 'mlx_video' },
      { id: 'example-custom-grid', runtime: 'mlx_video', resolutionStep: 32 },
    ]);
    const { default: express } = await import('../../lib/http/index.js');
    const { errorMiddleware } = await import('../../lib/errorHandler.js');
    const { default: renderRoutes } = await import('../../routes/videoGenRender.js');
    const { default: jobRoutes } = await import('../../routes/mediaJobs.js');
    app = express();
    app.use(express.json());
    app.use('/api/video-gen', renderRoutes);
    app.use('/api/media-jobs', jobRoutes);
    app.use(errorMiddleware);
    stubs.generateVideo.mockResolvedValue({});
  });

  it.each([
    { height: 288, modelId: undefined, effectiveHeight: 256, adjusted: true },
    { height: 290, modelId: 'example-custom-grid', effectiveHeight: 288, adjusted: true },
    { height: 320, modelId: undefined, effectiveHeight: 320, adjusted: false },
  ])('reports and dispatches the canvas for $height px and model $modelId', async ({ height, modelId, effectiveHeight, adjusted }) => {
    const requested = { width: 512, height };
    const effective = { width: 512, height: effectiveHeight };
    const canvas = { requested, effective, ...(adjusted ? { adjustmentReason: 'resolution-grid' } : {}) };
    const response = await request(app).post('/api/video-gen').send({ prompt: 'A lighthouse', backend: 'local', modelId, ...requested });
    expect(response.status).toBe(200);
    expect(response.body.canvas).toEqual(canvas);
    const { jobId } = response.body;
    const job = await request(app).get(`/api/media-jobs/${jobId}`);
    expect(job.status).toBe(200);
    expect(job.body.canvas).toEqual(canvas);
    expect(job.body.params).toMatchObject(requested);
    expect(persistedJobs().find(row => row.id === jobId)?.params).toMatchObject(requested);

    await vi.waitFor(() => expect(stubs.generateVideo).toHaveBeenCalledWith(expect.objectContaining({
      jobId, modelId: modelId ?? 'example-mlx', ...effective,
    })));
    videoGenEvents.emit('completed', { generationId: jobId, filename: 'lighthouse.mp4', ...effective });
    await vi.waitFor(async () => {
      const completed = await request(app).get(`/api/media-jobs/${jobId}`);
      expect(completed.body).toMatchObject({ status: 'completed', canvas, result: { filename: 'lighthouse.mp4' } });
    });
  });

  it('replans the canvas for a retry with edited dimensions', async () => {
    const original = await request(app).post('/api/video-gen').send({
      prompt: 'A lighthouse', backend: 'local', width: 512, height: 288,
    });
    expect(original.status).toBe(200);
    const { jobId } = original.body;
    await vi.waitFor(() => expect(stubs.generateVideo).toHaveBeenCalledTimes(1));
    videoGenEvents.emit('failed', { generationId: jobId, error: 'Synthetic render failure' });
    await vi.waitFor(() => expect(mediaJobQueue.getJob(jobId)?.status).toBe('failed'));

    const retry = await request(app).post(`/api/media-jobs/${jobId}/retry`).send({ params: { height: 320 } });
    expect(retry.status).toBe(200);
    const job = await request(app).get(`/api/media-jobs/${retry.body.jobId}`);
    expect(job.body.canvas).toEqual({
      requested: { width: 512, height: 320 },
      effective: { width: 512, height: 320 },
    });
    await vi.waitFor(() => expect(stubs.generateVideo).toHaveBeenLastCalledWith(expect.objectContaining({
      jobId: retry.body.jobId, width: 512, height: 320,
    })));
  });

  it('reads and dispatches older queue rows without canvas metadata', async () => {
    const { jobId } = await mediaJobQueue.enqueueJob({
      kind: 'video', params: { prompt: 'A lighthouse', width: 512, height: 288 },
    });
    const job = await request(app).get(`/api/media-jobs/${jobId}`);
    expect(job.status).toBe(200);
    expect(job.body).not.toHaveProperty('canvas');
    await vi.waitFor(() => expect(stubs.generateVideo).toHaveBeenCalledWith(expect.objectContaining({ jobId, width: 512, height: 288 })));
  });
});

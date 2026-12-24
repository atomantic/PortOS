import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { UNUSED_MEDIA_DELETE_MAX } from '../lib/mediaGenerationValidation.js';

const service = vi.hoisted(() => ({ summarizeUnusedMedia: vi.fn(), deleteUnusedMedia: vi.fn() }));
vi.mock('../services/mediaUnused.js', () => ({ summarizeUnusedMedia: service.summarizeUnusedMedia }));
vi.mock('../services/mediaUnusedDelete.js', () => ({ deleteUnusedMedia: service.deleteUnusedMedia }));

const { default: mediaUnusedRoutes } = await import('./mediaUnused.js');

const app = express();
app.use(express.json());
app.use('/api/media/unused', mediaUnusedRoutes);
app.use(errorMiddleware);

beforeEach(() => vi.clearAllMocks());

describe('/api/media/unused', () => {
  it('sums up one project, or the whole library', async () => {
    const summary = { replaced: { count: 1, bytes: 10 }, unlinked: { count: 0, bytes: 0 }, projects: [] };
    service.summarizeUnusedMedia.mockResolvedValue(summary);
    const res = await request(app).get('/api/media/unused?project=film:work-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(summary);
    expect(service.summarizeUnusedMedia).toHaveBeenLastCalledWith({ project: 'film:work-1' });
    expect((await request(app).get('/api/media/unused')).status).toBe(200);
    expect(service.summarizeUnusedMedia).toHaveBeenLastCalledWith({});
  });

  it('refuses a project that names no source', async () => {
    expect((await request(app).get('/api/media/unused?project=work-1')).status).toBe(400);
    expect(service.summarizeUnusedMedia).not.toHaveBeenCalled();
  });

  it('deletes the named keys and reports the ones now in use', async () => {
    const result = { items: [{ key: 'image:a.png', status: 'deleted', gone: true }], skipped: ['video:v1'] };
    service.deleteUnusedMedia.mockResolvedValue(result);
    const res = await request(app).post('/api/media/unused/delete').send({ keys: ['image:a.png', 'video:v1'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(service.deleteUnusedMedia).toHaveBeenCalledWith(['image:a.png', 'video:v1']);
  });

  it('refuses a missing, malformed or over-limit key list before anything is deleted', async () => {
    const tooMany = Array.from({ length: UNUSED_MEDIA_DELETE_MAX + 1 }, (_, i) => `image:${i}.png`);
    for (const body of [{}, { keys: [] }, { keys: ['a.png'] }, { keys: ['image:../a.png'] }, { keys: tooMany }, { keys: ['image:a.png'], force: true }]) {
      expect((await request(app).post('/api/media/unused/delete').send(body)).status).toBe(400);
    }
    expect(service.deleteUnusedMedia).not.toHaveBeenCalled();
  });
});

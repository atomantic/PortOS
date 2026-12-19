import { describe, it, expect, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const service = vi.hoisted(() => ({ getMediaUsageIndex: vi.fn() }));
vi.mock('../services/mediaUsage.js', () => service);

const { default: mediaUsageRoutes } = await import('./mediaUsage.js');

const app = express();
app.use(express.json());
app.use('/api/media/usages', mediaUsageRoutes);
app.use(errorMiddleware);

describe('/api/media/usages', () => {
  it('returns the usage index keyed like media cards', async () => {
    const items = { 'image:a.png': [{ source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Board', role: 'Panel 1', href: '/storyboards/sb-1/panel/p-1' }] };
    service.getMediaUsageIndex.mockResolvedValue(items);
    const res = await request(app).get('/api/media/usages');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items });
  });

  describe('POST /lookup', () => {
    const index = {
      'image:a.png': [{ source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Board', role: 'Panel 1', href: '/x' }],
      'video:v1': [{ source: 'collection', label: 'Collection', id: 'c-1', title: 'C', role: '', href: '/y' }],
    };

    it('returns only the requested keys that are used', async () => {
      service.getMediaUsageIndex.mockResolvedValue(index);
      const res = await request(app).post('/api/media/usages/lookup').send({ keys: ['image:a.png', 'image:unused.png', '__proto__'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: { 'image:a.png': index['image:a.png'] } });
    });

    it('rejects a missing, malformed, or over-limit key list', async () => {
      for (const body of [{}, { keys: 'image:a.png' }, { keys: [''] }, { keys: [1] }, { keys: Array.from({ length: 501 }, (_, i) => `image:${i}.png`) }]) {
        const res = await request(app).post('/api/media/usages/lookup').send(body);
        expect(res.status).toBe(400);
      }
    });

    it('accepts exactly 500 keys and leaves GET intact', async () => {
      service.getMediaUsageIndex.mockResolvedValue(index);
      const keys = Array.from({ length: 500 }, (_, i) => `image:${i}.png`);
      expect((await request(app).post('/api/media/usages/lookup').send({ keys })).status).toBe(200);
      const res = await request(app).get('/api/media/usages');
      expect(res.body).toEqual({ items: index });
    });
  });
});

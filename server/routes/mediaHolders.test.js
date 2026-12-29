import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const service = vi.hoisted(() => ({ listMediaHolders: vi.fn(), makeMediaPrimary: vi.fn() }));
vi.mock('../services/mediaHolders.js', () => service);

const { default: mediaHoldersRoutes } = await import('./mediaHolders.js');

const app = express();
app.use(express.json());
app.use('/api/media/holders', mediaHoldersRoutes);
app.use(errorMiddleware);

beforeEach(() => {
  service.listMediaHolders.mockReset();
  service.makeMediaPrimary.mockReset();
});

describe('/api/media/holders', () => {
  it('lists the holders map', async () => {
    service.listMediaHolders.mockResolvedValue({ self: 'inst-self', items: {} });
    const res = await request(app).get('/api/media/holders');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ self: 'inst-self', items: {} });
  });

  it('passes card keys through a bounded lookup and preserves the response shape', async () => {
    const keys = ['image:a.png', 'video:history-row', ...Array.from({ length: 498 }, (_, index) => `image:${index}.png`)];
    const body = { self: 'inst-self', items: { 'video:a.mp4': { kind: 'video', filename: 'a.mp4', cardKeys: ['video:history-row'] } } };
    service.listMediaHolders.mockResolvedValue(body);
    const res = await request(app).post('/api/media/holders/lookup').send({ keys });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
    expect(service.listMediaHolders).toHaveBeenCalledExactlyOnceWith({ cardKeys: keys });
  });

  it('refuses malformed or oversize key lists before reading holders', async () => {
    const bodies = [
      {}, { keys: 'image:a.png' }, { keys: [''] }, { keys: [1] }, { keys: ['x'.repeat(513)] },
      { keys: Array(501).fill('image:a.png') }, { keys: [], unexpected: true },
    ];
    for (const body of bodies) {
      expect((await request(app).post('/api/media/holders/lookup').send(body)).status).toBe(400);
    }
    expect(service.listMediaHolders).not.toHaveBeenCalled();
  });

  it('passes a valid Make primary request through and refuses a path-like file name', async () => {
    service.makeMediaPrimary.mockResolvedValue({ primaryInstanceId: 'inst-a', released: [], pending: [], kept: [] });
    const ok = await request(app).post('/api/media/holders/primary').send({ kind: 'video', filename: 'v1.mp4', instanceId: 'inst-a' });
    expect(ok.status).toBe(200);
    expect(service.makeMediaPrimary).toHaveBeenCalledWith({ kind: 'video', filename: 'v1.mp4', instanceId: 'inst-a' });

    const bad = await request(app).post('/api/media/holders/primary').send({ kind: 'video', filename: '../history.json', instanceId: 'inst-a' });
    expect(bad.status).toBe(400);
    expect(service.makeMediaPrimary).toHaveBeenCalledTimes(1);
  });
});

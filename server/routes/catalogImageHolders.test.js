/** GET /media/holders (#25731): which catalog records hold a library image, and the maps made from it there. */
import { describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const holders = vi.hoisted(() => vi.fn());
vi.mock('../services/catalog/catalogDB.js', () => ({ listRecordsHoldingImage: holders }));
const { default: router } = await import('./catalogMedia.js');
const app = express(); app.use(express.json()); app.use(router); app.use(errorMiddleware);

describe('catalog image holders', () => {
  it('answers the records holding the image and the records where it is a map', async () => {
    const answer = { records: [{ ingredientId: 'cast-1', name: 'Example', type: 'character', kind: 'portrait',
      maps: [{ mediaKey: 'd.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true, reasons: [] } }] }], mapOf: [] };
    holders.mockResolvedValue(answer);
    const res = await request(app).get('/media/holders?mediaKey=sheet.png');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(answer);
    expect(holders).toHaveBeenCalledWith('sheet.png');
  });

  it('refuses a missing key', async () => {
    holders.mockClear();
    expect((await request(app).get('/media/holders')).status).toBe(400);
    expect(holders).not.toHaveBeenCalled();
  });
});

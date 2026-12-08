import express from '../../lib/http/index.js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'catalog-voice-design-route-' });
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../../services/authGate.js', () => ({
  requireHostControl: (req, res, next) => req.headers.authorization === 'Bearer fixture-operator' ? next() : res.sendStatus(403),
}));
const refine = vi.hoisted(() => vi.fn());
vi.mock('../../services/creativeRefinement.js', () => ({ converseCreativeRefinement: refine }));
afterAll(cleanup);
const { default: routes } = await import('./voiceDesigns.js');

const base = '/api/catalog/voice-designs';
const app = express();
app.use(express.json());
app.use(base, routes);
app.use(errorMiddleware);
const send = (method, suffix = '') => request(app)[method](base + suffix).set('Authorization', 'Bearer fixture-operator');

describe('local voice design library', () => {
  it('validates, saves, searches across designs, updates and removes a private record', async () => {
    expect((await request(app).get(base)).status).toBe(403);
    expect((await send('post').send({ label: 'Voice', description: ' ' })).status).toBe(400);
    const created = await send('post').send({ label: ' Lantern ', description: 'A smoky alto', brief: 'A warm narrator' });
    expect(created.status).toBe(201);
    const { id, createdAt } = created.body;
    expect(created.body).toMatchObject({ label: 'Lantern', description: 'A smoky alto', brief: 'A warm narrator' });
    expect((await send('get', '?q=SMOKY').send()).body).toMatchObject({ items: [{ id }], total: 1 });
    const updated = await send('put', `/${id}`).send({ label: 'Lantern', description: 'A close, hushed alto' });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ id, createdAt, description: 'A close, hushed alto' });
    expect((await send('get', `/${id}`)).body).toMatchObject({ description: 'A close, hushed alto' });
    expect((await send('get', '?q=smoky')).body.total).toBe(0);
    expect((await send('delete', `/${id}`)).status).toBe(200);
    expect((await send('get', `/${id}`)).status).toBe(404);
  });

  it('sends a bounded draft to the chosen provider without storing the result', async () => {
    expect((await send('post', '/draft').send({ brief: 'Blend two influences' })).status).toBe(400);
    expect(refine).not.toHaveBeenCalled();
    refine.mockResolvedValueOnce({ draft: { description: 'Low grainy alto, slightly breathy consonants.' }, sentPrompt: 'fixture' });
    const result = await send('post', '/draft').send({
      brief: '  Blend two influences.  ', description: 'Soft alto', feedback: 'Add some grain.', providerId: 'fixture-model', model: 'text-1',
    });
    expect(result.status).toBe(200);
    expect(refine).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'fixture-model', model: 'text-1', draft: { description: 'Soft alto' },
      messages: [{ role: 'user', content: '  Blend two influences.  ' }, { role: 'user', content: 'Add some grain.' }],
    }));
    expect(result.body.draft.description).toContain('grainy');
    expect((await send('get', '?q=grainy')).body.total).toBe(0);
    refine.mockResolvedValueOnce({ draft: { description: ' ' } });
    expect((await send('post', '/draft').send({ brief: 'A voice', providerId: 'fixture-model' })).status).toBe(502);
  });
});

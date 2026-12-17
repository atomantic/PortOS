import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

vi.mock('../services/threejsModels/index.js', () => ({
  listModels: vi.fn(async () => []),
  getModel: vi.fn(),
  createModel: vi.fn(),
  startGeneration: vi.fn(),
  deleteModel: vi.fn(),
  cancelModelGeneration: vi.fn(),
  getModelSource: vi.fn(),
}));

vi.mock('../services/threejsModels/productSheet.js', () => ({ findProductSheetForImage: vi.fn() }));
import { findProductSheetForImage } from '../services/threejsModels/productSheet.js';
import * as models from '../services/threejsModels/index.js';
import routes from './threejsModels.js';

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/threejs-models', routes);
  app.use(errorMiddleware);
  return app;
};

describe('Three.js model routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists full records by default and the summary projection for ?view=summary', async () => {
    models.listModels.mockResolvedValue([{ id: 'threejs-1' }]);
    expect((await request(makeApp()).get('/api/threejs-models')).body).toEqual([{ id: 'threejs-1' }]);
    expect(models.listModels).toHaveBeenLastCalledWith({ summary: false });
    await request(makeApp()).get('/api/threejs-models?view=summary');
    expect(models.listModels).toHaveBeenLastCalledWith({ summary: true });
    expect((await request(makeApp()).get('/api/threejs-models?view=bogus')).status).toBe(400);
  });

  it('returns the product sheet for an object image and null for an unrelated one', async () => {
    findProductSheetForImage.mockResolvedValueOnce('sheet.png').mockResolvedValueOnce(null);
    const hit = await request(makeApp()).get('/api/threejs-models/product-sheet?filename=obj.png');
    expect(hit.status).toBe(200);
    expect(hit.body).toEqual({ sheet: 'sheet.png' });
    const miss = await request(makeApp()).get('/api/threejs-models/product-sheet?filename=other.png');
    expect(miss.body).toEqual({ sheet: null });
    const bad = await request(makeApp()).get('/api/threejs-models/product-sheet?filename=../x.png');
    expect(bad.status).toBe(400);
  });

  it('rejects paths masquerading as gallery filenames', async () => {
    const res = await request(makeApp())
      .post('/api/threejs-models')
      .send({ name: 'Bad', filename: '../secret.png', providerId: 'codex' });
    expect(res.status).toBe(400);
    expect(models.createModel).not.toHaveBeenCalled();
  });

  it('forwards a reasoning-effort override on generate and create', async () => {
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'antigravity-cli', model: 'gemini-3.6-flash', effort: 'high' });
    expect(res.status).toBe(202);
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'antigravity-cli',
      model: 'gemini-3.6-flash',
      effort: 'high',
      feedback: '',
    });

    models.createModel.mockResolvedValueOnce({ id: 'threejs-2', status: 'generating' });
    await request(makeApp())
      .post('/api/threejs-models')
      .send({ name: 'R', filename: 'r.png', providerId: 'antigravity-cli', model: 'gemini-3.6-flash', effort: 'low' });
    expect(models.createModel).toHaveBeenCalledWith(expect.objectContaining({ effort: 'low' }));
  });

  it('maps the picker\'s empty "Default effort" to an explicit null clear', async () => {
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'antigravity-cli', effort: '' });
    expect(res.status).toBe(202);
    // `null` = clear, distinct from the key being absent (= keep what's stored).
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'antigravity-cli',
      effort: null,
      feedback: '',
    });
  });

  it('rejects an effort that is not a known level', async () => {
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'antigravity-cli', effort: 'turbo' });
    expect(res.status).toBe(400);
    expect(models.startGeneration).not.toHaveBeenCalled();
  });

  it('serves the family taxonomy ahead of the :id route', async () => {
    // Registered after `/:id` this would be read as a model id and 404.
    const res = await request(makeApp()).get('/api/threejs-models/families');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ id: 'general' });
    expect(res.body.map((option) => option.id)).toContain('vehicle');
    expect(models.getModel).not.toHaveBeenCalled();
  });

  it('forwards a subject family on create and generate', async () => {
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'codex', family: 'weapon' });
    expect(res.status).toBe(202);
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'codex',
      family: 'weapon',
      feedback: '',
    });

    models.createModel.mockResolvedValueOnce({ id: 'threejs-2', status: 'generating' });
    await request(makeApp())
      .post('/api/threejs-models')
      .send({ name: 'R', filename: 'r.png', providerId: 'codex', family: 'character' });
    expect(models.createModel).toHaveBeenCalledWith(expect.objectContaining({ family: 'character' }));
  });

  it('normalizes an empty family to general rather than to a null clear', async () => {
    // Unlike effort there is no "unset" state — general IS the no-checklist
    // value, and a null here would read as "keep whatever is stored".
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'codex', family: '' });
    expect(res.status).toBe(202);
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'codex',
      family: 'general',
      feedback: '',
    });
  });

  it('degrades a family this build does not ship to general instead of 400-ing', async () => {
    // A record written by a build with a larger taxonomy (a downgrade, or a
    // restored backup) reads its stored family straight back into the refine
    // request. Rejecting it would leave that record permanently un-refinable.
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'codex', family: 'kaiju-mecha-hybrid' });
    expect(res.status).toBe(202);
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'codex',
      family: 'general',
      feedback: '',
    });
  });

  it('still rejects a family that is not a string at all', async () => {
    // A stale id is a plausible value; a number is a malformed body.
    const res = await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'codex', family: 42 });
    expect(res.status).toBe(400);
    expect(models.startGeneration).not.toHaveBeenCalled();
  });

  it('leaves the family key absent when the caller omits it', async () => {
    // Absent must stay absent — the service reads that as "keep what is stored",
    // which a preprocess that defaulted to `general` would silently overwrite.
    models.startGeneration.mockResolvedValueOnce({ id: 'threejs-1', status: 'generating' });
    await request(makeApp())
      .post('/api/threejs-models/threejs-1/generate')
      .send({ providerId: 'codex' });
    expect(models.startGeneration).toHaveBeenCalledWith('threejs-1', {
      providerId: 'codex',
      feedback: '',
    });
  });

  it('serves generated source as a JavaScript attachment', async () => {
    models.getModelSource.mockResolvedValueOnce({
      filename: 'example-robot.js',
      source: 'export function createExampleRobotModel() {}',
    });
    const res = await request(makeApp()).get('/api/threejs-models/threejs-1/source');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/javascript');
    expect(res.headers['content-disposition']).toContain('example-robot.js');
    expect(res.text).toContain('createExampleRobotModel');
  });

  it('returns 404 for a missing model', async () => {
    models.getModel.mockResolvedValueOnce(null);
    const res = await request(makeApp()).get('/api/threejs-models/missing');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('stops an active generation and refuses an idle model like Blender does', async () => {
    models.cancelModelGeneration.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
    const stopped = await request(makeApp()).post('/api/threejs-models/threejs-1/cancel').send({});
    expect(stopped.status).toBe(200);
    expect(stopped.body).toEqual({ ok: true });
    expect(models.cancelModelGeneration).toHaveBeenCalledWith('threejs-1');
    const idle = await request(makeApp()).post('/api/threejs-models/threejs-1/cancel').send({});
    expect(idle.status).toBe(404);
    expect(idle.body.code).toBe('NOT_FOUND');
  });
});

import { afterAll, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const h = vi.hoisted(() => ({ run: vi.fn() }));
const isolated = { dataRoot: () => lazyTempDataRoot('portos-film-title-') };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../services/promptRunner.js', async importOriginal => ({ ...await importOriginal(),
  resolveProviderAndModel: async () => ({ provider: { id: 'example-api', name: 'Example', type: 'api' }, selectedModel: 'model-1' }),
  assertProvider: () => {}, runPromptThroughProvider: h.run }));
vi.mock('../../services/writersRoom/filmTitle/check.js', () => ({ checkTitleDesign: async () => null }));

const { default: router } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

it('designs a title for a saved shot and files it beside the shot\'s other settings', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'EXT. PIER\n[[SHOT pier 6s]]\nA boat drifts.' })).body;
  const version = `${base}/versions/${saved.activeDraftVersionId}`;
  await request(app).put(`${version}/finishing`).send({ baseRevision: null, shots: { pier: { prompt: 'Fog' } } });
  const input = { shotId: 'pier', text: 'Harbor Days', brief: 'Slow serif letters' };

  expect((await request(app).post(`${version}/title-design`).send({ ...input, text: '' })).status).toBe(400);
  expect((await request(app).post(`${version}/title-design/preview`).send(input)).body).toMatchObject({ prompt: expect.stringContaining('Slow serif letters'), model: 'model-1' });
  expect(h.run).not.toHaveBeenCalled();

  h.run.mockResolvedValue({ text: '```js\nfunction render(ctx, env) { ctx.fillText(env.title, 0, 0); }\n```', model: 'model-1' });
  const started = await request(app).post(`${version}/title-design`).send(input);
  expect(started.status).toBe(202);
  expect(started.body.runs).toMatchObject([{ shotId: 'pier', status: 'running' }]);
  await vi.waitFor(async () => expect((await request(app).get(`${base}/film/title-designs`)).body).toEqual({ runs: [] }));
  const { finishing } = (await request(app).get(base)).body.drafts.find(({ id }) => id === saved.activeDraftVersionId);
  expect(finishing.shots.pier).toMatchObject({ prompt: 'Fog', textEffect: { text: 'Harbor Days', design: { brief: 'Slow serif letters', versions: [{ model: 'model-1' }] } } });
  // The editor saves what it read back, design included.
  const resaved = await request(app).put(`${version}/finishing`).send({ baseRevision: finishing.revision, shots: finishing.shots });
  expect(resaved.status).toBe(200);
  expect(resaved.body.shots).toEqual(finishing.shots);
});

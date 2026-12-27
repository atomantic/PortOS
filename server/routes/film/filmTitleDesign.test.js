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

const code = '```js\nfunction render(ctx, env) { ctx.fillText(env.title, 0, 0); }\n```';

/** A saved film with two shots, its version's base path, and what the shots' finishing holds now. */
async function film() {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const saved = (await request(app).put(`${base}/draft`).send({ body: 'EXT. PIER\n[[SHOT pier 6s]]\nA boat drifts.\n[[SHOT cabin 5s]]\nA door opens.' })).body;
  const finishing = async () => (await request(app).get(base)).body.drafts.find(({ id }) => id === saved.activeDraftVersionId).finishing;
  return { base, version: `${base}/versions/${saved.activeDraftVersionId}`, finishing };
}

it.each([
  ['the text is cleared', async ({ version, finishing }) => {
    const now = await finishing();
    return request(app).put(`${version}/finishing`).send({ baseRevision: now.revision, shots: { pier: { prompt: 'Fog' } } });
  }],
  ['the shot is renamed in the script', ({ base }) => request(app).put(`${base}/draft`).send({ body: 'EXT. PIER\n[[SHOT dock 6s]]\nA boat drifts.\n[[SHOT cabin 5s]]\nA door opens.' })],
])('drops a design that finishes after %s, and says so', async (_name, remove) => {
  const work = await film();
  let finish;
  h.run.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await request(app).post(`${work.version}/title-design`).send({ shotId: 'pier', text: 'Harbor Days', brief: 'Slow' });
  // The words are on the shot before the design is.
  expect((await work.finishing()).shots.pier.textEffect).toMatchObject({ text: 'Harbor Days' });
  expect((await remove(work)).status).toBe(200);
  const before = await work.finishing();
  finish({ text: code, model: 'model-1' });
  await vi.waitFor(async () => expect((await request(app).get(`${work.base}/film/title-designs`)).body.runs)
    .toMatchObject([{ shotId: 'pier', status: 'failed', message: expect.stringContaining('was removed') }]));
  expect(await work.finishing()).toEqual(before);
});

it('designs a title for a saved shot and files it beside the shot\'s other settings', async () => {
  const { base, version, finishing: read } = await film();
  await request(app).put(`${version}/finishing`).send({ baseRevision: null, shots: { pier: { prompt: 'Fog' } } });
  const input = { shotId: 'pier', text: 'Harbor Days', brief: 'Slow serif letters' };

  expect((await request(app).post(`${version}/title-design`).send({ ...input, text: '' })).status).toBe(400);
  expect((await request(app).post(`${version}/title-design/preview`).send(input)).body).toMatchObject({ prompt: expect.stringContaining('Slow serif letters'), model: 'model-1' });
  expect(h.run).not.toHaveBeenCalled();

  h.run.mockResolvedValue({ text: code, model: 'model-1' });
  const started = await request(app).post(`${version}/title-design`).send(input);
  expect(started.status).toBe(202);
  expect(started.body.runs).toMatchObject([{ shotId: 'pier', status: 'running' }]);
  await vi.waitFor(async () => expect((await request(app).get(`${base}/film/title-designs`)).body).toEqual({ runs: [] }));
  const finishing = await read();
  expect(finishing.shots.pier).toMatchObject({ prompt: 'Fog', textEffect: { text: 'Harbor Days', design: { brief: 'Slow serif letters', versions: [{ model: 'model-1' }] } } });
  // The editor saves what it read back, design included.
  const resaved = await request(app).put(`${version}/finishing`).send({ baseRevision: finishing.revision, shots: finishing.shots });
  expect(resaved.status).toBe(200);
  expect(resaved.body.shots).toEqual(finishing.shots);
});

it('cancels an active title design run, allows immediate restart, and is idempotent when idle', async () => {
  const work = await film();
  const input = { shotId: 'pier', text: 'Harbor Days', brief: 'Slow' };

  // Idempotent no-op when no run is active.
  const idle = await request(app).post(`${work.version}/title-design/cancel`).send({ shotId: 'pier' });
  expect(idle.status).toBe(200);
  expect(idle.body).toEqual({ runs: [] });

  let finishFirst;
  h.run.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }));
  const started = await request(app).post(`${work.version}/title-design`).send(input);
  expect(started.status).toBe(202);
  expect(started.body.runs).toMatchObject([{ shotId: 'pier', status: 'running' }]);

  const cancelled = await request(app).post(`${work.version}/title-design/cancel`).send({ shotId: 'pier' });
  expect(cancelled.status).toBe(200);
  expect(cancelled.body).toEqual({ runs: [] });

  // Starting a new design immediately after cancellation succeeds without 409 FILM_TITLE_RUNNING.
  h.run.mockResolvedValueOnce({ text: code, model: 'model-1' });
  const restarted = await request(app).post(`${work.version}/title-design`).send(input);
  expect(restarted.status).toBe(202);

  // Late resolution of the cancelled run does not record a failure or overwrite.
  finishFirst({ text: code, model: 'model-1' });
  await vi.waitFor(async () => expect((await request(app).get(`${work.base}/film/title-designs`)).body).toEqual({ runs: [] }));
  expect((await work.finishing()).shots.pier.textEffect.design.versions).toHaveLength(1);
});

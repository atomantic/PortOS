import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-production-rules-') }));
afterAll(cleanupTempDataRoots);

const app = express();
beforeAll(async () => {
  const { default: routes } = await import('./productionRules.js');
  app.use(express.json());
  app.use('/api/production-rules', routes);
  app.use(errorMiddleware);
});
const base = '/api/production-rules';
const list = async () => (await request(app).get(base)).body;

it('starts empty, keeps an agent\'s rule as the agent\'s, and changes, switches and deletes rules', async () => {
  expect(await list()).toMatchObject({ rules: [], projectsOff: [] });
  const added = await request(app).post(base).send({ text: '  Mouths stay closed.  ', appliesTo: 'clip', tags: ['Silent', 'silent'] });
  expect(added.status).toBe(201);
  expect(added.body.rule).toMatchObject({ text: 'Mouths stay closed.', appliesTo: 'clip', tags: ['silent'], enabled: true, source: { by: 'agent', reason: null } });
  const { id } = added.body.rule;
  expect((await request(app).patch(`${base}/${id}`).send({ enabled: false })).body.rule).toMatchObject({ enabled: false, text: 'Mouths stay closed.', tags: ['silent'] });
  expect((await request(app).patch(`${base}/${id}`).send({ source: { by: 'owner' } })).status).toBe(400);
  expect((await request(app).post(base).send({ text: ' ' })).status).toBe(400);

  await request(app).put(`${base}/projects/film/wr-work-example`).send({ off: true });
  expect((await list()).projectsOff).toEqual(['film:wr-work-example']);
  await request(app).put(`${base}/projects/film/wr-work-example`).send({ off: false });
  expect((await request(app).put(`${base}/projects/deck/one`).send({ off: true })).status).toBe(400);

  expect((await request(app).delete(`${base}/${id}`)).status).toBe(204);
  expect(await list()).toMatchObject({ rules: [], projectsOff: [] });
  expect((await request(app).patch(`${base}/${id}`).send({ enabled: true })).status).toBe(404);
});

// Uniquely catches rules that stay on one machine: the snapshot must carry them and a peer's snapshot must reach the list.
it('syncs with the digital twin snapshot', async () => {
  const { applyDigitalTwinRemote, getDigitalTwinSnapshot } = await import('../services/digitalTwin/digital-twin-sync.js');
  const { body: { rule } } = await request(app).post(base).send({ text: 'Only the people named here.' });
  const { data } = await getDigitalTwinSnapshot();
  expect(data.productionRules.rules).toContainEqual(rule);
  const later = '2999-01-01T00:00:00.000Z';
  await applyDigitalTwinRemote({ productionRules: { rules: [{ ...rule, text: 'Changed elsewhere.', updatedAt: later }], projects: { 'film:one': { off: true, updatedAt: later } } } });
  expect(await list()).toMatchObject({ rules: [{ id: rule.id, text: 'Changed elsewhere.' }], projectsOff: ['film:one'] });
  // An older PortOS sends no rules.
  await applyDigitalTwinRemote({});
  expect((await list()).rules).toHaveLength(1);
});

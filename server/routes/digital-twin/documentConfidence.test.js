/**
 * The local confidence estimate follows the documents, and an empty twin stores none (#26711).
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';

const root = await mkdtemp(join(tmpdir(), 'digital-twin-document-confidence-'));
const providers = vi.hoisted(() => ({ getActiveProvider: vi.fn(async () => null), getProviderById: vi.fn(async () => null) }));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, digitalTwin: root } };
});
vi.mock('../../services/provider/providers.js', () => providers);
vi.mock('../../lib/databaseMaintenanceJournal.js', () => ({ assertDatabaseAdmission() {} }));
vi.mock('../../services/spotifyBrowserImport.js', () => ({}));
vi.mock('../../services/digitalTwin/digital-twin.js', async () => ({
  ...await import('../../services/digitalTwin/digital-twin-documents.js'),
  ...await import('../../services/digitalTwin/digital-twin-analysis.js'),
  ...await import('../../services/digitalTwin/digital-twin-import.js'),
}));

const { default: documentRoutes } = await import('./documents.js');
const { default: analysisRoutes } = await import('./analysis.js');
const { default: importRoutes } = await import('./import.js');
const { cache, mutateMeta } = await import('../../services/digitalTwin/digital-twin-meta.js');
const { processEnrichmentAnswer } = await import('../../services/digitalTwin/digital-twin-enrichment.js');

const app = express();
app.use(express.json());
app.use('/twin', documentRoutes, analysisRoutes, importRoutes);

beforeEach(async () => {
  cache.meta.data = null; cache.meta.timestamp = 0;
  await rm(root, { recursive: true, force: true }); await mkdir(root);
});
afterAll(() => rm(root, { recursive: true, force: true }));

const confidence = async () => (await request(app).get('/twin/confidence')).body.confidence;
const gaps = async () => (await request(app).get('/twin/gaps')).body.gaps;
const values = { filename: 'VALUES.md', title: 'Values', category: 'core', content: 'I believe honesty comes first.' };
const add = async (doc) => (await request(app).post('/twin/documents').send(doc)).body;

it('stores no estimate for an empty twin, then counts each change of a document', async () => {
  expect(await gaps()).toHaveLength(10);
  expect(await confidence()).toBeNull();

  const { id } = await add(values);
  const estimated = await confidence();
  expect(estimated.dimensions.values).toBeGreaterThan(0.3);
  expect((await gaps()).find(({ dimension }) => dimension === 'values').confidence).toBe(estimated.dimensions.values);

  await request(app).put(`/twin/documents/${id}`).send({ enabled: false });
  expect((await confidence()).dimensions.values).toBe(0);
  await request(app).put(`/twin/documents/${id}`).send({ enabled: true });
  expect((await confidence()).dimensions).toEqual(estimated.dimensions);
  await request(app).delete(`/twin/documents/${id}`);
  expect((await confidence()).dimensions.values).toBe(0);

  await request(app).post('/twin/import/save').send({ source: 'goodreads', suggestedDoc: values });
  expect((await confidence()).dimensions).toEqual(estimated.dimensions);
  expect(providers.getActiveProvider).not.toHaveBeenCalled();
  expect(providers.getProviderById).not.toHaveBeenCalled();
});

it('leaves the scores of a model alone', async () => {
  const scored = { overall: 0.7, dimensions: { values: 0.7 }, gaps: [], source: 'model', lastCalculated: '2026-01-01T00:00:00.000Z' };
  await mutateMeta((meta) => { meta.confidence = scored; });
  await add(values);
  expect(await confidence()).toEqual(scored);
});

it('shows every gap after the first Enrich answer of a twin without an estimate', async () => {
  await processEnrichmentAnswer({ category: 'values', question: 'Q', answer: 'A' });
  expect((await gaps()).map(({ dimension }) => dimension)).toEqual(expect.arrayContaining(['openness', 'identity', 'boundaries']));
});

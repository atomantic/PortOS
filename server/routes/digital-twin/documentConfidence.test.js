/**
 * The local confidence estimate follows the documents, and an empty twin stores none (#26711).
 * Deleting the document of an Enrich category opens its questions again (#26712).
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
  ...await import('../../services/digitalTwin/digital-twin-image-identity.js'),
  ...await import('../../services/digitalTwin/digital-twin-enrichment.js'),
}));

const { default: documentRoutes } = await import('./documents.js');
const { default: analysisRoutes } = await import('./analysis.js');
const { default: importRoutes } = await import('./import.js');
const { default: enrichmentRoutes } = await import('./enrichment.js');
const { cache, loadMeta, mutateMeta } = await import('../../services/digitalTwin/digital-twin-meta.js');
const { generateEnrichmentQuestion, getEnrichmentProgress, processEnrichmentAnswer } = await import('../../services/digitalTwin/digital-twin-enrichment.js');

const app = express();
app.use(express.json());
app.use('/twin', documentRoutes, analysisRoutes, importRoutes, enrichmentRoutes);

beforeEach(async () => {
  cache.meta.data = null; cache.meta.timestamp = 0;
  await rm(root, { recursive: true, force: true }); await mkdir(root);
});
afterAll(() => rm(root, { recursive: true, force: true }));

const confidence = async () => (await request(app).get('/twin/confidence')).body.confidence;
const gaps = async () => (await request(app).get('/twin/gaps')).body.gaps;
// The estimate is renewed after the response.
const eventually = (check) => vi.waitFor(async () => check(await confidence()));
const values = { filename: 'VALUES.md', title: 'Values', category: 'core', content: 'I believe honesty comes first.' };
const add = async (doc) => (await request(app).post('/twin/documents').send(doc)).body;

it('stores no estimate for an empty twin, then counts each change of a document', async () => {
  expect(await gaps()).toHaveLength(10);
  expect(await confidence()).toBeNull();

  const { id } = await add(values);
  await eventually((stored) => expect(stored.dimensions.values).toBeGreaterThan(0.3));
  const estimated = await confidence();
  expect((await gaps()).find(({ dimension }) => dimension === 'values').confidence).toBe(estimated.dimensions.values);

  await request(app).put(`/twin/documents/${id}`).send({ enabled: false });
  await eventually(({ dimensions }) => expect(dimensions.values).toBe(0));
  await request(app).put(`/twin/documents/${id}`).send({ enabled: true });
  await eventually(({ dimensions }) => expect(dimensions).toEqual(estimated.dimensions));
  await request(app).delete(`/twin/documents/${id}`);
  await eventually(({ dimensions }) => expect(dimensions.values).toBe(0));

  await request(app).post('/twin/import/save').send({ source: 'goodreads', suggestedDoc: values });
  await eventually(({ dimensions }) => expect(dimensions).toEqual(estimated.dimensions));
  expect(providers.getActiveProvider).not.toHaveBeenCalled();
  expect(providers.getProviderById).not.toHaveBeenCalled();
});

it('counts a saved list and a saved appearance document', async () => {
  await add({ ...values, category: 'social', filename: 'NOTES.md', title: 'Notes', content: 'Text.' });
  await eventually(({ dimensions }) => expect(dimensions).toMatchObject({ openness: 0, identity: 0 }));

  await request(app).post('/twin/enrich/save-list').send({ category: 'favorite_books', content: '# Books\nI explore novel ideas.', items: [{ title: 'Example' }] });
  await eventually(({ dimensions }) => expect(dimensions.openness).toBe(0.2));
  await request(app).post('/twin/identity/image/save').send({ content: '# Appearance\nTall.' });
  await eventually(({ dimensions }) => expect(dimensions.identity).toBe(0.2));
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

it('asks the questions of a deleted Enrich document again, and keeps the ratings', async () => {
  const next = () => generateEnrichmentQuestion('values', undefined, undefined, [], { structuredOnly: true });
  const first = (await next()).question;
  for (let i = 0; i < 3; i++) await processEnrichmentAnswer({ category: 'values', question: (await next()).question, answer: `A${i}` });
  await processEnrichmentAnswer({ category: 'values', questionType: 'scale', question: 'Q', scaleQuestionId: 'val-1', scaleValue: 4 });
  await processEnrichmentAnswer({ category: 'communication', question: 'Q', answer: 'A' });
  const before = (await loadMeta()).enrichment;
  const [{ id }] = (await request(app).get('/twin/documents')).body.filter(({ filename }) => filename === 'VALUES.md');
  expect((await request(app).get(`/twin/documents/${id}`)).body.enrichCategory).toBe('values');

  await request(app).put(`/twin/documents/${id}`).send({ enabled: false });
  expect((await loadMeta()).enrichment).toEqual(before);
  await request(app).delete(`/twin/documents/${id}`);

  expect((await next()).question).toBe(first);
  const { enrichment } = await loadMeta();
  expect(enrichment).toMatchObject({ scaleQuestionsAnswered: { 'val-1': 4 }, questionsAnswered: { values: 1, communication: 1 } });
  expect((await getEnrichmentProgress()).categories.values.completed).toBe(false);
  // One rating is left of the four answers.
  await eventually(({ dimensions }) => expect(dimensions.values).toBe(0.15));

  // The next text answer counts beside that rating.
  await processEnrichmentAnswer({ category: 'values', question: first, answer: 'Again' });
  expect((await next()).question).not.toBe(first);
  expect((await loadMeta()).enrichment.questionsAnswered.values).toBe(2);
});

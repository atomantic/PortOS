import { afterAll, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { createTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../../lib/mockPathsDataRoot.js';
import { request } from '../../lib/testHelper.js';

const tempRoot = createTempDataRoot('digital-twin-client-errors-');

vi.mock('../../lib/fileUtils.js', async original =>
  makePathsProxy(await original(), { dataRoot: tempRoot }));
vi.mock('../../services/instances.js', () => mockNoPeers());
vi.mock('../../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../../services/promptService.js', async original => ({
  ...await original(),
  buildPrompt: vi.fn(async () => 'Example generated question prompt'),
}));
vi.mock('../../services/provider/providers.js', () => ({
  getActiveProvider: vi.fn(async () => null),
  getProviderById: vi.fn(async id => id === 'disabled-provider' ? { id, enabled: false } : null),
}));

const { default: documentRoutes } = await import('./documents.js');
const { default: enrichmentRoutes } = await import('./enrichment.js');
const { default: testRoutes } = await import('./tests.js');

const base = '/api/digital-twin';
const app = express();
app.use(express.json());
app.use(base, documentRoutes, enrichmentRoutes, testRoutes);
app.use(errorMiddleware);

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('Digital Twin client errors', () => {
  it('returns 409 on duplicate creation and preserves the original document', async () => {
    const document = { filename: 'example.md', title: 'Example', category: 'core', content: '# Original' };
    const created = await request(app).post(base + '/documents').send(document);
    expect(created.status).toBe(201);

    const duplicate = await request(app).post(base + '/documents').send({ ...document, content: '# Duplicate' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('CONFLICT');

    const original = await request(app).get(base + '/documents/' + created.body.id);
    expect(original.status).toBe(200);
    expect(original.body.content).toBe(document.content);
  });

  it('returns 400 for list analysis of a non-list category', async () => {
    const response = await request(app).post(base + '/enrich/analyze-list').send({
      category: 'core_memories', items: [{ title: 'Example item' }], model: 'example', providerId: 'example',
    });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });

  it('requires an enabled provider only after structured questions are exhausted', async () => {
    const path = base + '/enrich/question';
    const body = { category: 'favorite_books', skipIndices: [0, 1, 2] };
    const structured = await request(app).post(path).send({ ...body, structuredOnly: true });
    expect(structured.status).toBe(200);
    expect(structured.body.exhausted).toBe(true);

    const generated = await request(app).post(path).send(body);
    expect(generated.status).toBe(400);
    expect(generated.body.code).toBe('NO_PROVIDER');
  });

  const behavioralSuites = ['tests', 'values-tests', 'adversarial-tests', 'multi-turn-tests'];
  const cases = [
    ...behavioralSuites.map(suite => ({
      path: '/' + suite + '/run',
      body: {},
      providerField: 'providerId',
    })),
    {
      path: '/enrich/analyze-list',
      body: { category: 'favorite_books', items: [{ title: 'Example book' }] },
      providerField: 'providerId',
    },
    {
      path: '/enrich/question',
      body: { category: 'favorite_books', skipIndices: [0, 1, 2] },
      providerField: 'providerOverride',
    },
    {
      path: '/enrich/answer',
      body: {
        category: 'favorite_books',
        questionId: '00000000-0000-4000-8000-000000000001',
        question: 'Favorite book?',
        answer: 'Example book',
      },
      providerField: 'providerOverride',
    },
  ];

  it.each(cases)('POST $path distinguishes missing and disabled providers', async ({ path, body, providerField }) => {
    const missing = await request(app).post(base + path).send({ ...body, model: 'example', [providerField]: 'missing-provider' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('PROVIDER_NOT_FOUND');

    const disabled = await request(app).post(base + path).send({ ...body, model: 'example', [providerField]: 'disabled-provider' });
    expect(disabled.status).toBe(400);
    expect(disabled.body.code).toBe('PROVIDER_DISABLED');
  });
});

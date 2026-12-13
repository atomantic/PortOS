import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => (
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-datadog-routes-') })
));
afterAll(cleanupTempDataRoots);

const httpClient = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/httpClient.js', () => ({ createHttpClient: vi.fn(() => httpClient) }));

const datadogService = await import('../services/datadog.js');
const { errorMiddleware } = await import('../lib/errorHandler.js');
const datadogRoutes = (await import('./datadog.js')).default;

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/datadog', datadogRoutes);
  app.use(errorMiddleware);
  return app;
};

const details = { id: 'example', name: 'Example', site: 'api.datadoghq.com', apiKey: 'api-key', appKey: 'app-key' };
const httpError = (status, body) => Object.assign(new Error(`HTTP ${status}`), { status, response: { status, data: body } });

beforeEach(async () => {
  vi.clearAllMocks();
  await datadogService.saveInstances({ instances: {} });
});

describe('POST /instances mode', () => {
  it('refuses to create over an existing instance and leaves it unchanged', async () => {
    await request(makeApp()).post('/api/datadog/instances').send({ ...details, mode: 'create' });
    const response = await request(makeApp()).post('/api/datadog/instances')
      .send({ ...details, name: 'Overwritten', site: 'api.datadoghq.eu', mode: 'create' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('INSTANCE_EXISTS');
    const stored = (await datadogService.getInstances()).instances.example;
    expect(stored).toMatchObject({ name: 'Example', site: 'api.datadoghq.com', apiKey: 'api-key' });
  });

  it('still updates an existing instance in update mode, keeping its stored keys', async () => {
    await request(makeApp()).post('/api/datadog/instances').send(details);
    const { apiKey, appKey, ...rest } = details;
    const response = await request(makeApp()).post('/api/datadog/instances').send({ ...rest, name: 'Renamed', mode: 'update' });
    expect(response.status).toBe(200);
    expect((await datadogService.getInstances()).instances.example).toMatchObject({ name: 'Renamed', apiKey, appKey });
  });
});

describe('POST /instances site validation', () => {
  it('answers 400 for a site that is not a bare hostname', async () => {
    const response = await request(makeApp()).post('/api/datadog/instances').send({ ...details, site: 'https://evil.example.com/path' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect((await datadogService.getInstances()).instances).toEqual({});
  });
});

describe('DataDog failures', () => {
  it('answers 404 for an unknown instance', async () => {
    const search = await request(makeApp()).post('/api/datadog/instances/missing/search-errors').send({ serviceName: 'svc' });
    expect(search.status).toBe(404);
    const test = await request(makeApp()).post('/api/datadog/instances/missing/test').send({});
    expect(test.status).toBe(404);
  });

  it('answers 502 carrying DataDog\'s own message instead of the bare HTTP status', async () => {
    await datadogService.upsertInstance('example', details);
    httpClient.post.mockRejectedValue(httpError(403, { errors: ['Forbidden'] }));
    const response = await request(makeApp()).post('/api/datadog/instances/example/search-errors').send({ serviceName: 'svc' });
    expect(response.status).toBe(502);
    expect(response.body.error).toBe('Forbidden');
  });

  it('falls back to the transport message when DataDog gave no error text', async () => {
    await datadogService.upsertInstance('example', details);
    httpClient.post.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const response = await request(makeApp()).post('/api/datadog/instances/example/search-errors').send({ serviceName: 'svc' });
    expect(response.status).toBe(502);
    expect(response.body.error).toBe('connect ECONNREFUSED');
  });
});

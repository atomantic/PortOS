import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import express, { Router } from '../lib/http/index.js';
import { PATHS } from '../lib/paths.js';
import { cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { request } from '../lib/testHelper.js';
import { getProviderById } from '../services/provider/providers.js';
import { createPortOSProviderRoutes } from './providers.js';
import { ensureManagedRuntimeReady } from '../services/provider/providerExecutionReadiness.js';

vi.mock('../lib/paths.js', async original => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('provider-vision-route-') });
});
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));
vi.mock('../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../services/provider/providerExecutionReadiness.js', () => ({
  ensureManagedRuntimeReady: vi.fn(async () => ({ success: true })),
}));

const endpoint = 'http://vision.example.test/v1';
const provider = { id: 'example', type: 'api', enabled: true, endpoint, defaultModel: 'example-model' };
const screenshot = 'provider-vision-route.png';
const healthRoute = '/api/providers/example/vision-health';
const testRoute = '/api/providers/example/test-vision';

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/providers', createPortOSProviderRoutes({
    services: { providers: {} }, routes: { providers: Router() },
  }));
  instance.use(errorMiddleware);
  return instance;
}

beforeEach(() => {
  getProviderById.mockReset().mockImplementation(async id => id === provider.id ? provider : null);
  fetchWithTimeout.mockReset();
});

afterAll(cleanupTempDataRoots);

describe('provider vision health', () => {
  it('returns the selected provider health when the models probe succeeds', async () => {
    fetchWithTimeout.mockResolvedValueOnce(Response.json({ data: [] }));

    const res = await request(app()).get(healthRoute);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, provider: 'example', endpoint, defaultModel: 'example-model' });
    expect(fetchWithTimeout).toHaveBeenCalledWith(`${endpoint}/models`, { headers: {} }, expect.any(Number));
  });

  it('returns an unavailable result when the endpoint cannot be reached', async () => {
    fetchWithTimeout.mockRejectedValueOnce(new Error('Connection refused'));

    const res = await request(app()).get(healthRoute);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, error: 'API endpoint not reachable' });
  });

  it('reports an unknown provider without probing an endpoint', async () => {
    const res = await request(app()).get('/api/providers/missing/vision-health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, error: 'Provider not found' });
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });
});

describe('provider vision test', () => {
  it('rejects an invalid body before looking up a provider', async () => {
    const res = await request(app()).post(testRoute).send({ expectedContent: ['boat'] });

    expect(res.status).toBe(400);
    expect(getProviderById).not.toHaveBeenCalled();
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing screenshot without calling the provider', async () => {
    const res = await request(app()).post(testRoute).send({ imagePath: 'absent-vision-route.png' });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('SCREENSHOT_NOT_FOUND');
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('returns 503 when the managed runtime cannot wake, without calling the endpoint', async () => {
    await mkdir(PATHS.screenshots, { recursive: true });
    await copyFile(new URL('../../data.reference/templates/character-reference-sheet.png', import.meta.url), join(PATHS.screenshots, screenshot));
    ensureManagedRuntimeReady.mockResolvedValueOnce({ success: false, error: 'runtime did not start' });

    const res = await request(app()).post(testRoute).send({ imagePath: screenshot, expectedContent: ['boat'] });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('MANAGED_RUNTIME_UNAVAILABLE');
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('returns 502 with bounded text when the vision endpoint replies non-2xx', async () => {
    await mkdir(PATHS.screenshots, { recursive: true });
    await copyFile(new URL('../../data.reference/templates/character-reference-sheet.png', import.meta.url), join(PATHS.screenshots, screenshot));
    fetchWithTimeout.mockResolvedValueOnce(new Response('upstream down '.repeat(200), { status: 500 }));

    const res = await request(app()).post(testRoute).send({ imagePath: screenshot, expectedContent: ['boat'] });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('VISION_API_ERROR');
    expect(res.body.error.length).toBeLessThan(600);
  });

  it('returns 502 when the vision endpoint is unreachable and 504 on timeout', async () => {
    await mkdir(PATHS.screenshots, { recursive: true });
    await copyFile(new URL('../../data.reference/templates/character-reference-sheet.png', import.meta.url), join(PATHS.screenshots, screenshot));
    fetchWithTimeout.mockRejectedValueOnce(new TypeError('fetch failed'));

    const unreachable = await request(app()).post(testRoute).send({ imagePath: screenshot, expectedContent: ['boat'] });
    expect(unreachable.status).toBe(502);
    expect(unreachable.body.code).toBe('VISION_API_UNREACHABLE');

    fetchWithTimeout.mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    const timedOut = await request(app()).post(testRoute).send({ imagePath: screenshot, expectedContent: ['boat'] });
    expect(timedOut.status).toBe(504);
  });

  it.each(['boat', 'train'])('reports whether the vision response contains %s', async expectedTerm => {
    await mkdir(PATHS.screenshots, { recursive: true });
    await copyFile(new URL('../../data.reference/templates/character-reference-sheet.png', import.meta.url), join(PATHS.screenshots, screenshot));
    fetchWithTimeout.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'A paper boat.' } }] }));

    const res = await request(app()).post(testRoute).send({ imagePath: screenshot, expectedContent: [expectedTerm] });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: expectedTerm === 'boat',
      provider: 'example',
      model: 'example-model',
      prompt: 'Describe what you see in this image.',
      response: 'A paper boat.',
      missingTerms: expectedTerm === 'boat' ? [] : ['train'],
    });
    expect(fetchWithTimeout).toHaveBeenCalledWith(`${endpoint}/chat/completions`, expect.objectContaining({ method: 'POST' }), expect.any(Number));
  });
});

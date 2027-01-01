import { describe, it, expect, vi } from 'vitest';
import express from '../../http/index.js';
import { toolkitRouteOptions } from '../../../test/helpers/testRouteOptions.js';
import { request } from '../../testHelper.js';
import { errorMiddleware } from '../../errorHandler.js';
import { createRunsRoutes } from './runs.js';
import { createProvidersRoutes } from './providers.js';
import { createPromptsRoutes } from './prompts.js';

// Issue #1084 — toolkit route errors must normalize into PortOS's canonical
// error envelope `{ error, code, timestamp, context? }` (not the old
// `{ error, details }`) when the host injects its ServerError + asyncHandler.
// This suite pins that contract end-to-end through PortOS's real asyncHandler
// and errorMiddleware.

/** Mount a router under PortOS's asyncHandler + ServerError + errorMiddleware. */
function portosApp(mountPath, makeRouter) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, makeRouter(toolkitRouteOptions));
  app.use(errorMiddleware);
  return app;
}

describe('issue-1084: toolkit routes emit the PortOS error envelope', () => {
  it('runs 404 (GET /:id missing) → { error, code, timestamp }', async () => {
    const runner = { getRun: vi.fn().mockResolvedValue(null), isRunActive: vi.fn() };
    const app = portosApp('/api/runs', (opts) => createRunsRoutes(runner, opts));

    const res = await request(app).get('/api/runs/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Run not found');
    expect(res.body.code).toBe('NOT_FOUND');
    expect(typeof res.body.timestamp).toBe('number');
    // The retired shape used `details`; the envelope must not carry it here.
    expect(res.body.details).toBeUndefined();
  });

  it('runs 400 (invalid payload) → VALIDATION_ERROR with details in context', async () => {
    const runner = { createRun: vi.fn() };
    const app = portosApp('/api/runs', (opts) => createRunsRoutes(runner, opts));

    // `timeout: 'abc'` fails runSchema → the validation-reject branch.
    const res = await request(app).post('/api/runs').send({ providerId: 'p1', prompt: 'hi', timeout: 'abc' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid run data');
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(typeof res.body.timestamp).toBe('number');
    // The zod issues moved from top-level `details` into `context.details`.
    expect(res.body.context?.details).toBeDefined();
    expect(runner.createRun).not.toHaveBeenCalled();
  });

  it('providers 404 (GET /:id missing) → NOT_FOUND envelope', async () => {
    const providers = { getProviderById: vi.fn().mockResolvedValue(null) };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    const res = await request(app).get('/api/providers/ghost');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toMatchObject({ error: 'Provider not found', code: 'NOT_FOUND' });
    expect(typeof res.body.timestamp).toBe('number');
  });

  it('providers 400 (POST missing name) → VALIDATION_ERROR envelope with details', async () => {
    const providers = { createProvider: vi.fn() };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    // Missing `name` fails providerSchema → the validation-reject branch.
    const res = await request(app).post('/api/providers').send({ type: 'cli' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Invalid provider data', code: 'VALIDATION_ERROR' });
    expect(res.body.context?.details?.some((d) => d.path === 'name')).toBe(true);
    expect(providers.createProvider).not.toHaveBeenCalled();
  });

  it('providers 400 (POST api provider without an endpoint) → VALIDATION_ERROR naming endpoint', async () => {
    const providers = { createProvider: vi.fn() };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    const res = await request(app).post('/api/providers').send({ name: 'Example', type: 'api' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.context?.details).toEqual([expect.objectContaining({ path: 'endpoint', message: 'Endpoint is required' })]);
    expect(providers.createProvider).not.toHaveBeenCalled();
  });

  // issue-3615 — a refresh that fails must tell the user WHY. This is the seam
  // the fix lives on: the service throws with a real message and a status, and
  // the route must pass both through instead of flattening every failure into
  // its own 404. Asserted here at the HTTP boundary, not just at the service.
  it('providers refresh-models 502 (probe failed) → BAD_GATEWAY carrying the real reason', async () => {
    const probeFailed = new Error("'cursor-agent models' failed: spawn cursor-agent ENOENT");
    probeFailed.status = 502;
    const providers = { refreshProviderModels: vi.fn().mockRejectedValue(probeFailed) };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    const res = await request(app).post('/api/providers/cursor-cli/refresh-models');
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('BAD_GATEWAY');
    // The actual cause, not "Provider not found or not an API type".
    expect(res.body.error).toMatch(/cursor-agent models' failed/);
    expect(res.body.error).not.toMatch(/not found/i);
    // No stack in the response body, even at a 5xx.
    expect(res.body.stack).toBeUndefined();
  });

  it('providers refresh-models 400 (no fetcher for this CLI) → BAD_REQUEST, not 502', async () => {
    const unsupported = new Error('Model refresh not supported for this CLI provider');
    unsupported.status = 400;
    const providers = { refreshProviderModels: vi.fn().mockRejectedValue(unsupported) };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    const res = await request(app).post('/api/providers/codex/refresh-models');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Model refresh not supported for this CLI provider', code: 'BAD_REQUEST' });
  });

  it('providers refresh-models 404 → the bare "Provider not found", null having one meaning now', async () => {
    const providers = { refreshProviderModels: vi.fn().mockResolvedValue(null) };
    const app = portosApp('/api/providers', (opts) => createProvidersRoutes(providers, opts));

    const res = await request(app).post('/api/providers/ghost/refresh-models');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toMatchObject({ error: 'Provider not found', code: 'NOT_FOUND' });
    // The old message guessed at a cause it could not know.
    expect(res.body.error).not.toMatch(/API type/);
  });

  it('prompts 404 (GET /stages/:name missing) → NOT_FOUND envelope', async () => {
    const prompts = { getStage: vi.fn().mockReturnValue(null) };
    const app = portosApp('/api/prompts', (opts) => createPromptsRoutes(prompts, opts));

    const res = await request(app).get('/api/prompts/stages/missing');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'Stage not found', code: 'NOT_FOUND' });
  });

  it('maps a duplicate prompt variable to a conflict', async () => {
    const error = Object.assign(new Error('Variable example already exists'), { code: 'PROMPT_VARIABLE_EXISTS' });
    const prompts = { createVariable: vi.fn().mockRejectedValue(error) };
    const app = portosApp('/api/prompts', (opts) => createPromptsRoutes(prompts, opts));

    const res = await request(app).post('/api/prompts/variables').send({ key: 'example', name: 'Example', content: 'value' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: error.message, code: 'CONFLICT' });
  });
});

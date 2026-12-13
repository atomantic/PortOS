import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { close, ensureSchema, query } from '../lib/db.js';
import { toPgJson } from '../lib/pgJson.js';
import { SPLASH_ORIGIN, SPLASH_MODEL } from '../lib/splashRuntime.js';
import { checkQueuedIdeaReviews } from '../services/catalog/ideaReviews.js';
import { getProviderById } from '../services/provider/providers.js';
import { runPromptThroughProvider } from '../services/promptRunner.js';
import ingredients from './catalogIngredients.js';

vi.mock('../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../services/promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
const runAdmitted = vi.hoisted(() => vi.fn((_kind, _label, run) => run()));
vi.mock('../lib/maintenanceAdmission.js', () => ({
  maintenance: { held: () => false, run: runAdmitted },
  isMaintenanceHold: err => err?.code === 'MAINTENANCE_HELD',
}));

const id = `idea-test-${randomUUID()}`;
const route = `/api/catalog/ingredients/${id}/idea-review`;
const app = express();
app.use(express.json());
app.use('/api/catalog', ingredients);
app.use(errorMiddleware);

async function expectStatus(builder, status) {
  const res = await builder;
  expect(res.status).toBe(status);
  return res;
}

beforeAll(async () => {
  await ensureSchema();
  await query("INSERT INTO catalog_ingredients (id, type, name, payload) VALUES ($1, 'idea', 'Moon pier', $2::jsonb)",
    [id, toPgJson({ summary: 'A carpenter builds a pier that only appears at low tide.' })]);
});
afterAll(async () => {
  await query('DELETE FROM catalog_ingredients WHERE id = $1', [id]);
  await close();
});

describe('Catalog idea assessment', () => {
  it('keeps owner judgment separate, refuses remote providers, and binds the local assessment to saved text', async () => {
    await expectStatus(request(app).put(route).send({ rating: 6, ready: true }), 400);
    await expectStatus(request(app).put(route).send({ rating: 3, ready: true }), 200);
    const provider = { id: 'splash', type: 'api', enabled: true, endpoint: `${SPLASH_ORIGIN}/v1`, models: [SPLASH_MODEL] };
    getProviderById.mockResolvedValue({ ...provider, endpoint: 'https://example.com/v1' });
    await expectStatus(request(app).post(`${route}/queue`).send({}), 409);
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();

    getProviderById.mockResolvedValue(provider);
    const batch = '/api/catalog/ideas/review-queue';
    const queue = await expectStatus(request(app).post(batch).send({ ids: [id, id, 'idea-absent'] }), 202);
    expect(queue.body).toEqual({ queued: 1, alreadyCurrent: 0, skipped: 1 });
    const duplicate = await expectStatus(request(app).post(batch).send({ ids: [id] }), 202);
    expect(duplicate.body).toEqual({ queued: 0, alreadyCurrent: 1, skipped: 0 });

    const assessment = { score: 5, ready: false, rationale: 'Strong premise; missing stakes.', nextStep: 'Try one detail the tides put at risk.' };
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify(assessment) });
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).toHaveBeenCalledOnce();
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider, model: SPLASH_MODEL, completion: expect.any(Object), prompt: expect.stringContaining('pier'),
    }));
    const finished = await expectStatus(request(app).get(route), 200);
    expect(finished.body).toMatchObject({ rating: 3, ready: true, status: 'reviewed', assessment });

    await query("UPDATE catalog_ingredients SET name = 'Revised pier' WHERE id = $1", [id]);
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ rating: 3, ready: true, status: 'stale' });
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    runPromptThroughProvider.mockResolvedValue({ text: '{"score":9}' });
    await checkQueuedIdeaReviews();
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ rating: 3, ready: true, status: 'failed', assessment: null });

    // A maintenance hold that lands after the pre-check defers the job instead of failing it.
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    runPromptThroughProvider.mockClear();
    runAdmitted.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'MAINTENANCE_HELD' }));
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ status: 'queued' });
  });
});

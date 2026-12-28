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
import { probeSplashEndpoint } from '../lib/splashProbe.js';
import { emitToOperators } from '../services/socketIo.js';
import ingredients from './catalogIngredients.js';

vi.mock('../services/provider/providers.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../services/promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('../lib/splashProbe.js', () => ({ probeSplashEndpoint: vi.fn() }));
vi.mock('../services/socketIo.js', () => ({ emitToOperators: vi.fn() }));
const runAdmitted = vi.hoisted(() => vi.fn((_kind, _label, run) => run()));
vi.mock('../lib/maintenanceAdmission.js', () => ({
  maintenance: { held: () => false, run: runAdmitted },
  isMaintenanceHold: err => err?.code === 'MAINTENANCE_HELD',
}));

const id = `idea-test-${randomUUID()}`;
const fenced = `idea-test-fenced-${randomUUID()}`;
const survivor = `idea-test-survivor-${randomUUID()}`;
const operation = `idea-test-op-${randomUUID()}`;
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
  for (const ideaId of [fenced, survivor]) {
    await query("INSERT INTO catalog_ingredients (id, type, name, payload) VALUES ($1, 'idea', 'Fenced idea', $2::jsonb)",
      [ideaId, toPgJson({ summary: 'An identity merge is still being coordinated.' })]);
  }
  // Queued before the identity operation began, so the worker must step past it.
  await query(`INSERT INTO catalog_idea_reviews (ingredient_id, digest, status, requested_at)
    VALUES ($1, 'fixture', 'queued', now() - interval '1 day')`, [fenced]);
  // A prepared identity operation fences both records until it completes.
  await query(`INSERT INTO catalog_identity_operations (id, source_id, survivor_id, source_owner, survivor_owner, local_owner, state, plan, plan_hash)
    VALUES ($1, $2, $3, 'idea-test-local', 'idea-test-peer', 'idea-test-local', 'prepared', '{}'::jsonb, 'fixture')`,
  [operation, fenced, survivor]);
});
afterAll(async () => {
  await query('DELETE FROM catalog_identity_operations WHERE id = $1', [operation]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1::text[])', [[id, fenced, survivor]]);
  await close();
});

describe('Catalog idea assessment', () => {
  it('keeps owner judgment separate, refuses remote providers, and binds the local assessment to saved text', async () => {
    await expectStatus(request(app).put(route).send({ rating: 6, ready: true }), 400);
    await expectStatus(request(app).put(route).send({}), 400);
    await expectStatus(request(app).put(route).send({ rating: 3, ready: true }), 200);
    // A readiness-only save keeps the saved rating, and a rating-only save keeps readiness.
    expect((await expectStatus(request(app).put(route).send({ ready: false }), 200)).body).toMatchObject({ rating: 3, ready: false });
    expect((await expectStatus(request(app).put(route).send({ rating: 4 }), 200)).body).toMatchObject({ rating: 4, ready: false });
    await expectStatus(request(app).put(route).send({ ready: true }), 200);
    expect(emitToOperators).toHaveBeenLastCalledWith('catalog:idea-review-changed', { id });
    await expectStatus(request(app).post(`${route}/queue`).send({ force: true }), 400);
    const provider = { id: 'splash', type: 'api', enabled: true, endpoint: `${SPLASH_ORIGIN}/v1`, models: [SPLASH_MODEL] };
    getProviderById.mockResolvedValue({ ...provider, endpoint: 'https://example.com/v1' });
    const refused = await expectStatus(request(app).post(`${route}/queue`).send({}), 409);
    expect(refused.body.code).toBe('INKLING_PROVIDER_UNAVAILABLE');
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();

    getProviderById.mockResolvedValue(provider);
    const batch = '/api/catalog/ideas/review-queue';
    await expectStatus(request(app).put(`/api/catalog/ingredients/${fenced}/idea-review`).send({ rating: 2, ready: false }), 409);
    // The database refuses the write even past the preflight.
    await expect(query('UPDATE catalog_idea_reviews SET rating = 1 WHERE ingredient_id = $1', [fenced])).rejects.toThrow(/protected/);
    emitToOperators.mockClear();
    await expectStatus(request(app).post(`/api/catalog/ingredients/${fenced}/idea-review/queue`).send({}), 409);
    const queue = await expectStatus(request(app).post(batch).send({ ids: [id, id, 'idea-absent', fenced] }), 202);
    expect(queue.body).toEqual({ queued: 1, alreadyCurrent: 0, skipped: 2, skippedIdeas: expect.any(Array) });
    expect(queue.body.skippedIdeas).toEqual(expect.arrayContaining([
      { id: 'idea-absent', title: null, reason: 'not-found' },
      { id: fenced, title: 'Fenced idea', reason: 'not-editable' },
    ]));
    expect(emitToOperators).toHaveBeenCalledExactlyOnceWith('catalog:idea-review-changed', { id });
    const duplicate = await expectStatus(request(app).post(batch).send({ ids: [id] }), 202);
    expect(duplicate.body).toEqual({ queued: 0, alreadyCurrent: 1, skipped: 0, skippedIdeas: [] });

    // Splash serving another model (or stopped) leaves the job queued rather than failed.
    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: 'another-model' });
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ status: 'queued', waitingFor: 'runtime' });

    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: SPLASH_MODEL });
    const assessment = { score: 5, ready: false, rationale: 'Strong premise; missing stakes.', nextStep: 'Try one detail the tides put at risk.' };
    runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify(assessment) });
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).toHaveBeenCalledOnce();
    expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider, model: SPLASH_MODEL, completion: expect.any(Object), prompt: expect.stringContaining('pier'),
    }));
    const { rows: [held] } = await query('SELECT status FROM catalog_idea_reviews WHERE ingredient_id = $1', [fenced]);
    expect(held.status).toBe('queued');
    const finished = await expectStatus(request(app).get(route), 200);
    expect(finished.body).toMatchObject({ rating: 4, ready: true, status: 'reviewed', assessment });

    await query("UPDATE catalog_ingredients SET name = 'Revised pier' WHERE id = $1", [id]);
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ rating: 4, ready: true, status: 'stale' });
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    runPromptThroughProvider.mockResolvedValue({ text: '{"score":9}' });
    await checkQueuedIdeaReviews();
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ rating: 4, ready: true, status: 'failed', assessment: null });

    // A maintenance hold that lands after the pre-check defers the job instead of failing it.
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    runPromptThroughProvider.mockClear();
    runAdmitted.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'MAINTENANCE_HELD' }));
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect((await expectStatus(request(app).get(route), 200)).body).toMatchObject({ status: 'queued' });

    // Text edited after queueing is never sent: the consent was for the saved version.
    await query("UPDATE catalog_ingredients SET name = 'Edited while queued' WHERE id = $1", [id]);
    emitToOperators.mockClear();
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(emitToOperators).toHaveBeenCalledWith('catalog:idea-review-changed', { id });

    // Overlapping ticks run one job once, at the origin the probe verified; a deleted idea is never sent.
    getProviderById.mockResolvedValue({ ...provider, endpoint: `${SPLASH_ORIGIN.replace('127.0.0.1', 'localhost')}/v1` });
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    const gate = Promise.withResolvers();
    runPromptThroughProvider.mockReturnValue(gate.promise);
    const first = checkQueuedIdeaReviews();
    await vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalled());
    const second = checkQueuedIdeaReviews();
    // Only a second model call would keep this tick waiting on the gate.
    await Promise.race([second, vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalledTimes(2))]);
    gate.resolve({ text: JSON.stringify(assessment) });
    await Promise.all([first, second]);
    expect(runPromptThroughProvider).toHaveBeenCalledOnce();
    expect(runPromptThroughProvider.mock.calls[0][0].provider.endpoint).toBe(`${SPLASH_ORIGIN}/v1`);
    await query("UPDATE catalog_ingredients SET name = 'Deleted while queued' WHERE id = $1", [id]);
    await expectStatus(request(app).post(`${route}/queue`).send({}), 202);
    await query('UPDATE catalog_ingredients SET deleted = true WHERE id = $1', [id]);
    runPromptThroughProvider.mockClear();
    await checkQueuedIdeaReviews();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});

vi.mock('../services/catalogDB/identityAccess.js', () => ({ getCatalogIdentityAccess: vi.fn(async () => null), assertCatalogIdentityWritable: vi.fn(async id => id) }));
/**
 * Route-boundary regression tests for Catalog write-body normalization.
 *
 * Zod returns a parsed copy rather than mutating req.body. These tests keep the
 * storage and embedding boundaries mocked so they catch any route that validates
 * one value but forwards the original wire body.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const mocks = vi.hoisted(() => ({
  createIngredient: vi.fn(),
  getIngredient: vi.fn(),
  getIngredientIdentityIds: vi.fn(),
  getIngredientRevision: vi.fn(),
  listRefsForIngredient: vi.fn(),
  updateIngredient: vi.fn(),
  linkIngredientToRef: vi.fn(),
  unlinkIngredientFromRef: vi.fn(),
  getScrap: vi.fn(),
  commitScrap: vi.fn(),
  embedIngredient: vi.fn(),
  embedBatch: vi.fn(),
  ingredientEmbedSeed: vi.fn((entry) => entry),
  updateUniverse: vi.fn(),
  addPrimitiveToUniverse: vi.fn(),
}));

vi.mock('../services/catalog/catalogDB.js', () => ({
  createIngredient: mocks.createIngredient,
  getIngredient: mocks.getIngredient,
  getIngredientIdentityIds: mocks.getIngredientIdentityIds,
  getIngredientRevision: mocks.getIngredientRevision,
  listRefsForIngredient: mocks.listRefsForIngredient,
  updateIngredient: mocks.updateIngredient,
  linkIngredientToRef: mocks.linkIngredientToRef,
  unlinkIngredientFromRef: mocks.unlinkIngredientFromRef,
  getScrap: mocks.getScrap,
  commitScrap: mocks.commitScrap,
}));
vi.mock('../services/catalog/catalogSync.js', () => ({}));
vi.mock('../services/catalog/catalogPrimitives.js', async (io) => ({ ...await io(), addPrimitiveToUniverse: mocks.addPrimitiveToUniverse }));
vi.mock('../services/universeBuilder.js', () => ({ updateUniverse: mocks.updateUniverse }));
vi.mock('../services/embeddings.js', () => ({
  embedIngredient: mocks.embedIngredient,
  embedBatch: mocks.embedBatch,
  ingredientEmbedSeed: mocks.ingredientEmbedSeed,
}));

const router = (await import('./catalog.js')).default;

function makeApp() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use('/api/catalog', router);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createIngredient.mockImplementation(async (body) => ({ id: 'ing-1', ...body }));
  mocks.getIngredient.mockResolvedValue({ id: 'ing-1', name: 'Before', payload: {} });
  mocks.getIngredientIdentityIds.mockImplementation(async id => [id]);
  mocks.getIngredientRevision.mockResolvedValue(null);
  mocks.listRefsForIngredient.mockResolvedValue([]);
  mocks.updateIngredient.mockImplementation(async (id, patch) => ({ id, ...patch }));
  mocks.getScrap.mockResolvedValue({ id: 'scrap-1' });
  mocks.commitScrap.mockResolvedValue([]);
  mocks.embedIngredient.mockResolvedValue({});
  mocks.embedBatch.mockResolvedValue([]);
  mocks.updateUniverse.mockResolvedValue(null);
  mocks.addPrimitiveToUniverse.mockResolvedValue({ success: true, universe: null });
});

describe('Catalog explicit draft graphs', () => {
  const accepted = [
    { draftId: 'owner', type: 'character', name: 'Example Owner' },
    { draftId: 'object', type: 'object', name: 'Inherited Pistol' },
  ];
  const edge = { fromDraftId: 'object', toDraftId: 'owner', kind: 'owned-by', evidence: 'The owner inherited the pistol.' };

  it('normalizes repeated edges without losing evidence before embedding and committing', async () => {
    const response = await request(makeApp()).post('/api/catalog/scraps/scrap-1/commit').send({
      accepted,
      relationships: [edge, { ...edge, evidence: 'The inscription names the owner.' }, edge],
    });
    expect(response.status).toBe(201);
    const body = mocks.commitScrap.mock.calls[0][0];
    expect(body.relationships).toEqual([edge]);
    expect(body.accepted[1].payload.evidence).toEqual([
      'owned-by → Example Owner: The owner inherited the pistol.',
      'owned-by → Example Owner: The inscription names the owner.',
    ]);
    expect(mocks.ingredientEmbedSeed).toHaveBeenNthCalledWith(2, body.accepted[1]);
  });

  it('forwards explicit empty graphs without reverting to omitted legacy behavior', async () => {
    const response = await request(makeApp()).post('/api/catalog/scraps/scrap-1/commit')
      .send({ accepted, relationships: [] });
    expect(response.status).toBe(201);
    expect(mocks.commitScrap.mock.calls[0][0]).toMatchObject({ accepted, relationships: [] });
  });

  it.each([
    ['dangling endpoint', { accepted, relationships: [{ ...edge, toDraftId: 'absent' }] }],
    ['duplicate ID', { accepted: [accepted[0], { ...accepted[1], draftId: 'owner' }], relationships: [] }],
    ['missing ID', { accepted: [{ type: 'idea', name: 'Example' }], relationships: [] }],
    ['self edge', { accepted, relationships: [{ ...edge, toDraftId: 'object' }] }],
    ['unknown kind', { accepted, relationships: [{ ...edge, kind: 'imaginary-kind' }] }],
    ['entry overflow', { accepted: Array.from({ length: 201 }, (_, i) => ({ ...accepted[0], draftId: String(i) })), relationships: [] }],
    ['edge overflow', { accepted, relationships: Array.from({ length: 1001 }, () => edge) }],
    ['evidence overflow', { accepted, relationships: Array.from({ length: 21 }, (_, i) => ({ ...edge, evidence: 'Passage ' + i })) }],
  ])('rejects %s before embeddings or writes', async (_name, body) => {
    const response = await request(makeApp()).post('/api/catalog/scraps/scrap-1/commit').send(body);
    expect(response.status).toBe(400);
    expect(mocks.embedBatch).not.toHaveBeenCalled();
    expect(mocks.commitScrap).not.toHaveBeenCalled();
  });
});

describe('Catalog parsed write bodies', () => {
  it('creates with the normalized type and does not persist or embed an unknown type', async () => {
    const created = await request(makeApp())
      .post('/api/catalog/ingredients')
      .send({ type: ' idea ', name: ' Example ', tags: [' tag '] });

    expect(created.status).toBe(201);
    expect(mocks.embedIngredient).toHaveBeenCalledWith({ type: 'idea', name: 'Example', tags: ['tag'] });
    expect(mocks.createIngredient).toHaveBeenCalledWith({
      type: 'idea',
      name: 'Example',
      payload: {},
      tags: ['tag'],
    });

    vi.clearAllMocks();
    const rejected = await request(makeApp())
      .post('/api/catalog/ingredients')
      .send({ type: ' unknown ', name: 'Example' });

    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBeTruthy();
    expect(mocks.embedIngredient).not.toHaveBeenCalled();
    expect(mocks.createIngredient).not.toHaveBeenCalled();
  });

  it('forwards identical normalized reference values to link and unlink', async () => {
    const wireBody = { refKind: 'universe', refId: ' universe-1 ', role: `${' '.repeat(65)}cast` };
    const linked = await request(makeApp())
      .post('/api/catalog/ingredients/ing-1/link')
      .send(wireBody);
    const unlinked = await request(makeApp())
      .delete('/api/catalog/ingredients/ing-1/link')
      .send(wireBody);

    expect(linked.status).toBe(201);
    expect(unlinked.status).toBe(204);
    expect(mocks.addPrimitiveToUniverse).toHaveBeenCalledWith('ing-1', 'universe-1', 'cast');
    expect(mocks.unlinkIngredientFromRef).toHaveBeenCalledWith('ing-1', 'universe', 'universe-1', 'cast');

    const rejected = await request(makeApp())
      .post('/api/catalog/ingredients/ing-1/link')
      .send({ refKind: 'universe', refId: 'universe-1', role: 'x'.repeat(65) });
    expect(rejected.status).toBe(400);
    expect(mocks.addPrimitiveToUniverse).toHaveBeenCalledTimes(1);
  });

  it('uses parsed PATCH metadata and fields', async () => {
    const response = await request(makeApp())
      .patch('/api/catalog/ingredients/ing-1')
      .send({ name: ' After ', tags: [' revised '], source: 'user', actor: ' editor ' });

    expect(response.status).toBe(200);
    expect(mocks.updateIngredient).toHaveBeenCalledWith(
      'ing-1',
      { name: 'After', tags: ['revised'] },
      { source: 'user', actor: 'editor' },
    );
  });

  it('creates, edits, and restores a linked character through Catalog and universe canon', async () => {
    let ingredient;
    let canon = { characters: [] };
    let projectionDone = Promise.withResolvers();
    const revisions = [];
    const snapshot = (source, actor = null) => revisions.push({
      id: `rev-${revisions.length + 1}`,
      ingredientId: ingredient.id,
      name: ingredient.name,
      payload: structuredClone(ingredient.payload),
      tags: [...ingredient.tags],
      source,
      actor,
    });
    mocks.createIngredient.mockImplementation(async (body) => {
      ingredient = { id: 'ing-1', ...body, updatedAt: '2026-09-12T00:00:00.000Z' };
      snapshot('user');
      return ingredient;
    });
    mocks.getIngredient.mockImplementation(async () => ingredient);
    mocks.addPrimitiveToUniverse.mockImplementation(async () => {
      canon.characters = [{
        id: 'canon-1', ingredientId: ingredient.id, name: ingredient.name,
        ...ingredient.payload, createdAt: '2026-09-12T00:00:00.000Z',
      }];
      return { success: true, universe: canon };
    });
    mocks.listRefsForIngredient.mockResolvedValue([
      { refKind: 'universe', refId: 'universe-1' },
    ]);
    mocks.updateIngredient.mockImplementation(async (id, patch, context = {}) => {
      ingredient = { ...ingredient, ...patch, id, updatedAt: new Date().toISOString() };
      snapshot(context.source || 'user', context.actor);
      return ingredient;
    });
    mocks.getIngredientRevision.mockImplementation(async (id) => revisions.find((r) => r.id === id));
    mocks.updateUniverse.mockImplementation(async (_id, mutator) => {
      const patch = await mutator(canon);
      if (!patch) return null;
      canon = { ...canon, ...patch };
      projectionDone.resolve();
      return canon;
    });

    const created = await request(makeApp()).post('/api/catalog/ingredients').send({
      type: 'character', name: 'Earlier Name',
      payload: { schemaVersion: 0, description: 'Earlier description' },
      tags: ['earlier'],
    });
    expect(created.status).toBe(201);
    await request(makeApp()).post('/api/catalog/ingredients/ing-1/link').send({
      refKind: 'universe', refId: 'universe-1', role: 'canon-character',
    });
    const edited = await request(makeApp()).patch('/api/catalog/ingredients/ing-1').send({
      name: 'Newer Name', payload: { schemaVersion: 1, description: 'Newer description', staleField: 'remove' },
    });
    expect(edited.status).toBe(200);
    await projectionDone.promise;
    expect(canon.characters[0]).toMatchObject({ name: 'Newer Name', staleField: 'remove' });

    projectionDone = Promise.withResolvers();
    const restored = await request(makeApp())
      .post('/api/catalog/ingredients/ing-1/revisions/rev-1/restore')
      .send({ source: 'user', actor: ' editor ' });
    await projectionDone.promise;

    expect(restored.status).toBe(200);
    // A record the user creates starts explicitly unlocked, and the restore returns to that.
    expect(restored.body.payload).toEqual({ schemaVersion: 0, description: 'Earlier description', locked: false });
    expect(canon.characters[0]).toMatchObject({
      id: 'canon-1', ingredientId: 'ing-1', name: 'Earlier Name',
      description: 'Earlier description', createdAt: '2026-09-12T00:00:00.000Z',
    });
    expect(canon.characters[0]).not.toHaveProperty('staleField');
    expect(revisions).toHaveLength(3);
    expect(revisions.at(-1)).toMatchObject({
      ingredientId: 'ing-1', name: 'Earlier Name',
      payload: { schemaVersion: 0, description: 'Earlier description', locked: false },
      source: 'user', actor: 'editor',
    });
  });

  it('does not write or project a missing or wrong-owner revision', async () => {
    for (const revision of [null, { id: 'rev-1', ingredientId: 'ing-other' }]) {
      vi.clearAllMocks();
      mocks.getIngredientRevision.mockResolvedValue(revision);

      const response = await request(makeApp())
        .post('/api/catalog/ingredients/ing-1/revisions/rev-1/restore')
        .send({});

      expect(response.status).toBe(404);
      expect(mocks.updateIngredient).not.toHaveBeenCalled();
      expect(mocks.listRefsForIngredient).not.toHaveBeenCalled();
    }
  });

  it('keeps a completed restore successful when canon projection rejects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getIngredientRevision.mockResolvedValue({
      id: 'rev-1', ingredientId: 'ing-1', name: 'Earlier', payload: { schemaVersion: 1 }, tags: [],
    });
    mocks.updateIngredient.mockResolvedValue({ id: 'ing-1', name: 'Earlier', payload: { schemaVersion: 1 } });
    mocks.listRefsForIngredient.mockRejectedValue(new Error('universe lookup failed'));

    const response = await request(makeApp())
      .post('/api/catalog/ingredients/ing-1/revisions/rev-1/restore')
      .send({});
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.status).toBe(200);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('universe lookup failed'));
    log.mockRestore();
  });

  it('embeds and commits the same parsed scrap drafts', async () => {
    mocks.embedBatch.mockResolvedValue([{ embedding: null, model: null }]);
    const response = await request(makeApp())
      .post('/api/catalog/scraps/scrap-1/commit')
      .send({ accepted: [{ type: ' idea ', name: ' Draft ', tags: [' raw '] }] });

    const accepted = [{ type: 'idea', name: 'Draft', tags: ['raw'] }];
    expect(response.status).toBe(201);
    expect(mocks.ingredientEmbedSeed).toHaveBeenCalledWith(accepted[0]);
    expect(mocks.commitScrap).toHaveBeenCalledWith({
      scrapId: 'scrap-1',
      accepted,
      embeds: [{ embedding: null, model: null }],
      universeRef: undefined,
      role: undefined,
    });
  });

  it('forwards universeRef and role from the commit body (#7615)', async () => {
    mocks.embedBatch.mockResolvedValue([{ embedding: null, model: null }]);
    const response = await request(makeApp())
      .post('/api/catalog/scraps/scrap-1/commit')
      .send({
        accepted: [{ type: 'idea', name: 'Draft' }],
        universeRef: 'universe-1',
        role: 'canon-idea',
      });

    expect(response.status).toBe(201);
    expect(mocks.commitScrap).toHaveBeenCalledWith({
      scrapId: 'scrap-1',
      accepted: [{ type: 'idea', name: 'Draft' }],
      embeds: [{ embedding: null, model: null }],
      universeRef: 'universe-1',
      role: 'canon-idea',
    });
  });
});

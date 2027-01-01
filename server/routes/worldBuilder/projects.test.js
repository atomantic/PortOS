/**
 * The World Builder routes through the real router, services and style text.
 * Doubled: the PostgreSQL row store (its SQL has its own db.test.js), the
 * universe and mood board reads, the Blender execution report, and the saved
 * AI providers and image settings.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { WORLD_ROLES } from '../../lib/worldBuilder/worldRoles.js';

const world = vi.hoisted(() => ({ rows: new Map(), universes: {}, boards: {}, execution: null, items: {}, merged: {}, media: {}, models: {}, saved: [], providers: [], settings: {} }));

vi.mock('../../services/modelStore.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  const live = (id) => {
    const row = world.rows.get(id);
    return row && !row.deleted ? structuredClone(row) : null;
  };
  return {
    createJsonRowStore: ({ deriveStatus, summary }) => {
      const mutateModel = async (id, mutate) => {
        const current = live(id);
        if (!current) throw new Refusal('World Project not found', { status: 404, code: 'NOT_FOUND' });
        const next = await mutate(current, { query: vi.fn() });
        world.rows.set(id, { ...next, status: deriveStatus(next) });
        return structuredClone(world.rows.get(id));
      };
      return {
        mutateModel,
        listModels: async ({ summary: rows = false } = {}) => [...world.rows.keys()].map(live).filter(Boolean)
          .map((row) => (rows ? Object.fromEntries(['id', 'name', 'status', ...summary.keys].map((key) => [key, row[key]])) : row)),
        getModel: async (id) => live(id),
        insertRecord: async (record) => { world.rows.set(record.id, structuredClone(record)); return record; },
        deleteModel: async (id) => { await mutateModel(id, (current) => ({ ...current, deleted: true })); return { ok: true }; },
      };
    },
  };
});
vi.mock('../../services/universeBuilder/crud.js', () => ({
  getUniverse: vi.fn(async (id) => {
    if (!world.universes[id]) throw Object.assign(new Error('Universe not found'), { code: 'NOT_FOUND' });
    return world.universes[id];
  }),
}));
vi.mock('../../services/moodBoard/db.js', () => ({ getBoard: vi.fn(async (id) => world.boards[id] ?? null) }));
// `world.merged` maps an item merged away to the one it was merged into.
vi.mock('../../services/catalogDB/ingredients.js', () => ({
  createIngredient: vi.fn(async (record) => {
    const item = { ...record, id: 'fish' };
    world.items.fish = item;
    return item;
  }),
  getIngredientCards: async (ids) => ids.map((id) => ({ id, thumbnailKey: world.media[id]?.[0]?.mediaKey })),
  getIngredient: vi.fn(async (id) => world.items[world.merged[id] ?? id] ?? null),
  getIngredientIdentityIds: vi.fn(async (id) => [id, ...Object.keys(world.merged).filter((from) => world.merged[from] === id)]),
}));
vi.mock('../../services/imageGen/localGallery.js', () => ({
  saveUploadedGalleryImage: vi.fn(async () => ({ filename: 'fish.png' })), deleteImage: vi.fn(),
}));
vi.mock('../../lib/backupSnapshotBoundary.js', async (original) => ({ ...await original(), withBackupAssetPublication: (fn) => fn() }));
vi.mock('../../services/catalog/catalogPrimitives.js', () => ({ withUserCreatedLock: (input) => input }));
vi.mock('../../services/catalogDB/media.js', () => ({
  lockMediaTable: vi.fn(async () => {}),
  attachMedia: vi.fn(async (id, mediaKey, kind) => { world.media[id] = [{ kind, mediaKey }]; }),
  listMediaForIngredient: vi.fn(async (id) => world.media[id] ?? []) }));
vi.mock('../../services/blenderModels/models.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  return {
    requireBlenderModel: vi.fn(async (id) => {
      if (!world.models[id]) throw new Refusal('Blender model not found', { status: 404, code: 'NOT_FOUND' });
      return world.models[id];
    }),
  };
});
// Saving a model's GLB on the catalog item: what was saved is recorded, the file copy itself is assetBuilder's own test.
vi.mock('../../services/worldBuilder/assetBuilder.js', () => ({
  saveModelToCatalog: vi.fn(async (item, views, modelId, buildId) => { world.saved.push({ itemId: item.id, views, modelId, buildId }); return `${modelId}.glb`; }),
}));
vi.mock('../../services/codeAnimation/execution.js', () => ({ getCodeAnimationExecution: vi.fn(async () => world.execution) }));
// The active provider is a TUI, as on most installs; it can do none of World Builder's jobs.
vi.mock('../../services/provider/providers.js', () => ({
  getAllProviders: vi.fn(async () => ({ activeProvider: 'tui', providers: world.providers })),
  getProviderById: vi.fn(async (id) => world.providers.find((provider) => provider.id === id) ?? null),
}));
vi.mock('../../services/settings.js', () => ({ getSettings: vi.fn(async () => world.settings) }));

const { default: routes } = await import('./projects.js');
const { getUniverse } = await import('../../services/universeBuilder/crud.js');

const app = express();
app.use(express.json());
app.use('/api/world-builder', routes);
app.use(errorMiddleware);

const BASE = '/api/world-builder/projects';
const create = async (input = { name: 'Reading room' }) => (await request(app).post(BASE).send(input)).body;
const patch = (id, body) => request(app).patch(`${BASE}/${id}`).send(body);
const read = async (id) => (await request(app).get(`${BASE}/${id}`)).body;

beforeEach(() => {
  world.rows.clear();
  world.saved = [];
  world.merged = {};
  world.settings = {};
  world.providers = [
    { id: 'tui', name: 'Claude Code TUI', type: 'tui', command: 'claude', enabled: true, defaultModel: 'example-model' },
    { id: 'off', name: 'Old API', type: 'api', enabled: false, defaultModel: 'example-vision' },
    { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', enabled: true, defaultModel: 'gpt-5.5' },
    { id: 'api', name: 'Example API', type: 'api', enabled: true, defaultModel: 'example-vision' },
    // Runs without host tools but cannot look at images: it can do some of the jobs.
    { id: 'pi', name: 'Pi', type: 'cli', command: 'pi', enabled: true, defaultModel: 'example-model' },
  ];
  world.models = {
    'bmodel-lamp': { id: 'bmodel-lamp', name: 'Brass lamp', publishedBuildId: 'build-1' },
    'bmodel-draft': { id: 'bmodel-draft', name: 'Draft lamp', publishedBuildId: null },
  };
  world.universes = {
    u1: { id: 'u1', name: 'Paper City', influences: { embrace: ['cut paper'], avoid: ['chrome'] }, styleNotes: 'Quiet streets.', moodBoardId: 'b1' },
  };
  world.boards = {
    b1: { id: 'b1', name: 'Dusk', items: [{ type: 'text', text: 'warm lamps' }] },
    b2: { id: 'b2', name: 'Noon', items: [{ type: 'text', text: 'hard shadows' }] },
  };
  world.items = {
    lamp: { id: 'lamp', name: 'Desk lamp', type: 'object', payload: { dimensions: { heightM: 0.5 } } },
    note: { id: 'note', name: 'An idea', type: 'idea', payload: {} },
  };
  world.media = {
    lamp: [
      { mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } },
      { mediaKey: 'd1.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'depth', check: { ok: true, reasons: [] } } } },
      { mediaKey: 'd2.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'depth', check: { ok: false, reasons: ['x'] } } } },
      { mediaKey: 'lamp.glb', kind: 'model', library: { builtFrom: { front: 'old.png' } } },
    ],
  };
  world.execution = { executionMode: 'trusted-local', lanes: { blender: { ready: true } }, probe: { tools: { blender: { version: '5.3.0' } } } };
});

describe('World Projects', () => {
  it('creates, lists, renames and deletes a project', async () => {
    const created = await request(app).post(BASE).send({ name: '  Reading room ', description: 'A quiet room' });
    expect(created.status).toBe(201);
    const { id } = created.body;
    expect(created.body).toMatchObject({
      name: 'Reading room', depthProvider: 'local-depth', agent: null, style: { universeId: null, moodBoardId: null, styleSnapshot: null }, concepts: [], roles: {},
    });
    expect((await request(app).get(BASE)).body).toEqual([
      { id, name: 'Reading room', status: 'idle', description: 'A quiet room', counts: { character: 0, object: 0, place: 0, models: 0 }, pictures: [], createdAt: expect.any(String), updatedAt: expect.any(String) },
    ]);

    const renamed = await patch(id, { name: 'Library', depthProvider: 'local' });
    expect(renamed.body).toMatchObject({ name: 'Library', description: 'A quiet room', depthProvider: 'local' });

    expect((await request(app).delete(`${BASE}/${id}`)).body).toEqual({ ok: true });
    expect((await request(app).get(BASE)).body).toEqual([]);
    for (const gone of [request(app).get(`${BASE}/${id}`), patch(id, { name: 'Back' }), request(app).delete(`${BASE}/${id}`)]) {
      expect((await gone).status).toBe(404);
    }
  });

  it('refuses a request that sends its own style copy, and writes nothing', async () => {
    const { id } = await create();
    const refused = await patch(id, { style: { universeId: 'u1', moodBoardId: null, styleSnapshot: { universe: { id: 'u1', name: 'x', text: 'forged' } } } });
    expect(refused.status).toBe(400);
    expect(world.rows.get(id).style.styleSnapshot).toBeNull();
  });

  it('copies the universe style and its linked board, and keeps the copy until the links are sent again', async () => {
    const { id } = await create();
    const links = { universeId: 'u1', moodBoardId: null };
    const { styleSnapshot } = (await patch(id, { style: links })).body.style;
    expect(styleSnapshot.universe).toMatchObject({ id: 'u1', name: 'Paper City' });
    for (const text of ['cut paper', 'chrome', 'Quiet streets.']) expect(styleSnapshot.universe.text).toContain(text);
    expect(styleSnapshot.moodBoard).toMatchObject({ id: 'b1', name: 'Dusk', text: expect.stringContaining('warm lamps') });

    world.universes.u1.styleNotes = 'Loud streets.';
    expect((await patch(id, { name: 'Library' })).body.style).toEqual({ ...links, styleSnapshot });
    expect((await patch(id, { style: links })).body.style.styleSnapshot.universe.text).toContain('Loud streets.');
  });

  it('honors a named board and no board, and clears the copy with the links', async () => {
    const { id } = await create();
    const styled = async (style) => (await patch(id, { style })).body.style;
    expect((await styled({ universeId: 'u1', moodBoardId: 'b2' })).styleSnapshot.moodBoard.name).toBe('Noon');
    expect((await styled({ universeId: 'u1', moodBoardId: '' })).styleSnapshot.moodBoard).toBeNull();
    expect((await styled({ universeId: null, moodBoardId: 'b1' })).styleSnapshot).toMatchObject({ universe: null, moodBoard: { name: 'Dusk' } });
    expect(await styled({ universeId: null, moodBoardId: null })).toEqual({ universeId: null, moodBoardId: null, styleSnapshot: null });
  });

  it('refuses a chosen source that is gone, but tolerates a universe whose own board is gone', async () => {
    const { id } = await create();
    for (const style of [{ universeId: 'gone', moodBoardId: null }, { universeId: 'u1', moodBoardId: 'gone' }]) {
      const refused = await patch(id, { style });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('WORLD_STYLE_SOURCE_MISSING');
    }
    world.universes.u1.moodBoardId = 'gone';
    expect((await patch(id, { style: { universeId: 'u1', moodBoardId: null } })).body.style.styleSnapshot).toMatchObject({ universe: { id: 'u1' }, moodBoard: null });
  });

  it('keeps the saved style when a source cannot be read', async () => {
    const { id } = await create();
    getUniverse.mockRejectedValueOnce(new ServerError('Database unavailable', { status: 503, code: 'DB_DOWN' }));
    expect((await patch(id, { style: { universeId: 'u1', moodBoardId: null } })).status).toBe(503);
    expect(world.rows.get(id).style.universeId).toBeNull();
  });

  it('reports Blender readiness with the project', async () => {
    const { id } = await create();
    const tool = async () => (await request(app).get(`${BASE}/${id}`)).body.tool;
    expect(await tool()).toMatchObject({ ready: true, reason: null, version: '5.3.0' });
    world.execution.executionMode = 'contained';
    expect(await tool()).toMatchObject({ ready: false, reason: expect.stringContaining('Trusted local') });
    expect(world.rows.get(id)).not.toHaveProperty('tool');
  });

  it('offers an AI when the active provider can do no job, says why nobody does one, and picks none itself', async () => {
    const { id } = await create();
    const read1 = await read(id);
    expect(Object.keys(read1.agents)).toEqual(Object.keys(WORLD_ROLES));
    expect(read1.agents.modeler).toEqual({ error: expect.stringContaining('Claude Code TUI, the active provider, cannot do "Modeling": it must look at images') });
    expect(read1.suggestedAgent).toEqual({ providerId: 'codex', model: null, effort: null });
    expect(world.rows.get(id).agent).toBeNull();

    // A record from before a world had one AI for every job, with an AI switched off since it was chosen.
    const { agent: _none, ...older } = world.rows.get(id);
    world.rows.set(id, { ...older, roles: { reviewer: { providerId: 'off', model: null, effort: null } } });
    const { agents, name } = await read(id);
    expect(name).toBe('Reading room');
    expect(agents.reviewer).toEqual({ error: 'Old API, the AI chosen for "Checking", is switched off. Turn it on in AI Providers or choose another one.' });
  });

  it('starts a new world with the AI chosen last for a world, unless it is switched off since', async () => {
    const chosen = { providerId: 'codex', model: 'gpt-5.5', effort: 'high' };
    const { id } = await create({ name: 'Study', agent: chosen });
    expect((await create()).agent).toEqual(chosen);
    expect((await create({ name: 'Open', agent: null })).agent).toBeNull();
    for (const row of world.rows.values()) row.agent = null;
    world.rows.get(id).agent = { providerId: 'off', model: null, effort: null };
    expect((await create()).agent).toBeNull();
  });

  it('saves one AI for every job with the effort it really has, clears it, and refuses one that can do none of them', async () => {
    const { id, agent } = await create({ name: 'Study', agent: { providerId: 'codex', model: 'gpt-5.5', effort: 'high' } });
    expect(agent).toEqual({ providerId: 'codex', model: 'gpt-5.5', effort: 'high' });
    expect((await read(id)).agents.modeler).toEqual({ providerId: 'codex', providerName: 'Codex', model: 'gpt-5.5', effort: 'high', source: 'world' });

    // This API has no effort control, so none is stored.
    expect((await patch(id, { agent: { providerId: 'api', effort: 'high' } })).body.agent).toEqual({ providerId: 'api', model: null, effort: null });

    // Pi does the jobs that need no images; nobody does the rest until a person chooses.
    const { agents } = (await patch(id, { agent: { providerId: 'pi' } })).body;
    expect([agents.concept.providerId, agents.modeler.providerId, Boolean(agents.modeler.error)]).toEqual(['pi', undefined, true]);

    const refused = await patch(id, { agent: { providerId: 'tui' } });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'PROVIDER_ROLE_UNSUPPORTED', error: expect.stringContaining('Claude Code TUI can do none of World Builder\'s jobs') });
    expect((await patch(id, { agent: { providerId: 'gone' } })).body.code).toBe('PROVIDER_UNAVAILABLE');
    expect(world.rows.get(id).agent.providerId).toBe('pi');
    expect((await patch(id, { agent: null })).body.agent).toBeNull();
  });

  it('makes a new world\'s views and maps with the image backend this install uses, and says when a stored one is off', async () => {
    world.settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    const { id, depthProvider } = await create();
    expect(depthProvider).toBe('codex');
    expect((await read(id)).mapSource).toEqual({ id: 'codex', ready: true, reason: null });
    world.settings = { imageGen: { mode: 'codex', codex: { enabled: false }, grok: { enabled: true } } };
    expect((await read(id)).mapSource).toEqual({ id: 'codex', ready: false, reason: expect.stringContaining('is switched off') });
    expect((await create()).depthProvider).toBe('grok');
    expect((await patch(id, { depthProvider: 'local-depth' })).body.mapSource).toEqual({ id: 'local-depth', ready: true, reason: null });
  });

  it('reuses the model another world built for an item, uses a published Blender model, and says which worlds use each model', async () => {
    const first = (await create({ name: 'Reading room' })).id;
    const second = (await create({ name: 'Study' })).id;
    const concepts = (id) => `${BASE}/${id}/concepts`;
    await request(app).post(concepts(first)).send({ catalogId: 'lamp' });

    // A published Blender model someone made in Create > 3D becomes the concept's model, saved on the item too.
    expect((await request(app).put(`${concepts(first)}/lamp/model`).send({ blenderModelId: 'bmodel-draft' })).body.code).toBe('WORLD_MODEL_UNPUBLISHED');
    expect((await request(app).put(`${concepts(first)}/lamp/model`).send({ blenderModelId: 'bmodel-gone' })).body.code).toBe('WORLD_MODEL_UNPUBLISHED');
    expect((await request(app).put(`${concepts(first)}/other/model`).send({ blenderModelId: 'bmodel-lamp' })).status).toBe(404);
    expect(world.saved).toEqual([]);
    const used = await request(app).put(`${concepts(first)}/lamp/model`).send({ blenderModelId: 'bmodel-lamp' });
    expect(used.status).toBe(200);
    expect(used.body.concepts[0]).toMatchObject({ catalogId: 'lamp', blenderModelId: 'bmodel-lamp', modelShared: true, modelBuildId: null });
    // Not built from the item's views, so it never reads as out of date with them.
    expect(world.saved).toEqual([{ itemId: 'lamp', views: {}, modelId: 'bmodel-lamp', buildId: 'build-1' }]);

    // Another world that links the same item gets that model at once, without building it again.
    const linked = await request(app).post(concepts(second)).send({ catalogId: 'lamp' });
    expect(linked.body.concepts).toEqual([{ catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null, blenderModelId: 'bmodel-lamp', modelShared: true }]);

    const uses = await request(app).get('/api/world-builder/model-uses');
    expect(uses.body).toEqual({ 'bmodel-lamp': expect.arrayContaining([
      { id: first, name: 'Reading room', catalogId: 'lamp' }, { id: second, name: 'Study', catalogId: 'lamp' },
    ]) });
    expect(uses.body['bmodel-lamp']).toHaveLength(2);
  });

  it('knows an item merged into another by the id a world linked: it is not added twice, and its model is still found', async () => {
    const first = (await create({ name: 'Reading room' })).id;
    const second = (await create({ name: 'Study' })).id;
    await request(app).post(`${BASE}/${first}/concepts`).send({ catalogId: 'lamp' });
    await request(app).put(`${BASE}/${first}/concepts/lamp/model`).send({ blenderModelId: 'bmodel-lamp' });
    world.items['brass-lamp'] = { id: 'brass-lamp', name: 'Brass lamp', type: 'object', payload: {} };
    world.merged = { lamp: 'brass-lamp' };
    const again = await request(app).post(`${BASE}/${first}/concepts`).send({ catalogId: 'brass-lamp' });
    expect(again.body.concepts.map((c) => c.catalogId)).toEqual(['lamp']);
    expect((await request(app).post(`${BASE}/${second}/concepts`).send({ catalogId: 'brass-lamp' })).body.concepts)
      .toEqual([expect.objectContaining({ catalogId: 'brass-lamp', blenderModelId: 'bmodel-lamp', modelShared: true })]);
  });

  it('adds the item, appearance, measurement and first picture together and includes the picture on the world list', async () => {
    const { id } = await create();
    const { createIngredient } = await import('../../services/catalogDB/ingredients.js');
    const { attachMedia } = await import('../../services/catalogDB/media.js');
    const body = { name: 'Sister', type: 'character', description: 'Yellow with white spots.', dimensions: { widthM: 0.2 }, dataBase64: 'YWJj' };
    const result = await request(app).post(`${BASE}/${id}/concepts`).send(body);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(world.items.fish.payload).toEqual({ physicalDescription: body.description, dimensions: body.dimensions });
    expect(createIngredient.mock.calls.at(-1)[1].client).toBe(attachMedia.mock.calls.at(-1)[3].client);
    expect(result.body.conceptItems[0].item).toMatchObject({ imageKey: 'fish.png', path: { action: 'prepare', next: { view: 'front' } } });
    expect((await request(app).get(BASE)).body[0]).toMatchObject({ counts: { character: 1, models: 0 }, pictures: ['fish.png'] });
    const { deleteImage } = await import('../../services/imageGen/localGallery.js');
    attachMedia.mockRejectedValueOnce(new ServerError('Could not save picture', { status: 409 }));
    const other = await create({ name: 'Beach' });
    expect((await request(app).post(`${BASE}/${other.id}/concepts`).send({ ...body, type: 'place' })).status).toBe(409);
    expect(createIngredient.mock.calls.at(-1)[0].payload.description).toBe(body.description);
    expect(world.rows.get(other.id).concepts).toEqual([]);
    expect(deleteImage).toHaveBeenCalledWith('fish.png');
  });

  it('keeps the edit error when removing its new picture also fails, and logs the removal failure once', async () => {
    const { id } = await create();
    const { attachMedia } = await import('../../services/catalogDB/media.js');
    const { deleteImage } = await import('../../services/imageGen/localGallery.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    attachMedia.mockRejectedValueOnce(new ServerError('Could not save picture', { status: 409, code: 'PICTURE_CONFLICT' }));
    deleteImage.mockRejectedValueOnce(new Error('disk unavailable'));
    try {
      const result = await request(app).post(`${BASE}/${id}/concepts`).send({ name: 'Sister', type: 'character', description: 'Yellow.', dataBase64: 'YWJj' });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: 'Could not save picture', code: 'PICTURE_CONFLICT' });
      expect(log.mock.calls.filter(([line]) => String(line).includes('Rollback could not'))).toEqual([
        ['⚠️ Rollback could not remove the rejected picture fish.png: disk unavailable'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('returns the edit error unchanged and logs nothing when the rejected picture is removed', async () => {
    const { id } = await create();
    const { attachMedia } = await import('../../services/catalogDB/media.js');
    const { deleteImage } = await import('../../services/imageGen/localGallery.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    attachMedia.mockRejectedValueOnce(new ServerError('Could not save picture', { status: 409, code: 'PICTURE_CONFLICT' }));
    try {
      const result = await request(app).post(`${BASE}/${id}/concepts`).send({ name: 'Sister', type: 'character', description: 'Yellow.', dataBase64: 'YWJj' });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: 'Could not save picture', code: 'PICTURE_CONFLICT' });
      expect(deleteImage).toHaveBeenLastCalledWith('fish.png');
      expect(log.mock.calls.some(([line]) => String(line).includes('Rollback could not'))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it('links catalog items as concepts, reports what each holds, leaves one out of Build all and unlinks it', async () => {
    const { id } = await create();
    const concepts = `${BASE}/${id}/concepts`;
    const linked = await request(app).post(concepts).send({ catalogId: 'lamp' });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.concepts).toEqual([{ catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null }]);
    expect(linked.body.conceptItems[0].item).toMatchObject({
      id: 'lamp', name: 'Desk lamp', type: 'object', imageKey: 'front.png', views: ['front'],
      passingMaps: { depth: 1, normals: 0, mask: 0 }, models: 1, staleModels: 1, dimensions: { heightM: 0.5 },
    });
    expect((await request(app).post(concepts).send({ catalogId: 'lamp' })).body.concepts).toHaveLength(1);
    expect((await request(app).post(concepts).send({ catalogId: 'note' })).body.code).toBe('WORLD_CONCEPT_TYPE');
    expect((await request(app).post(concepts).send({ catalogId: 'gone' })).body.code).toBe('WORLD_CONCEPT_MISSING');
    expect((await request(app).post(concepts).send({ catalogId: 'lamp', approved: true })).status).toBe(400);

    expect((await request(app).patch(`${concepts}/lamp`).send({ approved: false })).body.concepts[0].approved).toBe(false);
    expect((await request(app).patch(`${concepts}/other`).send({ approved: false })).status).toBe(404);

    delete world.items.lamp;
    expect((await read(id)).conceptItems).toEqual([{ catalogId: 'lamp', type: 'object', approved: false, modelBuildId: null, item: null }]);
    expect((await request(app).delete(`${concepts}/lamp`)).body.concepts).toEqual([]);
    for (const derived of ['conceptItems', 'agents', 'mapSource']) expect(world.rows.get(id)).not.toHaveProperty(derived);
  });
});

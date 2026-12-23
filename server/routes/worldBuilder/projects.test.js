/**
 * The World Builder routes through the real router, services and style text.
 * Doubled: the PostgreSQL row store (its SQL has its own db.test.js), the
 * universe and mood board reads, and the Blender execution report.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const world = vi.hoisted(() => ({ rows: new Map(), universes: {}, boards: {}, execution: null, items: {}, media: {} }));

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
        const next = mutate(current);
        world.rows.set(id, { ...next, status: deriveStatus(next) });
        return structuredClone(world.rows.get(id));
      };
      return {
        mutateModel,
        listModels: async () => [...world.rows.keys()].map(live).filter(Boolean)
          .map((row) => Object.fromEntries(['id', 'name', 'status', ...summary.keys].map((key) => [key, row[key]]))),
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
vi.mock('../../services/catalogDB/ingredients.js', () => ({ getIngredient: vi.fn(async (id) => world.items[id] ?? null) }));
vi.mock('../../services/catalogDB/media.js', () => ({ listMediaForIngredient: vi.fn(async (id) => world.media[id] ?? []) }));
vi.mock('../../services/codeAnimation/execution.js', () => ({ getCodeAnimationExecution: vi.fn(async () => world.execution) }));

const { default: routes } = await import('./projects.js');
const { getUniverse } = await import('../../services/universeBuilder/crud.js');

const app = express();
app.use(express.json());
app.use('/api/world-builder', routes);
app.use(errorMiddleware);

const BASE = '/api/world-builder/projects';
const create = async (input = { name: 'Reading room' }) => (await request(app).post(BASE).send(input)).body;
const patch = (id, body) => request(app).patch(`${BASE}/${id}`).send(body);

beforeEach(() => {
  world.rows.clear();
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
      name: 'Reading room', depthProvider: 'gemini', style: { universeId: null, moodBoardId: null, styleSnapshot: null }, concepts: [], roles: {},
    });
    expect((await request(app).get(BASE)).body).toEqual([
      { id, name: 'Reading room', status: 'idle', description: 'A quiet room', createdAt: expect.any(String), updatedAt: expect.any(String) },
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

  it('links catalog items as concepts, reports what each holds, approves and unlinks them', async () => {
    const { id } = await create();
    const concepts = `${BASE}/${id}/concepts`;
    const linked = await request(app).post(concepts).send({ catalogId: 'lamp' });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.concepts).toEqual([{ catalogId: 'lamp', type: 'object', approved: false, modelBuildId: null }]);
    expect(linked.body.conceptItems[0].item).toEqual({
      id: 'lamp', name: 'Desk lamp', type: 'object', imageKey: 'front.png', views: ['front'],
      passingMaps: { depth: 1, normals: 0, mask: 0 }, models: 1, staleModels: 1, dimensions: { heightM: 0.5 },
    });
    expect((await request(app).post(concepts).send({ catalogId: 'lamp' })).body.concepts).toHaveLength(1);
    expect((await request(app).post(concepts).send({ catalogId: 'note' })).body.code).toBe('WORLD_CONCEPT_TYPE');
    expect((await request(app).post(concepts).send({ catalogId: 'gone' })).body.code).toBe('WORLD_CONCEPT_MISSING');
    expect((await request(app).post(concepts).send({ catalogId: 'lamp', approved: true })).status).toBe(400);

    expect((await request(app).patch(`${concepts}/lamp`).send({ approved: true })).body.concepts[0].approved).toBe(true);
    expect((await request(app).patch(`${concepts}/other`).send({ approved: true })).status).toBe(404);

    delete world.items.lamp;
    expect((await request(app).get(`${BASE}/${id}`)).body.conceptItems).toEqual([{ catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null, item: null }]);
    expect((await request(app).delete(`${concepts}/lamp`)).body.concepts).toEqual([]);
    expect(world.rows.get(id)).not.toHaveProperty('conceptItems');
  });
});

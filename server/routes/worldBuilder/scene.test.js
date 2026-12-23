/**
 * The World Builder scene (#25621) through the real router, scene service,
 * film workspace, starter and film-model copies, in a temporary workspace.
 * Doubled: the World Project row store, the film project record, catalog reads
 * and the Blender model library.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const world = vi.hoisted(() => ({ rows: new Map(), items: {}, media: {}, models: {}, root: null, films: [], deletedFilms: [] }));

vi.mock('../../services/modelStore.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  const live = (id) => {
    const row = world.rows.get(id);
    return row && !row.deleted ? structuredClone(row) : null;
  };
  return {
    createJsonRowStore: ({ deriveStatus }) => ({
      mutateModel: async (id, mutate) => {
        const current = live(id);
        if (!current) throw new Refusal('World Project not found', { status: 404, code: 'NOT_FOUND' });
        const next = mutate(current);
        world.rows.set(id, { ...next, status: deriveStatus(next) });
        return structuredClone(world.rows.get(id));
      },
      listModels: async () => [],
      getModel: async (id) => live(id),
      insertRecord: vi.fn(),
      deleteModel: vi.fn(),
    }),
  };
});
vi.mock('../../services/catalogDB/ingredients.js', () => ({ getIngredient: vi.fn(async (id) => world.items[id] ?? null) }));
vi.mock('../../services/catalogDB/media.js', () => ({ listMediaForIngredient: vi.fn(async (id) => world.media[id] ?? []) }));
vi.mock('../../services/codeAnimation/films.js', () => ({
  createFilmProject: vi.fn(async (input) => {
    const record = { id: `film-${world.films.length + 1}`, ...input };
    world.films.push(record);
    return record;
  }),
  codeAnimationFilmOwner: vi.fn(async (id) => {
    if (!world.films.some((f) => f.id === id)) {
      const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
      throw new Refusal('Film not found', { status: 404, code: 'NOT_FOUND' });
    }
    return { kind: 'code-animation', id, workspaceDir: join(world.root, id), workspaceLabel: `films/${id}` };
  }),
}));
vi.mock('../../services/codeAnimation/projectStore.js', () => ({ deleteProjectRecord: vi.fn(async (id) => { world.deletedFilms.push(id); }) }));
vi.mock('../../services/blenderModels/models.js', () => ({
  requireBlenderModel: vi.fn(async (id) => {
    if (!world.models[id]) throw Object.assign(new Error('Blender model not found'), { status: 404 });
    return world.models[id];
  }),
  getBlenderModelAsset: vi.fn(async (id) => ({ absolute: world.models[id].glb, filename: `${id}.glb` })),
}));
vi.mock('../../services/blenderModels/review.js', () => ({
  readBuildReport: vi.fn(async (id) => ({ describe: { sizeMeters: world.models[id].declared } })),
}));

const { default: routes } = await import('./projects.js');

const app = express();
app.use(express.json());
app.use('/api/world-builder', routes);
app.use(errorMiddleware);

const BASE = '/api/world-builder/projects/world-1';
const project = () => world.rows.get('world-1');
const concept = (catalogId, type, blenderModelId) => ({ catalogId, type, approved: true, modelBuildId: null, blenderModelId });

async function addModel(id, name, bytes, declared = { x: 1, y: 1, z: 1 }) {
  const glb = join(world.root, `${id}.glb`);
  await writeFile(glb, bytes);
  world.models[id] = { id, name, publishedBuildId: 'build-1', updatedAt: '2026-01-01T00:00:00.000Z', glb, declared };
}

beforeEach(async () => {
  vi.clearAllMocks();
  world.root = await mkdtemp(join(tmpdir(), 'world-scene-'));
  world.films = [];
  world.deletedFilms = [];
  world.models = {};
  world.items = {
    study: { id: 'study', name: 'Study', type: 'place', payload: { dimensions: { widthM: 4, depthM: 3, heightM: 2.6 } } },
    desk: { id: 'desk', name: 'Writing desk', type: 'object', payload: { dimensions: { widthM: 1.2, depthM: 0.6, heightM: 0.75 } } },
    lamp: { id: 'lamp', name: 'Desk lamp', type: 'object', payload: {} },
    girl: { id: 'girl', name: 'Reader', type: 'character', payload: { dimensions: { widthM: 0.45, depthM: 0.3, heightM: 1.6 } } },
  };
  world.media = { study: [{ mediaKey: 'study-front.png', kind: 'reference', library: { view: { slot: 'front', cameraHeightM: 1.2, fovDeg: 60 } } }] };
  await addModel('bmodel-desk', 'Writing desk', 'desk-v1');
  await addModel('bmodel-lamp', 'Desk lamp', 'lamp-v1', { x: 0.2, y: 0.2, z: 0.5 });
  world.rows.clear();
  world.rows.set('world-1', {
    id: 'world-1', schemaVersion: 2, name: 'Reading room', description: '', depthProvider: 'gemini', status: 'idle',
    style: { universeId: null, moodBoardId: null, styleSnapshot: null },
    concepts: [concept('study', 'place', null), concept('desk', 'object', 'bmodel-desk'), concept('lamp', 'object', 'bmodel-lamp'), concept('girl', 'character', null)],
    assets: [], scenes: [], roles: {}, runs: [], shots: [], deleted: false,
  });
});

afterEach(async () => {
  await rm(world.root, { recursive: true, force: true });
});

const worldJson = async () => JSON.parse(await readFile(join(world.root, 'film-1', 'src', 'world.json'), 'utf8'));

describe('World Builder scene', () => {
  it('refuses a scene before any concept has a published model', async () => {
    world.rows.get('world-1').concepts = [concept('study', 'place', null)];
    const res = await request(app).post(`${BASE}/scene`).send({});
    expect(res.body.code).toBe('WORLD_SCENE_NO_MODELS');
    expect(world.films).toEqual([]);
    expect((await request(app).get(`${BASE}/scene`)).body).toMatchObject({ filmId: null, assets: [] });
  });

  it('makes a world-starter film with each published model copied in, the room from the environment and every asset placed', async () => {
    const res = await request(app).post(`${BASE}/scene`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.scene).toMatchObject({ filmId: 'film-1' });
    expect(world.films[0]).toMatchObject({ title: 'Reading room scene', timeline: { durationSec: 9, fps: 24 } });
    const src = join(world.root, 'film-1', 'src');
    expect((await readdir(src)).sort()).toEqual(['film.py', 'kit', 'models', 'world.json']);
    expect(await readFile(join(src, 'models', 'writing-desk.glb'), 'utf8')).toBe('desk-v1');

    const data = await worldJson();
    // The study has no model yet: its size and front-view camera shape the room, with plain walls.
    expect(data.room).toEqual({ widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null });
    // The catalog's measured size wins; the lamp has none, so its build's declared box stands in.
    expect(data.assets.map((a) => [a.slug, a.sizeMeters])).toEqual([['writing-desk', { x: 1.2, y: 0.6, z: 0.75 }], ['desk-lamp', { x: 0.2, y: 0.2, z: 0.5 }]]);

    const scene = (await request(app).get(`${BASE}/scene`)).body;
    expect(scene).toMatchObject({ filmId: 'film-1', dataValid: true, findings: [] });
    expect(scene.assets.map((a) => ({ slug: a.slug, copied: a.copied, updateAvailable: a.updateAvailable, placed: Boolean(a.placement) })))
      .toEqual([{ slug: 'writing-desk', copied: true, updateAvailable: false, placed: true }, { slug: 'desk-lamp', copied: true, updateAvailable: false, placed: true }]);

    expect((await request(app).post(`${BASE}/scene`).send({})).body.code).toBe('WORLD_SCENE_EXISTS');
  });

  it('adds models built since, keeping every placement, anchor and room edit, and drops a concept removed from the world', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const edited = await worldJson();
    edited.placements[0] = { slug: 'writing-desk', position: [0, 1, 0], rotationDeg: 180 };
    edited.room.fovDeg = 40;
    edited.anchors = [{ id: 'desk_chair', label: 'Desk chair', position: [0, 0.4, 0], facingDeg: 0, slug: 'writing-desk' }];
    await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify(edited));

    await addModel('bmodel-girl', 'Reader', 'girl-v1');
    world.rows.get('world-1').concepts[3].blenderModelId = 'bmodel-girl';
    world.rows.get('world-1').concepts.splice(2, 1);
    const res = await request(app).post(`${BASE}/scene/models`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const data = await worldJson();
    expect(data.room.fovDeg).toBe(40);
    expect(data.anchors.map((a) => a.id)).toEqual(['desk_chair']);
    expect(data.assets.map((a) => a.slug)).toEqual(['writing-desk', 'reader']);
    expect(data.placements.find((p) => p.slug === 'writing-desk')).toEqual({ slug: 'writing-desk', position: [0, 1, 0], rotationDeg: 180 });
    expect(data.placements.find((p) => p.slug === 'reader').position[2]).toBe(0);
    expect(res.body.findings).toEqual([]);
  });

  it('adds a model to an untouched scene clear of what stands there, and follows the environment model in and out as the room shell', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    expect((await worldJson()).room.shell).toBeNull();

    await addModel('bmodel-girl', 'Reader', 'girl-v1', { x: 0.45, y: 0.3, z: 1.6 });
    await addModel('bmodel-study', 'Study', 'study-v1', { x: 4, y: 3, z: 2.6 });
    world.rows.get('world-1').concepts[3].blenderModelId = 'bmodel-girl';
    world.rows.get('world-1').concepts[0].blenderModelId = 'bmodel-study';
    const added = await request(app).post(`${BASE}/scene/models`).send({});
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.findings).toEqual([]);
    let data = await worldJson();
    expect(data.room).toMatchObject({ widthM: 4, depthM: 3, shell: 'study' });
    expect(data.placements.find((p) => p.slug === 'study')).toEqual({ slug: 'study', position: [0, 0, 0], rotationDeg: 0 });

    world.rows.get('world-1').concepts.splice(0, 1);
    const removed = await request(app).post(`${BASE}/scene/models`).send({});
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    data = await worldJson();
    expect(data.room.shell).toBeNull();
    expect(data.placements.map((p) => p.slug)).not.toContain('study');
    expect(removed.body.findings).toEqual([]);
  });

  it('surfaces a republished model and re-copies it on request, and reports layout problems', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    await writeFile(world.models['bmodel-desk'].glb, 'desk-v2');
    let scene = (await request(app).get(`${BASE}/scene`)).body;
    expect(scene.assets.find((a) => a.slug === 'writing-desk').updateAvailable).toBe(true);
    scene = (await request(app).post(`${BASE}/scene/models/writing-desk/update`).send({})).body;
    expect(scene.assets.find((a) => a.slug === 'writing-desk').updateAvailable).toBe(false);
    expect(await readFile(join(world.root, 'film-1', 'src', 'models', 'writing-desk.glb'), 'utf8')).toBe('desk-v2');

    const data = await worldJson();
    data.placements[1].position = data.placements[0].position;
    await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify(data));
    scene = (await request(app).get(`${BASE}/scene`)).body;
    expect(scene.findings.map((f) => f.code)).toEqual(['OVERLAP']);

    await writeFile(join(world.root, 'film-1', 'src', 'world.json'), '{ not json');
    expect((await request(app).get(`${BASE}/scene`)).body).toMatchObject({ dataValid: false });
    expect((await request(app).post(`${BASE}/scene/models`).send({})).body.code).toBe('WORLD_SCENE_DATA_INVALID');
  });

  it('rolls the film back when the scene cannot be made, and refuses a body on scene actions', async () => {
    world.models['bmodel-desk'].glb = join(world.root, 'missing.glb');
    const res = await request(app).post(`${BASE}/scene`).send({});
    expect(res.status).toBe(409);
    expect(world.deletedFilms).toEqual(['film-1']);
    expect(project().scene).toBeUndefined();
    expect((await request(app).post(`${BASE}/scene`).send({ force: true })).status).toBe(400);
  });
});

/**
 * The World Builder scene (#25621) through the real router, scene service,
 * film workspace, starter and film-model copies, in a temporary workspace.
 * Doubled: the World Project row store, the film project record, catalog reads
 * and the Blender model library.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const world = vi.hoisted(() => ({ rows: new Map(), items: {}, media: {}, models: {}, root: null, films: [], deletedFilms: [], prompt: null, renders: 0, jobs: {}, blenderReady: true, holdRead: null, held: false, onRender: null, keepTime: null }));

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
      deleteModel: async (id) => { world.rows.set(id, { ...world.rows.get(id), deleted: true }); return { ok: true }; },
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
    return { kind: 'code-animation', id, workspaceDir: join(world.root, id), workspaceLabel: `films/${id}`,
      readRecord: async () => ({}), song: async () => null, timeline: async () => world.films.find((f) => f.id === id).timeline ?? {} };
  }),
  requireFilmProject: vi.fn(async (id) => ({ id, film: { timeline: world.films.find((f) => f.id === id).timeline, audio: world.films.find((f) => f.id === id).audio } })),
  patchFilmProject: vi.fn(async (id, patch) => {
    const record = world.films.find((f) => f.id === id);
    if (patch.timeline && record.audio?.filename) throw Object.assign(new Error('Remove the soundtrack before changing the timeline; audio sets its length'), { status: 409 });
    Object.assign(record, patch);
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
  readBuildReport: vi.fn(async (id) => ({
    describe: { sizeMeters: world.models[id].declared },
    checks: { motion: world.models[id].actions ? { actions: world.models[id].actions.map((a) => ({ id: a, error: null })) } : null },
  })),
  // `pictures` holds the review files a model has, by name; most models here were never pictured.
  resolveBlenderModelReviewFile: vi.fn(async (id, _buildId, name) => {
    const absolute = world.models[id].pictures?.[name];
    if (!absolute) throw Object.assign(new Error('That review file is not on this machine'), { status: 404 });
    return { absolute };
  }),
  readActionSheet: vi.fn(async (id) => {
    const absolute = world.models[id].pictures?.['sheet-actions.jpg'];
    return absolute ? { absolute, actions: world.models[id].actions } : null;
  }),
}));

// The active provider can do none of the jobs, so every scene run here finds the API by itself.
vi.mock('../../services/provider/providers.js', () => {
  const providers = [
    { id: 'tui', name: 'Claude Code TUI', type: 'tui', command: 'claude', enabled: true, defaultModel: 'example-model' },
    { id: 'off', name: 'Off', type: 'api', enabled: false },
    { id: 'api', name: 'Example API', type: 'api', enabled: true, defaultModel: 'example-vision' },
  ];
  return {
    getAllProviders: vi.fn(async () => ({ activeProvider: 'tui', providers })),
    getProviderById: vi.fn(async (id) => providers.find((provider) => provider.id === id) ?? null),
  };
});
vi.mock('../../services/provider/providerStatus.js', () => ({ getProviderStatus: () => ({ available: true }) }));
vi.mock('../../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../../services/promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn(async (args) => world.prompt(args)), resolveEffectiveModel: (provider, model) => model || provider.defaultModel || null,
}));
vi.mock('../../lib/pathSafety.js', async (original) => ({ ...await original(), resolveImageInputPath: (key) => (key ? `/example/images/${key}` : null) }));
vi.mock('../../services/film/driver.js', async (original) => ({
  ...await original(),
  requireBlenderFilmTool: vi.fn(async () => {
    if (world.blenderReady) return { binary: 'blender' };
    const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
    throw new Refusal('Blender needs Trusted local mode.', { status: 409, code: 'CODE_ANIMATION_BLENDER_NOT_READY' });
  }),
}));
// The scene film's sync and renders: each job is done at once unless `jobs` says otherwise, and a still render leaves one still per shot.
const SCENE_SHOTS = [{ id: 's010', label: 'Wide', start: 0, end: 3600 }, { id: 's020', label: 'Plan', start: 3600, end: 3601 }, { id: 's030', label: 'Hero', start: 3601, end: 3602 }];
vi.mock('../../services/film/sync.js', async (original) => ({ ...await original(), startBlenderSync: vi.fn(async () => ({ job: { id: 'sync-job' } })) }));
vi.mock('../../services/film/jobs.js', async (original) => ({
  ...await original(), blenderJobEntry: vi.fn((_owner, id) => ({ job: { id, kind: 'render', status: world.jobs[id] ?? 'done' } })),
}));
vi.mock('../../services/codeAnimation/filmCut.js', () => ({ startFilmCut: vi.fn(async () => ({ job: { id: 'cut-job' } })) }));
vi.mock('../../services/film/manifest.js', async (original) => ({ ...await original(), readBlenderManifest: vi.fn(async () => ({ fps: 24, shots: SCENE_SHOTS })) }));
vi.mock('../../services/film/queue.js', async (original) => ({
  ...await original(),
  cancelBlenderJob: vi.fn(),
  enqueueBlenderLooks: vi.fn(async (_owner, { looks, dir }) => {
    const [{ default: sharp }, { blenderLookFiles }, { mkdir }] = await Promise.all([
      import('sharp'), import('../../services/film/looks.js'), import('node:fs/promises'),
    ]);
    const files = blenderLookFiles(looks, dir, 24);
    for (const file of files.flat()) {
      await mkdir(dirname(file), { recursive: true });
      await sharp({ create: { width: 32, height: 18, channels: 3, background: '#996633' } }).png().toFile(file);
    }
    return { job: { id: 'looks' }, files };
  }),
  enqueueBlenderRenders: vi.fn(async (owner, { times = null } = {}) => {
    const { mkdir } = await import('node:fs/promises');
    world.renders += 1;
    await world.onRender?.(owner);
    // Stills at asked-for times, as real images (the Animator tiles them): all in the first shot here.
    if (times) {
      const [{ default: sharp }, { blenderStillName }] = await Promise.all([import('sharp'), import('../../services/film/renderJob.js')]);
      const dir = join(owner.workspaceDir, 'renders', SCENE_SHOTS[0].id, 'stills');
      await mkdir(dir, { recursive: true });
      // `keepTime` drops moments, as when a still fails to render.
      const files = [...new Set(times.filter((t) => !world.keepTime || world.keepTime(t)).map((t) => blenderStillName(Math.round(t * 24), 24)))];
      for (const file of files) await sharp({ create: { width: 32, height: 18, channels: 3, background: '#336699' } }).png().toFile(join(dir, file));
      await writeFile(join(dir, 'stills.json'), JSON.stringify(files.map((file) => ({ file }))));
      return { jobs: [{ id: `still-${world.renders}` }] };
    }
    const { blenderShotHash, hashBlenderSources } = await import('../../services/film/hashing.js');
    const { files } = await hashBlenderSources(owner);
    for (const shot of SCENE_SHOTS) {
      const dir = join(owner.workspaceDir, 'renders', shot.id, 'stills');
      await mkdir(dir, { recursive: true });
      const file = `t00000000${world.renders}.png`;
      await writeFile(join(dir, file), 'png');
      await writeFile(join(dir, 'stills.json'), JSON.stringify([{ file, srcHash: blenderShotHash(shot, files) }]));
    }
    return { jobs: [{ id: `still-${world.renders}` }] };
  }),
}));

// A read of a scene file can be held, to stop a run while its layout waits to be saved.
vi.mock('../../services/film/sources.js', async (original) => {
  const real = await original();
  return {
    ...real,
    readBlenderFile: vi.fn(async (...args) => {
      if (world.holdRead) { world.held = true; await world.holdRead; }
      return real.readBlenderFile(...args);
    }),
  };
});

const { default: routes } = await import('./projects.js');
const { __testing: orchestratorState } = await import('../../services/worldBuilder/orchestrator.js');
const { getWorldScene, saveWorldBeats, showModelInScene } = await import('../../services/worldBuilder/sceneAssembly.js');
const { codeAnimationEvents } = await import('../../services/codeAnimation/events.js');
const { startFilmCut } = await import('../../services/codeAnimation/filmCut.js');
const { createBlenderJob, updateBlenderJob } = await import('../../services/film/jobs.js');
const { cancelBlenderJob, enqueueBlenderRenders } = await import('../../services/film/queue.js');
const { startBlenderSync } = await import('../../services/film/sync.js');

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
  world.renders = 0;
  world.jobs = {};
  world.prompt = null;
  world.blenderReady = true;
  world.holdRead = null;
  world.held = false;
  world.onRender = null;
  world.keepTime = null;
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

// The first run loads its whole module graph, and an animate run tiles real images: seconds on a cold or busy machine.
// The bound only ends a wait that never comes true.
const until = (check) => vi.waitFor(check, { timeout: 20_000, interval: 10 });
const runsSettled = () => until(() => expect(orchestratorState.controllers.size).toBe(0));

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

  it('makes the scene again once its film was deleted', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    world.films = [];
    expect((await request(app).get(`${BASE}/scene`)).body.code).toBe('WORLD_SCENE_FILM_MISSING');
    world.films = [{ id: 'another-film' }];
    const again = await request(app).post(`${BASE}/scene`).send({});
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.scene).toMatchObject({ filmId: 'film-2' });
    expect((await request(app).get(`${BASE}/scene`)).body).toMatchObject({ filmId: 'film-2', dataValid: true, assets: [{ slug: 'writing-desk' }, { slug: 'desk-lamp' }] });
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
    // An unpublished model does not take its concept out of the world.
    world.models[world.rows.get('world-1').concepts[1].blenderModelId].publishedBuildId = null;
    const inWorld = async () => Object.fromEntries((await request(app).get(`${BASE}/scene`)).body.assets.map((a) => [a.slug, a.inWorld]));
    expect(await inWorld()).toEqual({ 'writing-desk': true, 'desk-lamp': true });
    world.rows.get('world-1').concepts.splice(2, 1);
    expect(await inWorld()).toEqual({ 'writing-desk': true, 'desk-lamp': false });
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

  it('keeps one asset per concept after its catalog item is merged into another, in the scene or outside it', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const before = await worldJson();
    // The desk is merged into an item no world holds, and the lamp into the desk's new item.
    world.items['oak-desk'] = { ...world.items.desk, id: 'oak-desk', name: 'Oak desk' };
    world.items.desk = world.items['oak-desk'];
    world.items.lamp = world.items['oak-desk'];
    const res = await request(app).post(`${BASE}/scene/models`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.findings.map((f) => f.code)).not.toContain('PLACED_TWICE');
    let data = await worldJson();
    expect(data.assets.map((a) => [a.slug, a.catalogId])).toEqual([['writing-desk', 'desk'], ['desk-lamp', 'lamp']]);
    expect(data.placements).toEqual(before.placements);

    // Update still relinks each asset to its own concept's model.
    await writeFile(world.models['bmodel-lamp'].glb, 'lamp-v2');
    const updated = await request(app).post(`${BASE}/scene/models/desk-lamp/update`).send({});
    expect(updated.body.assets.map((a) => [a.slug, a.updateAvailable])).toEqual([['writing-desk', false], ['desk-lamp', false]]);
    expect(await readFile(join(world.root, 'film-1', 'src', 'models', 'desk-lamp.glb'), 'utf8')).toBe('lamp-v2');
    data = await worldJson();
    expect(data.assets.map((a) => a.slug)).toEqual(['writing-desk', 'desk-lamp']);
  });

  it('gives the room the size of an environment that joins the world after the scene is made, and keeps an edited size afterwards', async () => {
    const env = world.rows.get('world-1').concepts.shift();
    await request(app).post(`${BASE}/scene`).send({});
    const made = (await worldJson()).room;
    expect(made).toMatchObject({ widthM: 6, depthM: 5, heightM: 2.8, shell: null });

    await addModel('bmodel-study', 'Study', 'study-v1', { x: 9, y: 9, z: 9 });
    world.rows.get('world-1').concepts.push({ ...env, blenderModelId: 'bmodel-study' });
    await request(app).post(`${BASE}/scene/models`).send({});
    expect((await worldJson()).room).toEqual({ ...made, widthM: 4, depthM: 3, heightM: 2.6, shell: 'study' });

    // Edited by hand, then another model added and the environment's own model updated: the room stays as edited.
    const edited = await worldJson();
    edited.room.widthM = 4.5;
    await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify(edited));
    await addModel('bmodel-girl', 'Reader', 'girl-v1');
    world.rows.get('world-1').concepts.find((c) => c.catalogId === 'girl').blenderModelId = 'bmodel-girl';
    await request(app).post(`${BASE}/scene/models`).send({});
    await writeFile(world.models['bmodel-study'].glb, 'study-v2');
    await request(app).post(`${BASE}/scene/models/study/update`).send({});
    expect((await worldJson()).room).toEqual(edited.room);

    // The environment leaves the world: plain walls again, at the size the room has.
    world.rows.get('world-1').concepts = world.rows.get('world-1').concepts.filter((c) => c.catalogId !== 'study');
    await request(app).post(`${BASE}/scene/models`).send({});
    expect((await worldJson()).room).toEqual({ ...edited.room, shell: null });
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

  it('keeps an item that left the world, with its place and the room shell, when another item\'s model is published or used', async () => {
    await addModel('bmodel-study', 'Study', 'study-v1', { x: 4, y: 3, z: 2.6 });
    world.rows.get('world-1').concepts[0].blenderModelId = 'bmodel-study';
    await request(app).post(`${BASE}/scene`).send({});
    expect((await worldJson()).room.shell).toBe('study');
    const before = await worldJson();
    world.rows.get('world-1').concepts = world.rows.get('world-1').concepts.filter((c) => c.catalogId !== 'study' && c.catalogId !== 'lamp');

    await writeFile(world.models['bmodel-desk'].glb, 'desk-v2');
    await showModelInScene('world-1', 'desk', 'bmodel-desk');
    let data = await worldJson();
    expect(data.assets.map((a) => a.slug).sort()).toEqual(['desk-lamp', 'study', 'writing-desk']);
    expect(data.room).toEqual(before.room);
    expect(data.placements.find((p) => p.slug === 'desk-lamp')).toEqual(before.placements.find((p) => p.slug === 'desk-lamp'));
    expect(data.placements.find((p) => p.slug === 'study')).toEqual(before.placements.find((p) => p.slug === 'study'));
    expect(await readFile(join(world.root, 'film-1', 'src', 'models', 'writing-desk.glb'), 'utf8')).toBe('desk-v2');

    // Use the new model on the desk, still in the world, keeps the lamp and the study too.
    await request(app).post(`${BASE}/scene/models/writing-desk/update`).send({});
    data = await worldJson();
    expect(data.assets.map((a) => a.slug).sort()).toEqual(['desk-lamp', 'study', 'writing-desk']);
    expect(data.room.shell).toBe('study');

    // The lamp left the world and has a newer model: it is offered no update, and neither the button's route nor showing the model touches it.
    await writeFile(world.models['bmodel-lamp'].glb, 'lamp-v2');
    const scene = (await request(app).get(`${BASE}/scene`)).body;
    expect(scene.assets.find((a) => a.slug === 'desk-lamp')).toMatchObject({ inWorld: false, updateAvailable: false });
    await showModelInScene('world-1', 'lamp', 'bmodel-lamp');
    const refused = await request(app).post(`${BASE}/scene/models/desk-lamp/update`).send({});
    expect(refused).toMatchObject({ status: 409, body: { code: 'WORLD_SCENE_ITEM_REMOVED' } });
    expect(await readFile(join(world.root, 'film-1', 'src', 'models', 'desk-lamp.glb'), 'utf8')).toBe('lamp-v1');
    expect(await worldJson()).toEqual(data);

    // Update the scene is the one action that takes out what left the world.
    await request(app).post(`${BASE}/scene/models`).send({});
    expect((await worldJson()).assets.map((a) => a.slug)).toEqual(['writing-desk']);
  });

  it('shows a model as soon as a run has published it, also one the item does not name yet, and leaves an item outside the scene out', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    await writeFile(world.models['bmodel-desk'].glb, 'desk-v2');
    world.models['bmodel-desk'].actions = ['open'];
    await showModelInScene('world-1', 'desk', 'bmodel-desk');
    await addModel('bmodel-own-lamp', 'Desk lamp', 'lamp-v2', { x: 0.2, y: 0.2, z: 0.6 });
    await showModelInScene('world-1', 'lamp', 'bmodel-own-lamp');
    const { assets } = await worldJson();
    expect(assets.map((a) => [a.slug, a.actions, a.sizeMeters.z])).toEqual([['writing-desk', ['open'], 0.75], ['desk-lamp', undefined, 0.6]]);
    const copies = join(world.root, 'film-1', 'src', 'models');
    expect(await readFile(join(copies, 'writing-desk.glb'), 'utf8')).toBe('desk-v2');
    expect(await readFile(join(copies, 'desk-lamp.glb'), 'utf8')).toBe('lamp-v2');

    await addModel('bmodel-girl', 'Reader', 'girl-v1');
    await showModelInScene('world-1', 'girl', 'bmodel-girl');
    expect((await worldJson()).assets).toEqual(assets);
    // In the world with a finished model, she still joins only when the person adds her.
    world.rows.get('world-1').concepts.push(concept('girl', 'character', 'bmodel-girl'));
    const slugs = async () => (await worldJson()).assets.map((a) => a.slug);
    await showModelInScene('world-1', 'desk', 'bmodel-desk');
    expect(await slugs()).toEqual(['writing-desk', 'desk-lamp']);
    await request(app).post(`${BASE}/scene/models/desk-lamp/update`).send({});
    expect(await slugs()).toEqual(['writing-desk', 'desk-lamp']);
    await request(app).post(`${BASE}/scene/models`).send({});
    expect(await slugs()).toEqual(['writing-desk', 'desk-lamp', 'reader']);
  });

  it('rolls the film back when the scene cannot be made, and refuses a body on scene actions', async () => {
    world.models['bmodel-desk'].glb = join(world.root, 'missing.glb');
    const res = await request(app).post(`${BASE}/scene`).send({});
    expect(res.status).toBe(409);
    expect(world.deletedFilms).toEqual(['film-1']);
    expect(project().scene).toBeUndefined();
    expect((await request(app).post(`${BASE}/scene`).send({ force: true })).status).toBe(400);
  });

  it('assembles the scene: retries a layout that fails the checks, renders the saved one for the reviewer and lays it out again on major findings', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const api = { providerId: 'api', model: null, effort: null };
    world.rows.get('world-1').roles = { assembler: api, reviewer: api };
    const desk = (position, rotationDeg = 0) => ({ slug: 'writing-desk', position, rotationDeg });
    const lamp = { slug: 'desk-lamp', position: [-1, 1.1, 0.75], rotationDeg: 0 };
    const anchors = [{ id: 'desk_chair', label: 'Desk chair', position: [-1, 0.5, 0], facingDeg: 180, slug: 'writing-desk' }];
    const door = { wall: 'left', kind: 'door', offsetM: 0, widthM: 0.9, heightM: 2.1, sillM: 0 };
    const fallen = { ...lamp, position: [1, 1.1, 0.75], tip: { toward: 'left', deg: 90 } };
    const answers = [
      { text: JSON.stringify({ placements: [desk([-1, 1, 0]), { ...lamp, position: [-1, 1, 0] }], anchors, notes: 'Desk by the back wall.' }) },
      { text: JSON.stringify({ placements: [desk([-1, 1, 0]), lamp], anchors, camera: { fovDeg: 45 }, notes: 'Lamp on the desk.' }) },
      { text: JSON.stringify({ verdict: 'needs-work', findings: [{ severity: 'major', target: 'writing-desk', summary: 'The desk faces the wall.', suggestedFix: 'Turn it to face the room.' }] }) },
      { text: JSON.stringify({ placements: [{ ...desk([1, 1, 0], 0), tip: null }, fallen], anchors: [{ ...anchors[0], position: [1, 0.5, 0] }], openings: [door], ceiling: true }) },
      { text: JSON.stringify({ verdict: 'pass', findings: [] }) },
    ];
    const prompts = [];
    world.prompt = async (args) => { prompts.push(args); return answers.shift(); };

    const asked = { kind: 'assemble', brief: 'The desk stands at the back.' };
    const preview = await request(app).post(`${BASE}/runs/compose`).send(asked);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.images.map((image) => image.label)).toEqual(['environment front view']);
    const res = await request(app).post(`${BASE}/runs`).send(asked);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await runsSettled();

    const run = world.rows.get('world-1').runs.at(-1);
    expect(run, JSON.stringify(run)).toMatchObject({ kind: 'assemble', status: 'complete', target: null, verdict: 'pass', brief: asked.brief });
    expect(run.prompt).toBe(preview.body.prompt);
    // The person's words reach both, and a layout that was saved once is kept but for what they or a finding change.
    for (const i of [0, 1, 2, 3, 4]) expect(prompts[i].prompt).toContain(asked.brief);
    expect(prompts.map((p) => p.prompt.includes('Keep what neither the brief nor a finding asks to change.'))).toEqual([false, false, false, true, false]);
    expect(run.attempts.map((a) => [a.round, a.attempt, a.saved])).toEqual([[0, 1, false], [0, 2, true], [1, 1, true]]);
    expect(run.attempts[0].findings.map((f) => f.code)).toEqual(['OVERLAP']);
    expect(run.reviews.map((r) => r.verdict)).toEqual(['needs-work', 'pass']);
    // The retry names the failed check; the next round carries the reviewer's finding and the saved layout.
    expect(prompts[1].prompt).toMatch(/failed these checks[\s\S]*pass through each other|failed these checks[\s\S]*overlap/i);
    expect(prompts[3].prompt).toContain('The desk faces the wall.');
    expect(prompts[3].prompt).toMatch(/writing-desk: .* at \[-1, 1, 0\]/);
    // The reviewer sees the environment's view, then the scene from three sides; so does the Assembler when its layout comes back.
    for (const { screenshots } of [prompts[2], prompts[3]]) {
      expect(screenshots[0]).toBe('/example/images/study-front.png');
      expect(screenshots.slice(1).map((path) => path.split(sep).slice(-3))).toEqual(['wide', 'plan', 'hero'].map((view) => [view, 'stills', 't000000000.png']));
    }
    expect(prompts[3].prompt).toContain('Image 2: your last layout, Wide render');
    const data = await worldJson();
    // The lamp lies on the desk, and what stands upright says nothing about it.
    expect(data.placements).toEqual([desk([1, 1, 0], 0), fallen]);
    expect(prompts[4].prompt).toMatch(/desk-lamp: .* at \[1, 1\.1, 0\.75\] turned 0, tipped 90 toward its left/);
    expect(data.anchors.map((a) => a.position)).toEqual([[1, 0.5, 0]]);
    expect(data.room.fovDeg).toBe(45);
    // The plain room's shell: asked for from the first prompt, and the door and ceiling the last layout gave.
    expect(prompts[0].prompt).toContain('you also build its shell');
    expect(prompts[3].prompt).toContain('No doors or windows yet.');
    expect(data.room).toMatchObject({ openings: [door], ceiling: true });
    expect(orchestratorState.sceneRuns.size).toBe(0);
    // The Scene tab shows the newest still of each shot.
    expect((await request(app).get(`${BASE}/scene`)).body.renders)
      .toEqual(SCENE_SHOTS.map((shot) => ({ shotId: shot.id, label: shot.label, path: `${shot.id}/stills/t000000002.png`, stale: false })));
  });

  describe('moving things by hand (#28677)', () => {
    const read = async () => (await request(app).get(`${BASE}/scene`)).body;
    const put = (placements, revision) => request(app).put(`${BASE}/scene/placements`).send({ placements, ...(revision ? { revision } : {}) });
    const save = async (data) => writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify(data));
    const moved = (place, by) => ({ ...place, position: place.position.map((n, i) => Number((n + by[i]).toFixed(3))) });
    const targets = (findings) => findings.map((f) => `${f.code}:${f.target}`);

    beforeEach(async () => { await request(app).post(`${BASE}/scene`).send({}); });

    it('moves one model and the spot that belongs to it, starts no run, and refuses a save made on an older scene', async () => {
      const made = await worldJson();
      const [desk, lamp] = made.placements;
      const [x, y] = desk.position;
      const door = { id: 'door', label: 'Door', position: [1.5, -1, 0], facingDeg: 0, slug: null };
      const chair = { id: 'desk_chair', label: 'Desk chair', position: [x, y - 0.6, 0], facingDeg: 180, slug: 'writing-desk' };
      await save({ ...made, anchors: [door, chair] });
      const before = await worldJson();
      const { revision } = await read();

      const saved = await put([moved(desk, [0.3, 0, 0]), lamp], revision);
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body).toMatchObject({ saved: true, findings: [], scene: { findings: [] } });
      expect(await worldJson()).toEqual({
        ...before, placements: [{ ...moved(desk, [0.3, 0, 0]), byHand: true }, lamp], anchors: [door, moved(chair, [0.3, 0, 0])],
      });
      expect(project().runs).toEqual([]);

      const stale = await put([desk, lamp], revision);
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('WORLD_SCENE_CHANGED');
      expect((await worldJson()).placements[0].byHand).toBe(true);
      // Whoever uses the desk still stands in front of it once it is turned.
      await put([{ ...moved(desk, [0.3, 0, 0]), rotationDeg: 90 }, lamp]);
      expect((await worldJson()).anchors).toEqual([door, { ...chair, position: [Number((x + 0.9).toFixed(3)), y, 0], facingDeg: 270 }]);
    });

    it('saves what a person chose with what is wrong about it, and refuses only what no film can be made from', async () => {
      const [desk, lamp] = (await worldJson()).placements;
      const inTheDesk = { ...lamp, position: [desk.position[0], desk.position[1], 0] };
      const floating = { ...desk, position: [5, 0, 1] };
      const bad = await put([desk, inTheDesk]);
      expect(bad.body).toMatchObject({ saved: true, findings: [{ code: 'OVERLAP', target: 'writing-desk+desk-lamp' }] });
      expect(bad.body.scene.findings).toEqual(bad.body.findings);
      expect(targets((await put([floating, lamp])).body.findings)).toEqual(['OUT_OF_ROOM:writing-desk', 'FLOATING:writing-desk']);

      const before = await worldJson();
      for (const [placements, code] of [[[desk, lamp, { ...lamp, slug: 'ghost' }], 'UNKNOWN_ASSET'], [[desk, lamp, lamp], 'PLACED_TWICE']]) {
        const refused = await put(placements);
        expect(refused.status).toBe(200);
        expect(refused.body, code).toMatchObject({ saved: false, findings: expect.arrayContaining([expect.objectContaining({ code })]) });
      }
      expect((await put([{ slug: 'writing-desk', position: [0, 0] }])).status).toBe(400);
      expect((await request(app).put(`${BASE}/scene/placements`).send({ revision: 'any' })).status).toBe(400);

      // The room's own model is the room.
      const shelled = { ...before, room: { ...before.room, shell: 'writing-desk' }, placements: [{ ...desk, position: [0, 0, 0] }, lamp] };
      await save(shelled);
      expect((await put([{ ...desk, position: [0.3, 0, 0] }, lamp])).body).toMatchObject({ saved: false, findings: expect.arrayContaining([expect.objectContaining({ code: 'SHELL_MOVED' })]) });
      expect((await put([lamp])).body.saved).toBe(false);
      expect(await worldJson()).toEqual(shelled);
    });

    it('keeps out what a person took out of the scene when new models come in', async () => {
      const [desk] = (await worldJson()).placements;
      const out = (await put([desk])).body;
      expect(out).toMatchObject({ saved: true, findings: [{ code: 'NOT_PLACED', target: 'desk-lamp' }] });
      expect(out.scene.assets.find((a) => a.slug === 'desk-lamp').placement).toBeNull();
      await addModel('bmodel-girl', 'Reader', 'girl-v1', { x: 0.45, y: 0.3, z: 1.6 });
      project().concepts[3].blenderModelId = 'bmodel-girl';
      await request(app).post(`${BASE}/scene/models`).send({});
      expect((await worldJson()).placements.map((p) => p.slug)).toEqual(['writing-desk', 'reader']);
    });

    it('puts back what was taken out where it stood last, and its own spot goes along', async () => {
      const made = await worldJson();
      const [desk, lamp] = made.placements;
      const chair = moved({ id: 'desk_chair', label: 'Desk chair', position: desk.position, facingDeg: 180, slug: 'writing-desk' }, [0, -0.6, 0]);
      await save({ ...made, anchors: [chair] });
      await put([lamp]);
      // It is remembered through another change of the scene.
      await request(app).post(`${BASE}/scene/models`).send({});
      const { assets } = await read();
      expect(assets.map((a) => [a.slug, a.placement?.position ?? null, a.lastPlacement?.position ?? null]))
        .toEqual([['writing-desk', null, desk.position], ['desk-lamp', lamp.position, null]]);

      await put([moved(desk, [1, 0, 0]), lamp]);
      expect((await worldJson()).anchors).toEqual([moved(chair, [1, 0, 0])]);
      await put([desk, lamp]);
      expect((await worldJson()).anchors).toEqual([chair]);
      expect((await worldJson()).takenOut).toBeUndefined();
    });

    describe('and arranging the scene again', () => {
      const api = { providerId: 'api', model: null, effort: null };
      const pass = { verdict: 'pass', findings: [] };
      let prompts;
      // Runs the Assembler with these answers → the run, and every place afterwards.
      const arrange = async (body, ...answers) => {
        prompts = [];
        world.prompt = async ({ prompt }) => { prompts.push(prompt); return { text: JSON.stringify(answers.shift()) }; };
        await request(app).post(`${BASE}/runs`).send({ kind: 'assemble', ...body });
        await runsSettled();
        const run = project().runs.at(-1);
        expect(run, JSON.stringify(run)).toMatchObject({ status: 'complete', verdict: 'pass' });
        return { run, places: Object.fromEntries((await worldJson()).placements.map((p) => [p.slug, p])) };
      };
      beforeEach(() => { project().roles = { assembler: api, reviewer: api }; });

      it('leaves it as the person left it, unless their brief asks to change it', async () => {
        const [desk, lamp] = (await worldJson()).placements;
        // Through the wall: theirs to choose, and no reason to send the Assembler's answer back.
        const mine = { ...desk, position: [1.904, 0, 0], byHand: true };
        await put([mine, lamp]);
        const theirs = { slug: 'writing-desk', position: [-1, 0, 0], rotationDeg: 0 };
        const far = { slug: 'desk-lamp', position: [-1.5, -1, 0], rotationDeg: 0 };
        const answer = { placements: [theirs, far], anchors: [], moved: ['writing-desk'] };

        // With no brief nobody asked for it, whatever the answer says.
        expect((await arrange({}, answer, pass)).places).toEqual({ 'writing-desk': mine, 'desk-lamp': far });
        expect(prompts[0]).toContain('By hand, the person placed writing-desk. That stays exactly so');
        expect(prompts[0]).not.toContain('"moved"');
        expect(prompts[1]).toContain('That is their choice, so it is no finding.');
        // The answer may repeat its place as the prompt gave it, to the centimeter.
        const repeated = { placements: [{ ...theirs, position: [1.9, 0, 0] }, lamp], anchors: [] };
        expect((await arrange({ brief: 'The lamp stands by the door.' }, repeated, pass)).places).toEqual({ 'writing-desk': mine, 'desk-lamp': lamp });
        expect(prompts[0]).toContain('"moved":["…"]');
        // What their words put there is theirs too.
        expect((await arrange({ brief: 'The desk stands on the left.' }, answer, pass)).places).toEqual({ 'writing-desk': { ...theirs, byHand: true }, 'desk-lamp': far });
      });

      it('takes along what the person stood on something the brief moves, and says so when the answer does not name it', async () => {
        const [desk, lamp] = (await worldJson()).placements;
        await put([desk, { ...lamp, position: [desk.position[0], desk.position[1], 0.75] }]);
        const right = [{ slug: 'writing-desk', position: [1, 1, 0], rotationDeg: 0 }, { slug: 'desk-lamp', position: [1, 1, 0.75], rotationDeg: 0 }];
        const { run, places } = await arrange({ brief: 'Put the desk on the right.' },
          { placements: right, anchors: [] }, { placements: right, anchors: [], moved: ['desk-lamp'] }, pass);
        expect(prompts[0]).toContain('what stands on something goes with it');
        expect(run.attempts.map((a) => a.saved)).toEqual([false, true]);
        expect(run.attempts[0].findings).toContainEqual(expect.objectContaining({ code: 'PLACED_BY_HAND', target: 'desk-lamp' }));
        expect(prompts[1]).toContain('The answer moves Desk lamp, which the person placed by hand, without naming it in "moved".');
        // One rule for what is theirs: no finding overrules it, and none asks for it.
        expect(prompts[1]).not.toMatch(/finding says otherwise|fix every one:/);
        expect(places).toEqual({ 'writing-desk': right[0], 'desk-lamp': { ...right[1], byHand: true } });
      });

      it('clears what runs into something placed by hand by moving the other thing', async () => {
        const [desk, lamp] = (await worldJson()).placements;
        const mine = { ...lamp, position: [desk.position[0], desk.position[1], 0], byHand: true };
        expect(targets((await put([desk, mine])).body.findings)).toEqual(['OVERLAP:writing-desk+desk-lamp']);
        const clear = { ...desk, position: [1, -1, 0] };
        const { run, places } = await arrange({}, { placements: [desk], anchors: [] }, { placements: [clear], anchors: [] }, pass);
        expect(run.attempts.map((a) => [a.saved, a.findings.map((f) => f.code)])).toEqual([[false, ['OVERLAP']], [true, []]]);
        expect(places).toEqual({ 'writing-desk': clear, 'desk-lamp': mine });

        // Both placed by hand, it is the person's choice.
        const both = [{ ...clear, position: [-1, 0, 0] }, { ...mine, position: [-1, 0, 0] }];
        await put(both);
        expect((await arrange({}, { placements: [], anchors: [] }, pass)).run.attempts.map((a) => a.saved)).toEqual([true]);
      });
    });
  });

  it('is outdoors once the Assembler or the person says so, and then no walls hold the scene in', async () => {
    await addModel('bmodel-study', 'Study', 'study-v1');
    project().concepts[0].blenderModelId = 'bmodel-study';
    await request(app).post(`${BASE}/scene`).send({});
    const api = { providerId: 'api', model: null, effort: null };
    project().roles = { assembler: api, reviewer: api, director: api };
    const directing = async () => (await request(app).post(`${BASE}/runs/compose`).send({ kind: 'direct', brief: 'Start with the whole bay.' })).body.prompt;
    // The lamp stands well past the place's own edge.
    const placements = [
      { slug: 'study', position: [0, 0, 0], rotationDeg: 0 }, { slug: 'writing-desk', position: [0, 0, 0], rotationDeg: 0 }, { slug: 'desk-lamp', position: [30, 5, 0], rotationDeg: 0 },
    ];
    const answers = [{ placements, anchors: [], outdoors: true }, { verdict: 'pass', findings: [] }];
    const prompts = [];
    world.prompt = async ({ prompt }) => { prompts.push(prompt); return { text: JSON.stringify(answers.shift()) }; };
    await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
    await runsSettled();
    expect(project().runs.at(-1)).toMatchObject({ status: 'complete', attempts: [{ saved: true, findings: [] }] });
    expect(prompts[0]).toContain('First decide whether the scene is outdoors');
    expect(prompts[1]).toContain('under an open sky');
    let scene = (await request(app).get(`${BASE}/scene`)).body;
    expect(scene.room).toMatchObject({ outdoors: true, shell: 'study' });
    expect(scene.renders.map((still) => still.stale)).toEqual([false, false, false]);
    // The film declares an option the stills were not rendered with: nothing else changed, and they are out of date as on its own page.
    const { readBlenderManifest } = await import('../../services/film/manifest.js');
    vi.mocked(readBlenderManifest).mockResolvedValueOnce({ fps: 24, shots: SCENE_SHOTS, options: [{ key: 'hats', type: 'boolean', label: 'Hats', default: true }] });
    expect((await request(app).get(`${BASE}/scene`)).body.renders.map((still) => still.stale)).toEqual([true, true, true]);
    // Decided, so the next arrangement is told rather than asked.
    const { prompt } = (await request(app).post(`${BASE}/runs/compose`).send({ kind: 'assemble' })).body;
    expect(prompt).toContain('under an open sky');
    expect(prompt).not.toContain('First decide');
    // Out there the whole place is a shot of its own.
    expect(await directing()).toContain('establishing shows the whole place from afar');

    // The person turns it back into a room: the lamp is outside its walls now, and the pictures show the scene as it was.
    scene = (await request(app).patch(`${BASE}/scene/room`).send({ outdoors: false })).body;
    expect(scene.room.outdoors).toBe(false);
    expect(await directing()).toContain('hero frame the whole room');
    expect(scene.findings.map((f) => `${f.code}:${f.target}`)).toEqual(['OUT_OF_ROOM:desk-lamp']);
    expect(scene.renders.map((still) => still.stale)).toEqual([true, true, true]);
    expect((await request(app).patch(`${BASE}/scene/room`).send({ widthM: 9 })).status).toBe(400);

    // Another environment is another place: nobody has said yet whether it is outdoors.
    project().concepts = project().concepts.filter((c) => c.catalogId !== 'study');
    await request(app).post(`${BASE}/scene/models`).send({});
    world.items.beach = { id: 'beach', name: 'Beach', type: 'place', payload: {} };
    await addModel('bmodel-beach', 'Beach', 'beach-v1', { x: 40, y: 30, z: 5 });
    project().concepts.push(concept('beach', 'place', 'bmodel-beach'));
    await request(app).post(`${BASE}/scene/models`).send({});
    const { room } = await worldJson();
    expect(room).toMatchObject({ shell: 'beach', widthM: 40 });
    expect(room).not.toHaveProperty('outdoors');
  });

  it('gives the Assembler a map of a place outdoors, and a picture of each model that has no drawing', async () => {
    const { default: sharp } = await import('sharp');
    const pictured = async (id, name, side) => {
      const path = join(world.root, `${id}-${name}`);
      await sharp({ create: { width: side, height: side, channels: 3, background: '#e0c080' } }).png().toFile(path);
      (world.models[id].pictures ||= {})[name] = path;
    };
    world.items.study = { id: 'study', name: 'Beach', type: 'place', payload: {} };
    world.media.lamp = [{ mediaKey: 'lamp-front.png', kind: 'reference', library: { view: { slot: 'front' } } }];
    await addModel('bmodel-beach', 'Beach', 'beach-v1', { x: 40, y: 30, z: 5 });
    project().concepts[0].blenderModelId = 'bmodel-beach';
    await pictured('bmodel-beach', 'top-textured.png', 100);
    const about = join(world.root, 'review.json');
    await writeFile(about, JSON.stringify({ imageSize: 100, sizeMeters: { x: 40, y: 30, z: 5 }, views: [{ id: 'top', orthoScale: 50 }] }));
    world.models['bmodel-beach'].pictures['review.json'] = about;
    await pictured('bmodel-desk', 'front-textured.png', 8);
    await request(app).post(`${BASE}/scene`).send({});
    const api = { providerId: 'api', model: null, effort: null };
    project().roles = { assembler: api, reviewer: api };
    const asked = async () => {
      const res = await request(app).post(`${BASE}/runs/compose`).send({ kind: 'assemble' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    const rest = ['environment front view', 'writing-desk, its model from the front', 'desk-lamp front view'];
    const { images, prompt } = await asked();
    expect(images.map((image) => image.label)).toEqual([rest[0], 'map of the place from above: X to the right, Y up, a line every 5 m', ...rest.slice(1)]);
    expect(prompt).toContain('take every position from it');
    // The picture shows 50 m; the map holds the 40 by 30 m of the place, and white around it for the numbers.
    const { width, height } = await sharp(join(world.root, 'map.png')).metadata();
    expect((width - 76) / (height - 76)).toBeCloseTo(40 / 30, 2);

    // Seen from above, a room is its ceiling.
    await request(app).patch(`${BASE}/scene/room`).send({ outdoors: false });
    const room = await asked();
    expect(room.images.map((image) => image.label)).toEqual(rest);
    expect(room.prompt).not.toContain('off the map');
  });

  it('refuses to assemble a world with no scene, and keeps the saved layout when every attempt fails', async () => {
    const api = { providerId: 'api', model: null, effort: null };
    world.rows.get('world-1').roles = { assembler: api, reviewer: api };
    const refused = await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WORLD_SCENE_MISSING');

    await request(app).post(`${BASE}/scene`).send({});
    world.blenderReady = false;
    const notReady = await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
    expect(notReady.status).toBe(409);
    expect(notReady.body.code).toBe('CODE_ANIMATION_BLENDER_NOT_READY');
    expect(orchestratorState.sceneRuns.size).toBe(0);
    world.blenderReady = true;
    const before = await worldJson();
    world.prompt = async () => ({ text: JSON.stringify({ placements: [{ slug: 'writing-desk', position: [0, 0, -1], rotationDeg: 0 }], anchors: [] }) });
    await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
    await runsSettled();
    const run = world.rows.get('world-1').runs.at(-1);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/Every try failed the checks/);
    expect(run.attempts).toHaveLength(3);
    expect(await worldJson()).toEqual(before);
    expect(world.renders).toBe(0);
  });

  describe('its film', () => {
    beforeEach(() => request(app).post(`${BASE}/scene`).send({}));
    const start = (input) => request(app).post(`${BASE}/runs`).send({ kind: 'film', ...input });
    /** A film run whose two shots are still rendering. */
    const rendering = async () => {
      world.jobs = { a: 'running', b: 'running' };
      enqueueBlenderRenders.mockResolvedValueOnce({ jobs: [{ id: 'a' }, { id: 'b' }], skipped: [] });
      expect((await start()).status).toBe(200);
      await until(() => expect(codeAnimationEvents.listenerCount('film')).toBe(2));
    };
    const end = (id, status, error) => codeAnimationEvents.emit('film', { projectId: 'film-1', kind: 'job', job: { id, kind: 'render', status, error } });

    it('is a preview of its shots, or their final renders joined into the video to keep, without any AI', async () => {
      for (const [input, quality] of [[{}, 'preview'], [{ final: true }, 'final']]) {
        vi.clearAllMocks();
        const res = await start(input);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.runs.at(-1)).toMatchObject({ kind: 'film', status: 'running', agent: null, ...input });
        await runsSettled();
        expect(project().runs.at(-1)).toMatchObject({ status: 'complete', error: null });
        expect(startBlenderSync).toHaveBeenCalledOnce();
        expect(enqueueBlenderRenders.mock.calls.map(([owner, options]) => [owner.id, options])).toEqual([['film-1', { quality }]]);
        expect(startFilmCut.mock.calls.map(([owner, options]) => [owner.id, options])).toEqual(input.final ? [['film-1', { quality: 'final' }]] : []);
      }
      expect((await request(app).post(`${BASE}/runs/compose`).send({ kind: 'film' })).status).toBe(400);
    });

    it('waits for every shot before it names the one that failed, and stops them all on Stop', async () => {
      await rendering();
      expect((await start()).body.code).toBe('WORLD_ASSEMBLE_RUNNING');
      end('a', 'error', 'Blender ran out of memory.');
      await new Promise(setImmediate);
      expect(project().runs.at(-1).status).toBe('running');
      end('b', 'done');
      await runsSettled();
      expect(project().runs.at(-1)).toMatchObject({ status: 'failed', error: 'Blender ran out of memory.' });

      await rendering();
      await request(app).post(`${BASE}/runs/${project().runs.at(-1).id}/cancel`).send({});
      await runsSettled();
      expect(project().runs.at(-1)).toMatchObject({ status: 'canceled', error: null });
      expect(cancelBlenderJob.mock.calls.map(([, id]) => id)).toEqual(['a', 'b']);
    });

    it('holds work on the scene back while the film renders from its own page', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      project().roles = { assembler: api, reviewer: api };
      world.prompt = vi.fn();
      const job = createBlenderJob({ kind: 'code-animation', id: 'film-1', emit() {} }, { kind: 'render', shotId: 's010', quality: 'preview' });
      for (const kind of ['assemble', 'film']) expect((await start({ kind })).body, kind).toMatchObject({ code: 'WORLD_SCENE_RENDERING' });
      expect(world.prompt).not.toHaveBeenCalled();
      updateBlenderJob(job, { status: 'done' });
      expect((await start()).status).toBe(200);
      await runsSettled();
    });
  });

  describe('while the scene changes under an assembly', () => {
    const api = { providerId: 'api', model: null, effort: null };
    const layout = (anchors = []) => ({ text: JSON.stringify({
      placements: [{ slug: 'writing-desk', position: [-1, 1, 0], rotationDeg: 0 }, { slug: 'desk-lamp', position: [-1, 1.1, 0.75], rotationDeg: 0 }], anchors,
    }) });
    const userSpot = { id: 'user_spot', label: 'Set by hand', position: [1, -1, 0], facingDeg: 0, slug: null };
    const editByHand = async () => {
      const data = await worldJson();
      data.anchors = [userSpot];
      await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify(data));
    };
    beforeEach(async () => {
      await request(app).post(`${BASE}/scene`).send({});
      world.rows.get('world-1').roles = { assembler: api, reviewer: api };
    });

    it.each(['Stop lands', 'the world is deleted'])('writes nothing and renders nothing when %s while the layout waits to be saved', async (how) => {
      const before = await worldJson();
      let release;
      world.prompt = async () => {
        world.holdRead = new Promise((resolve) => { release = resolve; });
        return layout();
      };
      await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
      await until(() => expect(world.held).toBe(true));
      const runId = world.rows.get('world-1').runs.at(-1).id;
      const stop = how === 'Stop lands' ? request(app).post(`${BASE}/runs/${runId}/cancel`).send({}) : request(app).delete(BASE);
      expect((await stop).status).toBe(200);
      expect(orchestratorState.controllers.get(runId).signal.aborted).toBe(true);
      world.holdRead = null;
      release();
      await runsSettled();
      if (how === 'Stop lands') expect(world.rows.get('world-1').runs.at(-1)).toMatchObject({ status: 'canceled' });
      expect(await worldJson()).toEqual(before);
      expect(world.renders).toBe(0);
      expect(orchestratorState.sceneRuns.size).toBe(0);
    });

    it('asks again from the edited scene instead of overwriting an edit made while the agent worked', async () => {
      const prompts = [];
      const answers = [
        async () => { await editByHand(); return layout(); },
        async () => layout([userSpot]),
        async () => ({ text: JSON.stringify({ verdict: 'pass', findings: [] }) }),
      ];
      world.prompt = async (args) => { prompts.push(args.prompt); return answers.shift()(); };
      await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
      await runsSettled();
      const run = world.rows.get('world-1').runs.at(-1);
      expect(run, JSON.stringify(run)).toMatchObject({ status: 'complete', verdict: 'pass' });
      expect(run.attempts.map((a) => [a.attempt, a.saved, a.changed])).toEqual([[1, false, true], [2, true, false]]);
      expect(prompts[0]).toContain('No anchors yet.');
      expect(prompts[1]).toContain('- user_spot: Set by hand, at [1, -1, 0], facing 0');
      expect((await worldJson()).anchors).toEqual([userSpot]);
    });

    it('stops rather than record a review of renders whose layout changed while they were made', async () => {
      const answers = [async () => layout(), async () => ({ text: JSON.stringify({ verdict: 'pass', findings: [] }) })];
      world.prompt = async () => answers.shift()();
      world.onRender = editByHand;
      await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
      await runsSettled();
      const run = world.rows.get('world-1').runs.at(-1);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/changed while its pictures were made/);
      expect(run.reviews).toBeUndefined();
      // The reviewer was never asked, and the hand edit stands.
      expect(answers).toHaveLength(1);
      expect((await worldJson()).anchors).toEqual([userSpot]);
    });
  });

  it('brings a starter copy an earlier PortOS shipped up to date, and refuses to assemble over an edited one until the person refreshes it', async () => {
    const OLD = join(import.meta.dirname, '../../services/worldBuilder/fixtures/world-starter-1/');
    const STARTER = join(import.meta.dirname, '../../services/film/py/world/');
    const FILES = ['film.py', 'kit/layout.py', 'kit/stage.py'];
    const src = join(world.root, 'film-1', 'src');
    await request(app).post(`${BASE}/scene`).send({});
    for (const file of FILES) await writeFile(join(src, file), await readFile(join(OLD, `${file}.txt`), 'utf8'));
    expect((await request(app).get(`${BASE}/scene`)).body.starter).toEqual({ edited: [] });

    // An earlier starter with one file customized stays exactly as it is: the files call into each other.
    const oldStage = `${await readFile(join(OLD, 'kit/stage.py.txt'), 'utf8')}\n# my older tweak\n`;
    await writeFile(join(src, 'kit', 'stage.py'), oldStage);
    expect((await request(app).post(`${BASE}/scene/models`).send({})).body.starter).toEqual({ edited: ['kit/stage.py'] });
    for (const file of ['film.py', 'kit/layout.py']) expect(await readFile(join(src, file), 'utf8'), file).toBe(await readFile(join(OLD, `${file}.txt`), 'utf8'));
    expect(await readFile(join(src, 'kit', 'stage.py'), 'utf8')).toBe(oldStage);
    await writeFile(join(src, 'kit', 'stage.py'), await readFile(join(OLD, 'kit/stage.py.txt'), 'utf8'));

    expect((await request(app).post(`${BASE}/scene/models`).send({})).status).toBe(200);
    for (const file of FILES) expect(await readFile(join(src, file), 'utf8'), file).toBe(await readFile(join(STARTER, file), 'utf8'));

    // Someone's own edit is never replaced on its own: the scene reports it and assembling waits for a refresh.
    const mine = `${await readFile(join(src, 'kit', 'stage.py'), 'utf8')}\n# my lighting tweak\n`;
    await writeFile(join(src, 'kit', 'stage.py'), mine);
    expect((await request(app).post(`${BASE}/scene/models`).send({})).body.starter).toEqual({ edited: ['kit/stage.py'] });
    expect(await readFile(join(src, 'kit', 'stage.py'), 'utf8')).toBe(mine);
    const api = { providerId: 'api', model: null, effort: null };
    world.rows.get('world-1').roles = { assembler: api, reviewer: api };
    world.prompt = vi.fn();
    const refused = await request(app).post(`${BASE}/runs`).send({ kind: 'assemble' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WORLD_SCENE_STARTER_EDITED');
    expect(world.prompt).not.toHaveBeenCalled();
    expect(orchestratorState.sceneRuns.size).toBe(0);
    // The film shows the scene with that edit in it.
    expect((await request(app).post(`${BASE}/runs`).send({ kind: 'film' })).status).toBe(200);
    await runsSettled();

    const refreshed = await request(app).post(`${BASE}/scene/starter`).send({});
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.starter).toEqual({ edited: [] });
    expect(await readFile(join(src, 'kit', 'stage.py'), 'utf8')).toBe(await readFile(join(STARTER, 'kit/stage.py'), 'utf8'));
  });

  it('saves how the scene is shot and lit without touching its layout, onto the world.json the person read', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const before = await worldJson();
    const read = (await request(app).get(`${BASE}/scene`)).body;
    expect(read).toMatchObject({ direction: null, revision: expect.any(String) });
    const direction = {
      lighting: { preset: 'dusk', rim: 2, practicals: [{ slug: 'desk-lamp', watts: 60 }] },
      shots: [{ id: 'open', label: 'Opening', start: 0, framing: 'wide' }, { id: 'lamp', label: 'The lamp', start: 3, framing: 'medium', subject: 'desk-lamp', move: 'push_in' }],
    };

    const refused = await request(app).put(`${BASE}/scene/direction`).send({ direction: { shots: [{ ...direction.shots[1], subject: 'ghost' }] }, revision: read.revision });
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ saved: false, findings: [expect.objectContaining({ code: 'DIRECTION_SHOT_ORDER' }), expect.objectContaining({ code: 'DIRECTION_UNKNOWN_ASSET' })] });
    expect((await worldJson()).direction).toBeUndefined();
    expect((await request(app).put(`${BASE}/scene/direction`).send({ direction: { lighting: { preset: 'disco' } } })).status).toBe(400);

    const saved = await request(app).put(`${BASE}/scene/direction`).send({ direction, revision: read.revision });
    expect(saved.body).toMatchObject({ saved: true, findings: [], scene: { direction } });
    expect(await worldJson()).toEqual({ ...before, direction });
    // An edit made on an older read is refused rather than replace the newer one.
    const stale = await request(app).put(`${BASE}/scene/direction`).send({ direction: null, revision: read.revision });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('WORLD_SCENE_CHANGED');
    // Null clears it: the scene's own shots and lights come back.
    expect((await request(app).put(`${BASE}/scene/direction`).send({ direction: null, revision: saved.body.scene.revision })).body.saved).toBe(true);
    expect(await worldJson()).toEqual(before);
    // A layout that moves the directed subject away is caught by the layout checks too.
    await request(app).put(`${BASE}/scene/direction`).send({ direction });
    const data = await worldJson();
    await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify({ ...data, placements: data.placements.filter((p) => p.slug !== 'desk-lamp') }));
    expect((await request(app).get(`${BASE}/scene`)).body.findings.map((f) => f.code)).toContain('DIRECTION_UNKNOWN_ASSET');
  });

  it('makes the film longer to show a late shot, and refuses one past the end of a soundtrack', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const shots = [0, 3, 6, 8, 10].map((start, i) => ({ id: `shot-${i + 1}`, label: `Shot ${i + 1}`, start, framing: 'wide' }));
    const put = (direction) => request(app).put(`${BASE}/scene/direction`).send({ direction });

    // Shots that fit leave the length as it is.
    expect((await put({ shots: shots.slice(0, 3) })).body).toMatchObject({ saved: true, scene: { durationSec: 9, soundtrack: false } });
    const saved = (await put({ shots })).body;
    expect(saved).toMatchObject({ saved: true, scene: { durationSec: 12 } });
    expect(saved.scene.shots).toHaveLength(5);
    // Fewer shots never make it shorter.
    expect((await put({ shots: shots.slice(0, 2) })).body.scene.durationSec).toBe(12);

    world.films[0].timeline = { durationSec: 9, fps: 24 };
    world.films[0].audio = { filename: 'example.wav', source: 'track' };
    const before = await worldJson();
    expect((await put({ shots })).body).toMatchObject({ saved: false,
      findings: [{ code: 'DIRECTION_PAST_SOUNDTRACK', message: 'Shot 5 starts at 10 s, after the soundtrack ends (9 s).' }] });
    expect(await worldJson()).toEqual(before);
    // A shot that starts before the soundtrack ends is shown, so it is saved.
    expect((await put({ shots: shots.slice(0, 4) })).body).toMatchObject({ saved: true, scene: { durationSec: 9, soundtrack: true } });
  });

  it('relinks an asset whose item now uses another model only on Update, and keeps two items on one model apart', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const sidecar = async (slug) => JSON.parse(await readFile(join(world.root, 'film-1', 'src', 'models', `${slug}.json`), 'utf8'));
    const before = await worldJson();
    const lampSlug = before.assets.find((a) => a.catalogId === 'lamp').slug;
    const deskSlug = before.assets.find((a) => a.catalogId === 'desk').slug;

    // The lamp's item now uses another published model (chosen in the picker): the scene says so and waits.
    await addModel('bmodel-brass', 'Brass lamp', 'brass-v1', { x: 0.3, y: 0.3, z: 0.6 });
    world.rows.get('world-1').concepts.find((c) => c.catalogId === 'lamp').blenderModelId = 'bmodel-brass';
    await request(app).post(`${BASE}/scene/models`).send({});
    expect((await sidecar(lampSlug)).sourceId).toBe('bmodel-lamp');
    expect((await worldJson()).assets.find((a) => a.slug === lampSlug).sizeMeters).toEqual(before.assets.find((a) => a.slug === lampSlug).sizeMeters);
    expect((await request(app).get(`${BASE}/scene`)).body.assets.find((a) => a.slug === lampSlug).updateAvailable).toBe(true);

    // Update model copies the new model under the same slug, so its placement stays.
    const updated = await request(app).post(`${BASE}/scene/models/${lampSlug}/update`).send({});
    expect(updated.status).toBe(200);
    expect((await sidecar(lampSlug)).sourceId).toBe('bmodel-brass');
    expect(await readFile(join(world.root, 'film-1', 'src', 'models', `${lampSlug}.glb`), 'utf8')).toBe('brass-v1');
    const after = await worldJson();
    expect(after.assets.find((a) => a.slug === lampSlug)).toMatchObject({ catalogId: 'lamp', sizeMeters: { x: 0.3, y: 0.3, z: 0.6 } });
    expect(after.placements.find((p) => p.slug === lampSlug)).toEqual(before.placements.find((p) => p.slug === lampSlug));
    expect(updated.body.assets.find((a) => a.slug === lampSlug).updateAvailable).toBe(false);

    // The desk's item takes the same model: it keeps its own slug and copy, the lamp keeps its own.
    world.rows.get('world-1').concepts.find((c) => c.catalogId === 'desk').blenderModelId = 'bmodel-brass';
    await request(app).post(`${BASE}/scene/models/${deskSlug}/update`).send({});
    const both = await worldJson();
    expect(both.assets.map((a) => [a.catalogId, a.slug]).filter(([id]) => id !== 'study'))
      .toEqual(expect.arrayContaining([['desk', deskSlug], ['lamp', lampSlug]]));
    expect(new Set(both.placements.map((p) => p.slug)).size).toBe(both.placements.length);
    expect((await sidecar(deskSlug)).sourceId).toBe('bmodel-brass');
    expect((await sidecar(lampSlug)).sourceId).toBe('bmodel-brass');
  });

  it('exports the scene as an asset pack: world-manifest.json and the scene film\'s copy of each model', async () => {
    const { startLoopbackServer, closeLoopbackServer } = await import('../../lib/testHelper.js');
    const { withTemporaryStoredZip64 } = await import('../../lib/projectBundles/seekableStoredZip64.js');
    expect((await request(app).get(`${BASE}/scene/asset-pack`)).body.code).toBe('WORLD_SCENE_MISSING');
    await request(app).post(`${BASE}/scene`).send({});
    const direction = { lighting: { preset: 'dusk' } };
    await request(app).put(`${BASE}/scene/direction`).send({ direction });
    const server = await startLoopbackServer(app);
    const response = await fetch(`http://127.0.0.1:${server.address().port}${BASE}/scene/asset-pack`).finally(() => closeLoopbackServer(server));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="reading-room-asset-pack.zip"');
    const zip = join(world.root, 'pack.zip');
    await writeFile(zip, Buffer.from(await response.arrayBuffer()));
    const data = await worldJson();
    await withTemporaryStoredZip64(zip, async (pack) => {
      expect(pack.entries.map((entry) => entry.name)).toEqual(['world-manifest.json', ...data.assets.map((asset) => `models/${asset.slug}.glb`)]);
      const manifest = JSON.parse((await pack.readSmall('world-manifest.json', 1024 * 1024)).toString());
      expect(manifest).toMatchObject({
        format: 'portos.world-manifest', version: 1, name: 'Reading room', coordinates: { units: 'meters', up: '+z' },
        room: data.room, placements: data.placements, anchors: data.anchors, direction, beats: [],
      });
      // Each model is the copy the scene renders, byte for byte.
      for (const asset of manifest.assets) {
        const copy = await readFile(join(world.root, 'film-1', 'src', 'models', `${asset.slug}.glb`));
        expect(asset.file).toEqual({ name: `models/${asset.slug}.glb`, sha256: createHash('sha256').update(copy).digest('hex'), bytes: copy.length });
        expect(await readFile(await pack.extract(asset.file.name, asset.file.sha256))).toEqual(copy);
      }
      expect(manifest.assets.map((asset) => asset.slug)).toEqual(data.assets.map((asset) => asset.slug));
    });

    // A copy whose file is not the one its record names (replaced mid-update, world.json unchanged) is never packed.
    await writeFile(join(world.root, 'film-1', 'src', 'models', `${data.assets[0].slug}.glb`), 'swapped');
    const refused = await request(app).get(`${BASE}/scene/asset-pack`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WORLD_SCENE_CHANGED');
  });

  it('keeps a saved direction through Update from concepts and Update model', async () => {
    await request(app).post(`${BASE}/scene`).send({});
    const direction = { lighting: { preset: 'noir' }, shots: [{ id: 'open', label: 'Opening', start: 0, framing: 'wide', fovDeg: 40, move: 'static' }] };
    expect((await request(app).put(`${BASE}/scene/direction`).send({ direction })).body.saved).toBe(true);
    world.rows.get('world-1').concepts[3].blenderModelId = 'bmodel-girl';
    await addModel('bmodel-girl', 'Reader', 'girl-v1', { x: 0.45, y: 0.3, z: 1.6 });
    await request(app).post(`${BASE}/scene/models`).send({});
    expect((await worldJson()).direction).toEqual(direction);
    await writeFile(world.models['bmodel-lamp'].glb, 'lamp-v2');
    await request(app).post(`${BASE}/scene/models/desk-lamp/update`).send({});
    expect((await worldJson()).direction).toEqual(direction);
  });

  it('brings a starter an earlier PortOS shipped up to date before saving a direction it would ignore, and refuses over an edited one', async () => {
    const OLD = join(import.meta.dirname, '../../services/worldBuilder/fixtures/world-starter-2/');
    const STARTER = join(import.meta.dirname, '../../services/film/py/world/');
    const FILES = ['film.py', 'kit/layout.py', 'kit/stage.py'];
    const src = join(world.root, 'film-1', 'src');
    await request(app).post(`${BASE}/scene`).send({});
    // The starter as the PortOS before direction shipped it: it would render three shots and its first lights.
    for (const file of FILES) await writeFile(join(src, file), await readFile(join(OLD, `${file}.txt`), 'utf8'));
    const direction = { lighting: { preset: 'dusk' } };
    expect((await request(app).put(`${BASE}/scene/direction`).send({ direction })).body.saved).toBe(true);
    for (const file of FILES) expect(await readFile(join(src, file), 'utf8'), file).toBe(await readFile(join(STARTER, file), 'utf8'));

    const mine = `${await readFile(join(OLD, 'kit/layout.py.txt'), 'utf8')}\n# my camera tweak\n`;
    await writeFile(join(src, 'kit', 'layout.py'), mine);
    const refused = await request(app).put(`${BASE}/scene/direction`).send({ direction: { lighting: { preset: 'noir' } } });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WORLD_SCENE_STARTER_EDITED');
    expect(await readFile(join(src, 'kit', 'layout.py'), 'utf8')).toBe(mine);
    expect((await worldJson()).direction).toEqual(direction);
  });

  describe('beats (#25622)', () => {
    const anchors = [
      { id: 'desk_front', label: 'At the desk', position: [0, 0, 0], facingDeg: 0, slug: null },
      { id: 'door', label: 'Door', position: [-1.5, -1, 0], facingDeg: 0, slug: null },
    ];
    const beats = [
      { kind: 'walk_to', actor: 'reader', anchor: 'desk_front', start: 0 },
      { kind: 'pick_up', actor: 'reader', prop: 'desk-lamp', start: 2 },
      { kind: 'walk_to', actor: 'reader', anchor: 'door', start: 8, speedMps: 0.5 },
    ];

    beforeEach(async () => {
      await addModel('bmodel-girl', 'Reader', 'girl-v1', { x: 0.45, y: 0.3, z: 1.6 });
      world.models['bmodel-girl'].actions = ['walk', 'sit', 'reach', 'carry'];
      world.models['bmodel-lamp'].actions = ['open'];
      world.rows.get('world-1').concepts[3].blenderModelId = 'bmodel-girl';
      await request(app).post(`${BASE}/scene`).send({});
      const data = await worldJson();
      await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify({ ...data, anchors }));
    });

    it('saves beats that play, grows the timeline to hold them, and refuses ones that cannot play', async () => {
      const data = await worldJson();
      expect(data.assets.find((a) => a.slug === 'reader').actions).toEqual(['walk', 'sit', 'reach', 'carry']);
      expect(data.assets.find((a) => a.slug === 'writing-desk').actions).toBeUndefined();

      const refused = await saveWorldBeats('world-1', [{ kind: 'read', actor: 'reader', prop: 'desk-lamp', start: 0 }]);
      expect(refused).toMatchObject({ saved: false, findings: [expect.objectContaining({ code: 'BEAT_NOT_HOLDING' })] });
      expect((await worldJson()).beats).toBeUndefined();
      expect(await saveWorldBeats('world-1', [{ kind: 'dance', actor: 'reader', start: 0 }]))
        .toMatchObject({ saved: false, findings: [expect.objectContaining({ code: 'BEATS_INVALID', message: expect.stringContaining('Beat 1') })] });
      // Four openings in a fifth of a second: nobody would see one.
      expect(await saveWorldBeats('world-1', [{ kind: 'use', prop: 'desk-lamp', action: 'open', start: 0, seconds: 0.2, repeat: 4 }]))
        .toMatchObject({ saved: false, findings: [expect.objectContaining({ code: 'BEAT_TOO_FAST', message: expect.stringContaining('at least 0.6') })] });

      const saved = await saveWorldBeats('world-1', beats);
      expect(saved).toMatchObject({ saved: true, findings: [] });
      const end = 8 + Math.hypot(1.5, 1) / 0.5;
      expect(saved.end.toFixed(4)).toBe(end.toFixed(4));
      expect((await worldJson()).beats).toEqual(beats);
      expect(world.films[0].timeline).toEqual({ durationSec: Math.ceil(end + 1), fps: 24 });
      const scene = (await request(app).get(`${BASE}/scene`)).body;
      expect(scene.beats.map((b) => b.end.toFixed(4))).toEqual([Math.max(0.25, Math.hypot(...placed(data, 'reader')) / 1.2), 3.2, end].map((n) => n.toFixed(4)));
      expect((await getWorldScene('world-1')).beats).toHaveLength(3);

      // Shorter beats never shrink the timeline.
      await saveWorldBeats('world-1', beats.slice(0, 1));
      expect(world.films[0].timeline.durationSec).toBe(Math.ceil(end + 1));
    });

    it('saves the times and parts a person changed onto the scene they read, and clears what happens', async () => {
      await saveWorldBeats('world-1', beats);
      const before = await worldJson();
      const { revision } = (await request(app).get(`${BASE}/scene`)).body;
      const put = (body) => request(app).put(`${BASE}/scene/beats`).send(body);
      // The lamp is picked up while they still walk to it.
      const early = await put({ beats: beats.map((beat, i) => (i === 1 ? { ...beat, start: 0.2 } : beat)), revision });
      expect(early.status).toBe(200);
      expect(early.body).toMatchObject({ saved: false, findings: [{ code: 'BEAT_OVERLAP', target: 'beat 2' }], scene: { revision } });
      expect((await put({ beats: [{ kind: 'dance', actor: 'reader', start: 0 }], revision })).status).toBe(400);
      expect(await worldJson()).toEqual(before);

      const later = [beats[0], { ...beats[1], start: 4, seconds: 2 }];
      const saved = await put({ beats: later, revision });
      expect(saved.body).toMatchObject({ saved: true, findings: [], scene: { beats: [{ index: 0 }, { index: 1, start: 4, end: 6 }] } });
      expect(await worldJson()).toEqual({ ...before, beats: later });
      const stale = await put({ beats: [], revision });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('WORLD_SCENE_CHANGED');
      expect((await put({ beats: [], revision: saved.body.scene.revision })).body).toMatchObject({ saved: true, scene: { beats: [] } });
    });

    it('makes the film longer when a thing moved by hand makes somebody walk farther', async () => {
      const data = await worldJson();
      const src = join(world.root, 'film-1', 'src', 'world.json');
      await writeFile(src, JSON.stringify({ ...data, anchors: [...anchors, { id: 'lamp_side', label: 'By the lamp', position: [0, 0.8, 0], facingDeg: 180, slug: 'desk-lamp' }] }));
      await saveWorldBeats('world-1', [{ kind: 'walk_to', actor: 'reader', anchor: 'desk_front', start: 0 }, { kind: 'walk_to', actor: 'reader', anchor: 'lamp_side', start: 3, speedMps: 0.2 }]);
      const before = world.films[0].timeline.durationSec;
      const place = (slug, position) => data.placements.map((p) => (p.slug === slug ? { ...p, position } : p));
      const put = (placements) => request(app).put(`${BASE}/scene/placements`).send({ placements });
      expect((await put(place('desk-lamp', [1.8, -1.2, 0]))).body.saved).toBe(true);
      const { end } = (await request(app).get(`${BASE}/scene`)).body.beats[1];
      expect(end).toBeGreaterThan(before);
      expect(world.films[0].timeline.durationSec).toBe(Math.ceil(end + 1));
      // A shorter walk never makes it shorter.
      await put(data.placements);
      expect(world.films[0].timeline.durationSec).toBe(Math.ceil(end + 1));

      // A soundtrack fixes the length: the place is saved, and the scene says that the walk ends after it.
      Object.assign(world.films[0], { timeline: { durationSec: 9, fps: 24 }, audio: { filename: 'example.wav', source: 'track' } });
      const late = (await put(place('desk-lamp', [1.8, -1.2, 0]))).body;
      expect(late).toMatchObject({ saved: true, scene: { durationSec: 9 } });
      expect(late.findings).toContainEqual({ severity: 'warning', code: 'BEATS_PAST_SOUNDTRACK', target: 'beats',
        message: `The beats end at ${Number(end.toFixed(2))} s, after the scene's soundtrack ends (9 s).` });
      expect(late.scene.findings).toEqual(late.findings);
    });

    it('describes each copy as copied: a republished model waiting for Update keeps its old actions', async () => {
      const actionsOf = async (slug) => (await worldJson()).assets.find((a) => a.slug === slug).actions;
      expect(await actionsOf('desk-lamp')).toEqual(['open']);
      world.models['bmodel-girl'].actions = ['walk'];
      world.models['bmodel-lamp'].actions = ['open', 'tilt'];
      await writeFile(world.models['bmodel-girl'].glb, 'girl-v2');
      await writeFile(world.models['bmodel-lamp'].glb, 'lamp-v2');
      await request(app).post(`${BASE}/scene/models/desk-lamp/update`).send({});
      expect(await actionsOf('desk-lamp')).toEqual(['open', 'tilt']);
      expect(await actionsOf('reader')).toEqual(['walk', 'sit', 'reach', 'carry']);
      await request(app).post(`${BASE}/scene/models`).send({});
      expect(await actionsOf('reader')).toEqual(['walk', 'sit', 'reach', 'carry']);
      await request(app).post(`${BASE}/scene/models/reader/update`).send({});
      expect(await actionsOf('reader')).toEqual(['walk']);
    });

    it('asks no AI to animate a scene where nothing can move', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const data = await worldJson();
      await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify({ ...data, assets: data.assets.map(({ actions: _actions, ...asset }) => asset) }));
      for (const path of ['runs/compose', 'runs']) {
        const res = await request(app).post(`${BASE}/${path}`).send({ kind: 'animate', brief: 'She walks to the desk.' });
        expect([res.status, res.body.code], path).toEqual([409, 'WORLD_SCENE_NOTHING_MOVES']);
      }
      expect(world.rows.get('world-1').runs).toEqual([]);
    });

    it('shows the Animator what its cast can do, unless the model learned more after the scene took it', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const girl = world.models['bmodel-girl'];
      girl.pictures = { 'sheet-actions.jpg': '/example/girl.jpg' };
      const compose = async () => (await request(app).post(`${BASE}/runs/compose`).send({ kind: 'animate', brief: 'She sits down.' })).body;
      const { images, prompt } = await compose();
      expect(images.map((image) => image.label)).toEqual([expect.stringMatching(/^reader in motion, one row for each action, from the top: walk, sit, reach, carry\./)]);
      expect(prompt).toContain('Choose the actions by what you see there.');
      expect(prompt).not.toContain('off the map');
      girl.actions = [...girl.actions, 'wave'];
      const later = await compose();
      expect(later.images).toEqual([]);
      expect(later.prompt).not.toMatch(/wave|what you see there/);
    });

    it('animates from a brief: retries beats that fail the checks, reviews a close look at each saved one and redoes them on major findings', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const fixed = [...beats.slice(0, 2), { kind: 'read', actor: 'reader', prop: 'desk-lamp', start: 4, action: 'open' }];
      const answers = [
        { text: JSON.stringify({ beats: [{ kind: 'read', actor: 'reader', prop: 'desk-lamp', start: 0 }], notes: 'Reads at once.' }) },
        { text: JSON.stringify({ beats, notes: 'Walks in, takes the lamp, leaves.' }) },
        { text: JSON.stringify({ verdict: 'needs-work', findings: [{ severity: 'major', target: 'beat 3', summary: 'She leaves before doing anything with it.', suggestedFix: 'Have her use it.' }] }) },
        { text: JSON.stringify({ beats: fixed }) },
        { text: JSON.stringify({ verdict: 'pass', findings: [] }) },
      ];
      const prompts = [];
      const sizes = [];
      world.prompt = async (args) => {
        prompts.push(args);
        for (const path of args.screenshots || []) sizes.push((await readFile(path)).length);
        return answers.shift();
      };
      const sheetsOf = ({ screenshots }) => screenshots.map((path) => path.split('/').at(-1));

      expect((await request(app).post(`${BASE}/runs/compose`).send({ kind: 'animate' })).status).toBe(400);
      const preview = await request(app).post(`${BASE}/runs/compose`).send({ kind: 'animate', brief: 'She comes in and reads by the lamp.' });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.images).toEqual([]);
      expect(preview.body.prompt).toContain('The brief: She comes in and reads by the lamp.');
      expect(preview.body.prompt).toMatch(/- reader \(character\): walk, sit, reach, carry/);
      expect(preview.body.prompt).toMatch(/- desk_front: At the desk, at \[0, 0, 0\]/);
      const res = await request(app).post(`${BASE}/runs`).send({ kind: 'animate', brief: 'She comes in and reads by the lamp.' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await runsSettled();

      const run = world.rows.get('world-1').runs.at(-1);
      expect(run, JSON.stringify(run)).toMatchObject({ kind: 'animate', status: 'complete', brief: 'She comes in and reads by the lamp.', verdict: 'pass' });
      expect(run.prompt).toBe(preview.body.prompt);
      expect(run.attempts.map((a) => [a.round, a.attempt, a.saved])).toEqual([[0, 1, false], [0, 2, true], [1, 1, true]]);
      expect(run.attempts[0].findings.map((f) => f.code)).toEqual(['BEAT_NOT_HOLDING']);
      expect(prompts[1].prompt).toMatch(/failed these checks[\s\S]*not holding/);
      expect(prompts[3].prompt).toContain('She leaves before doing anything with it.');
      expect(prompts[3].prompt).toContain('Beat 3 (8 to');
      // The reviewer sees the whole scene and then each beat from a camera of its own, two to an image.
      expect(sheetsOf(prompts[2])).toEqual(['action-1.png', 'action-2.png']);
      expect(prompts[2].prompt).toMatch(/Image 1: upper row: the whole scene, at 0, [\d.]+ and [\d.]+ s; lower row: beat 1 \(walk_to, 0 to [\d.]+ s\), reader from beside, at 0, /);
      expect(prompts[2].prompt).toContain('Image 2: upper row: beat 2 (pick_up, 2 to 3.2 s), all of reader, at 2, 2.6 and 3.15 s; lower row: beat 3');
      expect(prompts[2].prompt).not.toContain('Only beats');
      expect(sizes.every((size) => size > 0)).toBe(true);
      // Whoever writes the beats can see too, so it gets the same images with the findings, and none before there are any.
      expect(prompts.map((sent) => sheetsOf(sent).length)).toEqual([0, 0, 2, 2, 2]);
      expect(prompts[3].screenshots).toEqual(prompts[2].screenshots);
      expect(prompts[3].prompt).toContain('Image 2: your last beats, upper row: beat 2');
      // The sheets are scratch: gone once the run ends. The beats the reviewer passed stay.
      await expect(readFile(prompts[2].screenshots[0])).rejects.toThrow();
      expect((await worldJson()).beats).toEqual(fixed);
      expect(orchestratorState.sceneRuns.size).toBe(0);
    });

    it('asks again rather than overwrite beats edited while the animator worked', async () => {
      await saveWorldBeats('world-1', beats);
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const edited = [{ ...beats[0], speedMps: 0.6 }, ...beats.slice(1)];
      const later = [{ kind: 'use', prop: 'desk-lamp', action: 'open', start: 0 }];
      const answers = [
        async () => {
          // A person slows the first walk in the film's Files tab while the agent works on the old beats.
          const data = await worldJson();
          await writeFile(join(world.root, 'film-1', 'src', 'world.json'), JSON.stringify({ ...data, beats: edited }, null, 2));
          return { text: JSON.stringify({ beats: later, notes: 'From the old beats.' }) };
        },
        async () => ({ text: JSON.stringify({ beats: [...edited, { ...later[0], start: 30 }] }) }),
        async () => ({ text: JSON.stringify({ verdict: 'pass', findings: [] }) }),
      ];
      const prompts = [];
      world.prompt = async (args) => { prompts.push(args); return answers.shift()(); };
      await request(app).post(`${BASE}/runs`).send({ kind: 'animate', brief: 'Then the lamp opens.' });
      await runsSettled();

      const run = world.rows.get('world-1').runs.at(-1);
      expect(run, JSON.stringify(run)).toMatchObject({ status: 'complete', verdict: 'pass' });
      expect(run.attempts.map((a) => [a.saved, a.changed])).toEqual([[false, true], [true, false]]);
      // Asked again from the edited beats, which the saved answer kept.
      expect(prompts[1].prompt).toContain('"speedMps":0.6');
      expect((await worldJson()).beats).toEqual([...edited, { ...later[0], start: 30 }]);
    });

    it('works from words alone when its AI cannot see, and looks at nothing once there is no action left', async () => {
      const [blind, api] = ['example-text', null].map((model) => ({ providerId: 'api', model, effort: null }));
      world.rows.get('world-1').roles = { animator: blind, reviewer: api };
      const answers = [
        { beats: beats.slice(0, 1) }, { verdict: 'needs-work', findings: [{ severity: 'major', target: 'beat 1', summary: 'She should not be here.', suggestedFix: '' }] }, { beats: [] },
      ];
      const prompts = [];
      world.prompt = async (args) => { prompts.push(args); return { text: JSON.stringify(answers.shift()) }; };
      await request(app).post(`${BASE}/runs`).send({ kind: 'animate', brief: 'She walks in, or nobody does.' });
      await runsSettled();

      expect(prompts.map(({ screenshots }) => screenshots.length)).toEqual([0, 1, 0]);
      expect(prompts[2].prompt).toContain('She should not be here.');
      expect(prompts[2].prompt).not.toContain('attached images');
      expect(world.rows.get('world-1').runs.at(-1)).toMatchObject({ status: 'complete', verdict: 'needs-work' });
      expect((await worldJson()).beats).toEqual([]);
    });

    it('adds the places the action needs, moves only those, and drops the ones it no longer uses', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const spot = (id, x) => ({ id, label: `Spot ${id}`, position: [x, -1, 0], facingDeg: 0, slug: null });
      const goes = (...ids) => ids.map((anchor, i) => ({ kind: 'walk_to', actor: 'reader', anchor, start: i * 5 }));
      const review = (verdict) => ({ verdict, findings: verdict === 'pass' ? [] : [{ severity: 'major', target: 'beat 1', summary: 'Too near the wall.', suggestedFix: '' }] });
      const answers = [
        // One of the scene's own spots is not the Animator's to move, and a place has to be in the room.
        { beats: goes('door'), anchors: [spot('door', 1)] },
        { beats: goes('far'), anchors: [spot('far', 40)] },
        { beats: goes('window', 'corner'), anchors: [spot('window', 1.5), spot('corner', 1)] },
        review('needs-work'),
        { beats: goes('window'), anchors: [{ ...spot('window', 1.2), position: [1.2, -1] }] },
        { beats: goes('window', 'door'), anchors: [spot('window', 1.2)] },
        review('pass'),
      ];
      world.prompt = async () => ({ text: JSON.stringify(answers.shift()) });
      await request(app).post(`${BASE}/runs`).send({ kind: 'animate', brief: 'She looks out of the window, then leaves.' });
      await runsSettled();

      const run = world.rows.get('world-1').runs.at(-1);
      expect(run, JSON.stringify(run)).toMatchObject({ status: 'complete', verdict: 'pass' });
      expect(run.attempts.map((a) => [a.saved, a.findings.map((f) => f.code)])).toEqual([
        [false, ['ANCHOR_TWICE']], [false, ['ANCHOR_OUT_OF_ROOM']], [true, []], [false, ['ANCHORS_INVALID']], [true, []],
      ]);
      expect(run.attempts[3].findings[0].message).toMatch(/^Anchor 1 cannot be saved: position/);
      expect((await worldJson()).anchors).toEqual([...anchors, spot('window', 1.2)]);
    });

    it('reviews a long scene on beats spread from first to last, and records which it saw', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { animator: api, reviewer: api };
      const many = Array.from({ length: 34 }, (_, i) => ({ kind: 'use', prop: 'desk-lamp', action: 'open', start: i * 2, reverse: i % 2 === 1 }));
      const answers = [{ text: JSON.stringify({ beats: many }) }, { text: JSON.stringify({ verdict: 'pass', findings: [] }) }];
      const prompts = [];
      world.prompt = async (args) => { prompts.push(args); return answers.shift(); };
      await request(app).post(`${BASE}/runs`).send({ kind: 'animate', brief: 'The lamp opens and closes.' });
      await runsSettled();

      // With the whole scene that is 24 looks, two to an image.
      const shown = Array.from({ length: 23 }, (_, i) => 1 + i * 1.5).map(Math.round);
      expect(prompts[1].screenshots).toHaveLength(12);
      expect(prompts[1].prompt).toContain(`Only beats ${shown.join(', ')} of 34 are shown`);
      const run = world.rows.get('world-1').runs.at(-1);
      expect(run).toMatchObject({ status: 'complete', verdict: 'pass', coverage: { beatsShown: shown, beatCount: 34 } });
      expect(run.reviews[0]).toMatchObject({ beatsShown: shown, beatCount: 34 });
    });

    it('directs from an instruction: retries a direction that fails the checks, reviews a sheet per shot and redoes it on major findings', async () => {
      await saveWorldBeats('world-1', beats);
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { director: api, reviewer: api };
      const shots = [{ id: 'open', label: 'Opening', start: 0, framing: 'wide' }, { id: 'close', label: 'Her face', start: 3, framing: 'close_up', subject: 'reader', move: 'push_in' }];
      const first = { shots, lighting: { preset: 'dusk' } };
      const final = { shots, lighting: { preset: 'dusk', practicals: [{ slug: 'desk-lamp', watts: 80 }] } };
      const answers = [
        { text: JSON.stringify({ direction: { shots: [{ ...shots[1], start: 0, subject: 'ghost' }] }, notes: 'Close on someone.' }) },
        { text: JSON.stringify({ direction: first, notes: 'Dusk, then her face.' }) },
        { text: JSON.stringify({ verdict: 'needs-work', findings: [{ severity: 'major', target: 'shot 2', summary: 'Her face is too dark to read.', suggestedFix: 'Light the lamp.' }] }) },
        { text: JSON.stringify({ direction: final }) },
        { text: JSON.stringify({ verdict: 'pass', findings: [] }) },
      ];
      const prompts = [];
      world.prompt = async (args) => { prompts.push(args); return answers.shift(); };
      const instruction = 'Dusk light, and end on her face.';
      const preview = await request(app).post(`${BASE}/runs/compose`).send({ kind: 'direct', brief: instruction });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.prompt).toContain(`The instruction: ${instruction}`);
      expect(preview.body.prompt).toMatch(/timeline is \d+(\.\d+)? s long/);
      expect(preview.body.prompt).toContain('reader walk_to desk_front');
      // Nobody has directed it yet, so the Director reads the cut the film makes by itself, which the page lists too.
      const { shots: own } = (await request(app).get(`${BASE}/scene`)).body;
      expect(own.map((shot) => [shot.framing, shot.subject])).toEqual([['wide', null], ['full', 'reader'], ['dolly', 'reader']]);
      expect(preview.body.prompt).toContain(`${own[2].start} to ${own[2].end} s: dolly reader`);
      const res = await request(app).post(`${BASE}/runs`).send({ kind: 'direct', brief: instruction });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await runsSettled();

      const run = world.rows.get('world-1').runs.at(-1);
      expect(run, JSON.stringify(run)).toMatchObject({ kind: 'direct', status: 'complete', brief: instruction, verdict: 'pass', coverage: { shotsShown: [1, 2], shotCount: 2 } });
      expect(run.prompt).toBe(preview.body.prompt);
      expect(run.attempts.map((a) => [a.round, a.attempt, a.saved])).toEqual([[0, 1, false], [0, 2, true], [1, 1, true]]);
      expect(run.attempts[0].findings.map((f) => f.code)).toEqual(['DIRECTION_UNKNOWN_ASSET']);
      expect(prompts[3].prompt).toContain('Her face is too dark to read.');
      expect(prompts[2].screenshots.map((path) => path.split('/').at(-1))).toEqual(['shot-1.png', 'shot-2.png']);
      expect(prompts[2].prompt).toMatch(/Image 2: shot 2, Her face \(close_up, 3 to/);
      // The reviewer knows what happens when, and the Director sees its last shots with the findings.
      expect(prompts[2].prompt).toContain('reader pick_up desk-lamp');
      expect(prompts.map((sent) => sent.screenshots.length)).toEqual([0, 0, 2, 2, 2]);
      expect(prompts[3].prompt).toMatch(/contact sheets of your last direction[\s\S]*Image 2: shot 2/);
      const data = await worldJson();
      expect(data.direction).toEqual(final);
      // The beats and layout are as they were: direction never touches them.
      expect(data.beats).toEqual(beats);
      expect(orchestratorState.sceneRuns.size).toBe(0);
    });

    it('reads a moment from the shot that holds it now, not from an earlier still of a shot whose cut moved', async () => {
      const { sceneStillsAt } = await import('../../services/worldBuilder/sceneAssembly.js');
      const { readBlenderManifest } = await import('../../services/film/manifest.js');
      const { mkdir } = await import('node:fs/promises');
      const owner = { workspaceDir: join(world.root, 'film-1') };
      // 4.0 s was in "open" when it ran to 6 s; the cut now sits at 3 s and the new still is in "close".
      for (const shot of ['open', 'close']) {
        await mkdir(join(owner.workspaceDir, 'renders', shot, 'stills'), { recursive: true });
        await writeFile(join(owner.workspaceDir, 'renders', shot, 'stills', 'stills.json'), JSON.stringify([{ file: 't000004000.png' }]));
      }
      readBlenderManifest.mockResolvedValueOnce({ fps: 24, shots: [{ id: 'open', label: 'Opening', start: 0, end: 3 }, { id: 'close', label: 'Her face', start: 3, end: 6 }] });
      expect(await sceneStillsAt(owner, [4])).toEqual([expect.objectContaining({ time: 4, shotId: 'close', label: 'Her face' })]);
    });

    it('sends beats that run past the scene\'s soundtrack back, before anything is saved', async () => {
      world.films[0].timeline = { durationSec: 5, fps: 24 };
      world.films[0].audio = { filename: 'example.wav', source: 'track' };
      const past = await saveWorldBeats('world-1', beats);
      expect(past).toMatchObject({ saved: false, changed: false, findings: [expect.objectContaining({ severity: 'error', code: 'BEATS_PAST_SOUNDTRACK' })] });
      expect((await worldJson()).beats).toBeUndefined();
      expect(await saveWorldBeats('world-1', beats.slice(0, 1))).toMatchObject({ saved: true });
      expect(world.films[0].timeline.durationSec).toBe(5);
    });

    it('makes the film longer for a directed shot past its end, and reviews that shot', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { director: api, reviewer: api };
      const shots = [{ id: 'open', label: 'Opening', start: 0, framing: 'wide' }, { id: 'late', label: 'Late', start: 10, framing: 'wide' }];
      const answers = [{ text: JSON.stringify({ direction: { shots } }) }, { text: JSON.stringify({ verdict: 'pass', findings: [] }) }];
      world.prompt = async () => answers.shift();
      await request(app).post(`${BASE}/runs`).send({ kind: 'direct', brief: 'Open wide, then once more.' });
      await runsSettled();

      expect(world.rows.get('world-1').runs.at(-1)).toMatchObject({ status: 'complete', coverage: { shotsShown: [1, 2], shotCount: 2 } });
      expect(world.films[0].timeline.durationSec).toBe(12);
    });

    it('fails rather than review a contact sheet missing one of its moments', async () => {
      const api = { providerId: 'api', model: null, effort: null };
      world.rows.get('world-1').roles = { director: api, reviewer: api };
      // The second shot (2 s to 10 s) loses its middle still.
      world.films[0].timeline = { durationSec: 10, fps: 24 };
      world.keepTime = (t) => t !== 6;
      const shots = [{ id: 'open', label: 'Opening', start: 0, framing: 'wide' }, { id: 'all', label: 'All of her', start: 2, framing: 'full', subject: 'reader' }];
      const prompts = [];
      world.prompt = async (args) => { prompts.push(args); return { text: JSON.stringify({ direction: { shots } }) }; };
      await request(app).post(`${BASE}/runs`).send({ kind: 'direct', brief: 'Wide, then all of her.' });
      await runsSettled();

      const run = world.rows.get('world-1').runs.at(-1);
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/Shot 2's contact sheet is missing its middle \(6 s\)/);
      expect(prompts).toHaveLength(1);
    });

    it('takes in what a republished model can play, and keeps the beats when models are added', async () => {
      await saveWorldBeats('world-1', beats);
      world.models['bmodel-girl'].actions = ['walk'];
      await writeFile(world.models['bmodel-girl'].glb, 'girl-v2');
      const scene = (await request(app).post(`${BASE}/scene/models/reader/update`).send({})).body;
      expect((await worldJson()).assets.find((a) => a.slug === 'reader').actions).toEqual(['walk']);
      expect(scene.findings.map((f) => f.code)).toContain('BEAT_ACTION_MISSING');
      await request(app).post(`${BASE}/scene/models`).send({});
      expect((await worldJson()).beats).toEqual(beats);
    });
  });
});

const placed = (data, slug) => data.placements.find((p) => p.slug === slug).position.slice(0, 2);

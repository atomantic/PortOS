/**
 * Adding a library 3D model to a film (POST /blender/models, .../models/:slug/update)
 * through the shared film router over a temp workspace. The library services are
 * doubled; the copy, containment, naming and staleness code is real.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { buildProceduralHumanoidGlb } from '../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../lib/humanoidAvatars/glbContainer.js';
import { AVATAR_PRESETS } from '../lib/humanoidAvatars/humanoidAvatarSpec.js';

const writes = vi.hoisted(() => ({ beforeWrite: null }));
vi.mock('../lib/fileCore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    atomicWrite: async (...args) => {
      await writes.beforeWrite?.(args[0]);
      return actual.atomicWrite(...args);
    },
  };
});

const library = vi.hoisted(() => ({ glb: null, records: {}, sources: {}, catalog: [], avatars: [], modelRoot: null, dataRoot: null }));
vi.mock('../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get models() { return library.modelRoot; }, get data() { return library.dataRoot; } } };
});
vi.mock('../services/catalogDB/media.js', () => ({
  listCatalogModelAttachments: async ({ ingredientId, mediaKey } = {}) => library.catalog.filter(row =>
    !row.deleted && !row.retained && row.kind === 'model' && (!ingredientId || row.ingredientId === ingredientId) && (!mediaKey || row.mediaKey === mediaKey)),
}));
vi.mock('../services/humanoidAvatars/humanoidAvatarService.js', () => ({
  listHumanoidAvatars: async () => library.avatars,
  getHumanoidAvatar: async id => {
    const record = library.avatars.find(row => row.id === id);
    if (!record) throw new ServerError('Avatar not found', { status: 404 });
    return record;
  },
  getHumanoidAvatarGlbPath: async id => join(library.dataRoot, 'humanoid-avatars', id, 'avatar.glb'),
}));
vi.mock('../services/imageTo3d/db.js', () => ({ getModel: async (id) => library.records[id] ?? null }));
vi.mock('../services/imageTo3d/models.js', () => ({
  getModelAsset: async (id) => {
    if (library.records[id]?.status !== 'ready') throw new ServerError('This model has no generated mesh yet', { status: 409, code: 'MODEL_NOT_READY' });
    return { path: library.glb, filename: 'x.glb' };
  },
}));
vi.mock('../services/threejsModels/db.js', () => ({ getModel: async (id) => library.sources[id]?.record ?? null }));
vi.mock('../services/threejsModels/index.js', () => ({
  getModelSource: async (id) => ({ filename: 'x.js', source: library.sources[id].source }),
}));

const { createFilmRoutes } = await import('./filmRoutes.js');
const { hashBlenderSources, blenderImportHashes, blenderImportsChanged } = await import('../services/film/hashing.js');
const { copyBlenderFilm } = await import('../services/film/fork.js');
const { parseBlenderDriverLine } = await import('../services/film/protocol.js');

const dirs = [];
const makeOwner = () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'film-models-'));
  dirs.push(workspaceDir);
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  return { kind: 'test', id: 'film', workspaceDir, emit: vi.fn(), readRecord: async () => ({}) };
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let owner;
let app;
let resolveOwner;
const src = (...parts) => join(owner.workspaceDir, 'src', ...parts);
const post = (path, body) => request(app).post(`/film/x/blender${path}`).send(body);
const sha = (value) => createHash('sha256').update(value).digest('hex');

beforeEach(() => {
  writes.beforeWrite = null;
  owner = makeOwner();
  resolveOwner = async () => owner;
  app = express();
  app.use(express.json());
  app.use('/film', createFilmRoutes({ resolveOwner: (...args) => resolveOwner(...args), readState: async () => ({}) }));
  app.use(errorMiddleware);
  library.dataRoot = join(owner.workspaceDir, 'library');
  library.modelRoot = join(library.dataRoot, 'models');
  mkdirSync(library.modelRoot, { recursive: true });
  library.catalog = [];
  library.avatars = [];
  library.glb = join(owner.workspaceDir, 'library.glb');
  writeFileSync(library.glb, 'glb-v1');
  library.records = { a: { id: 'a', name: 'Robot Dog', status: 'ready', updatedAt: '2026-01-01T00:00:00.000Z' } };
  library.sources = { t: { record: { id: 't', name: 'Lamp', updatedAt: '2026-01-02T00:00:00.000Z' }, source: 'export const build = () => 1;\n' } };
});

describe('add a model', () => {
  it('copies the GLB with a sidecar naming its source and hash', async () => {
    const res = await post('/models', { kind: 'image-to-3d', id: 'a' });
    expect(res.status).toBe(201);
    expect(res.body.model).toMatchObject({ slug: 'robot-dog', kind: 'image-to-3d', sourceId: 'a', variant: 'mesh', sha256: sha('glb-v1'), bytes: 6 });
    expect(res.body.snippet).toContain('models.load(ctx, "robot-dog"');
    expect(readFileSync(src('models', 'robot-dog.glb'), 'utf8')).toBe('glb-v1');
    expect(JSON.parse(readFileSync(src('models', 'robot-dog.json'), 'utf8')).sourceId).toBe('a');
    expect(readdirSync(src('models')).filter((name) => name.startsWith('.'))).toEqual([]);
    expect(owner.emit).toHaveBeenCalled();
  });

  it('writes a Three.js model as its factory module', async () => {
    const res = await post('/models', { kind: 'threejs', id: 't' });
    expect(res.status).toBe(201);
    expect(readFileSync(src('models', 'lamp.js'), 'utf8')).toContain('export const build');
  });

  it('adding the same model twice gives a second slug, and an explicit taken slug is a 409 unless replacing', async () => {
    await post('/models', { kind: 'image-to-3d', id: 'a' });
    expect((await post('/models', { kind: 'image-to-3d', id: 'a' })).body.model.slug).toBe('robot-dog-2');
    const clash = await post('/models', { kind: 'image-to-3d', id: 'a', slug: 'robot-dog' });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('MUSIC_VIDEO_BLENDER_MODEL_EXISTS');
    writeFileSync(library.glb, 'glb-v2');
    expect((await post('/models', { kind: 'image-to-3d', id: 'a', slug: 'robot-dog', replace: true })).status).toBe(201);
    expect(readFileSync(src('models', 'robot-dog.glb'), 'utf8')).toBe('glb-v2');
  });

  it('serializes overlapping adds through slug selection and publication', async () => {
    const firstWrite = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    let assetWrites = 0;
    writes.beforeWrite = async (path) => {
      if (!path.endsWith('.js')) return;
      assetWrites += 1;
      if (assetWrites === 1) {
        firstWrite.resolve();
        await releaseFirst.promise;
      }
    };
    const first = post('/models', { kind: 'threejs', id: 't' }).then((res) => res);
    await firstWrite.promise;
    const secondAdmitted = Promise.withResolvers();
    const otherOwner = makeOwner();
    resolveOwner = async (id) => {
      if (id === 'other') return otherOwner;
      secondAdmitted.resolve();
      return owner;
    };
    const second = post('/models', { kind: 'threejs', id: 't' }).then((res) => res);
    let unrelatedStatus;
    let heldWriteCount;
    try {
      await secondAdmitted.promise;
      const unrelated = await request(app).post('/film/other/blender/models').send({ kind: 'image-to-3d', id: 'a' });
      unrelatedStatus = unrelated.status;
      heldWriteCount = assetWrites;
    } finally {
      releaseFirst.resolve();
    }
    const results = await Promise.all([first, second]);
    expect(unrelatedStatus).toBe(201);
    expect(heldWriteCount).toBe(1);
    expect(results.map(({ status, body }) => [status, body.model?.slug])).toEqual([[201, 'lamp'], [201, 'lamp-2']]);
    expect(readdirSync(src('models')).sort()).toEqual(['lamp-2.js', 'lamp-2.json', 'lamp.js', 'lamp.json']);
  });

  it('keeps the old asset and sidecar when a format switch cannot publish its sidecar', async () => {
    expect((await post('/models', { kind: 'image-to-3d', id: 'a', slug: 'prop' })).status).toBe(201);
    const originalSidecar = readFileSync(src('models', 'prop.json'), 'utf8');
    writes.beforeWrite = (path) => {
      if (path === src('models', 'prop.json')) throw new Error('Simulated sidecar write failure');
    };
    const replacement = { kind: 'threejs', id: 't', slug: 'prop', replace: true };
    expect((await post('/models', replacement)).status).toBe(500);
    expect(readFileSync(src('models', 'prop.glb'), 'utf8')).toBe('glb-v1');
    expect(readFileSync(src('models', 'prop.json'), 'utf8')).toBe(originalSidecar);

    writes.beforeWrite = null;
    expect((await post('/models', replacement)).status).toBe(201);
    expect(existsSync(src('models', 'prop.glb'))).toBe(false);
    expect(JSON.parse(readFileSync(src('models', 'prop.json'), 'utf8')).file).toBe('models/prop.js');
  });

  it('answers 409 for a model with no mesh and 404 for an unknown one', async () => {
    library.records.a.status = 'draft';
    expect((await post('/models', { kind: 'image-to-3d', id: 'a' })).status).toBe(409);
    expect((await post('/models', { kind: 'image-to-3d', id: 'nope' })).status).toBe(404);
  });

  it('refuses a symlinked src/models and a traversal slug', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'film-models-out-'));
    dirs.push(outside);
    symlinkSync(outside, src('models'));
    const res = await post('/models', { kind: 'image-to-3d', id: 'a' });
    expect(res.status).toBe(400);
    expect(readdirSync(outside)).toEqual([]);
    expect((await post('/models', { kind: 'image-to-3d', id: 'a', slug: '../x' })).status).toBe(400);
    expect((await post('/models/..%2Fx/update', {})).status).toBe(400);
  });
});

// Generate a real skinned/morph-capable GLB with an embedded image. The film
// must preserve the original bytes; no exporter or pose conversion runs.
const rig = () => {
  const { doc, bin } = parseGlb(buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec).glb);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWkYAAAAASUVORK5CYII=', 'base64');
  const offset = Math.ceil(bin.length / 4) * 4;
  const data = Buffer.concat([Buffer.from(bin), Buffer.alloc(offset - bin.length), png]);
  const view = doc.bufferViews.length;
  doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: png.length });
  doc.images = [{ bufferView: view, mimeType: 'image/png' }];
  doc.textures = [{ source: 0 }];
  doc.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
  return Buffer.from(serializeGlb(doc, data));
};
const catalogModel = (key, bytes = rig(), fields = {}) => {
  const row = { ingredientId: 'cast-example', ingredientType: 'character', ingredientName: 'Example Cast', mediaKey: key, kind: 'model', role: 'humanoid-avatar',
    library: { humanoidAvatar: { avatarId: 'example-avatar', backend: 'procedural', skeleton: 'mixamo' } }, ...fields };
  library.catalog.push(row);
  if (bytes) writeFileSync(join(library.modelRoot, key), bytes);
  return row;
};
const avatarModel = (bytes, fields = {}) => {
  const record = { id: 'example-avatar', spec: { name: 'Saved Avatar', castIngredientId: 'cast-example' }, build: { backend: 'procedural', skeleton: 'mixamo' },
    updatedAt: '2026-01-01T00:00:00Z', ...fields };
  library.avatars.push(record);
  const folder = join(library.dataRoot, 'humanoid-avatars', record.id);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'avatar.glb');
  if (bytes) writeFileSync(file, bytes);
  return file;
};

describe('catalog and saved humanoid model sources', () => {
  it('lists exact attachment identities, deduplicates identical saved avatar, and copies a real rig byte-for-byte', async () => {
    const bytes = rig();
    catalogModel('attached.glb', bytes);
    catalogModel('second.glb', bytes);
    catalogModel('missing.glb', null);
    avatarModel(bytes, { castMediaKey: 'attached.glb' });
    const libraryResponse = await request(app).get('/film/x/blender/models/catalog');
    expect(libraryResponse.status).toBe(200);
    const entries = libraryResponse.body.items;
    expect(entries.map(({ kind, mediaKey, available }) => [kind, mediaKey, available])).toEqual([
      ['catalog-model', 'attached.glb', true], ['catalog-model', 'second.glb', true], ['catalog-model', 'missing.glb', false],
    ]);
    expect(entries[0]).toMatchObject({ id: 'cast-example', sha256: sha(bytes), detail: expect.stringContaining('rigged') });
    const res = await post('/models', { kind: 'catalog-model', id: 'cast-example', mediaKey: 'attached.glb', expectedSha256: entries[0].sha256 });
    expect(res.status).toBe(201);
    expect(res.body.model).toMatchObject({ slug: 'example-cast', kind: 'catalog-model', sourceId: 'cast-example', sourceMediaKey: 'attached.glb',
      sourceProvenance: { ingredientId: 'cast-example', mediaKey: 'attached.glb', avatarId: 'example-avatar', backend: 'procedural' }, sha256: sha(bytes) });
    const copied = readFileSync(src('models', 'example-cast.glb'));
    expect(copied.equals(bytes)).toBe(true);
    expect(parseGlb(copied).doc).toMatchObject({ skins: [expect.any(Object)], images: [expect.objectContaining({ mimeType: 'image/png' })] });
    expect(res.body.snippet).toContain('models.load(ctx, "example-cast"');
    library.catalog[0].deleted = true;
    expect((await request(app).get('/film/x/blender/models')).body.models[0]).toMatchObject({ sourceMissing: true, updateAvailable: false });
    expect(readFileSync(src('models', 'example-cast.glb')).equals(bytes)).toBe(true);
    expect((await post('/models/example-cast/update', {})).status).toBe(404);
  });

  it('shows distinct saved revisions, pins picker hashes and only updates a snapshot explicitly', async () => {
    const first = rig();
    catalogModel('attached.glb', first);
    const { doc, bin } = parseGlb(first);
    doc.asset.generator = 'Synthetic revision two';
    const second = Buffer.from(serializeGlb(doc, bin));
    const file = avatarModel(second, { castMediaKey: 'attached.glb' });
    const listed = (await request(app).get('/film/x/blender/models/catalog')).body.items;
    expect(listed.map(i => i.kind)).toEqual(['catalog-model', 'humanoid-avatar']);
    writeFileSync(file, first);
    expect((await post('/models', { kind: 'humanoid-avatar', id: 'example-avatar', expectedSha256: listed[1].sha256 })).body.code).toBe('MODEL_SOURCE_CHANGED');
    expect(existsSync(src('models', 'saved-avatar.glb'))).toBe(false);
    expect((await post('/models', { kind: 'humanoid-avatar', id: 'example-avatar', expectedSha256: sha(first) })).status).toBe(201);
    writeFileSync(file, Buffer.from('invalid updated source'));
    expect((await request(app).get('/film/x/blender/models')).body.models[0]).toMatchObject({ sourceMissing: true, updateAvailable: false });
    // A well-formed envelope alone does not make its geometry usable. Refuse
    // corrupt embedded views/accessors, including a huge sparse allocation,
    // before an explicit update can replace the last good snapshot.
    for (const damage of [
      doc => { doc.bufferViews[0].byteOffset = bin.length + 4; },
      doc => { doc.accessors[0].count = Number.MAX_SAFE_INTEGER; },
      doc => { doc.accessors[0].sparse = { count: 1 }; },
      doc => { doc.images[0].bufferView = doc.bufferViews.length; },
      doc => { doc.meshes[0].primitives[0].attributes.POSITION = doc.accessors.length; },
    ]) {
      const { doc: damaged, bin: original } = parseGlb(first);
      damage(damaged);
      writeFileSync(file, Buffer.from(serializeGlb(damaged, original)));
      const picker = (await request(app).get('/film/x/blender/models/catalog')).body.items;
      expect(picker.find(item => item.kind === 'humanoid-avatar')).toMatchObject({ available: false });
      expect((await request(app).get('/film/x/blender/models')).body.models[0]).toMatchObject({ sourceMissing: true, updateAvailable: false });
      expect((await post('/models/saved-avatar/update', {})).status).toBe(422);
      expect(readFileSync(src('models', 'saved-avatar.glb')).equals(first)).toBe(true);
      expect(JSON.parse(readFileSync(src('models', 'saved-avatar.json'), 'utf8')).sha256).toBe(sha(first));
    }
    writeFileSync(file, second);
    expect((await request(app).get('/film/x/blender/models')).body.models[0]).toMatchObject({ updateAvailable: true, sourceMissing: false });
    expect(readFileSync(src('models', 'saved-avatar.glb')).equals(first)).toBe(true);
    writes.beforeWrite = path => { if (path === src('models', 'saved-avatar.json')) throw new Error('sidecar failure'); };
    expect((await post('/models/saved-avatar/update', {})).status).toBe(500);
    expect(readFileSync(src('models', 'saved-avatar.glb')).equals(first)).toBe(true);
    expect(JSON.parse(readFileSync(src('models', 'saved-avatar.json'), 'utf8')).sha256).toBe(sha(first));
    writes.beforeWrite = null;
    expect((await post('/models/saved-avatar/update', {})).status).toBe(200);
    expect(readFileSync(src('models', 'saved-avatar.glb')).equals(second)).toBe(true);
  });

  it('requires attached model identity, rejects outside/symlink/non-GLB/external URI sources', async () => {
    catalogModel('valid.glb');
    catalogModel('bad.glb', Buffer.from('not GLB'));
    catalogModel('linked.glb', null);
    const { doc, bin } = parseGlb(rig());
    doc.images = [{ uri: '../../outside.png' }];
    catalogModel('external.glb', Buffer.from(serializeGlb(doc, bin)));
    symlinkSync(join(library.modelRoot, 'valid.glb'), join(library.modelRoot, 'linked.glb'));
    expect((await post('/models', { kind: 'catalog-model', id: 'other', mediaKey: 'valid.glb' })).status).toBe(404);
    expect((await post('/models', { kind: 'catalog-model', id: 'cast-example' })).status).toBe(400);
    for (const key of ['bad.glb', 'linked.glb', 'external.glb', '../valid.glb']) {
      const res = await post('/models', { kind: 'catalog-model', id: 'cast-example', mediaKey: key });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(existsSync(src('models', 'example-cast.glb'))).toBe(false);
    // None of the corrupt or linked assets masquerades as a ready picker row.
    expect((await request(app).get('/film/x/blender/models/catalog')).body.items.map(i => i.available)).toEqual([true, false, false, false]);
  });
});

describe('update a copy', () => {
  it('reports updateAvailable only after the source changes, and updates only on request', async () => {
    await post('/models', { kind: 'image-to-3d', id: 'a' });
    const list = () => request(app).get('/film/x/blender/models').then((res) => res.body.models[0]);
    expect(await list()).toMatchObject({ updateAvailable: false, sourceMissing: false });
    writeFileSync(library.glb, 'glb-v2');
    expect(await list()).toMatchObject({ updateAvailable: true });
    expect(readFileSync(src('models', 'robot-dog.glb'), 'utf8')).toBe('glb-v1');
    const res = await post('/models/robot-dog/update', {});
    expect(res.status).toBe(200);
    expect(readFileSync(src('models', 'robot-dog.glb'), 'utf8')).toBe('glb-v2');
    expect(await list()).toMatchObject({ updateAvailable: false });
  });

  it('keeps the copy when its source is deleted, and update answers 404', async () => {
    await post('/models', { kind: 'image-to-3d', id: 'a' });
    library.records = {};
    expect((await request(app).get('/film/x/blender/models')).body.models[0]).toMatchObject({ sourceMissing: true, updateAvailable: false });
    expect((await post('/models/robot-dog/update', {})).status).toBe(404);
    expect(existsSync(src('models', 'robot-dog.glb'))).toBe(true);
  });
});

describe('staleness', () => {
  it('a shot that reported a model import goes stale only when that file changes', async () => {
    writeFileSync(src('film.py'), '# film');
    await post('/models', { kind: 'image-to-3d', id: 'a' });
    const done = parseBlenderDriverLine('PORTOS_BLENDER {"event":"done","shot":"s1","sec":1,"imports":["film.py","models/robot-dog.glb","models/../x.glb","models/a/b.glb"]}');
    expect(done.imports).toEqual(['film.py', 'models/robot-dog.glb']);
    const before = (await hashBlenderSources(owner)).files;
    const imports = blenderImportHashes(done.imports, before);
    writeFileSync(src('models', 'other.glb'), 'unrelated');
    expect(blenderImportsChanged(imports, (await hashBlenderSources(owner)).files)).toBe(false);
    writeFileSync(src('models', 'robot-dog.glb'), 'changed');
    expect(blenderImportsChanged(imports, (await hashBlenderSources(owner)).files)).toBe(true);
    expect(blenderImportsChanged(undefined, before)).toBe(false);
  });
});

describe('fork', () => {
  it('carries src/models into a forked film', async () => {
    await post('/models', { kind: 'image-to-3d', id: 'a' });
    const target = makeOwner();
    await copyBlenderFilm(owner, target);
    expect(readFileSync(join(target.workspaceDir, 'src', 'models', 'robot-dog.glb'), 'utf8')).toBe('glb-v1');
    expect(existsSync(join(target.workspaceDir, 'src', 'models', 'robot-dog.json'))).toBe(true);
  });
});

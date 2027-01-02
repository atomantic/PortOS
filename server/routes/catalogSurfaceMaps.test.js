import { beforeEach, describe, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const state = vi.hoisted(() => ({
  get: vi.fn(), media: vi.fn(), attach: vi.fn(), updateLibrary: vi.fn(), enqueue: vi.fn(), writable: vi.fn(),
  estimate: vi.fn(), check: vi.fn(), save: vi.fn(), emit: vi.fn(), attachExisting: vi.fn(), metadata: vi.fn(),
}));
vi.mock('../services/catalogDB/ingredients.js', () => ({ getIngredient: state.get }));
vi.mock('../services/catalogDB/media.js', () => ({
  listMediaForIngredient: state.media, listMediaHoldersByKey: vi.fn(async () => []),
  attachGeneratedMedia: state.attach, attachSurfaceMapMedia: state.attachExisting, updateMediaLibrary: state.updateLibrary,
}));
vi.mock('../services/catalog/catalogMedia.js', () => ({ readImageGenerationMetadata: state.metadata }));
vi.mock('../services/catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: state.writable }));
vi.mock('../services/catalog/catalogPrimitives.js', () => ({
  getPrimitiveContext: async () => ({ owner: null }), setPrimitiveOwner: vi.fn(), forkPrimitive: vi.fn(),
}));
vi.mock('../services/catalog/catalogEvents.js', () => ({ catalogEvents: { emit: state.emit, on: vi.fn(), off: vi.fn() } }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({ imageGen: {
  mode: 'codex', codex: { enabled: true }, local: { modelId: state.localModel || 'dev', pythonPath: '/example/python' },
} }) }));
// `klein` edits through reference images only; `text-only` takes no input image at all.
vi.mock('../lib/mediaModels.js', async original => ({ ...await original(), getImageModels: () => [
  { id: 'dev', runner: 'mflux', hardwareCompatibility: { state: 'available' } },
  { id: 'klein', runner: 'flux3', supportsImg2Img: false, hardwareCompatibility: { state: 'available' } },
  { id: 'text-only', runner: 'moss-swift', supportsImg2Img: false, hardwareCompatibility: { state: 'available' } },
] }));
vi.mock('../services/universeBuilder/crud.js', () => ({ getUniverse: vi.fn(), getUniverseRenderPin: vi.fn() }));
vi.mock('../services/imageGen/regen.js', () => ({ readImageDimensions: async () => ({ width: 768, height: 1024 }) }));
vi.mock('../services/imageGen/depthMap.js', () => ({ estimateDepthLocal: state.estimate, checkSurfaceMap: state.check }));
vi.mock('../services/imageGen/localGallery.js', () => ({ saveUploadedGalleryImage: state.save }));
vi.mock('../services/mediaJobQueue/index.js', async original => ({ ...await original(), enqueueJob: state.enqueue, assertMediaQueueRoom: vi.fn() }));
vi.mock('../lib/pathSafety.js', async original => ({
  ...await original(), resolveImageInputPath: path => (path && path !== 'missing.png' ? `/tmp/example-media/${basename(path)}` : null),
}));
vi.mock('../lib/fileUtils.js', async original => ({
  ...await original(), resolveGalleryImage: filename => `/tmp/example-media/${filename}`,
}));
const { default: router } = await import('./catalogPrimitives.js');
const { checkCatalogSurfaceMap, claimEmptyViewSlot, __testing } = await import('../services/catalog/catalogSurfaceMaps.js');
const app = express(); app.use(express.json()); app.use('/ingredients/:id', router); app.use(errorMiddleware);

const front = { mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } };
const input = { mediaKey: 'front.png', kind: 'reference', type: 'normals', mode: 'codex' };

beforeEach(() => {
  vi.clearAllMocks();
  state.localModel = null;
  __testing.resetLocalDepthRuns();
  state.writable.mockResolvedValue('prop');
  state.get.mockResolvedValue({ id: 'prop', name: 'Example prop', type: 'object', payload: {} });
  state.media.mockResolvedValue([front]);
  state.enqueue.mockResolvedValue({ jobId: 'map-job', position: 1 });
  state.save.mockResolvedValue({ filename: 'depth-out.png' });
  state.attach.mockResolvedValue({ attached: true });
});

describe('catalog surface maps boundary', () => {
  it('previews the exact edit instruction, then queues the same input filed as a map candidate of its view image', async () => {
    const preview = await request(app).post('/ingredients/prop/media/maps/compose').send(input);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(preview.body.sentPrompt).toMatch(/normal map/);
    const render = await request(app).post('/ingredients/prop/media/maps').send(input);
    expect(render.status, JSON.stringify(render.body)).toBe(200);
    const params = state.enqueue.mock.calls[0][0].params;
    expect(basename(params.initImagePath)).toBe('front.png');
    expect(params).toMatchObject({ width: 768, height: 1024, catalogAttach: {
      ingredientId: 'prop', kind: 'reference', role: 'map:normals', surfaceMap: 'normals',
      library: { derivedFrom: { mediaKey: 'front.png', kind: 'reference' }, likeness: false, guide: false, map: { type: 'normals', source: { mode: 'codex' } } },
    } });
    expect(params.promptAdditions.map((a) => a.text)).toEqual([expect.stringMatching(/normal map/)]);
  });

  it('refuses a map as the source, an unknown type, and local estimates of anything but depth', async () => {
    state.media.mockResolvedValue([front, { mediaKey: 'map.png', kind: 'reference', role: 'map:depth', library: {} }]);
    expect((await request(app).post('/ingredients/prop/media/maps').send({ ...input, mediaKey: 'map.png' })).status).toBe(404);
    expect((await request(app).post('/ingredients/prop/media/maps').send({ ...input, type: 'albedo' })).status).toBe(400);
    expect((await request(app).post('/ingredients/prop/media/maps').send({ ...input, mode: 'local-depth' })).status).toBe(400);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('estimates depth on this machine in the background and files the checked result', async () => {
    state.estimate.mockResolvedValue({ ok: true });
    state.check.mockResolvedValue({ ok: false, reasons: ['Too flat.'] });
    const res = await request(app).post('/ingredients/prop/media/maps').send({ ...input, type: 'depth', mode: 'local-depth' });
    expect(res.body).toEqual({
      started: true,
      local: true,
      serverEpoch: expect.any(String),
      runId: expect.any(String),
      revision: expect.any(Number),
      startedAt: expect.any(Number),
    });
    await vi.waitFor(() => expect(state.emit).toHaveBeenCalledWith('primitive-changed', { ingredientId: 'prop' }));
    // A map is saved hidden, so it stays out of Media History and the pickers.
    expect(state.save).toHaveBeenCalledWith(null, expect.any(String), null, expect.objectContaining({ hidden: true }));
    expect(state.attach).toHaveBeenCalledWith('prop', 'depth-out.png', expect.objectContaining({ role: 'map:depth', library: expect.objectContaining({
      map: { type: 'depth', source: { mode: 'local-depth', model: expect.any(String) }, check: { ok: false, reasons: ['Too flat.'] } },
      review: { status: 'bad', feedback: 'Too flat.' },
    }) }));
  });

  it('exposes active and recent local depth runs on GET /media/maps/local-depth and rejects unknown records or queries', async () => {
    let finishEstimate;
    state.estimate.mockImplementation(() => new Promise((resolve) => { finishEstimate = resolve; }));
    state.check.mockResolvedValue({ ok: true, reasons: [] });

    const start = await request(app).post('/ingredients/prop/media/maps').send({ ...input, type: 'depth', mode: 'local-depth' });
    expect(start.body).toEqual({
      started: true,
      local: true,
      serverEpoch: expect.any(String),
      runId: expect.any(String),
      revision: expect.any(Number),
      startedAt: expect.any(Number),
    });

    const active = await request(app).get('/ingredients/prop/media/maps/local-depth');
    expect(active.status).toBe(200);
    expect(active.body.serverEpoch).toBe(start.body.serverEpoch);
    expect(active.body.revision).toBe(start.body.revision);
    expect(active.body.runs).toEqual([
      expect.objectContaining({
        serverEpoch: start.body.serverEpoch,
        runId: start.body.runId,
        revision: start.body.revision,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'running',
        startedAt: start.body.startedAt,
      }),
    ]);

    finishEstimate({ ok: true });
    await vi.waitFor(() => expect(state.emit).toHaveBeenCalledWith('local-depth', expect.objectContaining({ status: 'completed' })));

    const settled = await request(app).get('/ingredients/prop/media/maps/local-depth');
    expect(settled.status).toBe(200);
    expect(settled.body.serverEpoch).toBe(start.body.serverEpoch);
    expect(settled.body.revision).toBeGreaterThan(start.body.revision);
    expect(settled.body.runs).toEqual([
      expect.objectContaining({
        serverEpoch: start.body.serverEpoch,
        runId: start.body.runId,
        revision: settled.body.revision,
        ingredientId: 'prop',
        mediaKey: 'front.png',
        status: 'completed',
        filename: 'depth-out.png',
        check: { ok: true, reasons: [] },
        endedAt: expect.any(Number),
      }),
    ]);

    expect((await request(app).get('/ingredients/prop/media/maps/local-depth?extra=1')).status).toBe(400);
    state.get.mockResolvedValueOnce(null);
    expect((await request(app).get('/ingredients/missing/media/maps/local-depth')).status).toBe(404);
  });

  it('rechecks a retained candidate, preserves the human review and fences the exact source', async () => {
    const row = { mediaKey: 'n.png', kind: 'reference', role: 'map:normals', library: {
      derivedFrom: { mediaKey: 'front.png', kind: 'reference' },
      map: { type: 'normals', source: { mode: 'codex' } }, review: { status: 'rejected' },
    } };
    state.media.mockResolvedValue([front, row]);
    state.check.mockResolvedValue({ ok: true, reasons: [], registration: { status: 'mismatch', method: 'normalized-frame-v1', reasons: ['Outline shifted.'] } });
    state.updateLibrary.mockResolvedValueOnce(row);
    const response = await request(app).post('/ingredients/prop/media/maps/recheck').send({ mapKey: 'n.png' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, registration: { status: 'mismatch' } });
    expect(state.writable).toHaveBeenCalledWith('prop');
    expect(state.updateLibrary).toHaveBeenCalledWith('prop', 'n.png', 'reference', {
      map: { type: 'normals', source: { mode: 'codex' }, check: { ok: true, reasons: [] },
        registration: { status: 'mismatch', method: 'normalized-frame-v1', sourceKey: 'front.png', reasons: ['Outline shifted.'] } },
    }, { onlyIfMapOf: { mediaKey: 'front.png', kind: 'reference', role: 'map:normals' } });
    expect(state.enqueue).not.toHaveBeenCalled();
    state.updateLibrary.mockResolvedValueOnce(null);
    expect((await request(app).post('/ingredients/prop/media/maps/recheck').send({ mapKey: 'n.png' })).status).toBe(409);
  });

  it('records a failed check on an image-model map and rates it bad, keeping it', async () => {
    const row = { mediaKey: 'n.png', kind: 'reference', role: 'map:normals', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'normals', source: { mode: 'codex' } } } };
    state.media.mockResolvedValue([front, row]);
    state.check.mockResolvedValue({ ok: false, reasons: ['Not blue.'] });
    await checkCatalogSurfaceMap('prop', 'n.png');
    expect(state.check).toHaveBeenCalledWith({ type: 'normals', imagePath: '/tmp/example-media/front.png', mapPath: '/tmp/example-media/n.png' });
    expect(state.updateLibrary).toHaveBeenCalledWith('prop', 'n.png', 'reference', {
      map: { type: 'normals', source: { mode: 'codex' }, check: { ok: false, reasons: ['Not blue.'] } },
      review: { status: 'bad', feedback: 'Not blue.' },
    }, { onlyIfMapOf: { mediaKey: 'front.png', kind: undefined, role: 'map:normals' } });
  });
});

describe('existing images filed as map candidates (#25731)', () => {
  const portrait = { mediaKey: 'front.png', kind: 'portrait', library: {} };

  it('files a library image as a checked candidate map of the record\'s image, naming the model that made it', async () => {
    state.media.mockResolvedValueOnce([front, portrait]).mockResolvedValueOnce([front, portrait,
      { mediaKey: 'made.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'front.png', kind: 'portrait' }, map: { type: 'depth', source: { mode: 'existing', model: 'example-model' } } } }]);
    state.metadata.mockResolvedValue({ model: 'example-model' });
    state.check.mockResolvedValue({ ok: true, reasons: [] });
    state.attachExisting.mockResolvedValue({ attached: true, media: {} });
    const res = await request(app).post('/ingredients/prop/media/maps/existing').send({ mediaKey: 'front.png', type: 'depth', mapKey: 'made.png' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ attached: true, check: { ok: true, reasons: [] } });
    // Without a kind, the record's portrait row of the image is the source.
    expect(state.attachExisting).toHaveBeenCalledWith('prop', 'made.png', { role: 'map:depth', library: {
      derivedFrom: { mediaKey: 'front.png', kind: 'portrait' }, likeness: false, guide: false, map: { type: 'depth', source: { mode: 'existing', model: 'example-model' } },
    } });
    expect(state.check).toHaveBeenCalledWith({ type: 'depth', imagePath: '/tmp/example-media/front.png', mapPath: '/tmp/example-media/made.png' });
    expect(state.emit).toHaveBeenCalledWith('primitive-changed', { ingredientId: 'prop' });
  });

  it('refuses the image as its own map, a missing file and a source the record does not hold before writing', async () => {
    state.media.mockResolvedValue([front]);
    const post = (body) => request(app).post('/ingredients/prop/media/maps/existing').send({ mediaKey: 'front.png', type: 'normals', ...body });
    expect((await post({ mapKey: 'front.png' })).body.code).toBe('SURFACE_MAP_SELF');
    expect((await post({ mapKey: 'missing.png' })).status).toBe(422);
    expect((await post({ mediaKey: 'elsewhere.png', mapKey: 'made.png' })).status).toBe(404);
    expect((await post({ mapKey: 'made.png', type: 'albedo' })).status).toBe(400);
    expect(state.attachExisting).not.toHaveBeenCalled();
  });

  it('answers the locked write: refuses a held image or another link, and refiling the same map checks nothing again', async () => {
    state.media.mockResolvedValue([front]);
    const post = () => request(app).post('/ingredients/prop/media/maps/existing').send({ mediaKey: 'front.png', type: 'depth', mapKey: 'made.png' });
    state.attachExisting.mockResolvedValueOnce({ conflict: 'held', attached: false });
    expect((await post()).body.code).toBe('SURFACE_MAP_HELD');
    state.attachExisting.mockResolvedValueOnce({ conflict: 'linked', attached: false });
    expect((await post()).body.code).toBe('SURFACE_MAP_LINKED');
    state.attachExisting.mockResolvedValueOnce({ attached: false, media: { library: { map: { check: { ok: true, reasons: [] } } } } });
    const again = await post();
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ attached: false, check: { ok: true, reasons: [] } });
    expect(state.check).not.toHaveBeenCalled();
    expect(state.emit).not.toHaveBeenCalled();
  });
});

describe('catalog view images boundary (#25619)', () => {
  const cover = { mediaKey: 'cover.png', kind: 'portrait', library: {} };

  it('makes the front view from the cover image and the side view from the front view, previewing the exact input', async () => {
    state.media.mockResolvedValue([cover]);
    const preview = await request(app).post('/ingredients/prop/media/views/compose').send({ slot: 'front' });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.sentPrompt).toMatch(/same object, whole and centered/);
    expect(state.enqueue).not.toHaveBeenCalled();
    await request(app).post('/ingredients/prop/media/views').send({ slot: 'front', mode: 'codex' });
    const front = state.enqueue.mock.calls[0][0].params;
    expect(basename(front.initImagePath)).toBe('cover.png');
    // The preview shows the backend's wrapped form of the same prompt.
    expect(preview.body.sentPrompt).toContain(front.prompt);
    expect(front.catalogAttach).toEqual({ ingredientId: 'prop', kind: 'reference', viewSlot: 'front',
      library: { derivedFrom: { mediaKey: 'cover.png', kind: 'portrait' }, guide: false } });

    state.media.mockResolvedValue([cover, { mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } }]);
    state.get.mockResolvedValue({ id: 'prop', name: 'Example person', type: 'character', payload: {} });
    await request(app).post('/ingredients/prop/media/views').send({ slot: 'side' });
    const side = state.enqueue.mock.calls[1][0].params;
    expect(basename(side.initImagePath)).toBe('front.png');
    expect(side.prompt).toMatch(/same character.*standing naturally.*left side in exact profile/s);
    expect(side.prompt).not.toMatch(/arms|human|feet/);
    expect(side.catalogAttach.viewSlot).toBe('side');
  });

  it('refuses side and back views until there is a front view, and an unknown slot', async () => {
    state.media.mockResolvedValue([cover]);
    const res = await request(app).post('/ingredients/prop/media/views').send({ slot: 'back' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VIEW_FRONT_REQUIRED');
    expect((await request(app).post('/ingredients/prop/media/views').send({ slot: 'top' })).status).toBe(400);
    state.media.mockResolvedValue([]);
    expect((await request(app).post('/ingredients/prop/media/views').send({ slot: 'front' })).body.code).toBe('VIEW_SOURCE_MISSING');
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('asks the store to file a made view in its slot only if the slot is still empty, and reports a lost claim', async () => {
    state.media.mockResolvedValue([cover, { mediaKey: 'made.png', kind: 'reference', library: {} }]);
    state.updateLibrary.mockResolvedValueOnce({ mediaKey: 'made.png' });
    expect(await claimEmptyViewSlot('prop', 'made.png', 'front')).toBe(true);
    expect(state.updateLibrary).toHaveBeenCalledWith('prop', 'made.png', 'reference', { view: { slot: 'front' } }, { onlyIntoEmptyViewSlot: true });
    // The store found the slot held under its lock and wrote nothing.
    state.updateLibrary.mockResolvedValueOnce(null);
    expect(await claimEmptyViewSlot('prop', 'made.png', 'front')).toBe(false);
  });

  it('hands the source to a reference-only local model as its reference, sized to its bounds, for views and maps alike', async () => {
    state.localModel = 'klein';
    state.media.mockResolvedValue([front]);
    for (const [path, body] of [['views', { slot: 'side', mode: 'local' }], ['maps', { ...input, mode: 'local' }]]) {
      const preview = await request(app).post(`/ingredients/prop/media/${path}/compose`).send(body);
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      const queued = await request(app).post(`/ingredients/prop/media/${path}`).send(body);
      expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    }
    for (const [{ params }] of state.enqueue.mock.calls) {
      expect(params.initImagePath).toBeUndefined();
      expect(params.referenceImagePaths.map((p) => basename(p))).toEqual(['front.png']);
      // 768x1024 fits FLUX.3's 1024 edge on its 16px grid.
      expect(params).toMatchObject({ width: 768, height: 1024 });
    }
    state.localModel = 'text-only';
    const refused = await request(app).post('/ingredients/prop/media/views').send({ slot: 'side', mode: 'local' });
    expect(refused.body.code).toBe('IMAGE_EDIT_UNSUPPORTED');
  });
});

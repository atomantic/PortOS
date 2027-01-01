/** Maps computed on this machine and the person's alignment override, over HTTP with real pixels (#28154). */
import { mkdtempSync, rmSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { normalizeLibrary } from '../lib/catalog/catalogMediaLibrary.js';

const world = vi.hoisted(() => ({ dir: '', media: [], saved: 0, readOnly: false, beforeWrite: null, emit: vi.fn(), enqueue: vi.fn() }));
vi.mock('../services/catalogDB/ingredients.js', () => ({ getIngredient: async (id) => ({ id, name: 'Example prop', type: 'object', payload: {} }) }));
vi.mock('../services/catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: async (id) => {
  if (world.readOnly) throw new ServerError('This record is read-only', { status: 409, code: 'CATALOG_READ_ONLY' });
  return id;
} }));
// The store normalizes and merges a map under its lock (covered against PostgreSQL in imageHolders.db.test.js).
vi.mock('../services/catalogDB/media.js', () => ({
  listMediaForIngredient: async () => structuredClone(world.media),
  attachGeneratedMedia: async (_id, mediaKey, { kind, role, library }) => { world.media.push({ mediaKey, kind, role, library: normalizeLibrary(library) }); return { attached: true }; },
  attachSurfaceMapMedia: vi.fn(),
  updateMediaLibrary: async (_id, mediaKey, _kind, patch) => {
    world.beforeWrite?.();
    const row = world.media.find((m) => m.mediaKey === mediaKey);
    row.library = normalizeLibrary({ ...row.library, ...patch, map: { ...row.library.map, ...patch.map } });
    return structuredClone(row);
  },
}));
vi.mock('../services/catalog/catalogPrimitives.js', () => ({ getPrimitiveContext: vi.fn(), setPrimitiveOwner: vi.fn(), forkPrimitive: vi.fn() }));
vi.mock('../services/catalog/catalogEvents.js', () => ({ catalogEvents: { emit: world.emit, on: vi.fn(), off: vi.fn() } }));
vi.mock('../services/mediaJobQueue/index.js', async (original) => ({ ...await original(), enqueueJob: world.enqueue }));
vi.mock('../lib/pathSafety.js', async (original) => ({ ...await original(), resolveImageInputPath: (key) => (key && key !== 'missing.png' ? join(world.dir, key) : null) }));
vi.mock('../services/imageGen/localGallery.js', () => ({ saveUploadedGalleryImage: async (_data, path) => {
  const filename = `made-${++world.saved}.png`;
  await copyFile(path, join(world.dir, filename));
  return { filename };
} }));
const { default: router } = await import('./catalogPrimitives.js');
const app = express(); app.use(express.json()); app.use('/ingredients/:id', router); app.use(errorMiddleware);

world.dir = mkdtempSync(join(tmpdir(), 'catalog-local-maps-'));
afterAll(() => rmSync(world.dir, { recursive: true, force: true }));

const W = 120;
const H = 180;
// A figure (head, torso, legs) clear of the frame edges.
const inFigure = (x, y) => {
  const [u, v] = [x / W, y / H];
  return (Math.abs(u - .5) < .12 && v > .12 && v < .28) || (Math.abs(u - .5) < .23 && v >= .27 && v < .58)
    || (((u > .31 && u < .45) || (u > .55 && u < .69)) && v >= .58 && v < .86);
};
async function draw(file, pixel, channels = 4) {
  const data = Buffer.alloc(W * H * channels);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data.set(pixel(x, y), (y * W + x) * channels);
  await sharp(data, { raw: { width: W, height: H, channels } }).png().toFile(join(world.dir, file));
}
const texture = (x, y) => [(x * 31 + y * 13) % 255, (x * 7 + y * 19) % 255, (x * 11 + y * 3) % 255];
await draw('alpha.png', (x, y) => (inFigure(x, y) ? [55, 65, 90, 255] : [0, 0, 0, 0]));
await draw('studio.png', (x, y) => [...(inFigure(x, y) ? [55, 65, 90] : [220, 220, 220]), 255]);
await draw('textured.png', (x, y) => [...(inFigure(x, y) ? [55, 65, 90] : texture(x, y)), 255]);
await draw('blank.png', () => [220, 220, 220, 255]);
await draw('clear.png', () => [0, 0, 0, 0]);
// Nearer toward the bottom: every normal tilts the same way.
await draw('depth.png', (_x, y) => [Math.round((y / (H - 1)) * 255)], 1);

const view = (mediaKey) => ({ mediaKey, kind: 'reference', library: { view: { slot: 'front' } } });
const registration = (status, sourceKey = 'studio.png') => ({ status, sourceKey, method: 'normalized-frame-v1:uniform-border:binary-mask', reasons: ['Evidence.'] });
const map = (mediaKey, type, { status, review, check = { ok: true, reasons: [] } } = {}) => ({ mediaKey, kind: 'reference', role: `map:${type}`, library: normalizeLibrary({
  derivedFrom: { mediaKey: 'studio.png', kind: 'reference' }, map: { type, source: { mode: 'codex' }, check, ...(status && { registration: registration(status) }) }, ...(review && { review: { status: review } }),
}) });
const row = (key) => world.media.find((m) => m.mediaKey === key);
const post = (path, body) => request(app).post(`/ingredients/prop/media/maps${path}`).send(body);
const makeMask = (mediaKey) => post('', { mediaKey, kind: 'reference', type: 'mask', mode: 'local-mask' });
const makeNormals = (extra = {}) => post('', { mediaKey: 'studio.png', kind: 'reference', type: 'normals', mode: 'local-normals', ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(world, { media: [view('studio.png')], readOnly: false, beforeWrite: null });
});

describe('local mask from the source outline', () => {
  it.each(['alpha.png', 'studio.png'])('cuts an aligned full-frame mask from %s without queueing a render', async (source) => {
    world.media = [view(source)];
    const res = await makeMask(source);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ local: true, check: { ok: true }, registration: { status: 'aligned', sourceKey: source } });
    const made = row(res.body.filename);
    expect(made).toMatchObject({ role: 'map:mask', library: { derivedFrom: { mediaKey: source, kind: 'reference' }, likeness: false,
      map: { source: { mode: 'local-mask', model: 'Mask from the source outline' }, registration: { status: 'aligned' } } } });
    const { data, info } = await sharp(join(world.dir, made.mediaKey)).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([W, H]);
    expect(data.every((value, i) => value === (inFigure(i % W, Math.floor(i / W)) ? 255 : 0))).toBe(true);
    expect(world.emit).toHaveBeenCalledWith('primitive-changed', { ingredientId: 'prop' });
    expect(world.enqueue).not.toHaveBeenCalled();
  });

  it.each(['textured.png', 'blank.png', 'clear.png'])('refuses %s with the reason instead of guessing', async (source) => {
    world.media = [view(source)];
    const res = await makeMask(source);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'SURFACE_MAP_OUTLINE_UNRELIABLE', error: expect.stringContaining('no reliable isolated foreground contour') });
    expect(world.media).toHaveLength(1);
  });

  it('answers a repeated request with the mask it already made', async () => {
    const [first, second] = await Promise.all([makeMask('studio.png'), makeMask('studio.png')]);
    expect(second.body).toMatchObject({ existing: true, filename: first.body.filename });
    expect(world.media).toHaveLength(2);
    // One the person rejected is not remade or brought back.
    row(first.body.filename).library.review = { status: 'bad' };
    expect((await makeMask('studio.png')).body).toMatchObject({ existing: true, usable: false });
    expect(world.media).toHaveLength(2);
  });

  it('refuses a read-only record, the wrong map type and a stray depth map', async () => {
    expect((await post('', { mediaKey: 'studio.png', kind: 'reference', type: 'depth', mode: 'local-mask' })).status).toBe(400);
    expect((await post('', { mediaKey: 'studio.png', kind: 'reference', type: 'mask', mode: 'local-mask', depthKey: 'depth.png' })).status).toBe(400);
    world.readOnly = true;
    expect((await makeMask('studio.png')).body.code).toBe('CATALOG_READ_ONLY');
    expect(world.media).toHaveLength(1);
  });
});

describe('local normals from a relative depth map', () => {
  it('names the depth map and its verdict, and never claims the outline is aligned', async () => {
    world.media.push(map('depth.png', 'depth', { status: 'uncertain' }));
    const res = await makeNormals();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ usable: true, check: { ok: true }, registration: { status: 'uncertain' } });
    expect(row(res.body.filename).library.map.source).toEqual({ mode: 'local-normals', model: 'Screen-space normals from relative depth', depth: { mediaKey: 'depth.png', registration: 'uncertain' } });
    // Depth rises down the frame, so surfaces tilt up (+Y) and not sideways.
    const { data } = await sharp(join(world.dir, res.body.filename)).raw().toBuffer({ resolveWithObject: true });
    const middle = (90 * W + 60) * 3;
    expect(data[middle]).toBe(128);
    expect(data[middle + 1]).toBeGreaterThan(132);
  });

  it('never starts from a mismatched, failed or rejected depth map on its own', async () => {
    expect((await makeNormals()).body.code).toBe('SURFACE_MAP_DEPTH_REQUIRED');
    world.media.push(map('shifted.png', 'depth', { status: 'mismatch' }), map('flat.png', 'depth', { check: { ok: false, reasons: ['Flat.'] } }), map('bad.png', 'depth', { review: 'rejected' }));
    expect((await makeNormals()).body.code).toBe('SURFACE_MAP_DEPTH_REQUIRED');
    for (const depthKey of ['shifted.png', 'flat.png', 'bad.png']) expect((await makeNormals({ depthKey })).body.code).toBe('SURFACE_MAP_DEPTH_UNUSABLE');
    expect((await makeNormals({ depthKey: 'elsewhere.png' })).body.code).toBe('SURFACE_MAP_DEPTH_REQUIRED');
    expect(world.media).toHaveLength(4);
  });

  it('uses a mismatched depth map once the person chose it, and says so', async () => {
    world.media.push(map('depth.png', 'depth', { status: 'mismatch' }));
    await post('/override', { mapKey: 'depth.png', use: true, sourceKey: 'studio.png', status: 'mismatch' });
    const res = await makeNormals({ depthKey: 'depth.png' });
    expect(row(res.body.filename).library.map.source.depth).toEqual({ mediaKey: 'depth.png', registration: 'mismatch', overridden: true });
  });
});

describe('using a map in spite of its alignment verdict', () => {
  const choose = (extra = {}) => post('/override', { mapKey: 'mask.png', use: true, sourceKey: 'studio.png', status: 'mismatch', ...extra });

  it('records the verdict and source it was made about, and withdraws it', async () => {
    world.media.push(map('mask.png', 'mask', { status: 'mismatch' }));
    const res = await choose();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.override).toEqual({ status: 'mismatch', sourceKey: 'studio.png', method: registration('mismatch').method, at: expect.stringMatching(/^\d{4}-/) });
    expect(row('mask.png').library.map.override).toEqual(res.body.override);
    expect(row('mask.png').library.map.registration.status).toBe('mismatch');
    expect((await post('/override', { mapKey: 'mask.png', use: false })).body).toEqual({ override: null });
    expect(row('mask.png').library.map.override).toBeUndefined();
  });

  it('refuses a verdict or source the person did not see, a rejected or failed map and a read-only record', async () => {
    world.media.push(map('mask.png', 'mask', { status: 'uncertain' }), map('bad.png', 'mask', { status: 'mismatch', review: 'bad' }),
      map('grey.png', 'mask', { status: 'mismatch', check: { ok: false, reasons: ['Grey.'] } }));
    expect((await choose()).body.code).toBe('SURFACE_MAP_VERDICT_CHANGED');
    expect((await choose({ status: 'uncertain', sourceKey: 'older.png' })).body.code).toBe('SURFACE_MAP_VERDICT_CHANGED');
    expect((await choose({ mapKey: 'bad.png' })).body.code).toBe('SURFACE_MAP_REJECTED');
    expect((await choose({ mapKey: 'grey.png' })).body.code).toBe('SURFACE_MAP_REJECTED');
    expect((await choose({ status: 'aligned' })).status).toBe(400);
    expect((await choose({ mapKey: 'none.png' })).status).toBe(404);
    world.readOnly = true;
    expect((await choose({ status: 'uncertain' })).body.code).toBe('CATALOG_READ_ONLY');
    expect(world.media.some((m) => m.library.map?.override)).toBe(false);
  });

  it('refuses when a recheck changes the verdict while the choice is being saved', async () => {
    world.media.push(map('mask.png', 'mask', { status: 'mismatch' }));
    world.beforeWrite = () => { row('mask.png').library.map.registration = registration('uncertain'); };
    expect((await choose()).body.code).toBe('SURFACE_MAP_VERDICT_CHANGED');
    expect(row('mask.png').library.map.override).toBeUndefined();
  });

  it('keeps the choice through a recheck that agrees and drops it on one that does not', async () => {
    await draw('shifted.png', (x, y) => (inFigure(x - 30, y) ? [255, 255, 255] : [0, 0, 0]), 3);
    world.media.push(map('shifted.png', 'mask', { status: 'mismatch' }));
    await post('/recheck', { mapKey: 'shifted.png' });
    expect((await choose({ mapKey: 'shifted.png' })).status).toBe(200);
    await post('/recheck', { mapKey: 'shifted.png' });
    expect(row('shifted.png').library.map).toMatchObject({ registration: { status: 'mismatch', evidence: { source: expect.any(Array), map: expect.any(Array) } }, override: { status: 'mismatch' } });
    // The same key now lines up: the old choice was about another verdict.
    await draw('shifted.png', (x, y) => (inFigure(x, y) ? [255, 255, 255] : [0, 0, 0]), 3);
    await post('/recheck', { mapKey: 'shifted.png' });
    expect(row('shifted.png').library.map.registration.status).toBe('aligned');
    expect(row('shifted.png').library.map.override).toBeUndefined();
  });
});

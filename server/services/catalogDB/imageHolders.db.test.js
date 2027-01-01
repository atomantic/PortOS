/**
 * listRecordsHoldingImage answers which records hold a library image and the
 * surface maps made from it on each (the media menu's catalog links).
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`;
 * every row is scoped to this run's nonce.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

const { checkHealth, close, ensureSchema, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const { createIngredient, deleteIngredient } = await import('./ingredients.js');
const { attachGeneratedMedia, attachMedia, attachSurfaceMapMedia, detachMedia, listMediaForIngredient, listRecordsHoldingImage, updateMediaLibrary } = await import('./media.js');

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('services/catalogDB/imageHolders.db.test', health.connected, health.error);
if (ready) await ensureSchema();

const P = `holders-${randomUUID()}`;
const IMAGE = `${P}-sheet.png`;
const map = (type, model) => ({ derivedFrom: { mediaKey: IMAGE, kind: 'reference' }, likeness: false, guide: false,
  map: { type, source: { mode: 'example', model }, check: { ok: true, reasons: [] } } });

afterAll(async () => {
  if (ready) await query('DELETE FROM catalog_ingredients WHERE id LIKE $1', [`${P}%`]);
  await close();
});

describe.skipIf(!ready)('listRecordsHoldingImage', () => {
  it('lists each live record holding the image once, with the maps made from it there', async () => {
    const cast = await createIngredient({ id: `${P}-cast`, type: 'character', name: 'Example cast', payload: {} });
    const prop = await createIngredient({ id: `${P}-prop`, type: 'object', name: 'Example prop', payload: {} });
    const gone = await createIngredient({ id: `${P}-gone`, type: 'object', name: 'Deleted', payload: {} });
    const other = await createIngredient({ id: `${P}-other`, type: 'object', name: 'Unrelated', payload: {} });
    await attachMedia(cast.id, IMAGE, 'reference');
    await attachMedia(cast.id, IMAGE, 'portrait');
    await attachMedia(cast.id, `${P}-depth.png`, 'reference', { role: 'map:depth', library: map('depth', 'local') });
    await attachMedia(cast.id, `${P}-normals.png`, 'reference', { role: 'map:normals', library: map('normals', 'image-model') });
    await attachMedia(prop.id, IMAGE, 'reference');
    await attachMedia(gone.id, IMAGE, 'reference');
    await deleteIngredient(gone.id);
    // A map of another image is not a holding; the image itself filed as a map elsewhere is `mapOf`.
    await attachMedia(other.id, `${P}-elsewhere.png`, 'reference', { role: 'map:depth', library: { ...map('depth', 'x'), derivedFrom: { mediaKey: `${P}-x.png`, kind: 'reference' } } });
    await attachMedia(other.id, IMAGE, 'reference', { role: 'map:depth', library: map('depth', 'x') });

    const { records: holders, mapOf } = await listRecordsHoldingImage(IMAGE);
    expect(holders.map((h) => h.ingredientId).sort()).toEqual([cast.id, prop.id].sort());
    const castRow = holders.find((h) => h.ingredientId === cast.id);
    expect(castRow).toMatchObject({ name: 'Example cast', type: 'character', kind: 'portrait' });
    expect(castRow.maps.map((m) => [m.mediaKey, m.type]).sort()).toEqual([[`${P}-depth.png`, 'depth'], [`${P}-normals.png`, 'normals']]);
    expect(castRow.maps.find((m) => m.type === 'depth')).toMatchObject({ source: { mode: 'example', model: 'local' }, check: { ok: true } });
    expect(holders.find((h) => h.ingredientId === prop.id).maps).toEqual([]);
    // Filed elsewhere as a map of another image: that is where it is a map, not a holding.
    expect(mapOf).toEqual([{ ingredientId: other.id, name: 'Unrelated', type: 'object', mapType: 'depth', sourceKey: IMAGE }]);
    expect((await listRecordsHoldingImage(`${P}-depth.png`)).mapOf).toEqual([{ ingredientId: cast.id, name: 'Example cast', type: 'character', mapType: 'depth', sourceKey: IMAGE }]);

    // Detached from the prop: it no longer holds the image.
    await detachMedia(prop.id, IMAGE, 'reference');
    expect((await listRecordsHoldingImage(IMAGE)).records.map((h) => h.ingredientId)).toEqual([cast.id]);
    expect(await listRecordsHoldingImage(`${P}-unknown.png`)).toEqual({ records: [], mapOf: [] });
  });
});

describe.skipIf(!ready)('attachSurfaceMapMedia', () => {
  const lib = (source) => ({ derivedFrom: { mediaKey: source, kind: 'reference' }, likeness: false, guide: false, map: { type: 'depth', source: { mode: 'existing' } } });
  const live = async (id, key) => (await listMediaForIngredient(id)).filter((m) => !m.deleted && m.mediaKey === key);

  it('files a map once per source, refuses relinking it or a plain image, and keeps its provenance', async () => {
    const item = await createIngredient({ id: `${P}-two`, type: 'object', name: 'Two sources', payload: {} });
    const [a, b, m, plain] = [`${P}-a.png`, `${P}-b.png`, `${P}-m.png`, `${P}-plain.png`];
    await attachMedia(item.id, a, 'reference');
    await attachMedia(item.id, b, 'reference');
    await attachMedia(item.id, plain, 'reference');

    expect(await attachSurfaceMapMedia(item.id, m, { role: 'map:depth', library: lib(a) })).toMatchObject({ attached: true });
    expect(await attachSurfaceMapMedia(item.id, m, { role: 'map:depth', library: lib(a) })).toMatchObject({ attached: false, media: { mediaKey: m } });
    expect(await attachSurfaceMapMedia(item.id, m, { role: 'map:depth', library: lib(b) })).toEqual({ conflict: 'linked', attached: false });
    expect(await attachSurfaceMapMedia(item.id, m, { role: 'map:normals', library: lib(a) })).toEqual({ conflict: 'linked', attached: false });
    expect(await attachSurfaceMapMedia(item.id, plain, { role: 'map:depth', library: lib(a) })).toEqual({ conflict: 'held', attached: false });
    const [row] = await live(item.id, m);
    expect(row).toMatchObject({ role: 'map:depth', library: { derivedFrom: { mediaKey: a } } });
    expect((await live(item.id, plain))[0].role).toBeNull();

    // A check computed for another source never lands on the map.
    const check = { map: { ...row.library.map, check: { ok: false, reasons: ['x'] } } };
    const mapOf = { mediaKey: a, kind: 'reference', role: 'map:depth' };
    expect(await updateMediaLibrary(item.id, m, 'reference', check, { onlyIfMapOf: { ...mapOf, mediaKey: b } })).toBeNull();
    expect(await updateMediaLibrary(item.id, m, 'reference', check, { onlyIfMapOf: { ...mapOf, kind: 'portrait' } })).toBeNull();
    expect(await updateMediaLibrary(item.id, m, 'reference', check, { onlyIfMapOf: { ...mapOf, role: 'map:normals' } })).toBeNull();
    expect((await live(item.id, m))[0].library.map.check).toBeUndefined();
    await updateMediaLibrary(item.id, m, 'reference', check, { onlyIfMapOf: mapOf });
    expect((await live(item.id, m))[0].library.map.check).toEqual({ ok: false, reasons: ['x'] });
  });

  it('merges a check and a person\'s override under the lock, drops a lapsed override, and tells pickers which maps are usable', async () => {
    const item = await createIngredient({ id: `${P}-choice`, type: 'object', name: 'Chosen map', payload: {} });
    const [source, m] = [`${P}-choice-src.png`, `${P}-choice-map.png`];
    await attachMedia(item.id, source, 'reference');
    await attachSurfaceMapMedia(item.id, m, { role: 'map:depth', library: lib(source) });
    const only = { onlyIfMapOf: { mediaKey: source, kind: 'reference', role: 'map:depth' } };
    const write = (map) => updateMediaLibrary(item.id, m, 'reference', { map: { type: 'depth', ...map } }, only);
    const held = async () => (await listRecordsHoldingImage(source)).records.find((r) => r.ingredientId === item.id).maps[0];
    const verdict = { sourceKey: source, method: 'normalized-frame-v1', status: 'mismatch' };

    await write({ check: { ok: true, reasons: [] }, registration: { ...verdict, reasons: ['Shifted.'] } });
    expect(await held()).toMatchObject({ registration: 'mismatch', overridden: false, usable: false });
    expect((await write({ override: verdict })).library.map).toMatchObject({ source: { mode: 'existing' }, check: { ok: true }, override: verdict });
    expect(await held()).toMatchObject({ registration: 'mismatch', overridden: true, usable: true });
    // A late check that never saw the override keeps it while the verdict stands.
    expect((await write({ registration: { ...verdict, reasons: ['Again.'] } })).library.map.override).toEqual(verdict);
    expect((await write({ registration: { ...verdict, status: 'uncertain', reasons: [] } })).library.map.override).toBeUndefined();
    expect((await write({ registration: { ...verdict, reasons: [] } })).library.map.override).toBeUndefined();
    await write({ override: verdict });
    expect((await write({ override: null })).library.map.override).toBeUndefined();
  });

  it('adding an image that is already a map to its record keeps its map role and source', async () => {
    const item = await createIngredient({ id: `${P}-keep`, type: 'object', name: 'Keeps maps', payload: {} });
    const [a, m] = [`${P}-ka.png`, `${P}-km.png`];
    await attachMedia(item.id, a, 'reference');
    await attachSurfaceMapMedia(item.id, m, { role: 'map:depth', library: lib(a) });
    expect(await attachGeneratedMedia(item.id, m)).toMatchObject({ attached: false });
    expect(await live(item.id, m)).toEqual([expect.objectContaining({ kind: 'reference', role: 'map:depth', library: expect.objectContaining({ derivedFrom: { mediaKey: a, kind: 'reference' } }) })]);
  });
});

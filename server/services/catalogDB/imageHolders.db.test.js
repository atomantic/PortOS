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
const { attachMedia, detachMedia, listRecordsHoldingImage } = await import('./media.js');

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

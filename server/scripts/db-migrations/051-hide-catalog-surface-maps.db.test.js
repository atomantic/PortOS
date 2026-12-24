import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => ({}));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const { mockPathsDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  Object.assign(paths, mockPathsDataRoot({ prefix: 'surface-maps-migration-' }));
  return paths.makeProxy(await importOriginal());
});
vi.mock('../../services/sharing/peerSync.js', async () => (await import('../../lib/mockPathsDataRoot.js')).mockNoPeerSync());
vi.mock('../../services/mediaAssetIndex/index.js', () => ({ indexImage: async () => {} }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { checkHealth, ensureSchema, close, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const collections = await import('../../services/mediaCollections.js');
const { up } = await import('./051-hide-catalog-surface-maps.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('scripts/db-migrations/051-hide-catalog-surface-maps.db.test', health.connected, health.error);
if (ready) await ensureSchema();

const key = `smm-${randomUUID().slice(0, 8)}`;
const ids = [`cat-plc-${key}-a`, `cat-obj-${key}-b`];
const img = (name) => `${key}-${name}.png`;
const sidecar = (name) => join(PATHS.images, img(name).replace('.png', '.metadata.json'));
const hiddenOf = async (name) => (existsSync(sidecar(name)) ? JSON.parse(await readFile(sidecar(name), 'utf8')).hidden : undefined);
const refs = async (id) => (await collections.getCollection(id)).items.map((item) => item.ref).sort();
const add = (id, names) => collections.bulkUpdateCollectionItems(id, { add: names.map((name) => ({ kind: 'image', ref: img(name) })) });

afterAll(async () => {
  paths.cleanup();
  if (!ready) return;
  await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [ids]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ids]);
  await close();
});

describe.skipIf(!ready)('migration 051: hide existing catalog surface maps', () => {
  it('hides maps and unfiles them, leaving the person\'s own pictures and choices, and re-runs as a no-op', async () => {
    await query(`INSERT INTO catalog_ingredients (id, type, name, payload) VALUES
      ($1, 'place', 'Example Set', '{}'::jsonb), ($2, 'object', 'Example Prop', '{}'::jsonb)`, ids);
    const media = [
      [0, 'depth', 'map:depth', null], [0, 'gone', 'map:normals', null], [0, 'unhidden', 'map:mask', null],
      [0, 'cover', 'map:normals', null], [0, 'shared', 'map:depth', null], [1, 'shared', null, null],
      [0, 'chosen', 'map:normals', { map: { type: 'normals', source: { mode: 'existing' } } }],
      [0, 'photo', null, null],
    ];
    for (const [record, name, role, library] of media) {
      await query(`INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, role, library)
        VALUES ($1, $2, 'reference', $3, $4::jsonb)`, [ids[record], img(name), role, JSON.stringify(library ?? {})]);
    }
    await mkdir(PATHS.images, { recursive: true });
    for (const name of ['depth', 'unhidden', 'cover', 'shared', 'chosen', 'photo']) await writeFile(join(PATHS.images, img(name)), 'png');
    await writeFile(sidecar('unhidden'), JSON.stringify({ hidden: false }));

    const environments = await collections.findOrCreateCatalogTypeCollection('place');
    const universe = await collections.findOrCreateUniverseCollection({ universeId: key, universeName: 'Example World' });
    const own = await collections.createCollection({ name: 'Example Picks' });
    const all = ['photo', 'depth', 'gone', 'unhidden', 'cover', 'shared', 'chosen'];
    await add(environments.id, all);
    await add(universe.id, ['photo', 'depth']);
    await add(own.id, ['depth']);
    await collections.updateCollection(environments.id, { coverKey: `image:${img('cover')}` });

    await up({ query });

    expect(await Promise.all(['depth', 'cover', 'unhidden', 'shared', 'chosen', 'photo', 'gone'].map(hiddenOf)))
      .toEqual([true, true, false, undefined, undefined, undefined, undefined]);
    expect(await refs(environments.id)).toEqual(['chosen', 'cover', 'photo', 'shared'].map(img));
    expect((await collections.getCollection(environments.id)).coverKey).toBe(`image:${img('cover')}`);
    expect(await refs(universe.id)).toEqual([img('photo')]);
    expect(await refs(own.id)).toEqual([img('depth')]);

    const before = await collections.listCollections();
    await up({ query });
    expect(await collections.listCollections()).toEqual(before);
    expect(await hiddenOf('unhidden')).toBe(false);
  });
});

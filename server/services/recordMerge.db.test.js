/** A universe merge moves the catalog links for real: both stores run on PostgreSQL (portos_test). */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mockNoPeerSync, mockNoPeers, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-record-merge-db-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isFileBackend: () => false,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }) };
});
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());

const { checkHealth, ensureSchema, close, query } = await import('../lib/db.js');
const { requireDbOrSkip } = await import('../lib/dbTestGate.js');
const catalogDB = await import('./catalog/catalogDB.js');
const { projectToCanon } = await import('./catalog/catalogCanonProjection.js');
const { createUniverse, getUniverse } = await import('./universeBuilder.js');
const { mergeUniverses } = await import('./recordMerge.js');

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
let ready = health.connected;
if (ready) {
  await ensureSchema();
  ready = (await checkHealth()).hasCatalogSchema === true;
}
const runDb = requireDbOrSkip('services/recordMerge.db.test', ready, health.error || 'catalog schema not present');

const universeIds = new Set();
const ingredientIds = new Set();
const storyId = `story-${randomUUID()}`;
afterAll(async () => {
  if (ready) {
    await query('DELETE FROM fableloom_stories WHERE id = $1', [storyId]);
    for (const id of ingredientIds) await catalogDB.deleteIngredient(id, { hard: true });
    await query('DELETE FROM universes WHERE id = ANY($1)', [[...universeIds]]);
    await close();
  }
  cleanup();
});

async function linked(type, name, links) {
  const ingredient = await catalogDB.createIngredient({ type, name, payload: {} });
  ingredientIds.add(ingredient.id);
  for (const [universeId, role] of links) await catalogDB.linkIngredientToRef(ingredient.id, 'universe', universeId, role);
  return ingredient;
}
async function twins() {
  const name = `Example Universe ${randomUUID().slice(0, 8)}`;
  const survivor = await createUniverse({ name, ephemeral: true });
  universeIds.add(survivor.id);
  const loserId = (await createUniverse({ name, ephemeral: true })).id;
  universeIds.add(loserId);
  return { survivorId: survivor.id, loserId };
}
const linksOf = async (universeId) => (await query(`SELECT ingredient_id, role, deleted FROM catalog_ingredient_refs
  WHERE ref_kind = 'universe' AND ref_id = $1 ORDER BY ingredient_id, role`, [universeId])).rows;

describe.skipIf(!runDb)('mergeUniverses catalog links', () => {
  it('moves every link, ownership included, and a later Catalog edit reaches the kept universe', async () => {
    const { survivorId, loserId } = await twins();
    const { updateUniverse } = await import('./universeBuilder.js');
    const hero = await linked('character', 'Example Hero', [[loserId, 'owner'], [loserId, 'canon-character']]);
    const shared = await linked('idea', 'Example Idea', [[loserId, 'reference'], [survivorId, 'reference']]);
    await updateUniverse(loserId, () => ({ characters: [{ id: 'canon-hero', name: 'Example Hero', ingredientId: hero.id }] }));

    await mergeUniverses(survivorId, loserId);

    expect(await linksOf(survivorId)).toEqual([
      { ingredient_id: hero.id, role: 'canon-character', deleted: false }, { ingredient_id: hero.id, role: 'owner', deleted: false },
      { ingredient_id: shared.id, role: 'reference', deleted: false },
    ].sort((a, b) => a.ingredient_id.localeCompare(b.ingredient_id) || a.role.localeCompare(b.role)));
    expect((await linksOf(loserId)).map((row) => row.deleted)).toEqual([true, true, true]);
    await expect(getUniverse(loserId)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const renamed = await catalogDB.updateIngredient(hero.id, { name: 'Example Heroine' });
    expect(await projectToCanon(hero.id, renamed)).toMatchObject({ universes: 1, written: 1 });
    expect((await getUniverse(survivorId)).characters.map((entry) => entry.name)).toEqual(['Example Heroine']);
  });

  it('changes nothing while a story still uses the folded universe, and finishes once it does not', async () => {
    const { survivorId, loserId } = await twins();
    await linked('character', 'Example Guest', [[loserId, 'owner']]);
    await query("INSERT INTO fableloom_stories (id, name, universe_id, data) VALUES ($1, 'Example story', $2, '{}'::jsonb)", [storyId, loserId]);
    const read = async () => [await getUniverse(survivorId), await getUniverse(loserId), await linksOf(survivorId), await linksOf(loserId)];
    const before = await read();

    await expect(mergeUniverses(survivorId, loserId)).rejects.toMatchObject({ code: 'UNIVERSE_PRIMITIVES_IN_USE' });
    expect(await read()).toEqual(before);

    await query('DELETE FROM fableloom_stories WHERE id = $1', [storyId]);
    await mergeUniverses(survivorId, loserId);
    expect(await linksOf(survivorId)).toEqual(before[3]);
  });
});

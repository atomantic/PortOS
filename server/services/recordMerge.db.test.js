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
const storyId = `loom-${randomUUID()}`;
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

describe.skipIf(!runDb)('mergeSeries catalog links', () => {
  it('moves the cast of the folded series to the kept one', async () => {
    const { createSeries } = await import('./pipeline/series.js');
    const { mergeSeries } = await import('./recordMerge.js');
    const { survivorId: universeId } = await twins();
    const [kept, folded] = [await createSeries({ name: 'Example Series', universeId, ephemeral: true }), await createSeries({ name: 'Example Series', universeId, ephemeral: true })];
    try {
      const hero = await linked('character', 'Example Lead', []);
      await catalogDB.linkIngredientToRef(hero.id, 'series', folded.id, 'cast');
      expect((await mergeSeries(kept.id, folded.id)).cascade.linkedRecords).toEqual([{ label: 'Catalog link', count: 1 }]);
      expect((await catalogDB.listIngredientsForRef('series', kept.id)).map(({ ingredient, role }) => [ingredient.id, role])).toEqual([[hero.id, 'cast']]);
      expect(await catalogDB.listIngredientsForRef('series', folded.id)).toEqual([]);
    } finally {
      await query('DELETE FROM pipeline_series WHERE id = ANY($1)', [[kept.id, folded.id]]);
    }
  });
});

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

  it('moves the decks, worlds and continuity entries of the folded universe, and their shot bindings survive', async () => {
    const { survivorId, loserId } = await twins();
    const { createDeck, getDeck } = await import('./decks.js');
    const { getWorldProject, insertWorldProject, mutateWorldProject } = await import('./worldBuilder/store.js');
    const deck = await createDeck({ name: 'Example deck', kind: 'playing', universeId: loserId });
    const world = await insertWorldProject({ name: 'Example world', depthProvider: 'gemini' });
    const entryId = randomUUID();
    const projectId = `example-${randomUUID()}`;
    try {
      await mutateWorldProject(world.id, (current) => ({ ...current, style: { ...current.style, universeId: loserId } }));
      await query("INSERT INTO continuity_entities (id, scope_kind, scope_id, data) VALUES ($1, 'universe', $2, '{\"name\":\"Red coat\"}')", [entryId, loserId]);
      await query("INSERT INTO shot_continuity_bindings (project_kind, project_id, shot_id, entity_id, data) VALUES ('music-video', $1, 'shot-1', $2, '{}')", [projectId, entryId]);

      const { cascade } = await mergeUniverses(survivorId, loserId);

      expect(cascade.linkedRecords).toEqual([
        { label: 'card deck', count: 1 }, { label: 'world project', count: 1 }, { label: 'continuity entry', plural: 'continuity entries', count: 1 },
      ]);
      expect((await getDeck(deck.id)).universeId).toBe(survivorId);
      expect((await getWorldProject(world.id)).style.universeId).toBe(survivorId);
      expect((await query('SELECT scope_id FROM continuity_entities WHERE id = $1', [entryId])).rows).toEqual([{ scope_id: survivorId }]);
      expect((await query('SELECT shot_id FROM shot_continuity_bindings WHERE entity_id = $1', [entryId])).rows).toEqual([{ shot_id: 'shot-1' }]);
    } finally {
      await query('DELETE FROM continuity_entities WHERE id = $1', [entryId]);
      await query('DELETE FROM world_projects WHERE id = $1', [world.id]);
      await query('DELETE FROM deck_cards WHERE deck_id = $1', [deck.id]);
      await query('DELETE FROM decks WHERE id = $1', [deck.id]);
    }
  });

  it('moves the stories and voices of the folded universe, with the ids of the characters they name', async () => {
    const { survivorId, loserId } = await twins();
    const { updateUniverse } = await import('./universeBuilder.js');
    const { getVoiceProfile, sanitizeVoiceProfile, persistVoiceProfile } = await import('./voice/profiles.js');
    const { writeRaw, readRaw } = await import('./fableLoom/store.js');
    const { sanitizeLoom } = await import('./fableLoom/sanitize.js');
    await updateUniverse(survivorId, () => ({ characters: [{ id: 'chr-kept', name: 'Example Hero' }] }));
    await updateUniverse(loserId, () => ({ characters: [{ id: 'chr-folded', name: 'Example Hero' }, { id: 'chr-own', name: 'Example Guest' }] }));
    await writeRaw(storyId, sanitizeLoom({ id: storyId, name: 'Example story', universeId: loserId, protagonistCharacterId: 'chr-folded', episodes: [] }));
    const voice = async (universeId, characterId, status) => {
      const profile = sanitizeVoiceProfile({ id: randomUUID(), binding: { universeId, characterId }, kind: 'designed', engine: 'qwen3-tts', approval: { status } });
      await persistVoiceProfile(profile);
      return profile.id;
    };
    const kept = await voice(survivorId, 'chr-kept', 'approved');
    const second = await voice(loserId, 'chr-folded', 'approved');
    const guest = await voice(loserId, 'chr-own', 'approved');
    try {
      const { cascade } = await mergeUniverses(survivorId, loserId);
      expect(cascade.linkedRecords).toEqual([{ label: 'FableLoom story', plural: 'FableLoom stories', count: 1 }, { label: 'voice profile', count: 2 }]);
      expect(await readRaw(storyId)).toMatchObject({ universeId: survivorId, protagonistCharacterId: 'chr-kept' });
      const after = async (id) => { const { binding, approval } = await getVoiceProfile(id); return [binding, approval.status]; };
      expect(await after(kept)).toEqual([{ universeId: survivorId, characterId: 'chr-kept' }, 'approved']);
      expect(await after(second)).toEqual([{ universeId: survivorId, characterId: 'chr-kept' }, 'retired']);
      expect(await after(guest)).toEqual([{ universeId: survivorId, characterId: 'chr-own' }, 'approved']);
      await expect(getUniverse(loserId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await query('DELETE FROM voice_profiles WHERE id = ANY($1)', [[kept, second, guest]]);
    }
  });
});

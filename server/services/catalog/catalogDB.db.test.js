/**
 * Postgres-backed CRUD round-trip for the catalog data layer.
 *
 * This suite needs a live PostgreSQL instance with the catalog schema applied
 * (the same one `npm start` connects to). If no DB is reachable — the common
 * case in CI and on fresh checkouts — it SKIPS cleanly with a clear message
 * rather than failing red. When a DB IS reachable it exercises the full
 * scrap → ingredient → ref → source lifecycle and tears its rows back out so
 * the suite is repeatable.
 *
 * `instances.js` is left under the global vitest.setup.js mock (getPeers → [])
 * so no row created here fans out to live sync peers; nothing here exercises
 * the createUniverse/createSeries peerSync import path, so mockNoPeers alone
 * is sufficient per the AGENTS.md record-creating-tests rule.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { checkHealth, ensureSchema, close, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { setUserCatalogTypes } from '../../lib/catalog/catalogTypes.js';
import * as catalogDB from './catalogDB.js';

// Probe the DB ONCE at module load via top-level await, so the suite is
// registered with `describe.skipIf(!runDb)` below and the runner reports
// its tests as SKIPPED when Postgres is unreachable — rather than as
// zero-assertion green, which would silently mask a broken connection in CI.
let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    // ensureSchema is idempotent: creates the catalog tables when absent and
    // ALTERs an older DB (missing newer tombstone columns) up to current.
    await ensureSchema().catch(() => {});
    const recheck = await checkHealth().catch(() => ({ hasCatalogSchema: false }));
    if (recheck.hasCatalogSchema) dbReady = true;
    else skipReason = 'catalog schema not present (ensureSchema did not create catalog tables)';
  }
}
const runDb = requireDbOrSkip('services/catalog/catalogDB.db.test', dbReady, skipReason);

// Secondary guard for the (registered) tests: when the suite runs, dbReady is
// always true here, so this is a no-op; describe.skipIf is the real gate.
function requireDb() { return dbReady; }

// Track ids created across tests so end-of-suite cleanup hard-deletes them
// even when an assertion throws mid-test. Cleanup runs BEFORE the pool is
// closed (single afterAll, in order) so the deletes have a live connection.
const createdIngredientIds = new Set();
const createdScrapIds = new Set();

afterAll(async () => {
  if (!dbReady) return;
  for (const id of createdIngredientIds) {
    await catalogDB.deleteIngredient(id, { hard: true }).catch(() => {});
  }
  for (const id of createdScrapIds) {
    await catalogDB.deleteScrap(id, { hard: true }).catch(() => {});
  }
  await close();
});

// Pure helper — the type→series-role vocabulary (#1761). No DB, so it runs in
// the normal (non-test:db) suite and stays the single source of truth for the
// roles every remix target uses when attaching ingredients to a series.
describe('seriesRefRoleForType', () => {
  it('maps known types to canon roles and everything else to mentioned', () => {
    expect(catalogDB.seriesRefRoleForType('character')).toBe('cast');
    expect(catalogDB.seriesRefRoleForType('place')).toBe('canon-place');
    expect(catalogDB.seriesRefRoleForType('object')).toBe('canon-object');
    expect(catalogDB.seriesRefRoleForType('scene')).toBe('mentioned');
    expect(catalogDB.seriesRefRoleForType('idea')).toBe('mentioned');
    expect(catalogDB.seriesRefRoleForType('faction')).toBe('mentioned'); // user-defined
    expect(catalogDB.seriesRefRoleForType(undefined)).toBe('mentioned');
  });
});

// Pure helper — the type→Creative-Director-role vocabulary (#1808). No DB, so it
// runs in the normal suite and stays the single source of truth for the roles a
// CD remix uses when attaching ingredients to a project.
describe('cdRefRoleForType', () => {
  it('maps known types to CD roles and everything else to reference', () => {
    expect(catalogDB.cdRefRoleForType('character')).toBe('cast');
    expect(catalogDB.cdRefRoleForType('place')).toBe('location');
    expect(catalogDB.cdRefRoleForType('object')).toBe('prop');
    expect(catalogDB.cdRefRoleForType('scene')).toBe('scene');
    expect(catalogDB.cdRefRoleForType('idea')).toBe('reference');
    expect(catalogDB.cdRefRoleForType('faction')).toBe('reference'); // user-defined
    expect(catalogDB.cdRefRoleForType(undefined)).toBe('reference');
  });
});

describe.skipIf(!runDb)('catalogDB (Postgres CRUD round-trip)', () => {
  it('creates and reads back an ingredient with payload + tags', async () => {
    if (!requireDb('create/get ingredient')) return;
    const created = await catalogDB.createIngredient({
      type: 'character',
      name: '  Echo Saint  ',
      payload: { physicalDescription: 'A wiry figure in a long coat.', personality: 'Wry' },
      tags: ['noir', 'protagonist'],
    });
    createdIngredientIds.add(created.id);

    expect(created.id).toMatch(/^cat-chr-/);
    expect(created.name).toBe('Echo Saint'); // trimmed
    expect(created.type).toBe('character');
    expect(created.payload.physicalDescription).toContain('wiry figure');
    expect(created.tags).toEqual(['noir', 'protagonist']);
    expect(created.deleted).toBe(false);

    const fetched = await catalogDB.getIngredient(created.id);
    expect(fetched).not.toBeNull();
    expect(fetched.id).toBe(created.id);
    expect(fetched.name).toBe('Echo Saint');
    expect(fetched.payload.personality).toBe('Wry');
  });

  it('rejects an invalid type and a blank name', async () => {
    if (!requireDb('create validation')) return;
    await expect(catalogDB.createIngredient({ type: 'spaceship', name: 'X' }))
      .rejects.toThrow(/Invalid ingredient type/);
    await expect(catalogDB.createIngredient({ type: 'idea', name: '   ' }))
      .rejects.toThrow(/name is required/);
  });

  it('updates name/payload/tags in place and preserves untouched fields', async () => {
    if (!requireDb('update ingredient')) return;
    const created = await catalogDB.createIngredient({
      type: 'place',
      name: 'Old Harbor',
      payload: { description: 'Brine and rust.' },
      tags: ['coastal'],
    });
    createdIngredientIds.add(created.id);

    const updated = await catalogDB.updateIngredient(created.id, {
      name: 'New Harbor',
      tags: ['coastal', 'rebuilt'],
    });
    expect(updated.name).toBe('New Harbor');
    expect(updated.tags).toEqual(['coastal', 'rebuilt']);
    // payload untouched — only patched fields change
    expect(updated.payload.description).toBe('Brine and rust.');
  });

  it('soft-deletes so GET returns null but the row survives for sync', async () => {
    if (!requireDb('soft-delete ingredient')) return;
    // Capture the change-feed cursor BEFORE creating: on a populated live
    // catalog (>1000 prior changes) a 'since 0' page returns the OLDEST rows
    // and would miss this fresh tombstone. Querying since a recent cursor keeps
    // the just-deleted row inside the page.
    const { ingredients: cursor } = await catalogDB.getMaxSequences();
    const created = await catalogDB.createIngredient({ type: 'object', name: 'Brass Key' });
    createdIngredientIds.add(created.id);

    await catalogDB.deleteIngredient(created.id);
    const afterDelete = await catalogDB.getIngredient(created.id);
    expect(afterDelete).toBeNull();

    // The tombstone is still visible to the sync change-feed.
    const { items } = await catalogDB.getIngredientChangesSince(cursor, 1000);
    const tombstone = items.find((i) => i.id === created.id);
    expect(tombstone).toBeTruthy();
    expect(tombstone.deleted).toBe(true);
  });

  it('reviveDeletedIngredient un-deletes a soft-deleted row at the same id', async () => {
    if (!requireDb('revive ingredient')) return;
    const created = await catalogDB.createIngredient({
      type: 'concept', name: 'Entropy', payload: { summary: 'old' },
    });
    createdIngredientIds.add(created.id);
    await catalogDB.deleteIngredient(created.id);

    const revived = await catalogDB.reviveDeletedIngredient(created.id, {
      type: 'concept', name: 'Entropy', payload: { summary: 'new' }, tags: ['physics'],
    });
    expect(revived).not.toBeNull();
    expect(revived.deleted).toBe(false);
    expect(revived.payload.summary).toBe('new');

    // A fresh GET now succeeds (the row is active again).
    const fetched = await catalogDB.getIngredient(created.id);
    expect(fetched.tags).toEqual(['physics']);

    // Reviving a row that is NOT deleted returns null (no-op).
    const noop = await catalogDB.reviveDeletedIngredient(created.id, {
      type: 'concept', name: 'Entropy',
    });
    expect(noop).toBeNull();
  });

  it('lists by type and strips the embedding on the light path (but getIngredient returns it)', async () => {
    if (!requireDb('list by type')) return;
    // 768-dim to match the catalog_ingredients.embedding vector(768) column —
    // the row genuinely HAS an embedding, so a null on the list path proves the
    // light-column projection strips it (not merely an absent vector).
    const vec = Array.from({ length: 768 }, (_, i) => (i % 7) * 0.01);
    const scene = await catalogDB.createIngredient({
      type: 'scene', name: 'Rooftop Standoff', embedding: vec, embeddingModel: 'test-model',
    });
    createdIngredientIds.add(scene.id);

    const { items } = await catalogDB.listIngredients({ type: 'scene', limit: 200 });
    expect(items.every((i) => i.type === 'scene')).toBe(true);
    const listed = items.find((i) => i.id === scene.id);
    expect(listed).toBeTruthy();
    // Light list path omits the embedding column → null.
    expect(listed.embedding).toBeNull();

    // The full read returns the populated 768-vector — the divergence is the contract.
    const full = await catalogDB.getIngredient(scene.id);
    expect(Array.isArray(full.embedding)).toBe(true);
    expect(full.embedding).toHaveLength(768);
  });

  it('summary list projects locked, cover refs and bounded snippets for built-in and user types (#24921)', async () => {
    if (!requireDb('summary list')) return;
    setUserCatalogTypes([{ id: 'gadget24921', label: 'Gadget', primaryContentKey: 'blurb', fields: [{ key: 'blurb', kind: 'longtext', label: 'Blurb' }] }]);
    try {
      const prop = await catalogDB.createIngredient({ type: 'scene', name: 'Summary prop 24921', payload: { description: 'A short prop', locked: true, imageRefs: ['r1', 'r2'], lore: 'x'.repeat(4000), history: { a: 1 } } });
      const gadget = await catalogDB.createIngredient({ type: 'gadget24921', name: 'Summary gadget 24921', payload: { blurb: 'b'.repeat(900), secret: 'nope' } });
      createdIngredientIds.add(prop.id);
      createdIngredientIds.add(gadget.id);
      const { items } = await catalogDB.listIngredients({ ids: [prop.id, gadget.id], limit: 10, summary: true });
      const byId = new Map(items.map((i) => [i.id, i]));
      expect(byId.get(prop.id).payload).toEqual({ description: 'A short prop', locked: true, imageRefs: ['r1'] });
      expect(byId.get(gadget.id).payload).toEqual({ blurb: 'b'.repeat(300) });
      const full = await catalogDB.listIngredients({ ids: [prop.id], limit: 10 });
      expect(full.items[0].payload.lore).toHaveLength(4000);
    } finally {
      setUserCatalogTypes([]);
    }
  });

  it('lists by ids (batch fetch), excludes soft-deleted, and ignores type/tag (#1761)', async () => {
    if (!requireDb('list by ids')) return;
    const a = await catalogDB.createIngredient({ type: 'character', name: 'Batch Alpha', tags: ['hero'] });
    const b = await catalogDB.createIngredient({ type: 'place', name: 'Batch Beta' });
    const gone = await catalogDB.createIngredient({ type: 'object', name: 'Batch Gone' });
    createdIngredientIds.add(a.id);
    createdIngredientIds.add(b.id);
    createdIngredientIds.add(gone.id);
    await catalogDB.deleteIngredient(gone.id);

    // ids returns exactly the requested non-deleted rows...
    const { items } = await catalogDB.listIngredients({ ids: [a.id, b.id, gone.id, 'cat-missing'], limit: 200 });
    const got = new Set(items.map((i) => i.id));
    expect(got.has(a.id)).toBe(true);
    expect(got.has(b.id)).toBe(true);
    // ...and never the soft-deleted or unknown ids.
    expect(got.has(gone.id)).toBe(false);
    expect(got.has('cat-missing')).toBe(false);

    // ids takes precedence over type/tag — a mismatched type filter is ignored.
    const { items: precedence } = await catalogDB.listIngredients({
      ids: [a.id, b.id], type: 'object', tag: 'nonexistent', limit: 200,
    });
    expect(new Set(precedence.map((i) => i.id))).toEqual(new Set([a.id, b.id]));
  });

  it('links an ingredient to a ref, lists both directions, then soft-unlinks', async () => {
    if (!requireDb('ref link/unlink')) return;
    const ing = await catalogDB.createIngredient({ type: 'character', name: 'Linker McRef' });
    createdIngredientIds.add(ing.id);
    const refId = `series-${ing.id}`; // unique synthetic ref id

    await catalogDB.linkIngredientToRef(ing.id, 'series', refId, 'cast-character');

    const refs = await catalogDB.listRefsForIngredient(ing.id);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ refKind: 'series', refId, role: 'cast-character', deleted: false });

    const forRef = await catalogDB.listIngredientsForRef('series', refId);
    expect(forRef).toHaveLength(1);
    expect(forRef[0].ingredient.id).toBe(ing.id);
    expect(forRef[0].role).toBe('cast-character');

    await catalogDB.unlinkIngredientFromRef(ing.id, 'series', refId, 'cast-character');
    // Live list paths hide tombstoned links.
    expect(await catalogDB.listRefsForIngredient(ing.id)).toHaveLength(0);
    expect(await catalogDB.listIngredientsForRef('series', refId)).toHaveLength(0);
  });

  it('linkIngredientsToSeries batch-links a mixed set with type-mapped roles (#1761)', async () => {
    if (!requireDb('batch link to series')) return;
    const chr = await catalogDB.createIngredient({ type: 'character', name: 'Batch Mira' });
    const plc = await catalogDB.createIngredient({ type: 'place', name: 'Batch Foundry' });
    const scn = await catalogDB.createIngredient({ type: 'scene', name: 'Batch Opening' });
    [chr, plc, scn].forEach((i) => createdIngredientIds.add(i.id));
    const seriesId = `series-batch-${chr.id}`;

    const linked = await catalogDB.linkIngredientsToSeries(seriesId, [chr, plc, scn]);
    expect(linked).toHaveLength(3);

    const forRef = await catalogDB.listIngredientsForRef('series', seriesId);
    const roleById = Object.fromEntries(forRef.map((r) => [r.ingredient.id, r.role]));
    expect(roleById[chr.id]).toBe('cast');
    expect(roleById[plc.id]).toBe('canon-place');
    expect(roleById[scn.id]).toBe('mentioned');

    // Empty / id-less input is a no-op.
    expect(await catalogDB.linkIngredientsToSeries(seriesId, [])).toEqual([]);
  });

  it('linkIngredientsToCreativeDirector batch-links with creative-director ref_kind + CD roles (#1808)', async () => {
    if (!requireDb('batch link to CD project')) return;
    const chr = await catalogDB.createIngredient({ type: 'character', name: 'CD Mira' });
    const plc = await catalogDB.createIngredient({ type: 'place', name: 'CD Foundry' });
    const obj = await catalogDB.createIngredient({ type: 'object', name: 'CD Relic' });
    [chr, plc, obj].forEach((i) => createdIngredientIds.add(i.id));
    const projectId = `cd-batch-${chr.id}`;

    const linked = await catalogDB.linkIngredientsToCreativeDirector(projectId, [chr, plc, obj]);
    expect(linked).toHaveLength(3);

    const forRef = await catalogDB.listIngredientsForRef('creative-director', projectId);
    const roleById = Object.fromEntries(forRef.map((r) => [r.ingredient.id, r.role]));
    expect(roleById[chr.id]).toBe('cast');
    expect(roleById[plc.id]).toBe('location');
    expect(roleById[obj.id]).toBe('prop');

    // The ref is visible from the ingredient side too, under the reserved kind.
    const refs = await catalogDB.listRefsForIngredient(chr.id);
    expect(refs.some((r) => r.refKind === 'creative-director' && r.refId === projectId)).toBe(true);

    // Empty / id-less input is a no-op.
    expect(await catalogDB.linkIngredientsToCreativeDirector(projectId, [])).toEqual([]);
  });

  it('resolveIngredientsByIds dedupes, preserves pick order, and skips missing ids (#1808)', async () => {
    if (!requireDb('resolve ingredients by ids')) return;
    const a = await catalogDB.createIngredient({ type: 'character', name: 'Resolve A' });
    const b = await catalogDB.createIngredient({ type: 'place', name: 'Resolve B' });
    [a, b].forEach((i) => createdIngredientIds.add(i.id));

    // Pick order is b, a (reversed), with a duplicate and a nonexistent id mixed in.
    const resolved = await catalogDB.resolveIngredientsByIds([b.id, a.id, b.id, 'cat-does-not-exist']);
    expect(resolved.map((i) => i.id)).toEqual([b.id, a.id]);

    expect(await catalogDB.resolveIngredientsByIds([])).toEqual([]);
    expect(await catalogDB.resolveIngredientsByIds(null)).toEqual([]);
  });

  it('creates a scrap, links it as an ingredient source, and hydrates it back', async () => {
    if (!requireDb('scrap source link')) return;
    const scrap = await catalogDB.createScrap({
      title: 'Notebook page',
      rawText: 'A long coat, a longer memory.',
      sourceKind: 'paste',
    });
    createdScrapIds.add(scrap.id);
    expect(scrap.id).toMatch(/^cat-scrap-/);

    const ing = await catalogDB.createIngredient({ type: 'character', name: 'Sourced One' });
    createdIngredientIds.add(ing.id);

    await catalogDB.linkIngredientToSource(ing.id, scrap.id, { start: 0, end: 10 });

    const sources = await catalogDB.listSourcesForIngredient(ing.id);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ scrapId: scrap.id, ingredientId: ing.id });
    expect(sources[0].span).toEqual({ start: 0, end: 10 });

    const forScrap = await catalogDB.listSourcesForScrap(scrap.id);
    expect(forScrap.some((s) => s.ingredientId === ing.id)).toBe(true);

    const hydrated = await catalogDB.listScrapsForIngredient(ing.id);
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0].rawText).toContain('long coat');
  });

  it('listSourcesForIngredient joins the scrap title, and listSiblingIngredientsBySource finds co-extractions (#7617)', async () => {
    if (!requireDb('scrap title join + siblings')) return;
    const scrap = await catalogDB.createScrap({ title: 'Shared Notebook Page', rawText: 'Two ideas on one page.', sourceKind: 'paste' });
    createdScrapIds.add(scrap.id);
    const a = await catalogDB.createIngredient({ type: 'character', name: 'Sibling A' });
    const b = await catalogDB.createIngredient({ type: 'place', name: 'Sibling B' });
    const solo = await catalogDB.createIngredient({ type: 'idea', name: 'Solo Extraction' });
    [a, b, solo].forEach((i) => createdIngredientIds.add(i.id));
    await catalogDB.linkIngredientToSource(a.id, scrap.id);
    await catalogDB.linkIngredientToSource(b.id, scrap.id);

    // The title rides along with the source link — no second fetch needed.
    const sourcesA = await catalogDB.listSourcesForIngredient(a.id);
    expect(sourcesA).toHaveLength(1);
    expect(sourcesA[0].scrapTitle).toBe('Shared Notebook Page');

    // A's siblings on this scrap are B (not itself).
    const siblingsByScrap = await catalogDB.listSiblingIngredientsBySource(a.id, [scrap.id]);
    const siblingsForScrap = siblingsByScrap.get(scrap.id);
    expect(siblingsForScrap).toHaveLength(1);
    expect(siblingsForScrap[0]).toMatchObject({ id: b.id, name: 'Sibling B', type: 'place' });

    // A solo extraction (the only ingredient sourced from its scrap) has no
    // siblings — the caller renders no "From the same source" stub for it.
    const soloScrap = await catalogDB.createScrap({ title: 'Lone Page', rawText: 'Just one idea.', sourceKind: 'paste' });
    createdScrapIds.add(soloScrap.id);
    await catalogDB.linkIngredientToSource(solo.id, soloScrap.id);
    const soloSiblings = await catalogDB.listSiblingIngredientsBySource(solo.id, [soloScrap.id]);
    expect(soloSiblings.get(soloScrap.id)).toEqual([]);

    // An ingredient with no source scrap at all gets an empty map, not a crash.
    expect(await catalogDB.listSiblingIngredientsBySource(a.id, [])).toEqual(new Map());
  });

  it('createChunkedScrap stores one parent for short input and no children', async () => {
    if (!requireDb('chunked scrap short')) return;
    const parent = await catalogDB.createChunkedScrap({
      title: 'Short note',
      rawText: 'A single short paragraph that fits in one chunk.',
      sourceKind: 'paste',
    });
    createdScrapIds.add(parent.id);
    expect(parent.chunkIndex).toBe(0);
    expect(parent.parentScrapId).toBeNull();
    const children = await catalogDB.listChildScraps(parent.id);
    expect(children).toHaveLength(0);
  });

  it('createChunkedScrap splits a long paste into a parent + ordered children', async () => {
    if (!requireDb('chunked scrap long')) return;
    // 5 paragraphs well over the 12k cap so chunkRawText returns multiple slices.
    const para = 'lorem ipsum dolor sit amet '.repeat(200); // ~5400 chars
    const rawText = Array.from({ length: 5 }, (_, i) => `Para ${i}: ${para}`).join('\n\n');
    expect(rawText.length).toBeGreaterThan(12_000);

    const parent = await catalogDB.createChunkedScrap({
      title: 'Long paste',
      rawText,
      sourceKind: 'paste',
    });
    createdScrapIds.add(parent.id); // CASCADE drops children on cleanup

    // Parent holds the FULL text so the existing FTS index stays populated.
    expect(parent.chunkIndex).toBe(0);
    expect(parent.parentScrapId).toBeNull();
    expect(parent.rawText).toBe(rawText);

    const children = await catalogDB.listChildScraps(parent.id);
    expect(children.length).toBeGreaterThan(1);
    // chunk_index is 1..N in document order, parent_scrap_id points back.
    children.forEach((child, i) => {
      expect(child.chunkIndex).toBe(i + 1);
      expect(child.parentScrapId).toBe(parent.id);
    });
    // Lossless: concatenating child slices reproduces the original text.
    expect(children.map((c) => c.rawText).join('')).toBe(rawText);

    // The user-facing list hides child chunks — the parent appears, the
    // children do not (they're an internal extraction detail).
    const { rows } = await query('SELECT id FROM catalog_scraps WHERE deleted = false AND parent_scrap_id IS NULL');
    const listedIds = new Set(rows.map((s) => s.id));
    expect(listedIds.has(parent.id)).toBe(true);
    for (const child of children) {
      expect(listedIds.has(child.id), `child ${child.id} leaked into the top-level scrap list`).toBe(false);
    }
  });

  it('patching a chunked parent rawText rebuilds its children from the new text', async () => {
    if (!requireDb('rechunk on patch')) return;
    const para = 'lorem ipsum dolor sit amet '.repeat(200); // ~5400 chars
    const rawText = Array.from({ length: 5 }, (_, i) => `Para ${i}: ${para}`).join('\n\n');
    const parent = await catalogDB.createChunkedScrap({ title: 'Editable', rawText, sourceKind: 'paste' });
    createdScrapIds.add(parent.id);
    const firstChildIds = (await catalogDB.listChildScraps(parent.id)).map((c) => c.id);
    expect(firstChildIds.length).toBeGreaterThan(1);

    // Edit the parent text → children must be rebuilt from the NEW corpus.
    const newText = Array.from({ length: 6 }, (_, i) => `Edited ${i}: ${para}`).join('\n\n');
    const updated = await catalogDB.updateScrap(parent.id, { rawText: newText });
    expect(updated.rawText).toBe(newText);

    const children = await catalogDB.listChildScraps(parent.id);
    // Fresh children (old ones tombstoned, not returned) and they reassemble the NEW text.
    expect(children.map((c) => c.rawText).join('')).toBe(newText);
    for (const oldId of firstChildIds) {
      expect(children.some((c) => c.id === oldId), `stale child ${oldId} still live`).toBe(false);
    }
  });

  it('soft-deleting a chunked parent soft-deletes its children too', async () => {
    if (!requireDb('soft delete cascade')) return;
    const para = 'lorem ipsum dolor sit amet '.repeat(200);
    const rawText = Array.from({ length: 5 }, (_, i) => `Para ${i}: ${para}`).join('\n\n');
    const parent = await catalogDB.createChunkedScrap({ title: 'Deletable', rawText, sourceKind: 'paste' });
    createdScrapIds.add(parent.id);
    const childIds = (await catalogDB.listChildScraps(parent.id)).map((c) => c.id);
    expect(childIds.length).toBeGreaterThan(1);

    await catalogDB.deleteScrap(parent.id); // soft delete (the API path)

    // No live children remain — they don't leak to peers as orphaned live rows.
    expect(await catalogDB.listChildScraps(parent.id)).toHaveLength(0);
    expect(await catalogDB.getScrap(parent.id)).toBeNull();
  });

  it('exportSliceForRef bundles ingredients + scraps + refs for a ref', async () => {
    if (!requireDb('export slice')) return;
    const ing = await catalogDB.createIngredient({
      type: 'character', name: 'Bundled Hero', payload: { role: 'lead' },
    });
    createdIngredientIds.add(ing.id);
    const refId = `work-${ing.id}`;
    await catalogDB.linkIngredientToRef(ing.id, 'work', refId, 'cast-character');
    const scrap = await catalogDB.createScrap({ rawText: 'Origin notes.' });
    createdScrapIds.add(scrap.id);
    await catalogDB.linkIngredientToSource(ing.id, scrap.id);

    const bundle = await catalogDB.exportSliceForRef('work', refId);
    expect(bundle.version).toBe(1);
    expect(bundle.ref).toEqual({ kind: 'work', id: refId });
    expect(bundle.ingredients).toHaveLength(1);
    const exported = bundle.ingredients[0];
    expect(exported.id).toBe(ing.id);
    expect(exported.roleForExportedRef).toBe('cast-character');
    expect(exported.scraps).toHaveLength(1);
    // Embedding is stripped from the export.
    expect(exported.embedding).toBeUndefined();
  });

  it('getCatalogStats reflects created rows', async () => {
    if (!requireDb('catalog stats')) return;
    const ing = await catalogDB.createIngredient({ type: 'idea', name: 'Stat Idea' });
    createdIngredientIds.add(ing.id);
    const stats = await catalogDB.getCatalogStats();
    expect(typeof stats.total).toBe('number');
    expect(stats.byType.idea).toBeGreaterThanOrEqual(1);
  });

  it('getMaxSequences returns numeric-string cursors for every table', async () => {
    if (!requireDb('max sequences')) return;
    const seqs = await catalogDB.getMaxSequences();
    for (const key of ['ingredients', 'scraps', 'sources', 'refs']) {
      expect(seqs[key]).toMatch(/^\d+$/);
    }
  });

  it('hybridSearchIngredients finds an ingredient by FTS, filters by type, and shapes RRF results', async () => {
    if (!requireDb('hybrid search')) return;
    const nonce = `zorblax${Date.now()}`; // unique token so FTS matches only our row
    const ing = await catalogDB.createIngredient({
      type: 'character', name: `Captain ${nonce}`,
      payload: { physicalDescription: `a weathered ${nonce} smuggler` },
    });
    createdIngredientIds.add(ing.id);

    // FTS-only path (no embedding) — the unique token matches exactly one row.
    const hits = await catalogDB.hybridSearchIngredients(nonce, null, { limit: 5 });
    const found = hits.find((h) => h.ingredient.id === ing.id);
    expect(found).toBeTruthy();
    expect(found.rrfScore).toBeGreaterThan(0);
    expect(found.searchMethod).toBe('fts'); // no embedding supplied → fts-only

    // type filter excludes the character row when searching a different type.
    const placeHits = await catalogDB.hybridSearchIngredients(nonce, null, { type: 'place', limit: 5 });
    expect(placeHits.some((h) => h.ingredient.id === ing.id)).toBe(false);

    // Empty query + no embedding → no signal → empty result (no throw).
    expect(await catalogDB.hybridSearchIngredients('', null, { limit: 5 })).toEqual([]);
  });

  // --- bible-type payload sanitization (array-editor hardening) -----------
  // character/place/object payloads run through their storyBible sanitizer
  // before persist so the structured array editors can't land malformed rows
  // and the catalog↔canon projection round-trip stays shape-stable. idea/scene/
  // concept (and user-defined types) pass through UNCHANGED.

  it('sanitizes a character payload on create: drops a stats row missing label, caps palette + aliases', async () => {
    if (!requireDb('bible create sanitize')) return;
    const created = await catalogDB.createIngredient({
      type: 'character',
      name: 'Sanitize Me',
      payload: {
        // a stat with no `label` is dropped by sanitizeStat; the labeled one stays
        stats: [{ value: 'no-label-so-dropped' }, { label: 'Logic', value: '9' }],
        // 13 colors → capped to COLORS_PER_PALETTE_MAX (12)
        colorPalette: Array.from({ length: 13 }, (_, i) => ({ name: `c${i}`, hex: '#000000' })),
        // 13 aliases → capped to ALIASES_PER_ENTRY_MAX (12)
        aliases: Array.from({ length: 13 }, (_, i) => `alias-${i}`),
      },
    });
    createdIngredientIds.add(created.id);

    expect(created.payload.stats).toHaveLength(1);
    expect(created.payload.stats[0].label).toBe('Logic');
    expect(created.payload.stats[0].value).toBe('9');
    expect(created.payload.colorPalette).toHaveLength(12);
    expect(created.payload.aliases).toHaveLength(12);
  });

  it('sanitizes a character payload on update too', async () => {
    if (!requireDb('bible update sanitize')) return;
    const created = await catalogDB.createIngredient({ type: 'character', name: 'Update Sanitize' });
    createdIngredientIds.add(created.id);

    const updated = await catalogDB.updateIngredient(created.id, {
      payload: {
        stats: [{ value: 'orphan' }, { label: 'Speed', value: 'fast' }],
        aliases: Array.from({ length: 20 }, (_, i) => `a${i}`),
      },
    });
    expect(updated.payload.stats).toHaveLength(1);
    expect(updated.payload.stats[0].label).toBe('Speed');
    expect(updated.payload.aliases).toHaveLength(12);
  });

  it('does NOT sanitize idea/scene/concept payloads through a storyBible sanitizer', async () => {
    if (!requireDb('light type passthrough')) return;
    const created = await catalogDB.createIngredient({
      type: 'idea',
      name: 'Passthrough Idea',
      payload: {
        // These keys are NOT in any bible shape — a bible sanitizer would drop
        // them. They must survive verbatim for non-bible types.
        summary: 'a thought',
        arbitraryField: 'kept',
        stats: [{ value: 'no-label-kept-because-not-sanitized' }],
      },
    });
    createdIngredientIds.add(created.id);
    expect(created.payload.arbitraryField).toBe('kept');
    expect(created.payload.summary).toBe('a thought');
    // stats survives verbatim (not run through sanitizeStat) — the orphan row stays.
    expect(created.payload.stats).toHaveLength(1);
  });

  it('does NOT sanitize a user-defined type payload (no storyBible coercion)', async () => {
    if (!requireDb('user type passthrough')) return;
    // Register a runtime user type, create a row of it, assert its arbitrary
    // payload survives verbatim, then clear the registry so the suite is hermetic.
    setUserCatalogTypes([{ id: 'gadget', label: 'Gadget', fields: [{ key: 'spec', kind: 'string' }] }]);
    try {
      const created = await catalogDB.createIngredient({
        type: 'gadget',
        name: 'Sonic Driver',
        payload: { spec: 'reverses polarity', stats: [{ value: 'orphan-kept' }] },
      });
      createdIngredientIds.add(created.id);
      expect(created.payload.spec).toBe('reverses polarity');
      // A storyBible sanitizer would have dropped the label-less stat; a user
      // type must NOT be coerced, so it survives.
      expect(created.payload.stats).toHaveLength(1);
    } finally {
      setUserCatalogTypes([]);
    }
  });
});

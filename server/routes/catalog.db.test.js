/**
 * Route-level Postgres integration tests for the catalog HTTP contract.
 *
 * Covers the producer↔consumer seams that the parser/DB unit tests don't reach:
 *   - POST /bulk-import persists round-tripped `### Scraps` into catalog_scraps
 *     + catalog_ingredient_sources rows in the same transaction.
 *   - POST /bulk-import recreates an export bundle's ref link from `bundleRef`
 *     when no `defaults.*Ref` overrides it, honoring per-row `roleForExportedRef`.
 *   - POST /ingredients/:id/revisions/:revisionId/restore restores the revision's
 *     payload VERBATIM, preserving its captured `payload.schemaVersion`, and
 *     records the restore as a new (auditable) revision.
 *
 * Needs a live Postgres with the catalog schema (same probe as
 * services/catalog/catalogDB.db.test.js); SKIPS cleanly when unreachable. Embeddings are
 * mocked so the route never reaches an AI provider.
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import express from '../lib/http/index.js';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { checkHealth, ensureSchema, close, query, withTransaction, POOL_CONFIG } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { toPgJson } from '../lib/pgJson.js';
import { extractImageProvenanceRefs } from '../services/mediaAssetIndex/logic.js';

// Universe canon writes use the same disposable PostgreSQL as catalog rows.
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isFileBackend: () => false,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }) };
});

// Mock embeddings — the bulk-import + restore routes call these; we don't want a
// network round-trip and the assertions never inspect the vector.
vi.mock('../services/embeddings.js', () => ({
  embedBatch: vi.fn(async (seeds) => (seeds || []).map(() => ({ embedding: null, model: null }))),
  ingredientEmbedSeed: vi.fn((e) => e),
  embedIngredient: vi.fn(async () => ({})),
}));

vi.mock('../services/instanceIdentity.js', async (importOriginal) => ({
  ...await importOriginal(),
  getInstanceId: async () => 'catalog-route-test-local',
}));

// Only keys under this test's prefix resolve as library images; everything
// else keeps the real resolver.
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveImageInputPath: (key, ...rest) => (String(key).startsWith('generated-route-')
    ? `/example/images/${key}` : actual.resolveImageInputPath(key, ...rest)) };
});

const catalogDB = await import('../services/catalog/catalogDB.js');
const { rowToIngredient } = await import('../services/catalogDB/shared.js');
const router = (await import('./catalog.js')).default;

// Probe the DB ONCE at module load (top-level await) so describe.skipIf reports
// SKIPPED rather than zero-assertion green when Postgres is unreachable.
let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const recheck = await checkHealth().catch(() => ({ hasCatalogSchema: false }));
    if (recheck.hasCatalogSchema) dbReady = true;
    else skipReason = 'catalog schema not present';
  }
}
const runDb = requireDbOrSkip('routes/catalog.db.test', dbReady, skipReason);

function makeApp() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use('/api/catalog', router);
  app.use(errorMiddleware);
  return app;
}

// Per-run nonce so seeded names/refs can't collide with residue left by a
// prior aborted run (cleanup hard-deletes by id, but a unique nonce keeps the
// assertions and any leftover rows unambiguous).
const NONCE = Date.now();

const createdIngredientIds = new Set();
const createdScrapIds = new Set();
const receiptKeys = new Set();
const relatedImageKeys = new Set();
const mergeIds = new Set();

afterAll(async () => {
  if (!dbReady) return;
  await query('DELETE FROM media_assets WHERE media_key = ANY($1::text[])', [[...relatedImageKeys]]);
  await query('DELETE FROM catalog_commit_receipts WHERE operation_key = ANY($1::uuid[])', [[...receiptKeys]]);
  await query('DELETE FROM catalog_ingredient_merges WHERE id = ANY($1::text[])', [[...mergeIds]]);
  for (const id of createdIngredientIds) {
    await catalogDB.deleteIngredient(id, { hard: true }).catch(() => {});
  }
  for (const id of createdScrapIds) {
    await catalogDB.deleteScrap(id, { hard: true }).catch(() => {});
  }
  await close();
});

describe.skipIf(!runDb)('GET /api/catalog/ingredients summary payloads (#24921)', () => {
  it('projects compact payloads by default and keeps full payloads for ?view=full, ?ids= and detail', async () => {
    const bulky = { lore: 'w'.repeat(5000), history: { x: 'y'.repeat(5000) }, notes: 'n'.repeat(5000) };
    const ing = await catalogDB.createIngredient({
      type: 'scene', name: `Summary probe ${NONCE}`,
      payload: { ...bulky, description: `  Spacious   hall ${'d'.repeat(2000)}`, locked: false, primaryImageRef: 'img-1', imageRefs: ['img-1', 'img-2'] },
    });
    createdIngredientIds.add(ing.id);
    const app = makeApp();
    const find = (res) => res.body.items.find((i) => i.id === ing.id);

    const summary = find(await request(app).get(`/api/catalog/ingredients?type=scene&q=${encodeURIComponent(`Summary probe ${NONCE}`)}`));
    expect(summary.payload).toMatchObject({ locked: false, primaryImageRef: 'img-1', imageRefs: ['img-1'] });
    expect(summary.payload.description).toHaveLength(1000);
    expect(summary.payload.notes).toHaveLength(300);
    for (const key of ['lore', 'history']) expect(summary.payload).not.toHaveProperty(key);

    const full = find(await request(app).get(`/api/catalog/ingredients?type=scene&view=full&q=${encodeURIComponent(`Summary probe ${NONCE}`)}`));
    expect(full.payload.lore).toHaveLength(5000);
    const byId = (await request(app).get(`/api/catalog/ingredients?ids=${ing.id}`)).body.items[0];
    expect(byId.payload.history.x).toHaveLength(5000);
    const detail = await request(app).get(`/api/catalog/ingredients/${ing.id}`);
    expect(detail.body.payload.lore).toHaveLength(5000);

    expect((await request(app).get('/api/catalog/ingredients?view=bogus')).status).toBe(400);
  });

  it('returns short picker rows with the picture key for a record\'s links, and limits a list to several types', async () => {
    const refId = `test-ref-summary-${NONCE}`;
    const name = `Ref summary probe ${NONCE}`;
    const ing = await catalogDB.createIngredient({
      type: 'object', name, payload: { description: 'd'.repeat(2000), aliases: ['Spare lamp'] },
    });
    createdIngredientIds.add(ing.id);
    await catalogDB.linkIngredientToRef(ing.id, 'series', refId, 'prop');
    await catalogDB.attachMedia(ing.id, 'example-ref-summary.png', 'portrait');
    const app = makeApp();

    const res = await request(app).get(`/api/catalog/refs/series/${refId}/ingredients?view=summary`);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ role: 'prop', ingredient: { id: ing.id, thumbnailKey: 'example-ref-summary.png', payload: { aliases: ['Spare lamp'] } } });
    expect(res.body[0].ingredient.payload.description).toHaveLength(1000);
    const full = await request(app).get(`/api/catalog/refs/series/${refId}/ingredients`);
    expect(full.body[0].ingredient.payload.description).toHaveLength(2000);

    const search = (types) => request(app).get(`/api/catalog/ingredients?types=${types}&q=${encodeURIComponent(name)}`);
    expect((await search('character,object')).body.items.map((i) => i.id)).toEqual([ing.id]);
    expect((await search('character,place')).body.items).toEqual([]);
    expect((await search('character,bogus')).status).toBe(400);
  });
});

describe.skipIf(!runDb)('music-video description limit on catalog edits', () => {
  it('rejects a new overlong linked description while allowing unrelated legacy edits and a shorter repair', async () => {
    const long = 'x'.repeat(1001);
    const ing = await catalogDB.createIngredient({ type: 'object', name: 'Example prop', payload: { description: long } });
    createdIngredientIds.add(ing.id);
    await catalogDB.linkIngredientToRef(ing.id, 'music-video', `mv-example-${NONCE}`, 'prop');
    const unchanged = await request(makeApp()).patch(`/api/catalog/ingredients/${ing.id}`).send({ name: 'Renamed prop', payload: { ...ing.payload } });
    expect(unchanged.status).toBe(200);
    const overlong = await request(makeApp()).patch(`/api/catalog/ingredients/${ing.id}`).send({ payload: { ...ing.payload, description: `${long}x` } });
    expect(overlong.status).toBe(400);
    expect((await catalogDB.getIngredient(ing.id)).payload.description).toBe(long);
    const repaired = await request(makeApp()).patch(`/api/catalog/ingredients/${ing.id}`).send({ payload: { ...ing.payload, description: 'Short description' } });
    expect(repaired.status).toBe(200);
    expect(repaired.body.payload.description).toBe('Short description');
  });
});

describe.skipIf(!runDb)('restoring a deleted ingredient (#28381)', () => {
  it('brings back the item with its picture, tag, universe link and history unchanged', async () => {
    const ing = await catalogDB.createIngredient({ type: 'character', name: 'Restorable example', payload: { description: 'Example text' }, tags: [`keep-${NONCE}`] });
    createdIngredientIds.add(ing.id);
    await catalogDB.attachMedia(ing.id, 'example-restore.png', 'portrait');
    await catalogDB.linkIngredientToRef(ing.id, 'universe', `universe-restore-${NONCE}`, 'owner');
    const app = makeApp();
    const snapshot = async () => {
      const { updatedAt, syncSequence, deleted, deletedAt, ...item } = await catalogDB.getIngredient(ing.id);
      return { item, media: await catalogDB.listMediaForIngredient(ing.id), refs: await catalogDB.listRefsForIngredient(ing.id),
        revisions: await catalogDB.listIngredientRevisions(ing.id) };
    };
    const before = await snapshot();
    expect([before.media.length, before.refs.length, before.item.tags.length]).toEqual([1, 1, 1]);
    const listed = async () => (await request(app).get('/api/catalog/ingredients/deleted?limit=200')).body.items.find((item) => item.id === ing.id);
    const restore = (id) => request(app).post(`/api/catalog/ingredients/${id}/restore`);

    expect((await restore(ing.id)).status).toBe(409);
    expect((await restore(`missing-${NONCE}`)).status).toBe(404);
    expect((await request(app).delete(`/api/catalog/ingredients/${ing.id}`)).status).toBe(204);
    expect(await listed()).toMatchObject({ name: 'Restorable example', type: 'character', deletedAt: expect.any(String) });
    expect((await request(app).get('/api/catalog/ingredients/deleted?limit=0')).status).toBe(400);

    const restored = await restore(ing.id);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id: ing.id, deleted: false, deletedAt: null });
    expect(await snapshot()).toEqual(before);
    expect(await listed()).toBeUndefined();
  });

  it('reaches a machine that already applied the delete', async () => {
    const ing = await catalogDB.createIngredient({ type: 'object', name: 'Synced example prop' });
    createdIngredientIds.add(ing.id);
    const wire = async () => rowToIngredient((await query('SELECT * FROM catalog_ingredients WHERE id = $1', [ing.id])).rows[0]);
    await catalogDB.deleteIngredient(ing.id);
    const tombstone = await wire();
    await catalogDB.restoreIngredient(ing.id);
    const restored = await wire();
    expect(BigInt(restored.syncSequence)).toBeGreaterThan(BigInt(tombstone.syncSequence));

    // Stand in for the peer: its copy of the row is the applied tombstone.
    await catalogDB.deleteIngredient(ing.id, { hard: true });
    await catalogDB.upsertIngredientFromPeer(tombstone);
    expect(await catalogDB.getIngredient(ing.id)).toBeNull();
    expect((await catalogDB.upsertIngredientFromPeer(restored)).applied).toBe(true);
    expect(await catalogDB.getIngredient(ing.id)).toMatchObject({ name: 'Synced example prop', deleted: false });
    expect((await catalogDB.upsertIngredientFromPeer(tombstone)).applied).toBe(false);
  });
});

describe.skipIf(!runDb)('catalog ingredient links', () => {
  it('only links live ingredients', async () => {
    const deleted = await catalogDB.createIngredient({ type: 'object', name: 'Deleted example prop' });
    const live = await catalogDB.createIngredient({ type: 'object', name: 'Live example prop' });
    createdIngredientIds.add(deleted.id);
    createdIngredientIds.add(live.id);
    await catalogDB.deleteIngredient(deleted.id);

    const app = makeApp();
    const body = { refKind: 'music-video', refId: randomUUID(), role: 'prop' };
    for (const id of [randomUUID(), deleted.id]) {
      const response = await request(app).post(`/api/catalog/ingredients/${id}/link`).send(body);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
    }
    const links = () => query('SELECT ingredient_id FROM catalog_ingredient_refs WHERE ref_id = $1', [body.refId]);
    expect((await links()).rows).toEqual([]);

    const saved = await request(app).post(`/api/catalog/ingredients/${live.id}/link`).send(body);
    expect(saved.status).toBe(201);
    expect((await links()).rows).toEqual([{ ingredient_id: live.id }]);
  });
});

describe.skipIf(!runDb)('GET /api/catalog/ingredients/:id/related-images', () => {
  it('reports old and new CLI driver inputs as unverified while preserving direct-provider provenance', async () => {
    const prefix = `related-codex-${NONCE}-`;
    const primary = `${prefix}source.png`;
    const ing = await catalogDB.createIngredient({ type: 'place', name: 'Example reference', payload: { primaryImageRef: primary, imageRefs: [primary], locked: true } });
    createdIngredientIds.add(ing.id);
    expect(ing.payload.primaryImageRef).toBe(primary);
    for (const [suffix, mode, inputProvenance] of [
      ['old', 'codex', 'provider-inputs'], ['new', 'codex', 'cli-attachments'], ['grok', 'grok', 'provider-inputs'],
      ['agy', 'agy', 'cli-requested'], ['other', 'fal', 'provider-inputs'],
    ]) {
      const filename = `${prefix}${suffix}.png`;
      const key = `image:${filename}`;
      relatedImageKeys.add(key);
      await query('INSERT INTO media_assets (media_key, kind, ref, data, provenance_refs, created_at) VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6)',
        [key, 'image', filename, toPgJson({ mode, inputProvenance, referenceImageFilenames: [primary] }), [primary], '2026-01-01T00:00:00.000Z']);
    }
    const result = await request(makeApp()).get(`/api/catalog/ingredients/${ing.id}/related-images`);
    expect(result.status).toBe(200);
    expect(result.body.items.map(item => [item.filename, item.provenanceStatus])).toEqual([
      [`${prefix}agy.png`, 'provider-use-unverified'],
      [`${prefix}grok.png`, 'provider-use-unverified'],
      [`${prefix}new.png`, 'provider-use-unverified'],
      [`${prefix}old.png`, 'provider-use-unverified'],
      [`${prefix}other.png`, 'recorded'],
    ]);
  });

  it('pages only direct image provenance, excluding displayed, hidden, malformed and unrelated assets', async () => {
    const prefix = `related-${NONCE}-`;
    const primary = `${prefix}cover.png`;
    const attached = `${prefix}attached.png`;
    const ing = await catalogDB.createIngredient({ type: 'place', name: 'Example room', payload: { primaryImageRef: primary, imageRefs: [primary], locked: true } });
    createdIngredientIds.add(ing.id);
    await catalogDB.attachMedia(ing.id, attached, 'reference');
    const rows = [
      ['a', { referenceImageFilenames: [primary], inputProvenance: 'provider-inputs', prompt: 'private prompt' }],
      ['b', { cleanedFrom: attached }],
      ['c', { initImageFilename: primary }],
      ['d', { inputProvenance: 'provider-inputs', referenceImageFilenames: ['other-input.png'],
        visualConditioning: { assets: [{ filename: primary }], status: 'degraded' } }],
      ['e', { requestedInputImages: [{ role: 'referenceImages', filename: primary }] }],
      ['f', { inputProvenance: 'provider-inputs', requestedInputImages: [{ filename: primary }], omittedInputImages: [{ filename: primary }] }],
      ['omitted', { visualConditioning: { assets: [], omitted: [{ filename: primary }] } }],
      ['bad-compiled', { visualConditioning: { assets: { filename: primary } } }],
      ['hidden', { referenceImageFilenames: [primary], hidden: true }],
      ['unrelated', { prompt: primary, universeId: 'shared-example-universe' }],
      ['malformed', { referenceImageFilenames: { [primary]: true } }],
      ['nested-only', { referenceImageFilenames: [`${prefix}a.png`] }],
      ['cover', { referenceImageFilenames: [attached] }],
      ['attached', { upscaledFrom: primary }],
    ];
    for (const [suffix, data] of rows) {
      const filename = `${prefix}${suffix}.png`;
      const key = `image:${filename}`;
      const record = { filename, createdAt: '2026-01-01T00:00:00.000Z', ...data };
      relatedImageKeys.add(key);
      await query('INSERT INTO media_assets (media_key, kind, ref, data, provenance_refs, created_at) VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6)',
        [key, 'image', filename, JSON.stringify(record), extractImageProvenanceRefs(record), '2026-01-01T00:00:00.000Z']);
    }
    const url = `/api/catalog/ingredients/${ing.id}/related-images`;
    const first = await request(makeApp()).get(`${url}?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 6, limit: 2, offset: 0 });
    expect(first.body.items.map(item => [item.filename, item.association])).toEqual([
      [`${prefix}a.png`, 'reference-input'], [`${prefix}b.png`, 'derived-image'],
    ]);
    expect(first.body.items[0]).not.toHaveProperty('prompt');
    expect(first.body.items[0].provenanceStatus).toBe('recorded');
    // A stale index entry retains its recorded association but is explicit
    // about absent bytes; the response must not silently claim a valid asset.
    expect(first.body.items[0].missing).toBe(true);
    const next = await request(makeApp()).get(`${url}?limit=2&offset=2`);
    expect(next.body.items.map(item => item.filename)).toEqual([`${prefix}c.png`, `${prefix}d.png`]);
    expect(next.body.items[0].provenanceStatus).toBe('legacy-unverified');
    // A marker for OTHER supplied inputs must not upgrade this compiled-only
    // association to confirmed provider input.
    expect(next.body.items[1]).toMatchObject({ association: 'compiled-reference', provenanceStatus: 'provider-use-unverified' });
    const requested = await request(makeApp()).get(`${url}?limit=2&offset=4`);
    expect(requested.body.items.map(item => [item.association, item.provenanceStatus])).toEqual([
      ['requested-reference', 'provider-use-unverified'], ['requested-reference', 'not-supplied'],
    ]);
    expect((await request(makeApp()).get(`${url}?offset=20`)).body).toMatchObject({ items: [], total: 6 });
    expect((await request(makeApp()).get(`${url}?limit=101`)).status).toBe(400);
    expect((await request(makeApp()).get(`${url}?offset=-1`)).status).toBe(400);
    expect((await request(makeApp()).get('/api/catalog/ingredients/nonexistent/related-images')).status).toBe(404);
    expect((await catalogDB.getIngredient(ing.id)).payload).toEqual(ing.payload);
  });

  it('finds renders conditioned by legacy and variant sheets even without a portrait', async () => {
    const prefix = `related-sheet-${NONCE}-`;
    const ing = await catalogDB.createIngredient({ type: 'character', name: 'Example sheet character', payload: {
      referenceSheetImageRef: `${prefix}legacy.png`, referenceSheets: { profile: `${prefix}profile.png` }, locked: true,
    } });
    createdIngredientIds.add(ing.id);
    for (const suffix of ['legacy', 'profile']) {
      const filename = `${prefix}${suffix}-render.png`;
      const key = `image:${filename}`;
      relatedImageKeys.add(key);
      await query('INSERT INTO media_assets (media_key, kind, ref, data, provenance_refs, created_at) VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6)',
        [key, 'image', filename, JSON.stringify({ referenceImageFilenames: [`${prefix}${suffix}.png`] }), [`${prefix}${suffix}.png`], '2026-01-01T00:00:00.000Z']);
    }
    const result = await request(makeApp()).get(`/api/catalog/ingredients/${ing.id}/related-images`);
    expect(result.status).toBe(200);
    expect(result.body.total).toBe(2);
    expect(result.body.items.map(item => item.filename)).toEqual([`${prefix}legacy-render.png`, `${prefix}profile-render.png`]);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/bulk-import — scrap persistence', () => {
  it('persists a round-tripped `### Scraps` bullet as a catalog_scraps row + source link', async () => {
    const markdown = [
      `## Character: Scrap Persist Hero ${NONCE}`,
      '',
      'A protagonist used to verify scrap persistence.',
      '',
      'tags: test-bulk-scrap',
      '',
      '### Scraps',
      '- (paste) Original notes captured for this hero.',
    ].join('\n');

    const r = await request(makeApp())
      .post('/api/catalog/bulk-import')
      .send({ format: 'markdown', payload: markdown });

    expect(r.status).toBe(201);
    expect(r.body.count).toBe(1);
    expect(r.body.scrapsCreated).toBe(1);
    const ing = r.body.created[0];
    createdIngredientIds.add(ing.id);

    const sources = await catalogDB.listSourcesForIngredient(ing.id);
    expect(sources).toHaveLength(1);
    const scrapId = sources[0].scrapId;
    createdScrapIds.add(scrapId);
    const scrap = await catalogDB.getScrap(scrapId);
    expect(scrap.rawText).toBe('Original notes captured for this hero.');
    expect(scrap.sourceKind).toBe('paste');
  });

  it('creates no scrap rows for a JSON import (no scraps carried)', async () => {
    const r = await request(makeApp())
      .post('/api/catalog/bulk-import')
      .send({ format: 'json', payload: JSON.stringify([{ type: 'idea', name: `Scrapless Idea ${NONCE}`, payload: { description: 'x' } }]) });

    expect(r.status).toBe(201);
    expect(r.body.scrapsCreated).toBe(0);
    createdIngredientIds.add(r.body.created[0].id);
    const sources = await catalogDB.listSourcesForIngredient(r.body.created[0].id);
    expect(sources).toHaveLength(0);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/scraps — chunking', () => {
  it('chunks a long paste into a parent + children but returns the parent scrap', async () => {
    // Over the 12k cap so createChunkedScrap splits it.
    const para = `Para body ${NONCE} `.repeat(300); // ~5400 chars
    const rawText = Array.from({ length: 4 }, (_, i) => `Section ${i}\n\n${para}`).join('\n\n');
    expect(rawText.length).toBeGreaterThan(12_000);

    const r = await request(makeApp())
      .post('/api/catalog/scraps')
      .send({ title: `Long ${NONCE}`, rawText, sourceKind: 'paste' });

    expect(r.status).toBe(201);
    const parent = r.body.scrap;
    createdScrapIds.add(parent.id); // CASCADE drops children
    // Response is the PARENT: chunk_index 0, no parent, FULL text.
    expect(parent.chunkIndex).toBe(0);
    expect(parent.parentScrapId).toBeNull();
    expect(parent.rawText).toBe(rawText);

    const children = await catalogDB.listChildScraps(parent.id);
    expect(children.length).toBeGreaterThan(1);
    expect(children.map((c) => c.rawText).join('')).toBe(rawText);
  });

  it('rejects an extract request against a child chunk with 400', async () => {
    const para = `Child reject ${NONCE} `.repeat(300);
    const rawText = Array.from({ length: 4 }, () => para).join('\n\n');
    const create = await request(makeApp())
      .post('/api/catalog/scraps')
      .send({ rawText });
    const parentId = create.body.scrap.id;
    createdScrapIds.add(parentId);
    const children = await catalogDB.listChildScraps(parentId);
    expect(children.length).toBeGreaterThan(0);

    const r = await request(makeApp())
      .post(`/api/catalog/scraps/${children[0].id}/extract`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.error || r.body.message).toMatch(/parent scrap/i);
  });

  it('keeps a short paste as a single non-chunked scrap', async () => {
    const r = await request(makeApp())
      .post('/api/catalog/scraps')
      .send({ rawText: `A brief note ${NONCE}.` });
    expect(r.status).toBe(201);
    const scrap = r.body.scrap;
    createdScrapIds.add(scrap.id);
    expect(scrap.parentScrapId).toBeNull();
    const children = await catalogDB.listChildScraps(scrap.id);
    expect(children).toHaveLength(0);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/bulk-import — export-bundle ref recreation', () => {
  it('stages an exported owner as provenance instead of silently adopting its world', async () => {
    const universeId = `imported-universe-${NONCE}`;
    const bundle = { version: 1, ref: { kind: 'universe', id: universeId }, ingredients: [
      { type: 'idea', name: `Imported owner ${NONCE}`, payload: {}, roleForExportedRef: 'owner' },
    ] };
    const result = await request(makeApp()).post('/api/catalog/bulk-import').send({ format: 'json', payload: JSON.stringify(bundle) });
    expect(result.status).toBe(201);
    const ingredient = result.body.created[0];
    createdIngredientIds.add(ingredient.id);
    expect(await catalogDB.listRefsForIngredient(ingredient.id)).toEqual([
      expect.objectContaining({ refKind: 'universe', refId: universeId, role: 'imported-owner' }),
    ]);
  });
  it('recreates the bundle ref link from `bundleRef` and honors per-row role', async () => {
    const seriesId = `test-series-${NONCE}`;
    const bundle = {
      version: 1,
      ref: { kind: 'series', id: seriesId },
      ingredients: [
        { type: 'character', name: `Bundle Cast A ${NONCE}`, payload: { physicalDescription: 'a' }, roleForExportedRef: 'lead' },
        { type: 'character', name: `Bundle Cast B ${NONCE}`, payload: { physicalDescription: 'b' } },
      ],
    };

    const r = await request(makeApp())
      .post('/api/catalog/bulk-import')
      .send({ format: 'json', payload: JSON.stringify(bundle) });

    expect(r.status).toBe(201);
    expect(r.body.count).toBe(2);
    for (const c of r.body.created) createdIngredientIds.add(c.id);

    const linked = await catalogDB.listIngredientsForRef('series', seriesId);
    expect(linked.map((x) => x.ingredient.name).sort()).toEqual([`Bundle Cast A ${NONCE}`, `Bundle Cast B ${NONCE}`]);
    // Per-row role precedence: row A carried `roleForExportedRef: 'lead'`, row B
    // fell back to the `bulk-<kind>` default.
    const roleByName = Object.fromEntries(linked.map((x) => [x.ingredient.name, x.role]));
    expect(roleByName[`Bundle Cast A ${NONCE}`]).toBe('lead');
    expect(roleByName[`Bundle Cast B ${NONCE}`]).toBe('bulk-series');
  });
});


describe.skipIf(!runDb)('POST /api/catalog/bulk-import — edited scraps', () => {
  it('refuses a changed title or source kind on a scrap ID that already exists', async () => {
    const scrap = await catalogDB.createScrap({ rawText: 'Shared notes', title: 'Original', sourceKind: 'paste' });
    createdScrapIds.add(scrap.id);
    for (const edit of [{ title: 'Edited' }, { sourceKind: 'import' }]) {
      const res = await request(makeApp()).post('/api/catalog/bulk-import').send({ format: 'json',
        payload: JSON.stringify([{ type: 'idea', name: `Scrap edit ${NONCE}`, scraps: [{ id: scrap.id, rawText: 'Shared notes', ...edit }] }]) });
      expect(res.status, JSON.stringify(edit)).toBe(409);
    }
  });
});

describe.skipIf(!runDb)('catalog relation, merge-undo and picture workflows over HTTP', () => {
  const make = async (label, description) => {
    const record = await catalogDB.createIngredient({ type: 'character', name: `${label} ${NONCE}`, payload: { description, locked: false } });
    createdIngredientIds.add(record.id);
    return record;
  };
  const api = () => request(makeApp());
  const base = '/api/catalog/ingredients';

  it('links two relatives, shows the family on both, and unlinks them', async () => {
    const [parent, child] = [await make('Relation parent', 'Tall.'), await make('Relation child', 'Small.')];
    const link = { toId: child.id, kind: 'mother-of' };
    expect((await api().post(`${base}/${parent.id}/relations`).send(link)).status).toBe(201);
    expect((await api().post(`${base}/${parent.id}/relations`).send({ ...link, toId: parent.id })).status).toBe(400);
    expect((await api().post(`${base}/${parent.id}/relations`).send({ ...link, toId: 'cat-chr-absent' })).status).toBe(404);
    expect((await api().get(`${base}/${parent.id}/family-context`)).body.additions.map((a) => a.text).join(' ')).toContain(child.name);
    expect((await api().get(`${base}/${parent.id}/details`)).body.relations.outbound).toHaveLength(1);
    expect((await api().delete(`${base}/${parent.id}/relations`).send(link)).status).toBe(204);
    expect((await api().get(`${base}/${parent.id}/details`)).body.relations.outbound).toEqual([]);
  });

  it('lists an applied merge in history and puts both records back on recovery', async () => {
    const [source, survivor] = [await make('Undo source', 'Source text.'), await make('Undo survivor', 'Survivor text.')];
    await catalogDB.attachMedia(source.id, 'undo-source.png', 'reference');
    const merge = { sourceId: source.id, survivorId: survivor.id, fieldChoices: { '/name': 'survivor', '/payload/physicalDescription': 'source' } };
    const preview = await api().post('/api/catalog/ingredients/merge').send(merge);
    const applied = await api().post('/api/catalog/ingredients/merge').send({ ...merge, dryRun: false, previewToken: preview.body.previewToken });
    expect(applied.body).toMatchObject({ id: expect.any(String) });
    mergeIds.add(applied.body.id);

    const history = await api().get(`${base}/${survivor.id}/merge-history`);
    expect(history.body.items.map((item) => item.id)).toEqual([applied.body.id]);
    const receipt = await api().get(`/api/catalog/ingredient-merges/${applied.body.id}`);
    expect(receipt.body.beforeState.ingredients.map((row) => row.id).sort()).toEqual([source.id, survivor.id].sort());

    expect((await api().post(`/api/catalog/ingredient-merges/${applied.body.id}/recover`).send({})).status).toBe(200);
    expect(await catalogDB.getIngredient(source.id)).toMatchObject({ id: source.id, name: source.name });
    expect(await catalogDB.getIngredient(survivor.id)).toMatchObject({ payload: { physicalDescription: 'Survivor text.' } });
    expect(await catalogDB.listMediaForIngredient(survivor.id)).toEqual([]);
    // Once recovered, the original ID is importable again.
    const reimport = await api().post('/api/catalog/bulk-import').send({ format: 'json',
      payload: JSON.stringify([{ id: source.id, type: 'character', name: source.name }]) });
    expect(reimport.status).toBe(201);
  });

  it('attaches pictures, sets the portrait, edits the library fields, filters and detaches', async () => {
    const record = await make('Picture subject', 'Seen.');
    const media = `${base}/${record.id}/media`;
    const [first, second] = ['generated-route-first.png', 'generated-route-second.png'];
    relatedImageKeys.add(first).add(second);
    expect((await api().post(media).send({ mediaKey: 'absent.png', kind: 'reference' })).status).toBe(422);
    expect((await api().post(media).send({ mediaKey: first, kind: 'reference', caption: 'Front' })).status).toBe(201);
    expect((await api().post(`${media}/portrait`).send({ mediaKey: second })).status).toBe(201);
    const edited = await api().patch(`${media}/library`).send({ mediaKey: first, kind: 'reference', tags: ['front'], guide: true });
    expect(edited.status).toBe(200);
    const filtered = await api().get(`${media}?tag=front&guide=true`);
    expect(filtered.body.map((row) => [row.mediaKey, row.caption, row.library.tags])).toEqual([[first, 'Front', ['front']]]);
    expect((await api().get(media)).body.map((row) => [row.mediaKey, row.kind]).sort())
      .toEqual([[first, 'reference'], [second, 'portrait']]);
    expect((await api().delete(media).send({ mediaKey: first, kind: 'reference' })).status).toBe(204);
    expect((await api().get(media)).body.map((row) => row.mediaKey)).toEqual([second]);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/bulk-import — tags, warnings and ownership', () => {
  const send = (body) => request(makeApp()).post('/api/catalog/bulk-import').send(body);

  it('adds default tags, reports skipped headings, and owns only new records in a real universe', async () => {
    const universeId = `bulk-owner-${NONCE}`;
    const name = `Bulk hero ${NONCE}`;
    const missing = await send({ format: 'json', payload: JSON.stringify([{ type: 'character', name }]), defaults: { universeRef: universeId } });
    expect(missing.status).toBe(404);
    expect((await query('SELECT id FROM catalog_ingredients WHERE name = $1', [name])).rows).toEqual([]);

    const typo = await send({ format: 'markdown', payload: `## Plce: Nowhere\n\n## Character: ${name}\n`, defaults: { tags: ['imported'] } });
    expect(typo.body.warnings).toEqual([expect.stringContaining('Plce')]);
    const [{ id }] = typo.body.created;
    createdIngredientIds.add(id);
    expect((await catalogDB.getIngredient(id)).tags).toContain('imported');

    await query('INSERT INTO universes (id, name) VALUES ($1, $2)', [universeId, 'Bulk owner world']);
    // Re-importing an existing record into a universe links it there without making that universe its owner.
    const again = await send({ format: 'json', payload: JSON.stringify([{ id, type: 'character', name, roleForExportedRef: 'lead' }]),
      defaults: { universeRef: universeId, role: 'cameo' } });
    expect(again.status).toBe(201);
    expect((await catalogDB.listRefsForIngredient(id)).map((ref) => ref.role)).toEqual(['cameo']);
    await query('DELETE FROM universes WHERE id = $1', [universeId]);
  });
});

describe.skipIf(!runDb)('catalog export identity round trip', () => {
  const send = (bundle) => request(makeApp()).post('/api/catalog/bulk-import')
    .send({ format: 'json', payload: JSON.stringify(bundle) });

  it('exports a slice as JSON, Markdown and YAML attachments and validates the query', async () => {
    const refId = `export-fmt-${NONCE}`;
    const ing = await catalogDB.createIngredient({ type: 'idea', name: 'Export format probe' });
    createdIngredientIds.add(ing.id);
    await catalogDB.linkIngredientToRef(ing.id, 'series', refId, 'cast');
    const app = makeApp();
    const get = (format) => request(app).get(`/api/catalog/export?refKind=series&refId=${refId}${format ? `&format=${format}` : ''}`);

    const json = await get();
    expect(json.status).toBe(200);
    expect(json.headers['content-type']).toMatch(/application\/json/);
    expect(json.headers['content-disposition']).toContain(`catalog-series-${refId}.json`);
    expect(JSON.parse(json.text).ingredients.map((i) => i.name)).toEqual(['Export format probe']);

    const md = await get('markdown');
    expect(md.status).toBe(200);
    expect(md.headers['content-type']).toMatch(/text\/markdown/);
    expect(md.headers['content-disposition']).toContain('.md"');
    expect(md.text).toContain('Export format probe');

    const yaml = await get('yaml');
    expect(yaml.status).toBe(200);
    expect(yaml.headers['content-type']).toMatch(/application\/yaml/);
    expect(yaml.headers['content-disposition']).toContain('.yaml"');
    expect(yaml.text).toContain('Export format probe');

    expect((await get('xml')).status).toBe(400);
    expect((await request(app).get(`/api/catalog/export?refKind=bogus&refId=${refId}`)).status).toBe(400);
  });

  it('imports an exported slice twice and reuses IDs, shared scraps and media while applying edits', async () => {
    const refId = `roundtrip-${NONCE}`;
    const original = await catalogDB.createIngredient({ type: 'idea', name: 'Export original' });
    const scrap = await catalogDB.createScrap({ rawText: 'Original provenance' });
    createdIngredientIds.add(original.id);
    createdScrapIds.add(scrap.id);
    await catalogDB.linkIngredientToSource(original.id, scrap.id);
    await catalogDB.linkIngredientToRef(original.id, 'series', refId, 'cast');
    await catalogDB.attachMedia(original.id, 'example.png', 'portrait', { caption: 'Example', metadata: { prompt: 'Example prompt' } });
    await catalogDB.attachMedia(original.id, 'reference.png', 'reference');
    const bundle = await catalogDB.exportSliceForRef('series', refId);
    // Simulate a receiving catalog without either exported record.
    await catalogDB.deleteIngredient(original.id, { hard: true });
    await catalogDB.deleteScrap(scrap.id, { hard: true });
    bundle.ingredients[0].name = 'Edited export';
    bundle.ingredients[0].scraps.push({ rawText: 'New notes', sourceKind: 'import' });
    const first = await send(bundle);
    await catalogDB.linkIngredientToSource(original.id, scrap.id, { start: 2, end: 8 });
    const results = [first, await send(bundle)];
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(results.map((r) => r.body.scrapsCreated)).toEqual([2, 0]);
    expect(results.map((r) => r.body.created[0].id)).toEqual([original.id, original.id]);
    const exported = await catalogDB.exportSliceForRef('series', refId);
    expect(exported.ingredients).toHaveLength(1);
    const row = exported.ingredients[0];
    for (const item of row.scraps) createdScrapIds.add(item.id);
    expect(row.name).toBe('Edited export');
    expect(row.scraps).toHaveLength(2);
    expect((await catalogDB.listSourcesForIngredient(original.id)).find((source) => source.scrapId === scrap.id).span)
      .toEqual({ start: 2, end: 8 });
    expect(row.scraps.some((item) => item.id === scrap.id)).toBe(true);
    expect(row.media.map((item) => item.mediaKey).sort()).toEqual(['example.png', 'reference.png']);
    expect(row.media.find((item) => item.kind === 'portrait').metadata).toMatchObject({ prompt: 'Example prompt' });
    const storedMedia = await query('SELECT * FROM catalog_ingredient_media WHERE ingredient_id = $1', [original.id]);
    expect(storedMedia.rows).toHaveLength(2);
    // Overlapping retries use the same transaction guard, including new IDs.
    const concurrentId = `cat-idea-concurrent-${NONCE}`;
    createdIngredientIds.add(concurrentId);
    bundle.ingredients[0].id = concurrentId;
    bundle.ingredients[0].scraps = [scrap];
    const concurrent = await Promise.all([send(bundle), send(bundle)]);
    expect(concurrent.map((r) => r.status)).toEqual([201, 201]);
    expect(await catalogDB.listSourcesForIngredient(concurrentId)).toHaveLength(1);
  });

  it('reuses IDs repeated within one bundle and revives a single reference on retry', async () => {
    const id = `cat-idea-repeated-${NONCE}`;
    const scrapId = `scrap-repeated-${NONCE}`;
    const refId = `series-repeated-${NONCE}`;
    createdIngredientIds.add(id);
    createdScrapIds.add(scrapId);
    const entry = { id, type: 'idea', name: 'First edit', scraps: [{ id: scrapId, rawText: 'Shared note' }] };
    const bundle = { version: 1, ref: { kind: 'series', id: refId },
      ingredients: [entry, { ...entry, name: 'Second edit' }] };

    const first = await send(bundle);
    expect(first.status).toBe(201);
    expect(first.body.scrapsCreated).toBe(1);
    expect(first.body.created.map(ingredient => ingredient.name)).toEqual(['First edit', 'Second edit']);
    await catalogDB.unlinkIngredientFromRef(id, 'series', refId, 'bulk-series');
    const retry = await send(bundle);
    expect(retry.status).toBe(201);
    expect(retry.body.scrapsCreated).toBe(0);
    expect(await catalogDB.listRefsForIngredient(id)).toEqual([
      expect.objectContaining({ refKind: 'series', refId, role: 'bulk-series' }),
    ]);
    expect(await catalogDB.listSourcesForIngredient(id)).toHaveLength(1);
  });

  it.each(['json', 'csv'])('keeps ID-less %s imports as new creates', async (format) => {
    const payload = format === 'json'
      ? JSON.stringify([{ type: 'idea', name: 'No identity' }])
      : 'type,name\nidea,No identity';
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const response = await request(makeApp()).post('/api/catalog/bulk-import').send({ format, payload });
      expect(response.status).toBe(201);
      ids.push(response.body.created[0].id);
      createdIngredientIds.add(ids.at(-1));
    }
    expect(new Set(ids).size).toBe(2);
  });

  it('rolls back an exported slice containing an active local merge source', async () => {
    const refId = `merged-export-${NONCE}`;
    const source = await catalogDB.createIngredient({
      type: 'object', name: 'Source prop', payload: { description: 'Original source', locked: false }, tags: ['source'],
    });
    createdIngredientIds.add(source.id);
    const survivor = await catalogDB.createIngredient({
      type: 'object', name: 'Surviving prop', payload: { description: 'Original survivor', locked: false }, tags: ['survivor'],
    });
    createdIngredientIds.add(survivor.id);
    await catalogDB.linkIngredientToRef(source.id, 'series', refId, 'source');
    await catalogDB.linkIngredientToRef(survivor.id, 'series', refId, 'survivor');
    await catalogDB.attachMedia(source.id, 'source.png', 'portrait');
    await catalogDB.attachMedia(survivor.id, 'survivor.png', 'portrait');

    const app = makeApp();
    const merge = { sourceId: source.id, survivorId: survivor.id,
      fieldChoices: { '/name': 'survivor', '/payload/description': 'survivor' } };
    const preview = await request(app).post('/api/catalog/ingredients/merge').send(merge);
    expect(preview.status).toBe(200);
    const applied = await request(app).post('/api/catalog/ingredients/merge')
      .send({ ...merge, dryRun: false, previewToken: preview.body.previewToken });
    expect(applied.status).toBe(200);
    mergeIds.add(applied.body.id);

    const bundle = await catalogDB.exportSliceForRef('series', refId);
    const sourceEntry = bundle.ingredients.find(row => row.id === source.id);
    const survivorEntry = bundle.ingredients.find(row => row.id === survivor.id);
    expect(sourceEntry).toMatchObject({ name: source.name, tags: ['source'] });
    expect(survivorEntry).toMatchObject({ name: survivor.name, tags: ['survivor', 'source'] });

    const editedSurvivor = {
      ...survivorEntry,
      name: 'Edited survivor',
      payload: { description: 'Edited description' },
      tags: ['edited'],
      media: [{ mediaKey: 'edited.png', kind: 'portrait' }],
      roleForExportedRef: 'edited-role',
    };
    const rejected = await send({ ...bundle, ingredients: [editedSurvivor, sourceEntry] });
    expect(rejected.status).toBe(409);
    expect(rejected.body).toMatchObject({ code: 'CATALOG_MERGE_CONFLICT' });
    expect((await catalogDB.exportSliceForRef('series', refId)).ingredients).toEqual(bundle.ingredients);

    const canonical = await send({ ...bundle, ingredients: [editedSurvivor] });
    expect(canonical.status).toBe(201);
    expect(canonical.body.created[0]).toMatchObject({ id: survivor.id, name: editedSurvivor.name });
  });

  it('rolls back ingredient updates, new ingredients, refs, scraps and media on a later SQL failure', async () => {
    const old = await catalogDB.createIngredient({ type: 'idea', name: 'Before import' });
    createdIngredientIds.add(old.id);
    await catalogDB.attachMedia(old.id, 'before.png', 'portrait');
    const freshId = `cat-idea-bulk-rollback-${NONCE}`;
    const scrapId = `cat-scrap-bulk-rollback-${NONCE}`;
    createdIngredientIds.add(freshId);
    createdScrapIds.add(scrapId);
    const bundle = {
      ref: { kind: 'series', id: `rollback-${NONCE}` },
      ingredients: [
        { id: old.id, type: 'idea', name: 'After import', media: [{ mediaKey: 'after.png', kind: 'portrait' }] },
        { id: freshId, type: 'idea', name: 'New import', scraps: [{ id: scrapId, rawText: 'Rollback notes' }],
          media: [{ mediaKey: 'new.png', kind: 'reference' }] },
      ],
    };
    const response = await withRevisionFailure(/^INSERT INTO catalog_ingredient_sources/i, () => send(bundle));
    expect(response.status).toBe(500);
    expect((await catalogDB.getIngredient(old.id)).name).toBe('Before import');
    expect(await catalogDB.getIngredient(freshId)).toBeNull();
    expect(await catalogDB.getScrap(scrapId)).toBeNull();
    expect((await catalogDB.listMediaForIngredient(old.id)).map((row) => row.mediaKey)).toEqual(['before.png']);
    expect(await catalogDB.listRefsForIngredient(old.id)).toHaveLength(0);
    expect((await query('SELECT * FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [[old.id, freshId]])).rows).toHaveLength(1);
  });

  it('rejects malformed identity and media before writes, and refuses deleted or conflicting IDs', async () => {
    const row = await catalogDB.createIngredient({ type: 'idea', name: 'Keep identity' });
    createdIngredientIds.add(row.id);
    for (const entry of [
      { id: 123, type: 'idea', name: 'Invalid ID' },
      { type: 'idea', name: 'Invalid media', media: [{ mediaKey: 'x', kind: 'invalid' }] },
    ]) expect((await send([entry])).status).toBe(400);
    expect((await send([{ id: row.id, type: 'scene', name: 'Wrong type' }])).status).toBe(409);
    const scrap = await catalogDB.createScrap({ rawText: 'Keep provenance' });
    createdScrapIds.add(scrap.id);
    expect((await send([{ id: row.id, type: 'idea', name: 'Changed',
      scraps: [{ id: scrap.id, rawText: 'Conflicting provenance' }] }])).status).toBe(409);
    expect((await catalogDB.getIngredient(row.id)).name).toBe('Keep identity');
    expect((await catalogDB.getScrap(scrap.id)).rawText).toBe('Keep provenance');
    await catalogDB.linkIngredientToSource(row.id, scrap.id);
    expect((await send([{ id: row.id, type: 'idea', name: 'Changed',
      scraps: [{ rawText: scrap.rawText, sourceKind: scrap.sourceKind, metadata: { different: true } }] }])).status).toBe(409);
    expect((await catalogDB.getScrap(scrap.id)).metadata).toEqual({});
    await catalogDB.deleteIngredient(row.id);
    expect((await send([{ id: row.id, type: 'idea', name: 'Deleted' }])).status).toBe(409);
    expect(await catalogDB.getIngredient(row.id)).toBeNull();
  });

  it('keeps SQL query count constant and <= 20 across 20-entry and 200-entry imports and re-imports', async () => {
    const countTxQueries = async (operation) => {
      const original = pg.Client.prototype.query;
      let inTx = false;
      let count = 0;
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (sql, ...args) {
        const text = typeof sql === 'string' ? sql.trim() : sql?.text?.trim() || '';
        if (/^BEGIN\b/i.test(text)) {
          inTx = true;
          count = 0;
        } else if (/^(COMMIT|ROLLBACK)\b/i.test(text)) {
          inTx = false;
        } else if (inTx) {
          count++;
        }
        return original.call(this, sql, ...args);
      });
      try {
        const result = await operation();
        return { result, count };
      } finally {
        spy.mockRestore();
      }
    };

    const universeId = `bulk-batch-univ-${NONCE}`;
    await query('INSERT INTO universes (id, name) VALUES ($1, $2)', [universeId, 'Bulk Batch Test Universe']);
    const makeBundle = (prefix, size) => ({
      version: 1,
      ref: { kind: 'series', id: `series-${prefix}-${NONCE}` },
      ingredients: Array.from({ length: size }, (_, i) => ({
        id: `cat-chr-${prefix}-${NONCE}-${String(i).padStart(4, '0')}`,
        type: 'character',
        name: `Batch Char ${prefix} ${i}`,
        payload: { physicalDescription: `Desc ${i}`, aliases: [`Alias ${i}`] },
        tags: [`batch-tag-${prefix}-${NONCE}`, `grp-${prefix}-${NONCE}-${i % 5}`],
        media: [
          { mediaKey: `${prefix}-${NONCE}-p-${i}.png`, kind: 'portrait', caption: `P ${i}`, metadata: { prompt: `Prompt ${i}` } },
          { mediaKey: `${prefix}-${NONCE}-r-${i}.png`, kind: 'reference', role: 'sheet:front', caption: `R ${i}` },
        ],
        scraps: [
          { id: `cat-scrap-${prefix}-${NONCE}-${String(i).padStart(4, '0')}`, rawText: `Explicit ${prefix} ${i}`, sourceKind: 'import' },
          { rawText: `Idless ${prefix} ${i}`, sourceKind: 'paste' },
        ],
        roleForExportedRef: 'cast',
      })),
    });

    const bundle20 = makeBundle('b20', 20);
    const bundle200 = makeBundle('b200', 200);
    const allIds = [...bundle20.ingredients, ...bundle200.ingredients].map((e) => e.id);
    const allExplicitScrapIds = [...bundle20.ingredients, ...bundle200.ingredients].map((e) => e.scraps[0].id);
    const postWithUniverse = (bundle) => request(makeApp()).post('/api/catalog/bulk-import')
      .send({ format: 'json', payload: JSON.stringify(bundle), defaults: { universeRef: universeId } });

    try {
      const fresh20 = await countTxQueries(() => postWithUniverse(bundle20));
      expect(fresh20.result.status).toBe(201);
      expect(fresh20.result.body.count).toBe(20);
      expect(fresh20.result.body.scrapsCreated).toBe(40);
      expect(fresh20.count).toBeLessThanOrEqual(20);

      const fresh200 = await countTxQueries(() => postWithUniverse(bundle200));
      expect(fresh200.result.status).toBe(201);
      expect(fresh200.result.body.count).toBe(200);
      expect(fresh200.result.body.scrapsCreated).toBe(400);
      expect(fresh200.count).toBeLessThanOrEqual(20);
      expect(fresh200.count).toBe(fresh20.count);

      const reimport200 = await countTxQueries(() => postWithUniverse(bundle200));
      expect(reimport200.result.status).toBe(201);
      expect(reimport200.result.body.count).toBe(200);
      expect(reimport200.result.body.scrapsCreated).toBe(0);
      expect(reimport200.count).toBeLessThanOrEqual(20);

      // Verify all 6 tables landed exact counts for the 200-entry bundle.
      const ids200 = bundle200.ingredients.map((e) => e.id);
      const { rows: [counts] } = await query(
        `SELECT
           (SELECT COUNT(*)::int FROM catalog_ingredients WHERE id = ANY($1::text[]) AND deleted = false) AS ingredients,
           (SELECT COUNT(*)::int FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($1::text[])) AS revisions,
           (SELECT COUNT(*)::int FROM catalog_ingredient_refs WHERE ingredient_id = ANY($1::text[]) AND deleted = false) AS refs,
           (SELECT COUNT(*)::int FROM catalog_ingredient_media WHERE ingredient_id = ANY($1::text[]) AND deleted = false) AS media,
           (SELECT COUNT(*)::int FROM catalog_ingredient_sources WHERE ingredient_id = ANY($1::text[])) AS sources`,
        [ids200],
      );
      expect(counts).toEqual({
        ingredients: 200,
        revisions: 400, // 200 seed + 200 re-import updates
        refs: 400, // 200 owner + 200 universe role
        media: 400, // 200 portrait + 200 reference
        sources: 400, // 200 explicit + 200 id-less (0 duplicates on re-import)
      });
    } finally {
      const { rows: srcRows } = await query(
        'SELECT DISTINCT scrap_id FROM catalog_ingredient_sources WHERE ingredient_id = ANY($1::text[])',
        [allIds],
      );
      const scrapIdsToDelete = [...new Set([...allExplicitScrapIds, ...srcRows.map((r) => r.scrap_id)])];
      await query('DELETE FROM catalog_ingredients WHERE id = ANY($1::text[])', [allIds]);
      if (scrapIdsToDelete.length) await query('DELETE FROM catalog_scraps WHERE id = ANY($1::text[])', [scrapIdsToDelete]);
      await query('DELETE FROM catalog_tags WHERE id LIKE $1 OR id LIKE $2', [`cat-tag-batch-tag-%${NONCE}%`, `cat-tag-grp-%${NONCE}%`]);
      await query('DELETE FROM universes WHERE id = $1', [universeId]);
    }
  });

  it('handles repeated explicit IDs with portrait replacement, metadata preservation, ID-less scraps, and deleted scrap 409', async () => {
    const id = `cat-chr-dup-media-${NONCE}`;
    const deletedScrap = await catalogDB.createScrap({ rawText: `Deleted scrap ${NONCE}` });
    createdIngredientIds.add(id);
    createdScrapIds.add(deletedScrap.id);
    await catalogDB.deleteScrap(deletedScrap.id);

    // Deleted scrap ID rejects the entire batch atomically with 409.
    const rejected = await send([
      { id, type: 'character', name: 'Should Rollback', scraps: [{ id: deletedScrap.id, rawText: deletedScrap.rawText }] },
    ]);
    expect(rejected.status).toBe(409);
    expect(await catalogDB.getIngredient(id)).toBeNull();

    // Repeated explicit ID with two portraits, repeated reference key (second omits metadata),
    // and repeated ID-less scrap on the same identified ingredient.
    const bundle = {
      version: 1,
      ref: { kind: 'series', id: `dup-media-${NONCE}` },
      ingredients: [
        {
          id,
          type: 'character',
          name: 'First Pass',
          media: [
            { mediaKey: 'p1.png', kind: 'portrait', caption: 'First portrait' },
            { mediaKey: 'ref1.png', kind: 'reference', caption: 'Cap 1', metadata: { prompt: 'Keep prompt' } },
          ],
          scraps: [{ rawText: `Repeated idless ${NONCE}`, sourceKind: 'import' }],
        },
        {
          id,
          type: 'character',
          name: 'Second Pass',
          media: [
            { mediaKey: 'p2.png', kind: 'portrait', caption: 'Second portrait' },
            { mediaKey: 'ref1.png', kind: 'reference', caption: 'Cap 2' },
          ],
          scraps: [{ rawText: `Repeated idless ${NONCE}`, sourceKind: 'import' }],
        },
      ],
    };
    const res = await send(bundle);
    expect(res.status).toBe(201);
    expect(res.body.scrapsCreated).toBe(1);
    expect(res.body.created.map((e) => e.name)).toEqual(['First Pass', 'Second Pass']);

    const sources = await catalogDB.listSourcesForIngredient(id);
    expect(sources).toHaveLength(1);
    createdScrapIds.add(sources[0].scrapId);

    const media = await catalogDB.listMediaForIngredient(id);
    expect(media.map((m) => [m.mediaKey, m.kind]).sort()).toEqual([['p2.png', 'portrait'], ['ref1.png', 'reference']]);
    const refMedia = media.find((m) => m.mediaKey === 'ref1.png');
    expect(refMedia.caption).toBe('Cap 2');
    expect(refMedia.metadata).toEqual({ prompt: 'Keep prompt' });

    const { rows: allMediaRows } = await query(
      'SELECT media_key, kind, deleted FROM catalog_ingredient_media WHERE ingredient_id = $1 ORDER BY media_key',
      [id],
    );
    expect(allMediaRows).toEqual([
      { media_key: 'p1.png', kind: 'portrait', deleted: true },
      { media_key: 'p2.png', kind: 'portrait', deleted: false },
      { media_key: 'ref1.png', kind: 'reference', deleted: false },
    ]);

    const revisions = (await catalogDB.listIngredientRevisions(id)).items;
    expect(revisions).toHaveLength(2);
    expect(revisions.map((r) => r.name).sort()).toEqual(['First Pass', 'Second Pass']);
  });

  it('reuses an earlier explicit scrap for a later ID-less scrap on the same identified ingredient and 409s on differing metadata', async () => {
    const idNewExplicit = `cat-chr-exp-idless-new-${NONCE}`;
    const scrapNewId = `cat-scrap-exp-idless-new-${NONCE}`;
    createdIngredientIds.add(idNewExplicit);
    createdScrapIds.add(scrapNewId);

    // 1. Newly planned explicit scrap followed by an ID-less scrap with matching
    // text/source/metadata on the same identified ingredient reuses the explicit scrap.
    const matchedNew = await send([
      {
        id: idNewExplicit,
        type: 'character',
        name: 'Explicit Then Idless New',
        scraps: [
          { id: scrapNewId, rawText: `Shared provenance ${NONCE}`, sourceKind: 'import', title: 'Origin', metadata: { chapter: 1 } },
          { rawText: `Shared provenance ${NONCE}`, sourceKind: 'import', title: 'Origin', metadata: { chapter: 1 } },
        ],
      },
    ]);
    expect(matchedNew.status).toBe(201);
    expect(matchedNew.body.scrapsCreated).toBe(1);
    const newSources = await catalogDB.listSourcesForIngredient(idNewExplicit);
    expect(newSources).toHaveLength(1);
    expect(newSources[0].scrapId).toBe(scrapNewId);

    // 2. Pre-existing explicit scrap linked first, followed by an ID-less scrap
    // with matching text/source/metadata on another identified ingredient reuses it.
    const preExistingScrap = await catalogDB.createScrap({
      rawText: `Pre-existing provenance ${NONCE}`,
      sourceKind: 'paste',
      title: 'Archive',
      metadata: { page: 7 },
    });
    createdScrapIds.add(preExistingScrap.id);
    const idExistingExplicit = `cat-chr-exp-idless-pre-${NONCE}`;
    createdIngredientIds.add(idExistingExplicit);

    const matchedPre = await send([
      {
        id: idExistingExplicit,
        type: 'character',
        name: 'Explicit Then Idless Existing',
        scraps: [
          { id: preExistingScrap.id, rawText: preExistingScrap.rawText },
          { rawText: preExistingScrap.rawText, sourceKind: 'paste', title: 'Archive', metadata: { page: 7 } },
        ],
      },
    ]);
    expect(matchedPre.status).toBe(201);
    expect(matchedPre.body.scrapsCreated).toBe(0);
    const preSources = await catalogDB.listSourcesForIngredient(idExistingExplicit);
    expect(preSources).toHaveLength(1);
    expect(preSources[0].scrapId).toBe(preExistingScrap.id);

    // 3. Explicit scrap followed by an ID-less scrap with differing metadata
    // rejects atomically with 409 (both for newly planned and pre-existing explicit scraps).
    const idConflictNew = `cat-chr-exp-idless-conflict-new-${NONCE}`;
    const scrapConflictId = `cat-scrap-exp-idless-conflict-${NONCE}`;
    createdIngredientIds.add(idConflictNew);
    createdScrapIds.add(scrapConflictId);

    const conflictNew = await send([
      {
        id: idConflictNew,
        type: 'character',
        name: 'Conflict New Explicit',
        scraps: [
          { id: scrapConflictId, rawText: `Conflict provenance ${NONCE}`, sourceKind: 'import', metadata: { chapter: 1 } },
          { rawText: `Conflict provenance ${NONCE}`, sourceKind: 'import', metadata: { chapter: 2 } },
        ],
      },
    ]);
    expect(conflictNew.status).toBe(409);
    expect(await catalogDB.getIngredient(idConflictNew)).toBeNull();

    const idConflictPre = `cat-chr-exp-idless-conflict-pre-${NONCE}`;
    createdIngredientIds.add(idConflictPre);
    const conflictPre = await send([
      {
        id: idConflictPre,
        type: 'character',
        name: 'Conflict Existing Explicit',
        scraps: [
          { id: preExistingScrap.id, rawText: preExistingScrap.rawText },
          { rawText: preExistingScrap.rawText, sourceKind: 'paste', metadata: { page: 99 } },
        ],
      },
    ]);
    expect(conflictPre.status).toBe(409);
    expect(await catalogDB.getIngredient(idConflictPre)).toBeNull();
  });

  it('preserves input order and entry-to-media/scrap associations when INSERT RETURNING rows arrive out of order', async () => {
    const original = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (sql, ...args) {
      const res = await original.call(this, sql, ...args);
      const text = typeof sql === 'string' ? sql : sql?.text || '';
      if (/INSERT INTO catalog_(ingredients|scraps)\b/i.test(text) && Array.isArray(res?.rows) && res.rows.length > 1) {
        return { ...res, rows: [...res.rows].reverse() };
      }
      return res;
    });

    let res;
    try {
      res = await send([
        {
          type: 'character',
          name: `Order Alpha ${NONCE}`,
          media: [{ mediaKey: `ord-alpha-${NONCE}.png`, kind: 'portrait' }],
          scraps: [{ rawText: `Alpha source ${NONCE}`, sourceKind: 'import' }],
        },
        {
          type: 'place',
          name: `Order Beta ${NONCE}`,
          media: [{ mediaKey: `ord-beta-${NONCE}.png`, kind: 'portrait' }],
          scraps: [{ rawText: `Beta source ${NONCE}`, sourceKind: 'import' }],
        },
        {
          type: 'object',
          name: `Order Gamma ${NONCE}`,
          media: [{ mediaKey: `ord-gamma-${NONCE}.png`, kind: 'portrait' }],
          scraps: [{ rawText: `Gamma source ${NONCE}`, sourceKind: 'import' }],
        },
      ]);
    } finally {
      spy.mockRestore();
    }

    expect(res.status).toBe(201);
    expect(res.body.created.map((e) => e.name)).toEqual([
      `Order Alpha ${NONCE}`,
      `Order Beta ${NONCE}`,
      `Order Gamma ${NONCE}`,
    ]);
    for (const row of res.body.created) createdIngredientIds.add(row.id);

    const expected = [
      { key: `ord-alpha-${NONCE}.png`, text: `Alpha source ${NONCE}` },
      { key: `ord-beta-${NONCE}.png`, text: `Beta source ${NONCE}` },
      { key: `ord-gamma-${NONCE}.png`, text: `Gamma source ${NONCE}` },
    ];
    for (let i = 0; i < expected.length; i++) {
      const ingId = res.body.created[i].id;
      const media = await catalogDB.listMediaForIngredient(ingId);
      expect(media.map((m) => m.mediaKey)).toEqual([expected[i].key]);
      const sources = await catalogDB.listSourcesForIngredient(ingId);
      expect(sources).toHaveLength(1);
      createdScrapIds.add(sources[0].scrapId);
      const scrap = await catalogDB.getScrap(sources[0].scrapId);
      expect(scrap.rawText).toBe(expected[i].text);
    }
  });
});

// Inject a real SQL error at the pg transport, retaining its promise/callback
// interface. All other statements (including rollback) still reach portos_test.
async function withRevisionFailure(statement, operation, matchesParams = () => true) {
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (sql, ...args) {
    if (typeof sql === 'string' && statement.test(sql.trim()) && matchesParams(args[0])) {
      const callback = typeof args.at(-1) === 'function' ? args.at(-1) : undefined;
      return original.call(this, "DO $$ BEGIN RAISE EXCEPTION 'Injected database write failure'; END $$", [], callback);
    }
    return original.call(this, sql, ...args);
  });
  try {
    return await operation();
  } finally {
    spy.mockRestore();
  }
}

describe.skipIf(!runDb)('ingredient content and history commit together', () => {
  it('rolls back standalone creation and new tags when the seed revision fails', async () => {
    const id = `cat-idea-rollback-${NONCE}`;
    const tag = `rollback-create-${NONCE}`;
    createdIngredientIds.add(id);
    await expect(withRevisionFailure(/^INSERT INTO catalog_ingredient_revisions/i, () =>
      catalogDB.createIngredient({ id, type: 'idea', name: 'Example rollback', tags: [tag] }),
    )).rejects.toThrow('Injected database write failure');
    expect(await catalogDB.getIngredient(id)).toBeNull();
    expect((await catalogDB.listIngredientRevisions(id)).items).toEqual([]);
    expect((await query('SELECT id FROM catalog_tags WHERE label = $1', [tag])).rows).toEqual([]);
  });

  it.each(['insert', 'prune'])('rolls back public PATCH when revision %s fails', async (stage) => {
    const ing = await catalogDB.createIngredient({ type: 'idea', name: `Before ${NONCE}` });
    createdIngredientIds.add(ing.id);
    const revisions = (await catalogDB.listIngredientRevisions(ing.id)).items;
    const tag = `rollback-patch-${stage}-${NONCE}`;
    const statement = stage === 'insert'
      ? /^INSERT INTO catalog_ingredient_revisions/i
      : /^DELETE FROM catalog_ingredient_revisions/i;
    const response = await withRevisionFailure(statement, () =>
      request(makeApp()).patch(`/api/catalog/ingredients/${ing.id}`)
        .send({ name: 'After', payload: { summary: 'changed' }, tags: [tag] }),
    );
    expect(response.status).toBe(500);
    expect(await catalogDB.getIngredient(ing.id)).toEqual(ing);
    expect((await catalogDB.listIngredientRevisions(ing.id)).items).toEqual(revisions);
    expect((await query('SELECT id FROM catalog_tags WHERE label = $1', [tag])).rows).toEqual([]);
  });

  it('rolls back a public restore when its new revision fails', async () => {
    const ing = await catalogDB.createIngredient({ type: 'concept', name: `Restore rollback ${NONCE}` });
    createdIngredientIds.add(ing.id);
    const original = (await catalogDB.listIngredientRevisions(ing.id)).items[0];
    const edited = await catalogDB.updateIngredient(ing.id, { payload: { schemaVersion: 99, summary: 'keep' } });
    const revisions = (await catalogDB.listIngredientRevisions(ing.id)).items;
    const response = await withRevisionFailure(/^INSERT INTO catalog_ingredient_revisions/i, () =>
      request(makeApp()).post(`/api/catalog/ingredients/${ing.id}/revisions/${original.id}/restore`).send({}),
    );
    expect(response.status).toBe(500);
    expect(await catalogDB.getIngredient(ing.id)).toEqual(edited);
    expect((await catalogDB.listIngredientRevisions(ing.id)).items).toEqual(revisions);
  });

  it('commits public create and PATCH snapshots with their content and attribution', async () => {
    const created = await request(makeApp()).post('/api/catalog/ingredients')
      .send({ type: 'idea', name: `Atomic create ${NONCE}`, payload: { summary: 'initial' } });
    expect(created.status).toBe(201);
    createdIngredientIds.add(created.body.id);
    const seed = (await catalogDB.listIngredientRevisions(created.body.id)).items[0];
    expect(seed).toMatchObject({
      name: created.body.name, payload: created.body.payload, tags: created.body.tags, source: 'user', actor: null,
    });
    const edited = await request(makeApp()).patch(`/api/catalog/ingredients/${created.body.id}`)
      .send({ payload: { schemaVersion: 7, summary: 'edited' }, source: 'refine', actor: 'example-agent' });
    expect(edited.status).toBe(200);
    const revisions = (await catalogDB.listIngredientRevisions(created.body.id)).items;
    expect(revisions).toHaveLength(2);
    expect(revisions.find((rev) => rev.id !== seed.id)).toMatchObject({
      name: edited.body.name, payload: edited.body.payload, tags: edited.body.tags,
      source: 'refine', actor: 'example-agent',
    });
  });

  it('creates a cast record with its family relations, and refuses a missing relative before creating anything', async () => {
    const nora = await request(makeApp()).post('/api/catalog/ingredients').send({ type: 'character', name: `Nora ${NONCE}` });
    createdIngredientIds.add(nora.body.id);
    const mother = await request(makeApp()).post('/api/catalog/ingredients')
      .send({ type: 'character', name: `Mother ${NONCE}`, relations: [{ toId: nora.body.id, kind: 'mother-of' }] });
    expect(mother.status).toBe(201);
    createdIngredientIds.add(mother.body.id);
    const relations = await catalogDB.listRelationsForIngredient(nora.body.id);
    expect(relations.inbound).toEqual([expect.objectContaining({ fromId: mother.body.id, kind: 'mother-of' })]);

    const name = `Orphan ${NONCE}`;
    const refused = await request(makeApp()).post('/api/catalog/ingredients')
      .send({ type: 'character', name, relations: [{ toId: 'cat-chr-missing', kind: 'father-of' }] });
    expect(refused.status).toBe(404);
    expect((await catalogDB.listIngredients({ type: 'character', query: name })).items).toEqual([]);
  });

  it('keeps create and update inside a supplied transaction, including reads of uncommitted rows', async () => {
    const id = `cat-chr-owned-${NONCE}`;
    createdIngredientIds.add(id);
    await expect(withTransaction(async (client) => {
      await catalogDB.createIngredient({ id, type: 'character', name: 'Example character' }, { client });
      const edited = await catalogDB.updateIngredient(id, {
        payload: { aliases: [' Example alias ', ''] }, tags: ['example-owned'],
      }, { client });
      expect(edited.payload.aliases).toEqual(['Example alias']);
      expect((await client.query('SELECT id FROM catalog_ingredient_revisions WHERE ingredient_id = $1', [id])).rows).toHaveLength(2);
      throw new Error('cancel outer transaction');
    })).rejects.toThrow('cancel outer transaction');
    expect(await catalogDB.getIngredient(id)).toBeNull();
    expect((await catalogDB.listIngredientRevisions(id)).items).toEqual([]);
  });

  it('rolls back the scrap graph when a later ingredient revision fails', async () => {
    const scrap = await catalogDB.createScrap({ rawText: 'Example source' });
    createdScrapIds.add(scrap.id);
    const firstName = `Example first ${NONCE}`;
    const secondName = `Example second ${NONCE}`;
    const refId = `example-universe-${NONCE}`;
    await query('INSERT INTO universes (id, name) VALUES ($1, $2)', [refId, 'Example rollback world']);
    await expect(withRevisionFailure(/^INSERT INTO catalog_ingredient_revisions/i, () =>
      catalogDB.commitScrap({
        scrapId: scrap.id, universeRef: refId,
        accepted: [{ type: 'idea', name: firstName }, { type: 'idea', name: secondName }],
      }), (params) => params?.[2] === secondName,
    ).finally(() => query('DELETE FROM universes WHERE id = $1', [refId]))).rejects.toThrow('Injected database write failure');
    expect((await query('SELECT ingredient_id FROM catalog_ingredient_refs WHERE ref_id = $1', [refId])).rows).toEqual([]);
    expect((await query('SELECT id FROM catalog_ingredients WHERE name = ANY($1)', [[firstName, secondName]])).rows).toEqual([]);
    expect((await query('SELECT ingredient_id FROM catalog_ingredient_sources WHERE scrap_id = $1', [scrap.id])).rows).toEqual([]);
    expect((await query('SELECT id FROM catalog_ingredient_revisions WHERE name = ANY($1)', [[firstName, secondName]])).rows).toEqual([]);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/ingredients/:id/revisions/:revisionId/restore', () => {
  it('restores the revision payload verbatim, preserving its schemaVersion, and records a new revision', async () => {
    // Seed an ingredient, then write an "old shape" payload (schemaVersion 0) so
    // a later restore can prove the marker is preserved, not re-stamped.
    const ing = await catalogDB.createIngredient({ type: 'concept', name: `Restore Probe ${NONCE}`, payload: { description: 'v-current' } });
    createdIngredientIds.add(ing.id);

    await catalogDB.updateIngredient(ing.id, { payload: { schemaVersion: 0, description: 'old-shape' } });
    await catalogDB.updateIngredient(ing.id, { payload: { schemaVersion: 99, description: 'new-shape' } });

    const { items: revisions } = await catalogDB.listIngredientRevisions(ing.id);
    const oldRev = revisions.find((rev) => rev.payload?.description === 'old-shape');
    expect(oldRev).toBeTruthy();
    expect(oldRev.payload.schemaVersion).toBe(0);

    const r = await request(makeApp())
      .post(`/api/catalog/ingredients/${ing.id}/revisions/${oldRev.id}/restore`)
      .send({ source: 'user', actor: 'example-restore' });

    expect(r.status).toBe(200);
    expect(r.body.payload.description).toBe('old-shape');
    expect(r.body.payload.schemaVersion).toBe(0); // preserved verbatim, NOT re-stamped

    // The restore is itself recorded as a new revision (auditable/reversible).
    const { items: after } = await catalogDB.listIngredientRevisions(ing.id);
    expect(after.length).toBe(revisions.length + 1);
    expect(after.find((rev) => !revisions.some((before) => before.id === rev.id))).toMatchObject({
      name: r.body.name, payload: r.body.payload, tags: r.body.tags, source: 'user', actor: 'example-restore',
    });
  });

  it('404s when the revision belongs to a different ingredient', async () => {
    const a = await catalogDB.createIngredient({ type: 'concept', name: `Restore Owner A ${NONCE}`, payload: { description: 'a' } });
    const b = await catalogDB.createIngredient({ type: 'concept', name: `Restore Owner B ${NONCE}`, payload: { description: 'b' } });
    createdIngredientIds.add(a.id);
    createdIngredientIds.add(b.id);
    await catalogDB.updateIngredient(a.id, { payload: { description: 'a2' } });
    const aRev = (await catalogDB.listIngredientRevisions(a.id)).items[0];

    const r = await request(makeApp())
      .post(`/api/catalog/ingredients/${b.id}/revisions/${aRev.id}/restore`)
      .send({});
    expect(r.status).toBe(404);
  });
});

describe.skipIf(!runDb)('GET /api/catalog/ingredients/:id/details — batched hydration', () => {
  it('returns ingredient + refs + sources + relations + revisions + media + missingMedia in one response', async () => {
    const a = await catalogDB.createIngredient({ type: 'character', name: `Details A ${NONCE}`, payload: { physicalDescription: 'lead' } });
    const b = await catalogDB.createIngredient({ type: 'place', name: `Details B ${NONCE}`, payload: { description: 'a place' } });
    createdIngredientIds.add(a.id);
    createdIngredientIds.add(b.id);
    await catalogDB.linkIngredientRelation(a.id, b.id, 'lives-in');
    await catalogDB.updateIngredient(a.id, { payload: { physicalDescription: 'lead, edited' } }); // → a revision
    await catalogDB.attachMedia(a.id, 'example-detail-cover.png', 'portrait');
    await catalogDB.attachMedia(a.id, 'example-detail-reference.png', 'reference');
    await catalogDB.attachMedia(a.id, 'example-detail-archive.png', 'reference', { role: 'archive:old' });

    const r = await request(makeApp()).get(`/api/catalog/ingredients/${a.id}/details`);
    expect(r.status).toBe(200);
    expect(r.body.ingredient.id).toBe(a.id);
    expect(r.body.ingredient).not.toHaveProperty('embedding'); // stripped by default
    expect(Array.isArray(r.body.refs)).toBe(true);
    expect(Array.isArray(r.body.sources)).toBe(true);
    expect(Array.isArray(r.body.media)).toBe(true);
    expect(Array.isArray(r.body.missingMedia)).toBe(true);
    expect(Array.isArray(r.body.revisions)).toBe(true);
    expect(r.body.revisions.length).toBeGreaterThan(0);          // the edit above
    // The relation A→B shows up as an outbound edge to B.
    expect(r.body.relations.outbound.some((e) => e.toId === b.id && e.kind === 'lives-in')).toBe(true);
    const profile = await request(makeApp()).get(`/api/catalog/ingredients/${a.id}/details?view=profile`);
    expect(profile.status).toBe(200);
    expect(profile.body.coverMedia).toEqual({ portraitKey: 'example-detail-cover.png', referenceKey: 'example-detail-reference.png' });
    expect(profile.body).not.toHaveProperty('media');
    expect(profile.body).not.toHaveProperty('revisions');
  });

  it('404s for an unknown ingredient id', async () => {
    const r = await request(makeApp()).get(`/api/catalog/ingredients/cat-chr-does-not-exist-${NONCE}/details`);
    expect(r.status).toBe(404);
  });

  it('joins the source scrap title and lists sibling extractions, without a stub for a solo extraction (#7617)', async () => {
    const scrap = await catalogDB.createScrap({ title: `Route Scrap ${NONCE}`, rawText: 'Two characters, one page.', sourceKind: 'paste' });
    createdScrapIds.add(scrap.id);
    const a = await catalogDB.createIngredient({ type: 'character', name: `Details Sibling A ${NONCE}` });
    const b = await catalogDB.createIngredient({ type: 'character', name: `Details Sibling B ${NONCE}` });
    const solo = await catalogDB.createIngredient({ type: 'idea', name: `Details Solo ${NONCE}` });
    [a, b, solo].forEach((i) => createdIngredientIds.add(i.id));
    await catalogDB.linkIngredientToSource(a.id, scrap.id);
    await catalogDB.linkIngredientToSource(b.id, scrap.id);

    const rA = await request(makeApp()).get(`/api/catalog/ingredients/${a.id}/details`);
    expect(rA.status).toBe(200);
    expect(rA.body.sources).toHaveLength(1);
    expect(rA.body.sources[0].scrapTitle).toBe(`Route Scrap ${NONCE}`);
    expect(rA.body.sources[0].siblings).toEqual([{ id: b.id, name: `Details Sibling B ${NONCE}`, type: 'character' }]);

    // An ingredient with no other extraction from its scrap gets an EMPTY
    // siblings array, not an absent field — the client renders no stub for it.
    const soloScrap = await catalogDB.createScrap({ title: `Route Solo Scrap ${NONCE}`, rawText: 'Just one.', sourceKind: 'paste' });
    createdScrapIds.add(soloScrap.id);
    await catalogDB.linkIngredientToSource(solo.id, soloScrap.id);
    const rSolo = await request(makeApp()).get(`/api/catalog/ingredients/${solo.id}/details`);
    expect(rSolo.body.sources[0].siblings).toEqual([]);
  });

  it('shows dangling refs without dead links and permits deletion after live usages are removed', async () => {
    const liveUni = `details-live-uni-${NONCE}`;
    const deadUni = `details-dead-uni-${NONCE}`;
    await query('INSERT INTO universes (id, name) VALUES ($1, $2)', [liveUni, `Live Uni ${NONCE}`]);
    // Soft-delete this one so its ref becomes dangling.
    await query('INSERT INTO universes (id, name, deleted, deleted_at) VALUES ($1, $2, TRUE, NOW())', [deadUni, `Dead Uni ${NONCE}`]);
    const ing = await catalogDB.createIngredient({ type: 'character', name: `Dangling Probe ${NONCE}` });
    createdIngredientIds.add(ing.id);
    await catalogDB.linkIngredientToRef(ing.id, 'universe', liveUni, 'cast-character');
    await catalogDB.linkIngredientToRef(ing.id, 'universe', liveUni, 'owner');
    await catalogDB.linkIngredientToRef(ing.id, 'universe', deadUni, 'reference');

    const r = await request(makeApp()).get(`/api/catalog/ingredients/${ing.id}/details`);
    expect(r.status).toBe(200);
    const refIds = r.body.refs.map((ref) => ref.refId);
    expect(refIds).toContain(liveUni);        // live target → chip stays
    expect(refIds).toContain(deadUni);
    expect(r.body.refs.find((ref) => ref.refId === deadUni)).toMatchObject({ resolved: false, reason: 'missing-target' });
    expect((await request(makeApp()).delete(`/api/catalog/ingredients/${ing.id}`)).status).toBe(409);
    expect((await request(makeApp()).delete(`/api/catalog/ingredients/${ing.id}/link`)
      .send({ refKind: 'universe', refId: liveUni, role: 'cast-character' })).status).toBe(204);
    expect((await request(makeApp()).delete(`/api/catalog/ingredients/${ing.id}`)).status).toBe(204);
    expect(await catalogDB.getIngredient(ing.id)).toBeNull();

    await query('DELETE FROM catalog_ingredient_refs WHERE ref_id = ANY($1)', [[liveUni, deadUni]]).catch(() => {});
    await query('DELETE FROM universes WHERE id = ANY($1)', [[liveUni, deadUni]]).catch(() => {});
  });
});

describe.skipIf(!runDb)('POST /api/catalog/scraps/:id/commit — universe binding + relations (#7615)', () => {
  const UNI = `commit-uni-${NONCE}`;
  afterAll(async () => {
    await query('DELETE FROM catalog_ingredient_refs WHERE ref_id = $1', [UNI]).catch(() => {});
    await query('DELETE FROM universes WHERE id = $1', [UNI]).catch(() => {});
  });

  it('commits 25 tagged canon drafts and all 300 auto-relations in fewer than 65 SQL round trips', async () => {
    const universeRef = `commit-budget-${NONCE}`;
    const operationKey = randomUUID();
    receiptKeys.add(operationKey);
    const scrap = await catalogDB.createScrap({ rawText: 'Example query budget source' });
    createdScrapIds.add(scrap.id);
    await query(`INSERT INTO universes (id, name, data) VALUES ($1, $2, jsonb_build_object('id', $1::text, 'name', $2::text))`,
      [universeRef, 'Example query budget universe']);
    const tag = `Batch Probe ${NONCE}`;
    const accepted = Array.from({ length: 25 }, (_, i) => ({
      type: ['character', 'place', 'object'][i % 3],
      name: `Example draft ${i}`,
      tags: [i === 0 ? tag : tag.toUpperCase()],
      ...(i === 0 ? { span: { start: 1, end: 4 } } : {}),
    }));
    try {
      const queries = vi.spyOn(pg.Client.prototype, 'query');
      let roundTrips;
      const ingredients = await catalogDB.commitScrap({ scrapId: scrap.id, universeRef, operationKey, accepted })
        .finally(() => {
          roundTrips = queries.mock.calls.length;
          queries.mockRestore();
        });
      const ids = ingredients.map(({ id }) => id);
      ids.forEach(id => createdIngredientIds.add(id));
      expect(roundTrips).toBeGreaterThan(0);
      expect(roundTrips).toBeLessThan(65);
      expect(ingredients.map(({ name }) => name)).toEqual(accepted.map(({ name }) => name));
      for (const ingredient of ingredients) expect(ingredient.tags).toContain(tag);
      const sources = await catalogDB.listSourcesForScrap(scrap.id);
      expect(sources).toHaveLength(25);
      expect(sources.find(({ ingredientId }) => ingredientId === ids[0]).span).toEqual({ start: 1, end: 4 });
      expect(sources.find(({ ingredientId }) => ingredientId === ids[1]).span).toBeNull();
      const { rows: edges } = await query(`SELECT from_id, to_id, kind FROM catalog_ingredient_relations
        WHERE from_id = ANY($1::text[]) AND NOT deleted`, [ids]);
      const sorted = [...ids].sort();
      expect(new Set(edges.map(({ from_id, to_id, kind }) => `${from_id}:${to_id}:${kind}`))).toEqual(
        new Set(sorted.flatMap((from, i) => sorted.slice(i + 1).map(to => `${from}:${to}:related-to`))),
      );
      const { rows: [universe] } = await query('SELECT data FROM universes WHERE id = $1', [universeRef]);
      expect(['characters', 'places', 'objects'].map(field => universe.data[field].map(({ ingredientId }) => ingredientId)))
        .toEqual(['character', 'place', 'object'].map(type => ingredients.filter(ingredient => ingredient.type === type).map(({ id }) => id)));
    } finally {
      await query('DELETE FROM universes WHERE id = $1', [universeRef]);
    }
  });

  it('replays a lost response and concurrent commits without duplicating the batch, and rejects changed input', async () => {
    const scrap = await catalogDB.createScrap({ rawText: 'Example receipt source' });
    createdScrapIds.add(scrap.id);
    await query(`INSERT INTO universes (id, name, data) VALUES ($1, $2, jsonb_build_object('id', $1::text, 'name', $2::text)) ON CONFLICT DO NOTHING`, [UNI, 'Example Universe']);
    const operationKey = randomUUID();
    receiptKeys.add(operationKey);
    const body = {
      operationKey, universeRef: UNI,
      accepted: [
        { type: 'idea', name: 'Example receipt A', payload: { a: 1, b: 2 } },
        { type: 'idea', name: 'Example receipt B' },
      ],
    };
    const post = (input) => request(makeApp()).post(`/api/catalog/scraps/${scrap.id}/commit`).send(input);
    const [first, concurrent] = await Promise.all([post(body), post(body)]);
    expect(first.status).toBe(201);
    expect(concurrent.status).toBe(201);
    expect(concurrent.body.ingredients).toEqual(first.body.ingredients);
    const ids = first.body.ingredients.map(row => row.id);
    ids.forEach(id => createdIngredientIds.add(id));
    const counts = async () => {
      const { rows: [row] } = await query(`SELECT
        (SELECT count(*) FROM catalog_ingredient_sources WHERE scrap_id = $1) AS sources,
        (SELECT count(*) FROM catalog_ingredients WHERE id = ANY($2::text[])) AS ingredients,
        (SELECT count(*) FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($2::text[])) AS revisions,
        (SELECT count(*) FROM catalog_ingredient_refs WHERE ingredient_id = ANY($2::text[])) AS refs,
        (SELECT count(*) FROM catalog_ingredient_relations WHERE from_id = ANY($2::text[])) AS edges`, [scrap.id, ids]);
      return row;
    };
    const originalCounts = await counts();
    expect(originalCounts).toEqual({ sources: '2', ingredients: '2', revisions: '2', refs: '4', edges: '1' });
    // A fresh process has no request cache: it must replay the durable receipt.
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { commitScrap } from './services/catalogDB/commit.js';
      import { catalogScrapCommitSchema } from './lib/catalog/catalogValidation.js';
      import { close } from './lib/db.js';
      const input = JSON.parse(process.argv[1]);
      const result = await commitScrap({ scrapId: input.scrapId, ...catalogScrapCommitSchema.parse(input.body) });
      await close();
      console.log('RECEIPT:' + JSON.stringify(result));
    `, JSON.stringify({ scrapId: scrap.id, body })], {
      cwd: new URL('../', import.meta.url),
      env: { ...process.env, NODE_ENV: 'test', PGDATABASE: POOL_CONFIG.database },
    });
    const restartedResult = JSON.parse(stdout.split('\n').find(line => line.startsWith('RECEIPT:')).slice(8));
    expect(restartedResult).toEqual(first.body.ingredients);
    const { embedBatch } = await import('../services/embeddings.js');
    const embedCalls = embedBatch.mock.calls.length;
    const replay = await post({ ...body, accepted: [
      { ...body.accepted[0], payload: { b: 2, a: 1 } }, body.accepted[1],
    ] });
    expect(replay.status).toBe(201);
    expect(replay.body.ingredients).toEqual(first.body.ingredients);
    expect(await counts()).toEqual(originalCounts);
    expect((await post({ ...body, accepted: [{ type: 'idea', name: 'Changed' }] })).status).toBe(409);
    expect(await counts()).toEqual(originalCounts);
    expect(embedBatch.mock.calls.length).toBe(embedCalls);
    const nextKey = randomUUID();
    receiptKeys.add(nextKey);
    const intentional = await post({ ...body, operationKey: nextKey });
    expect(intentional.status).toBe(201);
    intentional.body.ingredients.forEach(row => {
      createdIngredientIds.add(row.id);
      expect(ids).not.toContain(row.id);
    });
  });

  it('links every committed ingredient to the universe with the type-derived role, and clusters the batch with related-to edges', async () => {
    await query(`INSERT INTO universes (id, name, data) VALUES ($1, $2, jsonb_build_object('id', $1::text, 'name', $2::text)) ON CONFLICT (id) DO NOTHING`, [UNI, `Commit Universe ${NONCE}`]);
    const scrap = await catalogDB.createScrap({ rawText: `Commit binding source ${NONCE}` });
    createdScrapIds.add(scrap.id);

    const r = await request(makeApp())
      .post(`/api/catalog/scraps/${scrap.id}/commit`)
      .send({
        accepted: [
          { type: 'character', name: `Commit Hero ${NONCE}` },
          { type: 'idea', name: `Commit Idea ${NONCE}` },
        ],
        universeRef: UNI,
      });

    expect(r.status).toBe(201);
    expect(r.body.ingredients).toHaveLength(2);
    const [hero, idea] = r.body.ingredients;
    createdIngredientIds.add(hero.id);
    createdIngredientIds.add(idea.id);

    const heroRefs = await catalogDB.listRefsForIngredient(hero.id);
    expect(heroRefs).toHaveLength(2);
    expect(heroRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ refKind: 'universe', refId: UNI, role: 'owner' }),
      expect.objectContaining({ refKind: 'universe', refId: UNI, role: 'canon-character' }),
    ]));
    const ideaRefs = await catalogDB.listRefsForIngredient(idea.id);
    expect(ideaRefs).toHaveLength(2);
    expect(ideaRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ refKind: 'universe', refId: UNI, role: 'owner' }),
      expect.objectContaining({ refKind: 'universe', refId: UNI, role: 'reference' }),
    ]));

    // HAS_ANY_HOMING_REF is true for both — neither buckets as unlinked (#7615 core symptom).
    const facets = await request(makeApp()).get('/api/catalog/facets');
    const uniBucket = facets.body.universes.find((u) => u.refId === UNI);
    expect(uniBucket?.count).toBeGreaterThanOrEqual(2);

    // A single scrap's extractions form a connected cluster: one related-to
    // edge for the pair, direction = lexicographically smaller id first.
    const heroRelations = await catalogDB.listRelationsForIngredient(hero.id);
    const [smallerId, largerId] = [hero.id, idea.id].sort();
    const edge = [...heroRelations.outbound, ...heroRelations.inbound].find((e) => e.kind === 'related-to');
    expect(edge).toBeTruthy();
    expect(edge.fromId).toBe(smallerId);
    expect(edge.toId).toBe(largerId);
  });

  it('omitting universeRef reproduces prior behavior exactly — source link only, no homing ref', async () => {
    const scrap = await catalogDB.createScrap({ rawText: `Commit no-universe source ${NONCE}` });
    createdScrapIds.add(scrap.id);

    const r = await request(makeApp())
      .post(`/api/catalog/scraps/${scrap.id}/commit`)
      .send({ accepted: [{ type: 'idea', name: `Commit Unbound Idea ${NONCE}` }] });

    expect(r.status).toBe(201);
    const ing = r.body.ingredients[0];
    createdIngredientIds.add(ing.id);

    const refs = await catalogDB.listRefsForIngredient(ing.id);
    expect(refs).toHaveLength(0);
    const sources = await catalogDB.listSourcesForIngredient(ing.id);
    expect(sources).toHaveLength(1);
  });

  it('mints no relation edges for a single-item batch or a batch over the 25-row bound', async () => {
    const scrap = await catalogDB.createScrap({ rawText: `Commit bound source ${NONCE}` });
    createdScrapIds.add(scrap.id);
    const accepted = Array.from({ length: 26 }, (_, i) => ({ type: 'idea', name: `Commit Bound Idea ${i} ${NONCE}` }));

    const r = await request(makeApp())
      .post(`/api/catalog/scraps/${scrap.id}/commit`)
      .send({ accepted });

    expect(r.status).toBe(201);
    expect(r.body.ingredients).toHaveLength(26);
    for (const ing of r.body.ingredients) createdIngredientIds.add(ing.id);

    for (const ing of r.body.ingredients) {
      const rel = await catalogDB.listRelationsForIngredient(ing.id);
      expect(rel.outbound).toHaveLength(0);
      expect(rel.inbound).toHaveLength(0);
    }
  });

  it('persists reviewed ownership/use edges and evidence through reload without draft metadata', async () => {
    const scrap = await catalogDB.createScrap({ rawText: 'Example Owner lends an inherited pistol to Example Companion.' });
    createdScrapIds.add(scrap.id);
    const response = await request(makeApp()).post(`/api/catalog/scraps/${scrap.id}/commit`).send({
      accepted: [
        { draftId: 'pistol', type: 'object', name: 'Example Inherited Pistol' },
        { draftId: 'owner', type: 'character', name: 'Example Owner' },
        { draftId: 'user', type: 'character', name: 'Example Companion' },
      ],
      relationships: [
        { fromDraftId: 'pistol', toDraftId: 'owner', kind: 'owned-by', evidence: 'The owner inherited the pistol.' },
        { fromDraftId: 'pistol', toDraftId: 'user', kind: 'used-by', evidence: 'The companion borrowed the pistol.' },
      ],
      universeRef: UNI,
    });
    expect(response.status).toBe(201);
    for (const row of response.body.ingredients) createdIngredientIds.add(row.id);
    const [pistol, owner, user] = response.body.ingredients;
    const reloaded = await catalogDB.getIngredient(pistol.id);
    expect(reloaded.payload.evidence).toEqual([
      'owned-by → Example Owner: The owner inherited the pistol.',
      'used-by → Example Companion: The companion borrowed the pistol.',
    ]);
    expect(reloaded.payload).not.toHaveProperty('draftId');
    const relations = await catalogDB.listRelationsForIngredient(pistol.id);
    expect(relations.outbound).toEqual(expect.arrayContaining([
      expect.objectContaining({ toId: owner.id, kind: 'owned-by' }),
      expect.objectContaining({ toId: user.id, kind: 'used-by' }),
    ]));
    expect(relations.outbound).toHaveLength(2);
    expect((await catalogDB.listRelationsForIngredient(owner.id)).inbound)
      .toEqual([expect.objectContaining({ fromId: pistol.id, kind: 'owned-by' })]);
  });

  it('rolls back source links, universe refs, ingredients and earlier edges on a relation failure', async () => {
    const scrap = await catalogDB.createScrap({ rawText: 'Example relation rollback source' });
    createdScrapIds.add(scrap.id);
    const operationKey = randomUUID();
    receiptKeys.add(operationKey);
    const refs = await import('../services/catalogDB/refs.js');
    const realLink = refs.linkIngredientRelation;
    const linkedIds = new Set();
    let calls = 0;
    const spy = vi.spyOn(refs, 'linkIngredientRelation').mockImplementation(async (from, to, kind, options) => {
      linkedIds.add(from);
      linkedIds.add(to);
      if (++calls === 2) throw new Error('Injected second relation failure');
      return realLink(from, to, kind, options);
    });
    try {
      await expect(catalogDB.commitScrap({
        scrapId: scrap.id, universeRef: UNI, operationKey,
        accepted: ['a', 'b', 'c'].map(draftId => ({ draftId, type: 'idea', name: 'Example ' + draftId })),
        relationships: [
          { fromDraftId: 'a', toDraftId: 'b', kind: 'references', evidence: 'A references B.' },
          { fromDraftId: 'a', toDraftId: 'c', kind: 'references', evidence: 'A references C.' },
        ],
      })).rejects.toThrow('Injected second relation failure');
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect((await query('SELECT * FROM catalog_commit_receipts WHERE operation_key = $1', [operationKey])).rows).toEqual([]);
    const retry = await catalogDB.commitScrap({
      scrapId: scrap.id, operationKey,
      accepted: [{ type: 'idea', name: 'Example successful retry after rollback' }],
    });
    retry.forEach(row => createdIngredientIds.add(row.id));
    expect(retry).toHaveLength(1);
    for (const id of linkedIds) {
      expect(await catalogDB.getIngredient(id)).toBeNull();
      expect(await catalogDB.listSourcesForIngredient(id)).toEqual([]);
      expect(await catalogDB.listRefsForIngredient(id)).toEqual([]);
    }
    const edges = await query('SELECT * FROM catalog_ingredient_relations WHERE from_id = ANY($1::text[])', [[...linkedIds]]);
    expect(edges.rows).toEqual([]);
  });

  it('rolls back every ingredient, ref, and relation edge on a mid-batch failure', async () => {
    const scrap = await catalogDB.createScrap({ rawText: `Commit rollback source ${NONCE}` });
    createdScrapIds.add(scrap.id);
    // A null `name` clears the route/Zod boundary (commitScrap itself does no
    // input validation — that's the route layer's job) but violates the
    // `catalog_ingredients.name TEXT NOT NULL` DB constraint on the second
    // insert, forcing a real mid-transaction failure.
    await expect(catalogDB.commitScrap({
      scrapId: scrap.id,
      accepted: [
        { type: 'idea', name: `Commit Rollback First ${NONCE}` },
        { type: 'idea', name: null },
      ],
      universeRef: UNI,
    })).rejects.toThrow();

    const { items } = await catalogDB.listIngredients({ query: `Commit Rollback First ${NONCE}` });
    expect(items).toHaveLength(0); // the first insert did not survive the rollback
  });
});

describe.skipIf(!runDb)('GET /api/catalog/facets + ingredient filters (#1762)', () => {
  const UNI = `route-uni-${NONCE}`;
  afterAll(async () => {
    await query('DELETE FROM catalog_ingredient_refs WHERE ref_id = $1', [UNI]).catch(() => {});
    await query('DELETE FROM universes WHERE id = $1', [UNI]).catch(() => {});
  });

  it('returns the facets envelope with universe membership + bucket counts', async () => {
    await query(`INSERT INTO universes (id, name, data) VALUES ($1, $2, jsonb_build_object('id', $1::text, 'name', $2::text)) ON CONFLICT (id) DO NOTHING`, [UNI, `Route Universe ${NONCE}`]);
    const linked = await catalogDB.createIngredient({ type: 'character', name: `Route Linked ${NONCE}`, tags: [`rt-${NONCE}`] });
    const raw = await catalogDB.createIngredient({ type: 'idea', name: `Route Raw ${NONCE}` });
    createdIngredientIds.add(linked.id);
    createdIngredientIds.add(raw.id);
    await catalogDB.linkIngredientToRef(linked.id, 'universe', UNI, 'cast-character');

    const r = await request(makeApp()).get('/api/catalog/facets');
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.types)).toBe(true);
    expect(Array.isArray(r.body.universes)).toBe(true);
    expect(Array.isArray(r.body.tags)).toBe(true);
    expect(typeof r.body.total).toBe('number');
    expect(typeof r.body.unlinkedCount).toBe('number');
    expect(typeof r.body.orphanedCount).toBe('number');
    const uni = r.body.universes.find((u) => u.refId === UNI);
    expect(uni?.name).toBe(`Route Universe ${NONCE}`);
    expect(uni?.count).toBeGreaterThanOrEqual(1);

    // The ref filter lists only the linked ingredient.
    const filtered = await request(makeApp()).get(`/api/catalog/ingredients?refKind=universe&refId=${UNI}`);
    expect(filtered.status).toBe(200);
    const ids = filtered.body.items.map((i) => i.id);
    expect(ids).toContain(linked.id);
    expect(ids).not.toContain(raw.id);
  });

  it('400s on an unpaired refKind and on combined album filters', async () => {
    const noRefId = await request(makeApp()).get('/api/catalog/ingredients?refKind=universe');
    expect(noRefId.status).toBe(400);
    const combined = await request(makeApp()).get('/api/catalog/ingredients?unlinked=true&orphaned=true');
    expect(combined.status).toBe(400);
  });
});

describe.skipIf(!runDb)('GET /api/catalog/ingredients?scrapId= (#7617)', () => {
  it('filters to ingredients extracted from the given source scrap', async () => {
    const scrap = await catalogDB.createScrap({ title: `Filter Scrap ${NONCE}`, rawText: 'Filter probe text.', sourceKind: 'paste' });
    createdScrapIds.add(scrap.id);
    const inScrap = await catalogDB.createIngredient({ type: 'character', name: `Scrap Filter In ${NONCE}` });
    const outOfScrap = await catalogDB.createIngredient({ type: 'character', name: `Scrap Filter Out ${NONCE}` });
    createdIngredientIds.add(inScrap.id);
    createdIngredientIds.add(outOfScrap.id);
    await catalogDB.linkIngredientToSource(inScrap.id, scrap.id);

    const r = await request(makeApp()).get(`/api/catalog/ingredients?scrapId=${scrap.id}`);
    expect(r.status).toBe(200);
    const ids = r.body.items.map((i) => i.id);
    expect(ids).toContain(inScrap.id);
    expect(ids).not.toContain(outOfScrap.id);
  });
});

describe.skipIf(!runDb)('shared card and lock HTTP boundaries', () => {
  it('changes only the persisted lock with history and accepts no accidental payload save', async () => {
    const ingredient = await catalogDB.createIngredient({ type: 'character', name: 'Example courier', payload: { locked: false, physicalDescription: 'A coat.' } });
    createdIngredientIds.add(ingredient.id);
    // Simulate a later-version/legacy extension; lock writes must never sanitize it away.
    await query("UPDATE catalog_ingredients SET payload = payload || $2::jsonb WHERE id = $1", [ingredient.id, { futureCanon: { retained: true }, notes: 'Concurrent saved note.' }]);
    const before = await catalogDB.getIngredient(ingredient.id);
    const bad = await request(makeApp()).patch(`/api/catalog/ingredients/${ingredient.id}/lock`).send({ locked: true, payload: { notes: 'Stale draft' } });
    expect(bad.status).toBe(400);
    const response = await request(makeApp()).patch(`/api/catalog/ingredients/${ingredient.id}/lock`).send({ locked: true });
    expect(response.status).toBe(200);
    expect(response.body.payload).toEqual({ ...before.payload, locked: true });
    expect(response.body.updatedAt).not.toBe(before.updatedAt);
    const revisions = await catalogDB.listIngredientRevisions(ingredient.id);
    expect(revisions.items[0].payload).toEqual(response.body.payload);
    expect((await request(makeApp()).patch(`/api/catalog/ingredients/${ingredient.id}/lock`).send({ locked: 'true' })).status).toBe(400);
  });
  it('hydrates valid80-character IDs with chosen portrait and bounded card fields', async () => {
    const id = `example-card-${NONCE}-`.padEnd(80, 'x');
    const ingredient = await catalogDB.createIngredient({ id, type: 'character', name: 'Example guide', payload: { physicalDescription: 'A coat.', notes: 'Long authored content.', voiceCanon: { description: 'Private direction.' } } });
    createdIngredientIds.add(ingredient.id);
    await catalogDB.attachMedia(id, 'selected-cover.png', 'portrait');
    const response = await request(makeApp()).get(`/api/catalog/ingredient-cards?${new URLSearchParams({ ids: `${id},missing-example` })}`);
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({ id, canonicalId: id, thumbnailKey: 'selected-cover.png', payload: { physicalDescription: 'A coat.' } });
    expect(response.body.items[0].payload).not.toHaveProperty('notes');
    expect(response.body.items[0].payload).not.toHaveProperty('voiceCanon');
    expect((await request(makeApp()).get('/api/catalog/ingredient-cards')).status).toBe(400);
    expect((await request(makeApp()).get(`/api/catalog/ingredient-cards?ids=${Array.from({ length: 51 }, (_, i) => `id-${i}`).join(',')}`)).status).toBe(400);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/ingredients/:id/media/generated (#13833)', () => {
  it('files a render once under a server-chosen kind and reports a repeat as already attached', async () => {
    const ing = await catalogDB.createIngredient({ type: 'character', name: 'Example generated subject' });
    createdIngredientIds.add(ing.id);
    const url = `/api/catalog/ingredients/${ing.id}/media/generated`;
    const first = await request(makeApp()).post(url).send({ mediaKey: `generated-route-${NONCE}-a.png` });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ kind: 'portrait', attached: true, media: { kind: 'portrait' } });
    const second = await request(makeApp()).post(url).send({ mediaKey: `generated-route-${NONCE}-b.png` });
    expect(second.body).toMatchObject({ kind: 'reference', attached: true });
    const repeat = await request(makeApp()).post(url).send({ mediaKey: `generated-route-${NONCE}-a.png` });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ kind: 'portrait', attached: false });
    expect((await catalogDB.listMediaForIngredient(ing.id)).map((m) => [m.mediaKey, m.kind])).toEqual([
      [`generated-route-${NONCE}-a.png`, 'portrait'], [`generated-route-${NONCE}-b.png`, 'reference'],
    ]);
    expect((await request(makeApp()).post(url).send({ mediaKey: `missing-${NONCE}.png` })).status).toBe(422);
    expect((await request(makeApp()).post('/api/catalog/ingredients/nonexistent/media/generated')
      .send({ mediaKey: `generated-route-${NONCE}-c.png` })).status).toBe(404);
  });
});

describe.skipIf(!runDb)('deleting a consolidated catalog record', () => {
  it('refuses with a recovery instruction until the merge is undone', async () => {
    const make = () => catalogDB.createIngredient({ type: 'character', name: `Consolidated example ${NONCE}`, payload: { locked: false } });
    const [source, survivor] = [await make(), await make()];
    createdIngredientIds.add(source.id);
    createdIngredientIds.add(survivor.id);
    const app = makeApp();
    const input = { sourceId: source.id, survivorId: survivor.id };
    const preview = await request(app).post('/api/catalog/ingredients/merge').send(input);
    const merged = await request(app).post('/api/catalog/ingredients/merge')
      .send({ ...input, dryRun: false, previewToken: preview.body.previewToken });
    expect(merged.status).toBe(200);
    mergeIds.add(merged.body.id);

    for (const id of [survivor.id, source.id]) {
      const refused = await request(app).delete(`/api/catalog/ingredients/${id}`);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'CATALOG_INGREDIENT_MERGED',
        error: 'This record was consolidated with another one. Undo that under Local consolidation on its page, then delete it.',
      });
    }
    const self = await request(app).post(`/api/catalog/ingredients/${survivor.id}/relations`)
      .send({ toId: source.id, kind: 'related-to' });
    expect(self.status).toBe(400);
    expect(self.body.error).toBe('Cannot relate an ingredient to itself');

    expect((await request(app).post(`/api/catalog/ingredient-merges/${merged.body.id}/recover`)).status).toBe(200);
    expect((await request(app).delete(`/api/catalog/ingredients/${survivor.id}`)).status).toBe(204);
  });
});

describe.skipIf(!runDb)('POST /api/catalog/bulk-import — portrait replacement', () => {
  it('retires the previous portrait when an import sets a different one', async () => {
    const name = `Portrait replace import ${NONCE}`;
    const old = await catalogDB.createIngredient({ type: 'idea', name });
    createdIngredientIds.add(old.id);
    await catalogDB.attachMedia(old.id, `portrait-before-${NONCE}.png`, 'portrait');
    const bundle = {
      ref: { kind: 'series', id: `portrait-replace-${NONCE}` },
      ingredients: [{ id: old.id, type: 'idea', name, media: [{ mediaKey: `portrait-after-${NONCE}.png`, kind: 'portrait' }] }],
    };
    const response = await request(makeApp()).post('/api/catalog/bulk-import')
      .send({ format: 'json', payload: JSON.stringify(bundle) });
    expect(response.status).toBe(201);
    const portraits = (await catalogDB.listMediaForIngredient(old.id)).filter(row => row.kind === 'portrait');
    expect(portraits.map(row => row.mediaKey)).toEqual([`portrait-after-${NONCE}.png`]);
  });
});

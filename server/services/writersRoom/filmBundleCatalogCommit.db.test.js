import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { currentPayloadSchemaVersion, defaultTagsForType } from '../../lib/catalog/catalogTypes.js';
import { sanitizeBiblePayload } from '../catalogDB/shared.js';
import { linkFilmBundleCatalog } from './filmBundleCatalogCommit.js';

vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'film-bundle-test', UNKNOWN_INSTANCE_ID: 'unknown' }));
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Film bundle Catalog links', health.connected, health.error);
if (ready) await ensureSchema();
const prefix = randomUUID();
const ids = [`cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`];
const [oldId, canonicalId, otherId] = ids;
const batchIds = [];
const unicodeIds = [];
const mergeId = `film-test-${prefix}`;
const workId = `wr-work-${randomUUID()}`;
const batchWorkId = `wr-work-${randomUUID()}`;
const unicodeWorkId = `wr-work-${randomUUID()}`;
const imported = { id: oldId, type: 'character', name: 'Fictional Original', payload: { description: 'Earlier look' }, tags: [], roles: ['cast'],
  media: [{ kind: 'reference', sha256: 'a'.repeat(64) }] };

afterAll(async () => {
  if (!ready) return;
  const allIds = [...ids, ...batchIds, ...unicodeIds];
  await query('DELETE FROM catalog_ingredient_refs WHERE ref_kind = $1 AND ref_id = ANY($2)', ['work', [workId, batchWorkId, unicodeWorkId]]);
  await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [allIds]);
  await query('DELETE FROM catalog_ingredient_revisions WHERE ingredient_id = ANY($1)', [allIds]);
  await query('DELETE FROM catalog_ingredient_merges WHERE id = $1', [mergeId]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [allIds]);
  await close();
});

describe.skipIf(!ready)('Film Catalog identity linking on PostgreSQL', () => {
  it('uses the canonical renamed identity on import and retry without overwriting the new reference', async () => {
    for (const [id, name, description] of [[oldId, 'Fictional Original', 'Earlier look'], [canonicalId, 'Fictional Renamed', 'Newer look'], [otherId, 'Fictional Original', 'Different person']]) {
      await query('INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1, $2, $3, $4::jsonb, $5)',
        [id, 'character', name, JSON.stringify({ description }), 'film-bundle-test']);
    }
    await query('INSERT INTO catalog_ingredient_merges (id, source_id, survivor_id, before_state, after_fingerprint) VALUES ($1,$2,$3,$4::jsonb,$5)', [mergeId, oldId, canonicalId, '{}', 'fixture']);
    await query('INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, metadata) VALUES ($1,$2,$3,$4::jsonb)', [canonicalId, 'new-reference.png', 'reference', '{"prompt":"newer"}']);
    const before = (await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [ids])).rows;
    const mediaById = new Map([[canonicalId, [{ kind: 'reference', sha256: 'b'.repeat(64) }]]]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await linkFilmBundleCatalog(workId, [imported], { mediaById });
      expect(result).toEqual([{ sourceId: oldId, targetId: canonicalId, action: 'reuse', metadataMismatch: true, referenceMismatch: true }]);
    }
    expect((await query('SELECT id, name, payload, updated_at FROM catalog_ingredients WHERE id = ANY($1) ORDER BY id', [ids])).rows).toEqual(before);
    expect((await query('SELECT ingredient_id, role FROM catalog_ingredient_refs WHERE ref_kind = $1 AND ref_id = $2 AND deleted = false', ['work', workId])).rows)
      .toEqual([{ ingredient_id: canonicalId, role: 'cast' }]);
    expect((await query('SELECT media_key, metadata FROM catalog_ingredient_media WHERE ingredient_id = $1 AND deleted = false', [canonicalId])).rows)
      .toEqual([{ media_key: 'new-reference.png', metadata: { prompt: 'newer' } }]);
  });

  it('skips lockCatalog on dryRun and keeps SQL query count bounded for a multi-item bundle', async () => {
    const types = ['character', 'place', 'object'];
    const items = [];
    const mediaBySource = new Map();
    for (let i = 0; i < 12; i++) {
      const type = types[i % types.length];
      const id = `cat-${type.slice(0, 3)}-${randomUUID()}`;
      batchIds.push(id);
      const name = `Fictional Batch ${prefix} ${i}`;
      const sha256 = `${String(i).padStart(4, '0')}`.padEnd(64, 'b');
      items.push({
        id,
        type,
        name,
        payload: { ...sanitizeBiblePayload(type, name, { description: `Batch item ${i}` }), schemaVersion: currentPayloadSchemaVersion(type) },
        tags: [...defaultTagsForType(type)],
        roles: ['cast'],
        media: [{ kind: 'reference', sha256 }],
      });
      mediaBySource.set(id, [{
        mediaKey: `batch-${prefix}-${i}.png`,
        kind: 'reference',
        sha256,
        role: 'still',
        caption: null,
        metadata: {},
        library: {},
      }]);
    }
    const dryQueries = [];
    const commitQueries = [];
    await withTransaction(async (client) => {
      let currentLog = dryQueries;
      const clientProto = Object.getPrototypeOf(client);
      const originalQuery = clientProto.query;
      const spy = vi.spyOn(clientProto, 'query').mockImplementation(function (sql, ...rest) {
        currentLog.push(String(typeof sql === 'string' ? sql : sql?.text ?? sql).trim());
        return originalQuery.call(this, sql, ...rest);
      });
      try {
        await linkFilmBundleCatalog(batchWorkId, items, { dryRun: true, client });
        currentLog = commitQueries;
        const linked = await linkFilmBundleCatalog(batchWorkId, items, { mediaBySource, client });
        expect(linked).toHaveLength(12);
        expect(linked.every((entry) => entry.action === 'create')).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
    expect(dryQueries.some((sql) => /^LOCK TABLE\b/i.test(sql))).toBe(false);
    expect(commitQueries[0]).toMatch(/^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE$/i);
    expect(commitQueries.length).toBeLessThanOrEqual(20);
  });

  it('preserves PostgreSQL lower(btrim(...)) Unicode name and alias conflict semantics without creating duplicates', async () => {
    const existingNameId = `cat-chr-${randomUUID()}`;
    const existingAliasId = `cat-plc-${randomUUID()}`;
    const incomingNameConflictId = `cat-chr-${randomUUID()}`;
    const incomingAliasConflictId = `cat-plc-${randomUUID()}`;
    const incomingSafeUnicodeId = `cat-chr-${randomUUID()}`;
    unicodeIds.push(existingNameId, existingAliasId, incomingNameConflictId, incomingAliasConflictId, incomingSafeUnicodeId);

    const unicodeName = `İ-${prefix}`;
    const asciiName = `i-${prefix}`;
    const unicodeAlias = `İ-alias-${prefix}`;
    const asciiAlias = `i-alias-${prefix}`;
    const safeUnicodeName = `İris-${prefix}`;

    await query(
      'INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1, $2, $3, $4::jsonb, $5)',
      [existingNameId, 'character', unicodeName, JSON.stringify({ description: 'Existing dotted I character' }), 'film-bundle-test'],
    );
    await query(
      'INSERT INTO catalog_ingredients (id, type, name, payload, origin_instance_id) VALUES ($1, $2, $3, $4::jsonb, $5)',
      [existingAliasId, 'place', `Existing Place ${prefix}`, JSON.stringify({ description: 'Existing place with Unicode alias', aliases: [unicodeAlias] }), 'film-bundle-test'],
    );

    const makeItem = (id, type, name, description) => ({
      id,
      type,
      name,
      payload: { ...sanitizeBiblePayload(type, name, { description }), schemaVersion: currentPayloadSchemaVersion(type) },
      tags: [...defaultTagsForType(type)],
      roles: ['cast'],
      media: [],
    });

    // Existing 'İ-...' vs incoming distinct-ID 'i-...' must conflict on both dryRun and commit.
    const nameConflictItem = makeItem(incomingNameConflictId, 'character', asciiName, 'Incoming ASCII i');
    await expect(linkFilmBundleCatalog(unicodeWorkId, [nameConflictItem], { dryRun: true }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
    await expect(linkFilmBundleCatalog(unicodeWorkId, [nameConflictItem]))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });

    // Existing alias 'İ-alias-...' vs incoming distinct-ID 'i-alias-...' must also conflict.
    const aliasConflictItem = makeItem(incomingAliasConflictId, 'place', asciiAlias, 'Incoming ASCII alias');
    await expect(linkFilmBundleCatalog(unicodeWorkId, [aliasConflictItem], { dryRun: true }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
    await expect(linkFilmBundleCatalog(unicodeWorkId, [aliasConflictItem]))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });

    // Neither conflicting incoming ID should have been created as a duplicate.
    const conflictingRows = await query(
      'SELECT id FROM catalog_ingredients WHERE id = ANY($1)',
      [[incomingNameConflictId, incomingAliasConflictId]],
    );
    expect(conflictingRows.rows).toEqual([]);

    // Non-conflicting Unicode ingredient imports losslessly and reuses cleanly on retry.
    const safeItem = makeItem(incomingSafeUnicodeId, 'character', safeUnicodeName, 'Lossless Unicode character');
    const created = await linkFilmBundleCatalog(unicodeWorkId, [safeItem]);
    expect(created).toEqual([{
      sourceId: incomingSafeUnicodeId,
      targetId: incomingSafeUnicodeId,
      action: 'create',
      metadataMismatch: false,
      referenceMismatch: false,
    }]);
    const stored = (await query('SELECT id, name, payload FROM catalog_ingredients WHERE id = $1', [incomingSafeUnicodeId])).rows[0];
    expect(stored.name).toBe(safeUnicodeName);
    expect(stored.payload).toEqual(safeItem.payload);

    const retried = await linkFilmBundleCatalog(unicodeWorkId, [safeItem]);
    expect(retried).toEqual([{
      sourceId: incomingSafeUnicodeId,
      targetId: incomingSafeUnicodeId,
      action: 'reuse',
      metadataMismatch: false,
      referenceMismatch: false,
    }]);
  });
});

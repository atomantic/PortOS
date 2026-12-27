import { describe, expect, it, vi } from 'vitest';
import { currentPayloadSchemaVersion, defaultTagsForType } from '../../lib/catalog/catalogTypes.js';
import { sanitizeBiblePayload } from '../catalogDB/shared.js';

vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'film-bundle-unit-test', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../../lib/db.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, afterTransactionCommit: vi.fn() };
});

const { linkFilmBundleCatalog } = await import('./filmBundleCatalogCommit.js');

const WORK_ID = 'wr-work-11111111-1111-1111-1111-111111111111';
const TYPES = ['character', 'place', 'object'];

function makeBundle(count, { imagesPerItem = 2 } = {}) {
  const items = [];
  const mediaBySource = new Map();
  for (let i = 0; i < count; i++) {
    const type = TYPES[i % TYPES.length];
    const prefix = type === 'character' ? 'chr' : type === 'place' ? 'plc' : 'obj';
    const id = `cat-${prefix}-${String(i).padStart(4, '0')}`;
    const name = `Fictional ${type} ${i}`;
    const basePayload = { ...sanitizeBiblePayload(type, name, { description: `Desc ${i}` }), schemaVersion: currentPayloadSchemaVersion(type) };
    const tags = [...defaultTagsForType(type)];
    const itemMedia = [];
    const sourceMedia = [];
    for (let m = 0; m < imagesPerItem; m++) {
      const kind = m === 0 ? 'portrait' : 'reference';
      const sha256 = `${String(i).padStart(4, '0')}${String(m).padStart(2, '0')}`.padEnd(64, 'a');
      itemMedia.push({ kind, sha256 });
      sourceMedia.push({
        mediaKey: `bundle-${i}-${m}.png`,
        kind,
        sha256,
        role: m === 0 ? null : 'still',
        caption: `Caption ${i}-${m}`,
        metadata: { prompt: `Prompt ${i}-${m}` },
        library: {},
      });
    }
    items.push({ id, type, name, payload: basePayload, tags, roles: ['cast', 'cast'], media: itemMedia });
    mediaBySource.set(id, sourceMedia);
  }
  return { items, mediaBySource };
}

function createRecordingClient({
  canonicalRows = [],
  rawConflictIds = [],
  nameCandidateRows = [],
  overrideCreatedPayload = null,
} = {}) {
  const queries = [];
  const now = new Date('2026-01-01T00:00:00.000Z');
  const client = {
    query: vi.fn(async (sql, params = []) => {
      queries.push({ sql: sql.trim(), params });
      if (/^LOCK TABLE\b/i.test(sql.trim())) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("jsonb_array_elements_text(i.payload->'aliases')")) {
        const [ids, types, names] = params;
        const rows = [];
        for (let idx = 0; idx < ids.length; idx++) {
          const reqId = ids[idx];
          const reqType = types[idx];
          const reqKey = String(names[idx] || '').trim().toLowerCase();
          for (const row of nameCandidateRows) {
            if (row.requested_key) {
              if (row.requested_key === reqId) rows.push(row);
              continue;
            }
            if (row.type !== reqType) continue;
            const aliases = row.payload?.aliases;
            const matched = String(row.name || '').trim().toLowerCase() === reqKey
              || (Array.isArray(aliases) && aliases.some((a) => String(a).trim().toLowerCase() === reqKey));
            if (matched) rows.push({ ...row, requested_key: reqId });
          }
        }
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('catalog_canonical_ingredient_id(requested.id)')) {
        const wanted = new Set(params[0] || []);
        const rows = canonicalRows.filter((row) => wanted.has(row.requested_key));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('SELECT id FROM catalog_ingredients WHERE id = ANY')) {
        const wanted = new Set(params[0] || []);
        const rows = rawConflictIds.filter((id) => wanted.has(id)).map((id) => ({ id }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('FROM catalog_tags WHERE id = ANY')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO catalog_tags')) {
        const rows = [];
        for (let i = 0; i < params.length; i += 2) rows.push({ id: params[i], label: params[i + 1] });
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO catalog_ingredients')) {
        const [ids, types, names, payloads, tagsJson] = params;
        const rows = ids.map((id, i) => ({
          id,
          type: types[i],
          name: names[i],
          payload: overrideCreatedPayload ? overrideCreatedPayload(id, JSON.parse(payloads[i])) : JSON.parse(payloads[i]),
          tags: JSON.parse(tagsJson[i]),
          embedding_model: null,
          origin_instance_id: 'film-bundle-unit-test',
          created_at: now,
          updated_at: now,
          deleted: false,
          deleted_at: null,
          sync_sequence: '1',
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO catalog_ingredient_revisions')) {
        return { rows: [], rowCount: (params[0] || []).length };
      }
      if (sql.includes('catalog_identity_operations')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT id FROM catalog_ingredients') && sql.includes('FOR UPDATE')) {
        return { rows: (params[0] || []).map((id) => ({ id })), rowCount: (params[0] || []).length };
      }
      if (sql.includes('UPDATE catalog_ingredient_media')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO catalog_ingredient_media')) {
        const [ids, mediaKeys, kinds] = params;
        const rows = ids.map((ingredient_id, i) => ({
          ingredient_id,
          media_key: mediaKeys[i],
          kind: kinds[i],
          role: null,
          caption: null,
          metadata: {},
          library: {},
          created_at: now,
          updated_at: now,
          deleted: false,
          deleted_at: null,
          sync_sequence: '1',
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO catalog_ingredient_refs')) {
        return { rows: [], rowCount: (params[0] || []).length };
      }
      throw new Error(`Unexpected SQL in mock client: ${sql}`);
    }),
  };
  return { client, queries };
}

describe('linkFilmBundleCatalog batching and lock deferral', () => {
  it('skips lockCatalog on dryRun: true and acquires it first on dryRun: false', async () => {
    const { items, mediaBySource } = makeBundle(5);

    const dry = createRecordingClient();
    const dryPlan = await linkFilmBundleCatalog(WORK_ID, items, { dryRun: true, client: dry.client });
    expect(dryPlan).toHaveLength(5);
    expect(dry.queries.some((q) => /LOCK TABLE/i.test(q.sql))).toBe(false);

    const commit = createRecordingClient();
    const commitPlan = await linkFilmBundleCatalog(WORK_ID, items, { mediaBySource, client: commit.client });
    expect(commitPlan).toEqual(dryPlan);
    expect(commit.queries[0].sql).toMatch(/^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE$/i);
    expect(commit.queries.filter((q) => /^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE$/i.test(q.sql))).toHaveLength(1);
  });

  it('keeps SQL query count bounded (O(1) in item count) across 5-item and 50-item bundles', async () => {
    const small = makeBundle(5, { imagesPerItem: 2 });
    const large = makeBundle(50, { imagesPerItem: 2 });

    const drySmall = createRecordingClient();
    const dryLarge = createRecordingClient();
    await linkFilmBundleCatalog(WORK_ID, small.items, { dryRun: true, client: drySmall.client });
    await linkFilmBundleCatalog(WORK_ID, large.items, { dryRun: true, client: dryLarge.client });
    expect(dryLarge.queries.length).toBe(drySmall.queries.length);
    expect(dryLarge.queries.length).toBeLessThanOrEqual(6);

    const commitSmall = createRecordingClient();
    const commitLarge = createRecordingClient();
    await linkFilmBundleCatalog(WORK_ID, small.items, { mediaBySource: small.mediaBySource, client: commitSmall.client });
    await linkFilmBundleCatalog(WORK_ID, large.items, { mediaBySource: large.mediaBySource, client: commitLarge.client });
    expect(commitLarge.queries.length).toBe(commitSmall.queries.length);
    expect(commitLarge.queries.length).toBeLessThanOrEqual(20);

    // Verify attachMediaBatch preserved existing metadata on conflict (no role/caption/metadata/library overwrite).
    const mediaInsert = commitLarge.queries.find((q) => q.sql.includes('INSERT INTO catalog_ingredient_media'));
    expect(mediaInsert).toBeDefined();
    expect(mediaInsert.params[0]).toHaveLength(100);
    expect(mediaInsert.sql).not.toMatch(/role\s*=\s*EXCLUDED\.role/i);
    expect(mediaInsert.sql).not.toMatch(/metadata\s*=\s*CASE/i);
    expect(mediaInsert.sql).not.toMatch(/library\s*=\s*EXCLUDED\.library/i);

    // Verify refs were deduplicated per item (50 items * 1 unique role 'cast').
    const refInsert = commitLarge.queries.find((q) => q.sql.includes('INSERT INTO catalog_ingredient_refs'));
    expect(refInsert).toBeDefined();
    expect(refInsert.params[0]).toHaveLength(50);
  });

  it('rejects unavailable raw IDs with 409 FILM_BUNDLE_CATALOG_CONFLICT in batched check', async () => {
    const { items } = makeBundle(3);
    const { client } = createRecordingClient({ rawConflictIds: [items[1].id] });
    await expect(linkFilmBundleCatalog(WORK_ID, items, { dryRun: true, client }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT', message: `Catalog identity is unavailable: ${items[1].id}` });
  });

  it('rejects alias and name collisions per distinct type with 409 FILM_BUNDLE_CATALOG_CONFLICT', async () => {
    const { items } = makeBundle(3);
    const now = new Date('2026-01-01T00:00:00.000Z');
    const { client } = createRecordingClient({
      nameCandidateRows: [{
        id: 'cat-plc-existing',
        type: items[1].type,
        name: 'Different Name',
        payload: { aliases: [items[1].name.toUpperCase()] },
        tags: [],
        embedding_model: null,
        origin_instance_id: 'film-bundle-unit-test',
        created_at: now,
        updated_at: now,
        deleted: false,
        deleted_at: null,
        sync_sequence: '1',
      }],
    });
    await expect(linkFilmBundleCatalog(WORK_ID, items, { dryRun: true, client }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
  });

  it('uses SQL-returned requested_key directly without re-indexing Unicode collation keys in JS', async () => {
    const { items } = makeBundle(1);
    items[0].name = 'i';
    const now = new Date('2026-01-01T00:00:00.000Z');
    // Simulate PostgreSQL lower('İ') === 'i' returning the row under requested_key,
    // even though JS 'İ'.toLowerCase() === 'i\u0307' would not equal 'i'.
    const { client } = createRecordingClient({
      nameCandidateRows: [{
        requested_key: items[0].id,
        id: 'cat-chr-unicode-existing',
        type: items[0].type,
        name: 'İ',
        payload: { description: 'Existing Unicode character' },
        tags: [],
        embedding_model: null,
        origin_instance_id: 'film-bundle-unit-test',
        created_at: now,
        updated_at: now,
        deleted: false,
        deleted_at: null,
        sync_sequence: '1',
      }],
    });
    await expect(linkFilmBundleCatalog(WORK_ID, items, { dryRun: true, client }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
  });

  it('preserves lossless restoration and missing media checks on batched commit', async () => {
    const { items, mediaBySource } = makeBundle(2);
    const lossy = createRecordingClient({
      overrideCreatedPayload: (id, payload) => (id === items[0].id ? { ...payload, description: 'changed' } : payload),
    });
    await expect(linkFilmBundleCatalog(WORK_ID, items, { mediaBySource, client: lossy.client }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT', message: `Catalog item cannot be restored losslessly: ${items[0].name}` });

    const missingMedia = createRecordingClient();
    const incompleteMedia = new Map(mediaBySource);
    incompleteMedia.set(items[1].id, []);
    await expect(linkFilmBundleCatalog(WORK_ID, items, { mediaBySource: incompleteMedia, client: missingMedia.client }))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT', message: `Catalog media is missing for ${items[1].name}` });
  });

  it('handles empty item lists without unnecessary queries', async () => {
    const dry = createRecordingClient();
    expect(await linkFilmBundleCatalog(WORK_ID, [], { dryRun: true, client: dry.client })).toEqual([]);
    expect(dry.queries).toHaveLength(0);

    const commit = createRecordingClient();
    expect(await linkFilmBundleCatalog(WORK_ID, [], { client: commit.client })).toEqual([]);
    expect(commit.queries).toHaveLength(1);
    expect(commit.queries[0].sql).toMatch(/^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE$/i);
  });
});

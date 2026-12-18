import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { linkFilmBundleCatalog } from './filmBundleCatalogCommit.js';

vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'film-bundle-test', UNKNOWN_INSTANCE_ID: 'unknown' }));
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Film bundle Catalog links', health.connected, health.error);
if (ready) await ensureSchema();
const prefix = randomUUID();
const ids = [`cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`, `cat-chr-${randomUUID()}`];
const [oldId, canonicalId, otherId] = ids;
const mergeId = `film-test-${prefix}`;
const workId = `wr-work-${randomUUID()}`;
const imported = { id: oldId, type: 'character', name: 'Fictional Original', payload: { description: 'Earlier look' }, tags: [], roles: ['cast'],
  media: [{ kind: 'reference', sha256: 'a'.repeat(64) }] };

afterAll(async () => {
  if (!ready) return;
  await query('DELETE FROM catalog_ingredient_refs WHERE ref_kind = $1 AND ref_id = $2', ['work', workId]);
  await query('DELETE FROM catalog_ingredient_media WHERE ingredient_id = ANY($1)', [ids]);
  await query('DELETE FROM catalog_ingredient_merges WHERE id = $1', [mergeId]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ids]);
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
});

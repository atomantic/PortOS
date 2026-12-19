/**
 * Real Postgres test (`portos_test`) for DB migration 043: legacy owner-only
 * forks join their universe's canon once, removed memberships stay removed,
 * lone UTF-16 surrogates are repaired via toPgJson, and one unrepairable fork
 * does not abort sibling repairs.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { toPgJson } from '../../lib/pgJson.js';
import { BIBLE_LIMITS } from '../../lib/story/storyBible.js';
import { up } from './043-fork-canon-membership.js';

const health = await checkHealth().catch(() => ({ connected: false }));
let ready = health.connected;
if (ready) {
  await ensureSchema();
  ready = (await checkHealth()).hasCatalogSchema === true;
}
const runDb = requireDbOrSkip('db-migrations/043-fork-canon-membership.db.test', ready, 'disposable PostgreSQL or catalog schema unavailable');

const key = randomUUID().slice(0, 8);
const universeId = `u-043-${key}`;
const fullUniverseId = `u-043-full-${key}`;
const ingredientIds = [];
const CREATED_AT = '2026-01-01T00:00:00.000Z';

afterAll(async () => {
  if (ready) {
    await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ingredientIds]);
    await query('DELETE FROM universes WHERE id = ANY($1)', [[universeId, fullUniverseId]]);
  }
  if (health.connected) await close();
});

async function seedIngredient(name, { type = 'character', payload = {}, ownerUniverseId = universeId } = {}) {
  const id = `cat-043-${key}-${name}`;
  ingredientIds.push(id);
  await query(
    `INSERT INTO catalog_ingredients (id, type, name, payload, created_at) VALUES ($1, $2, $3, $4::jsonb, $5)`,
    [id, type, `Ada ${name}`, toPgJson(payload), CREATED_AT],
  );
  if (ownerUniverseId) {
    await query(
      `INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role, created_at) VALUES ($1, 'universe', $2, 'owner', $3)`,
      [id, ownerUniverseId, CREATED_AT],
    );
  }
  return id;
}

const canonRefsFor = async (ingredientId, targetUniverseId = universeId) => (await query(
  `SELECT role, deleted FROM catalog_ingredient_refs WHERE ingredient_id = $1 AND ref_kind = 'universe' AND ref_id = $2 AND role LIKE 'canon-%'`,
  [ingredientId, targetUniverseId],
)).rows;

describe.skipIf(!runDb)('db-migration 043 — fork canon membership', () => {
  it('adds legacy owner-only forks to canon, preserves tombstones, repairs lone surrogates, and isolates full-bucket failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await query(
        'INSERT INTO universes (id, name, data, updated_at) VALUES ($1, $2, $3::jsonb, $4)',
        [universeId, 'Example Universe', toPgJson({ id: universeId, name: 'Example Universe', characters: [], places: [], objects: [], updatedAt: CREATED_AT }), CREATED_AT],
      );
      const fullCharacters = Array.from({ length: BIBLE_LIMITS.ENTRIES_PER_BIBLE_MAX }, (_, i) => ({ id: `slot-${i}`, name: `Slot ${i}` }));
      await query(
        'INSERT INTO universes (id, name, data, updated_at) VALUES ($1, $2, $3::jsonb, $4)',
        [fullUniverseId, 'Full Universe', toPgJson({ id: fullUniverseId, name: 'Full Universe', characters: fullCharacters, updatedAt: CREATED_AT }), CREATED_AT],
      );

      const source = await seedIngredient('source');
      // Build a payload whose description exceeds the sanitizer slice or contains a lone surrogate (stored via JSONB-safe fallback or raw string inside payload).
      const charFork = await seedIngredient('char-fork', { payload: { physicalDescription: `Brass goggles ${'\ud83d'}`, locked: false } });
      const placeFork = await seedIngredient('place-fork', { type: 'place', payload: { description: 'Fog over piers.' } });
      const removedFork = await seedIngredient('removed-fork');
      const fullFork = await seedIngredient('full-fork', { ownerUniverseId: fullUniverseId });

      for (const id of [charFork, placeFork, removedFork, fullFork]) {
        await query(`INSERT INTO catalog_ingredient_relations (from_id, to_id, kind) VALUES ($1, $2, 'forked-from')`, [id, source]);
      }
      await query(
        `INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role, deleted, deleted_at) VALUES ($1, 'universe', $2, 'canon-character', true, NOW())`,
        [removedFork, universeId],
      );

      const first = await withTransaction(up);
      expect(first.repaired).toBeGreaterThanOrEqual(2);
      expect(first.failed).toBeGreaterThanOrEqual(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`fork ${fullFork} not added to canon`));

      const saved = (await query('SELECT data FROM universes WHERE id = $1', [universeId])).rows[0].data;
      expect(saved.characters.filter((e) => e.ingredientId === charFork)).toMatchObject([{
        ingredientId: charFork,
        name: 'Ada char-fork',
        locked: false,
        physicalDescription: 'Brass goggles \uFFFD',
      }]);
      expect(saved.places.filter((e) => e.ingredientId === placeFork)).toMatchObject([{
        ingredientId: placeFork,
        name: 'Ada place-fork',
        locked: false,
      }]);
      expect(saved.characters.filter((e) => e.ingredientId === removedFork)).toHaveLength(0);

      expect(await canonRefsFor(charFork)).toEqual([{ role: 'canon-character', deleted: false }]);
      expect(await canonRefsFor(placeFork)).toEqual([{ role: 'canon-place', deleted: false }]);
      expect(await canonRefsFor(removedFork)).toEqual([{ role: 'canon-character', deleted: true }]);
      expect(await canonRefsFor(fullFork, fullUniverseId)).toEqual([]);

      // Second run does not duplicate repaired entries.
      await withTransaction(up);
      const afterSecond = (await query('SELECT data FROM universes WHERE id = $1', [universeId])).rows[0].data;
      expect(afterSecond.characters.filter((e) => e.ingredientId === charFork)).toHaveLength(1);
      expect(afterSecond.places.filter((e) => e.ingredientId === placeFork)).toHaveLength(1);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

/** Compare catalog reads against the previous canonical self-check on real PostgreSQL. */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { findIngredientsByName, hybridSearchIngredients } from '../services/catalogDB/ingredients.js';
import { canonicalIngredientMapping, survivingIngredientPredicate } from '../services/catalogDB/identitySql.js';
import { findMediaOwnersByKeys } from '../services/catalogDB/media.js';
import router from './catalog.js';

vi.mock('../lib/db.js', async (importOriginal) => {
  const db = await importOriginal();
  return { ...db, query: vi.fn(db.query) };
});

vi.mock('../services/instanceIdentity.js', async (importOriginal) => ({
  ...await importOriginal(),
  getInstanceId: async () => 'fixture-local',
}));

const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('routes/catalogSurvivingIngredients.db.test', health.connected, health.error);

beforeAll(async () => {
  if (ready) await ensureSchema();
});

afterAll(close);

const token = `fixture${randomUUID().replaceAll('-', '')}`;
const type = `fixture-${token.slice(-16)}`;
const key = (name) => `${token}-${name}`;
const embedding = Array.from({ length: 768 }, (_, i) => Number(i === 0));
const identityStates = ['committed', 'recovery_prepared'];
const receiptNames = [...identityStates, 'active-merge', 'restored-merge'];

async function seed(client) {
  const names = ['ordinary', 'deleted', ...receiptNames.flatMap(state => [state, `${state}-survivor`])];
  await client.query(`INSERT INTO catalog_ingredients (id, type, name, tags, embedding, deleted, created_at)
    SELECT $1 || '-' || name, $2, $1 || ' ' || name, ARRAY[$1], $3, name = 'deleted',
      TIMESTAMPTZ '2026-01-01 00:00:00Z' + position * INTERVAL '1 second'
    FROM unnest($4::text[]) WITH ORDINALITY AS fixture(name, position)`,
  [token, type, JSON.stringify(embedding), names]);
  await client.query(`INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role)
    VALUES ($1, 'universe', $2, 'cast')`, [key('active-merge-survivor'), key('missing-universe')]);
  await client.query(`INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind)
    SELECT $1 || '-' || name, $1 || '-' || name || '.png', 'portrait'
      FROM unnest($2::text[]) AS name`, [token, receiptNames]);
  await client.query(`INSERT INTO catalog_identity_operations
    (id, source_id, survivor_id, source_owner, survivor_owner, local_owner, state, plan, plan_hash)
    SELECT $1 || '-op-' || state, $1 || '-' || state, $1 || '-' || state || '-survivor',
      'fixture-local', 'fixture-peer', 'fixture-local', state, jsonb_build_object('source', jsonb_build_object('refs',
        jsonb_build_array(jsonb_build_object('ingredient_id', $1 || '-' || state, 'ref_kind', 'universe',
          'ref_id', $1 || '-missing-universe', 'role', 'cast', 'deleted', false)))), 'fixture'
    FROM unnest($2::text[]) AS state`, [token, identityStates]);
  await client.query(`INSERT INTO catalog_ingredient_merges
    (id, source_id, survivor_id, before_state, after_fingerprint, restored_at)
    VALUES ($1, $2, $3, '{}'::jsonb, 'fixture', NULL), ($4, $5, $6, '{}'::jsonb, 'fixture', NOW())`,
  [key('active-receipt'), key('active-merge'), key('active-merge-survivor'),
    key('restored-receipt'), key('restored-merge'), key('restored-merge-survivor')]);
}

function previousSql(sql) {
  // Keep the explicit stats key order so this comparison is independent of
  // the order PostgreSQL happened to emit the old unordered GROUP BY.
  for (const table of ['catalog_ingredients', 'i']) {
    const id = table === 'i' ? 'i.id' : 'id';
    sql = sql.replaceAll(survivingIngredientPredicate(table), `${id} = catalog_canonical_ingredient_id(${id})`);
  }
  for (const column of ['r.ingredient_id', 'm.ingredient_id']) {
    const mapping = canonicalIngredientMapping(column);
    sql = sql.replace(mapping.joins, '').replaceAll(mapping.id, `catalog_canonical_ingredient_id(${column})`);
  }
  return sql;
}

const itemIds = ({ body }) => body.items.map(({ id }) => id);
const matchIds = (matches) => matches.map(({ ingredient }) => ingredient.id).sort();

describe.skipIf(!ready)('catalog surviving identity reads', () => {
  it('keeps list, search, stats and facets equivalent on the same identity receipts', async () => {
    await withTransaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await client.query('SAVEPOINT catalog_fixture');
      try {
        await seed(client);
        const app = express();
        app.use('/api/catalog', router);
        app.use(errorMiddleware);

        const paths = [`ingredients?tag=${token}`, `ingredients?q=${token}`, 'stats', 'facets'];
        const readHttp = async () => {
          const responses = [];
          for (const path of paths) {
            const response = await request(app).get(`/api/catalog/${path}`);
            expect(response.status, path).toBe(200);
            responses.push(response);
          }
          return responses;
        };
        const mediaKeys = receiptNames.map(name => `${key(name)}.png`);
        const readOwners = () => findMediaOwnersByKeys(mediaKeys, { preferIds: [key('committed')] });
        const search = async () => {
          const fts = await hybridSearchIngredients(token, null, { type });
          const vector = await hybridSearchIngredients(null, embedding, { type });
          const byName = await findIngredientsByName(type, [token], { firstWord: true });
          return [matchIds(fts), matchIds(vector), byName.map(({ id }) => id).sort()];
        };
        // Stats submits three queries concurrently. Keep them in the same
        // snapshot and serialize access to the transaction's single client.
        let tail = Promise.resolve();
        const exec = (sql, params) => {
          const result = tail.then(() => client.query(sql, params));
          tail = result.catch(() => {});
          return result;
        };
        query.mockImplementation(exec);
        const current = await readHttp();
        const currentSearch = await search();
        const currentOwners = await readOwners();

        const substituted = new Set();
        query.mockImplementation((sql, params) => {
          const previous = previousSql(sql);
          if (previous !== sql) substituted.add(sql);
          return exec(previous, params);
        });
        const previous = await readHttp();
        expect(current.map(({ text }) => text)).toEqual(previous.map(({ text }) => text));
        expect(currentSearch).toEqual(await search());
        expect(currentOwners).toEqual(await readOwners());
        expect(substituted.size).toBe(9);

        const expected = ['ordinary', 'committed-survivor', 'recovery_prepared-survivor',
          'active-merge-survivor', 'restored-merge', 'restored-merge-survivor'].map(key).sort();
        const [list, fts, stats, facets] = current;
        expect(itemIds(list).sort()).toEqual(expected);
        expect(itemIds(fts).sort()).toEqual(expected);
        expect(currentSearch).toEqual([expected, expected, expected]);
        for (const [index, name] of receiptNames.entries()) {
          const survivor = key(name === 'restored-merge' ? name : `${name}-survivor`);
          expect(currentOwners.get(mediaKeys[index])).toMatchObject({
            ingredientId: survivor, preferredId: index === 0 ? key(name) : null,
          });
        }
        expect(stats.body.byType[type]).toBe(expected.length);
        expect(facets.body.tags).toContainEqual({ tag: token, count: expected.length });
        expect(facets.body.types).toContainEqual({ type, count: expected.length });
      } finally {
        query.mockReset();
        await client.query('ROLLBACK TO SAVEPOINT catalog_fixture');
      }
    });
  });
});

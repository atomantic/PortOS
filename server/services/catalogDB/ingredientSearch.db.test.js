/**
 * Catalog text search: full-text over prose plus a literal substring of the
 * name, an alias or a tag (#28380).
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`. The
 * DB is shared, so list assertions are scoped to this run's scope tag.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { checkHealth, close, ensureSchema, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const { listIngredients, hybridSearchIngredients } = await import('./ingredients.js');

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('services/catalogDB/ingredientSearch.db.test', health.connected, health.error);
if (ready) await ensureSchema();

const P = `search-${randomUUID()}`;
const SCOPE = `${P}-scope`;
const ALIAS = `zz${randomUUID().slice(0, 8)}`;
const id = (key) => `${P}-${key}`;

const insert = (key, name, { payload = {}, tags = [], secondsAgo = 60 } = {}) => query(
  `INSERT INTO catalog_ingredients (id, type, name, payload, tags, origin_instance_id, created_at)
   VALUES ($1, 'character', $2, $3::jsonb, $4, 'search-test', TIMESTAMPTZ '2020-01-01' - make_interval(secs => $5))`,
  [id(key), name, JSON.stringify(payload), [SCOPE, ...tags], secondsAgo],
);

const search = async (q, options = {}) => (await listIngredients({ tag: SCOPE, query: q, skipDecorations: true, ...options }))
  .items.map((item) => item.id);

beforeAll(async () => {
  if (!ready) return;
  await insert('morgan', 'Morgan', { payload: { aliases: [`The ${ALIAS}`] }, tags: ['noir-mystery'] });
  await insert('mention', 'Example Witness', { payload: { description: 'Saw Morgan leave the lighthouse' }, secondsAgo: 1 });
  await insert('will', 'Will');
  await insert('percent', 'Example 100% Proof');
  await insert('underscore', 'Example snake_case');
  // Identical name and timestamp: only `id` can order these between pages.
  for (const n of [1, 2, 3, 4, 5]) await insert(`twin-${n}`, 'Twin Example');
});

afterAll(async () => {
  if (ready) await query('DELETE FROM catalog_ingredients WHERE id LIKE $1', [`${P}-%`]);
  await close();
});

describe.skipIf(!ready)('catalog ingredient text search (#28380)', () => {
  it('finds a record by tag, alias, half-typed name and a stop-word name', async () => {
    expect(await search('noir')).toEqual([id('morgan')]);
    expect(await search(ALIAS)).toEqual([id('morgan')]);
    expect(await search('Mor')).toEqual([id('morgan')]);
    expect(await search('Will')).toEqual([id('will')]);
  });

  it('still matches descriptions and ranks the exact name above them', async () => {
    expect(await search('lighthouse')).toEqual([id('mention')]);
    expect(await search('morgan')).toEqual([id('morgan'), id('mention')]);
  });

  it('treats % and _ as those characters only', async () => {
    expect(await search('%')).toEqual([id('percent')]);
    expect(await search('_')).toEqual([id('underscore')]);
    expect(await search('\\')).toEqual([]);
  });

  it('pages a query without repeating or skipping rows', async () => {
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push(...await search('Twin', { limit: 2, offset }));
    expect(pages).toEqual([1, 2, 3, 4, 5].map((n) => id(`twin-${n}`)));
  });

  it('applies the same matching to hybrid search', async () => {
    const hits = await hybridSearchIngredients(ALIAS.slice(0, 6), null, { type: 'character' });
    expect(hits.map((hit) => hit.ingredient.id)).toContain(id('morgan'));
  });
});

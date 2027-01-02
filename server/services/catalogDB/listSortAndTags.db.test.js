/**
 * The list orders behind the Catalog and library sort menus, and the bulk tag
 * call of the selection bar, through the catalog routes on a real database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'sort-tag-test-local', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../embeddings.js', () => ({ embedIngredient: async () => ({}), embedBatch: async () => [], ingredientEmbedSeed: (entry) => entry }));

const express = (await import('../../lib/http/index.js')).default;
const { request } = await import('../../lib/testHelper.js');
const { errorMiddleware } = await import('../../lib/errorHandler.js');
const { checkHealth, close, ensureSchema, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const catalogDB = await import('../catalog/catalogDB.js');
const { catalogEvents } = await import('../catalog/catalogEvents.js');
const router = (await import('../../routes/catalog.js')).default;

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('services/catalogDB/listSortAndTags.db.test', health.connected, health.error);
if (ready) await ensureSchema();

const app = express();
app.use(express.json());
app.use('/api/catalog', router);
app.use(errorMiddleware);

const NONCE = randomUUID().slice(0, 8);
const ingredientIds = [];
const OP = `sort-tag-${NONCE}-op`;

const make = async (name, tags) => {
  const record = await catalogDB.createIngredient({ type: 'character', name: `${name} ${NONCE}`, tags });
  ingredientIds.push(record.id);
  return record;
};
const list = async (params) => {
  const res = await request(app).get(`/api/catalog/ingredients?${new URLSearchParams(params)}`);
  expect(res.status).toBe(200);
  return res.body.items;
};
const pages = async (params) => {
  const found = [];
  for (let offset = 0; ; offset += 2) {
    const page = await list({ ...params, limit: 2, offset });
    found.push(...page.map((item) => item.id));
    if (page.length < 2) return found;
  }
};
const revisionCount = async (id) => (await catalogDB.listIngredientRevisions(id)).items.length;

afterAll(async () => {
  if (!ready) return;
  await query('DELETE FROM catalog_identity_operations WHERE id = $1', [OP]);
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ingredientIds]);
  await query('DELETE FROM catalog_tags WHERE label LIKE $1', [`%${NONCE}`]);
  await close();
});

describe.skipIf(!ready)('catalog list orders', () => {
  it('pages by name and by last change without repeats or gaps', async () => {
    const tag = `order-${NONCE}`;
    // Two equal names, so only the id keeps their pages apart.
    const [cedar, ash, birch, twin, otherTwin] = [
      await make('cedar', [tag]), await make('Ash', [tag]), await make('birch', [tag]),
      await make('Dune', [tag]), await make('Dune', [tag]),
    ];
    const twins = [twin.id, otherTwin.id].sort();
    expect(await pages({ tag, sort: 'name' })).toEqual([ash.id, birch.id, cedar.id, ...twins]);

    await catalogDB.updateIngredient(cedar.id, { payload: { role: 'lead' } });
    const byChange = [cedar.id, otherTwin.id, twin.id, birch.id, ash.id];
    expect(await pages({ tag, sort: 'updated' })).toEqual(byChange);
    expect(await pages({ tag })).toEqual([otherTwin.id, twin.id, birch.id, ash.id, cedar.id]);
    expect((await request(app).get('/api/catalog/ingredients?sort=size')).status).toBe(400);
  });
});

describe.skipIf(!ready)('tagging a selection', () => {
  it('writes one revision per changed item, skips read-only ones and combines with a universe filter', async () => {
    const tag = `Noir-${NONCE}`;
    const universe = `sort-tag-${NONCE}-universe`;
    const [first, second, tagged, readOnly, source] = [
      await make('one'), await make('two'), await make('three', [tag]), await make('four'), await make('five'),
    ];
    // A prepared identity operation fences its records against ordinary writes.
    await query(`INSERT INTO catalog_identity_operations (id, source_id, survivor_id, source_owner, survivor_owner, local_owner, state, plan, plan_hash, current_snapshot)
      VALUES ($1, $2, $3, 'sort-tag-test-local', 'sort-tag-test-peer', 'sort-tag-test-local', 'prepared', '{}'::jsonb, 'fixture', '{}'::jsonb)`,
    [OP, source.id, readOnly.id]);
    await catalogDB.linkIngredientToRef(first.id, 'universe', universe, 'cast');
    const announced = [];
    const listener = ({ ingredientId }) => announced.push(ingredientId);
    catalogEvents.on('primitive-changed', listener);
    const before = await Promise.all([first, second, tagged, readOnly].map((item) => revisionCount(item.id)));
    const ids = [first.id, second.id, tagged.id, readOnly.id];

    const added = await request(app).post('/api/catalog/ingredients/tags').send({ ids, tag, action: 'add' });

    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ unchanged: 1, skipped: { readOnly: 1, full: 0, missing: 0 } });
    expect(added.body.updated.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(announced.sort()).toEqual([first.id, second.id].sort());
    const after = await Promise.all([first, second, tagged, readOnly].map((item) => revisionCount(item.id)));
    expect(after).toEqual([before[0] + 1, before[1] + 1, before[2], before[3]]);
    expect((await list({ tag, refKind: 'universe', refId: universe })).map((item) => item.id)).toEqual([first.id]);

    const removed = await request(app).post('/api/catalog/ingredients/tags')
      .send({ ids: [first.id, second.id], tag: tag.toUpperCase(), action: 'remove' });
    catalogEvents.off('primitive-changed', listener);
    expect(removed.body.updated.map((item) => item.tags)).toEqual([[], []]);
    expect((await list({ tag })).map((item) => item.id)).toEqual([tagged.id]);
  });
});

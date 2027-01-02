/**
 * The three holders that keep a bare catalog id (storyboard panels, commission
 * briefs, World Builder concepts) count on a card, show in "Appears in" and
 * refuse a delete, through the catalog routes on a real database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, query: vi.fn(actual.query) };
});
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'stored-usage-test-local', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../embeddings.js', () => ({ embedIngredient: async () => ({}), embedBatch: async () => [], ingredientEmbedSeed: (entry) => entry }));

const express = (await import('../../lib/http/index.js')).default;
const { request } = await import('../../lib/testHelper.js');
const { errorMiddleware } = await import('../../lib/errorHandler.js');
const { checkHealth, close, ensureSchema, query } = await import('../../lib/db.js');
const { requireDbOrSkip } = await import('../../lib/dbTestGate.js');
const { toPgJson } = await import('../../lib/pgJson.js');
const catalogDB = await import('../catalog/catalogDB.js');
const { listStoredIdUsages } = await import('./storedIdUsages.js');
const router = (await import('../../routes/catalog.js')).default;

const health = await checkHealth().catch((error) => ({ connected: false, error: error.message }));
if (health.connected) await ensureSchema();
const ready = requireDbOrSkip('services/catalogDB/storedIdUsages.db.test', health.connected, health.error);

const app = express();
app.use(express.json());
app.use('/api/catalog', router);
app.use(errorMiddleware);

const NONCE = randomUUID().slice(0, 8);
const ingredientIds = [];
const rows = [];
const mergeIds = [];

const makeCharacter = async (label) => {
  const record = await catalogDB.createIngredient({ type: 'character', name: `${label} ${NONCE}`, payload: { locked: false } });
  ingredientIds.push(record.id);
  return record;
};
const insert = async (table, name, data) => {
  const id = `stored-${NONCE}-${rows.length}`;
  await query(`INSERT INTO ${table} (id, name, data) VALUES ($1, $2, $3::jsonb)`, [id, name, toPgJson(data)]);
  rows.push([table, id]);
  return id;
};
const board = (ids, field = 'castIds') => insert('storyboards', 'Example board', { beats: [{ panels: [{ [field]: ids }] }] });
const HOLDERS = [
  ['storyboard', 'storyboards', (id) => ({ beats: [{ panels: [{ objectIds: [id] }] }] })],
  ['creative-commission', 'creative_commissions', (id) => ({ brief: { seedRefs: [id] } })],
  ['creative-commission', 'creative_commissions', (id) => ({ brief: { production: { subjects: [{ source: 'existing', ingredientId: id }] } } })],
  ['world-project', 'world_projects', (id) => ({ concepts: [{ catalogId: id }] })],
];
const cardUsage = async (id) => (await catalogDB.getIngredientCards([id]))[0].usage;
const appearsIn = async (id) => (await request(app).get(`/api/catalog/ingredients/${id}/details?view=full`)).body.refs;

afterAll(async () => {
  if (!ready) return;
  for (const [table, id] of rows) await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  await query('DELETE FROM catalog_ingredient_merges WHERE id = ANY($1)', [mergeIds]).catch(() => {});
  await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [ingredientIds]).catch(() => {});
  await close();
});

describe.skipIf(!ready)('records that hold a bare catalog id', () => {
  beforeAll(async () => { await ensureSchema(); });

  it.each(HOLDERS)('counts, lists and blocks on a %s in %s until it lets go', async (kind, table, data) => {
    const record = await makeCharacter('Held');
    const holderId = await insert(table, 'Example holder', data(record.id));

    expect(await cardUsage(record.id)).toEqual({ [kind]: 1 });
    expect((await catalogDB.listIngredients({ ids: [record.id] })).items[0].usage).toEqual({ [kind]: 1 });
    expect(await appearsIn(record.id)).toEqual([expect.objectContaining({ refKind: kind, refId: holderId, refName: 'Example holder' })]);
    const refused = await request(app).delete(`/api/catalog/ingredients/${record.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'CATALOG_PRIMITIVE_IN_USE', context: { holders: [{ refKind: kind, refId: holderId, refName: 'Example holder' }] } });
    expect(refused.body.error).toContain('"Example holder"');

    await query(`UPDATE ${table} SET data = '{}'::jsonb WHERE id = $1`, [holderId]);
    expect(await cardUsage(record.id)).toEqual({});
    expect((await request(app).delete(`/api/catalog/ingredients/${record.id}`)).status).toBe(204);
  });

  it.each(HOLDERS)('ignores a deleted %s in %s', async (_kind, table, data) => {
    const record = await makeCharacter('Released');
    const holderId = await insert(table, 'Example holder', data(record.id));
    await query(`UPDATE ${table} SET deleted = true WHERE id = $1`, [holderId]);
    expect(await cardUsage(record.id)).toEqual({});
    expect((await request(app).delete(`/api/catalog/ingredients/${record.id}`)).status).toBe(204);
  });

  it('counts a board once when it both links a record and shows it in a panel, and drops a deleted linked board', async () => {
    const record = await makeCharacter('Linked');
    const boardId = await board([record.id]);
    await catalogDB.linkIngredientToRef(record.id, 'storyboard', boardId, 'cast');
    expect(await cardUsage(record.id)).toEqual({ storyboard: 1 });
    const refused = await request(app).delete(`/api/catalog/ingredients/${record.id}`);
    expect(refused.body.context.holders).toHaveLength(1);
    await query('UPDATE storyboards SET deleted = true WHERE id = $1', [boardId]);
    expect(await cardUsage(record.id)).toEqual({});
  });

  it('names three holders and counts the rest', async () => {
    const record = await makeCharacter('Popular');
    for (let i = 0; i < 4; i++) await board([record.id], 'environmentIds');
    const refused = await request(app).delete(`/api/catalog/ingredients/${record.id}`);
    expect(refused.body.context.holders).toHaveLength(3);
    expect(refused.body.error).toContain('and 1 more');
  });

  it('finds a merged record through its old id', async () => {
    const source = await makeCharacter('Merged');
    const survivor = await makeCharacter('Merged');
    const input = { sourceId: source.id, survivorId: survivor.id };
    const preview = await request(app).post('/api/catalog/ingredients/merge').send(input);
    const merged = await request(app).post('/api/catalog/ingredients/merge')
      .send({ ...input, dryRun: false, previewToken: preview.body.previewToken });
    mergeIds.push(merged.body.id);
    const boardId = await board([source.id]);

    expect(await cardUsage(survivor.id)).toEqual({ storyboard: 1 });
    expect((await listStoredIdUsages([source.id])).get(source.id)).toEqual([expect.objectContaining({ refId: boardId })]);
    expect(await appearsIn(survivor.id)).toEqual(expect.arrayContaining([expect.objectContaining({ refKind: 'storyboard', refId: boardId })]));
  });

  it('reads a page of 60 ids in three queries', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `cat-chr-absent-${NONCE}-${i}`);
    query.mockClear();
    await listStoredIdUsages(ids);
    expect(query).toHaveBeenCalledTimes(3);
  });
});

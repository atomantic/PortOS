import { describe, it, expect, vi, beforeEach } from 'vitest';

const queries = [];
vi.mock('../lib/db.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn) => fn({ query: async (sql, p) => { queries.push(sql); return state.result(sql, p); } })),
}));
const state = { result: () => ({ rows: [] }) };

const { createJsonRowStore } = await import('./modelStore.js');

describe.each([
  ['threejs_models', 'Three.js model', 'threejs-model:changed'],
  ['image_to_3d_models', 'Image-to-3D model', 'image-to-3d:changed'],
])('createJsonRowStore(%s)', (table, label, changedEvent) => {
  let emitter; let store;
  beforeEach(() => {
    emitter = { emit: vi.fn() };
    store = createJsonRowStore({ table, label, changedEvent, emitter });
    queries.length = 0;
    state.result = (sql) => (sql.startsWith('SELECT') ? { rows: [{ data: { id: 'm1', name: 'n', status: 'draft' } }] } : { rows: [] });
  });

  it('404s NOT_FOUND on a missing id', async () => {
    state.result = () => ({ rows: [] });
    await expect(store.mutateModel('nope', (m) => m)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', message: `${label} not found` });
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('emits nothing for a no-op mutate', async () => {
    await store.mutateModel('m1', () => null);
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('emits the domain event once for a changing mutate', async () => {
    await store.mutateModel('m1', (m) => ({ ...m, name: 'x' }));
    expect(queries.some((q) => q.includes(`INSERT INTO ${table}`))).toBe(true);
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith(changedEvent, { id: 'm1' });
  });
});

describe('summary projection', () => {
  const summary = { keys: ['sourceImage', 'updatedAt'], nested: { rig: ['status'] }, flags: { hasSpec: 'spec' } };

  it('selects the projection instead of the whole record, for the list and the page', async () => {
    const store = createJsonRowStore({ table: 'threejs_models', label: 'x', changedEvent: 'e', summary });
    const { query } = await import('../lib/db.js');
    query.mockResolvedValue({ rows: [{ data: { id: 'm1' } }] });
    query.mockClear();
    expect(await store.listModels({ summary: true })).toEqual([{ id: 'm1' }]);
    await store.listModelsPage({ limit: 5, offset: 0, summary: true });
    await store.listModels();
    const [list, page, , full] = query.mock.calls.map(([sql]) => sql);
    for (const sql of [list, page]) {
      expect(sql).toContain("jsonb_build_object('id', id, 'name', name, 'status', status, 'sourceImage', data->'sourceImage'");
      expect(sql).toContain("'hasSpec', (data->'spec' IS NOT NULL");
      expect(sql).toContain("jsonb_typeof(data->'rig') = 'object' THEN jsonb_build_object('status', data->'rig'->'status')");
      expect(sql).not.toMatch(/SELECT data\b/);
    }
    expect(full).toMatch(/^SELECT data FROM threejs_models/);
  });

  it('refuses a summary request from a store without a projection, and unsafe keys', async () => {
    const plain = createJsonRowStore({ table: 'threejs_models', label: 'Plain', changedEvent: 'e' });
    await expect(plain.listModels({ summary: true })).rejects.toThrow(/no summary projection/);
    expect(() => createJsonRowStore({ table: 'threejs_models', label: 'x', changedEvent: 'e', summary: { keys: ["a'; DROP"] } })).toThrow(/Invalid summary key/);
  });
});

it('refuses an unknown table', () => {
  expect(() => createJsonRowStore({ table: 'users; DROP', label: 'x', changedEvent: 'e' })).toThrow(/Unknown model table/);
});

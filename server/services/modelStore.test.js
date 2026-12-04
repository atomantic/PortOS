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

it('refuses an unknown table', () => {
  expect(() => createJsonRowStore({ table: 'users; DROP', label: 'x', changedEvent: 'e' })).toThrow(/Unknown model table/);
});

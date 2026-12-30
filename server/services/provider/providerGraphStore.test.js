/**
 * The store's cached graph read: every committing write drops it, and a read
 * that was already in flight when a write committed is never kept. The row SQL
 * is pinned in `providerGraphStore.db.test.js`; the database is doubled here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const query = vi.fn(async () => ({ rows: [] }));
  return { query, withTransaction: vi.fn(async (run) => run({ query: async () => ({ rows: [{ revision: 2 }] }) })) };
});
vi.mock('../../lib/db.js', () => db);

const store = await import('./providerGraphStore.js');

const connection = { id: 'conn-1', kind: 'ollama' };
const emptyPlan = {
  removals: [], regroups: [], snapshots: [], acknowledgements: [], imports: { connections: [], bindings: [], routes: [] },
};

const WRITES = {
  writeGraph: () => store.writeGraph({ connections: [connection], bindings: [], routes: [] }),
  applyReconciliation: () => store.applyReconciliation(emptyPlan),
  applyServiceColumnBackfill: () => store.applyServiceColumnBackfill([{ id: 'conn-1', slug: 'ollama' }]),
  acknowledgeProjection: () => store.acknowledgeProjection(['example-provider']),
  mergeServiceInstances: () => store.mergeServiceInstances({ keeper: connection, absorbedIds: [], bindingMoves: [] }),
  deleteConnection: () => store.deleteConnection('conn-1'),
  saveConnectionSettings: () => store.saveConnectionSettings(connection),
};

const rows = (ids) => ({ rows: ids.map((id) => ({ id })) });
const ids = ({ graph }) => graph.connections.map((row) => row.id);

beforeEach(() => {
  store.invalidateGraphCache();
  db.query.mockReset().mockResolvedValue({ rows: [] });
});

describe('readGraphCached', () => {
  it('answers a warm hit without a query, and reads again under a new version once the TTL passes', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const first = await store.readGraphCached();
    db.query.mockClear();
    expect(await store.readGraphCached()).toBe(first);
    expect(db.query).not.toHaveBeenCalled();

    clock.mockReturnValue(2000);
    expect((await store.readGraphCached()).version).toBeGreaterThan(first.version);
    expect(db.query).toHaveBeenCalled();
    clock.mockRestore();
  });

  it.each(Object.keys(WRITES))('%s drops the cached read', async (name) => {
    const before = await store.readGraphCached({ ttlMs: 60_000 });
    await WRITES[name]();
    db.query.mockClear();
    const after = await store.readGraphCached({ ttlMs: 60_000 });
    expect(after.version).toBeGreaterThan(before.version);
    expect(db.query).toHaveBeenCalledTimes(3);
  });

  it('never keeps, or hands a later caller, a read that started before a write committed', async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    db.query.mockImplementation(async () => { await held; return rows(['old']); });
    const early = store.readGraphCached();

    store.invalidateGraphCache();
    db.query.mockImplementation(async () => rows(['new']));
    const late = store.readGraphCached();
    expect(ids(await late)).toEqual(['new']);

    release();
    expect(ids(await early)).toEqual(['old']);
    expect(ids(await store.readGraphCached())).toEqual(['new']);
  });
});

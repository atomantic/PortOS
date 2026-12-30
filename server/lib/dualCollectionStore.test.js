import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const checkHealth = vi.fn();
const ensureSchema = vi.fn(async () => {});
vi.mock('./db.js', () => ({
  checkHealth: (...a) => checkHealth(...a),
  ensureSchema: (...a) => ensureSchema(...a),
}));

const {
  createDualCollectionStore,
  createMemoizedDualStore,
  createSoftDeleteFileOverrides,
  getCommittedBatchIds,
  isTombstoneBefore,
} = await import('./dualCollectionStore.js');

const ROOT = mkdtempSync(join(tmpdir(), 'dual-collection-store-test-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const envOrig = {
  MEMORY_BACKEND: process.env.MEMORY_BACKEND,
  NODE_ENV: process.env.NODE_ENV,
  VITEST: process.env.VITEST,
};

function restoreEnv() {
  if (envOrig.NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = envOrig.NODE_ENV;
  if (envOrig.MEMORY_BACKEND === undefined) delete process.env.MEMORY_BACKEND;
  else process.env.MEMORY_BACKEND = envOrig.MEMORY_BACKEND;
  if (envOrig.VITEST === undefined) delete process.env.VITEST;
  else process.env.VITEST = envOrig.VITEST;
}

function forcePgEnv() {
  process.env.NODE_ENV = 'production';
  delete process.env.MEMORY_BACKEND;
  delete process.env.VITEST;
}

describe('isTombstoneBefore', () => {
  const cutoff = Date.parse('2026-03-01T00:00:00.000Z');

  it('matches only soft-deleted records with a parseable deletedAt strictly before cutoff', () => {
    expect(isTombstoneBefore({ deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' }, cutoff)).toBe(true);
    expect(isTombstoneBefore({ deleted: true, deletedAt: '2026-03-01T00:00:00.000Z' }, cutoff)).toBe(false);
    expect(isTombstoneBefore({ deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' }, cutoff)).toBe(false);
    expect(isTombstoneBefore({ deleted: true, deletedAt: 'not-a-date' }, cutoff)).toBe(false);
    expect(isTombstoneBefore({ deleted: true, deletedAt: null }, cutoff)).toBe(false);
    expect(isTombstoneBefore({ deleted: false, deletedAt: '2026-01-01T00:00:00.000Z' }, cutoff)).toBe(false);
    expect(isTombstoneBefore(null, cutoff)).toBe(false);
    expect(isTombstoneBefore({ deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' }, Number.NaN)).toBe(false);
  });
});

describe('createDualCollectionStore — option validation', () => {
  it('fails fast on missing required options', () => {
    expect(() => createDualCollectionStore({})).toThrow(/`type` is required/);
    expect(() => createDualCollectionStore({ type: 'demo' })).toThrow(/`loadDb` is required/);
    expect(() => createDualCollectionStore({ type: 'demo', loadDb: async () => ({}), dir: '' })).toThrow(/`dir` must be/);
    expect(() => createDualCollectionStore({ type: 'demo', loadDb: async () => ({}), dir: '/tmp/x' })).toThrow(/`schemaVersion`/);
    expect(() => createDualCollectionStore({ type: 'demo', loadDb: async () => ({}) })).toThrow(/`extendFileBackend` is required/);
  });
});

describe('createDualCollectionStore — file backend', () => {
  let dir;
  let seq = 0;

  beforeEach(() => {
    restoreEnv();
    seq += 1;
    dir = join(ROOT, `col-${seq}`);
  });

  const makeStore = (overrides = {}) => createDualCollectionStore({
    dir,
    type: 'demoItems',
    schemaVersion: 1,
    idPattern: /^itm-[A-Za-z0-9-]+$/,
    validatorName: 'demoStore',
    requirement: 'Demo requires PostgreSQL',
    loadDb: async () => ({}),
    sanitizeRecord: (r) => (r ? { ...r, _sanitized: true } : null),
    ...overrides,
  });

  it('persists, reads raw vs sanitized, lists ids/live/tombstones, and deletes', async () => {
    const onMutate = vi.fn();
    const s = makeStore({
      onMutate,
      delegateMethods: ['listLiveIds', 'listTombstoneIdsBefore'],
    });

    expect(s.getBackendName()).toBeNull();
    expect(s.recordDir('itm-1')).toBe(join(dir, 'itm-1'));

    await s.saveOneNow('itm-1', { id: 'itm-1', name: 'Live' });
    await s.saveOne('itm-2', { id: 'itm-2', name: 'Old', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' });
    await s.saveOneNow('itm-3', { id: 'itm-3', name: 'BadDate', deleted: true, deletedAt: 'nope' });

    expect(s.getBackendName()).toBe('file');
    expect(onMutate).toHaveBeenCalledTimes(3);

    expect(await s.loadOneRaw('itm-1')).toEqual({ id: 'itm-1', name: 'Live' });
    expect(await s.loadOne('itm-1')).toEqual({ id: 'itm-1', name: 'Live', _sanitized: true });
    expect((await s.listIds()).sort()).toEqual(['itm-1', 'itm-2', 'itm-3']);
    expect(await s.listLiveIds()).toEqual(['itm-1']);
    expect(await s.listTombstoneIdsBefore(Date.parse('2026-03-01T00:00:00.000Z'))).toEqual(['itm-2']);
    expect((await s.loadAll()).every((r) => r._sanitized === true)).toBe(true);
    // Reads never bump the mutation hook.
    expect(onMutate).toHaveBeenCalledTimes(3);

    await s.deleteOne('itm-1');
    expect(await s.loadOneRaw('itm-1')).toBeNull();
    expect(onMutate).toHaveBeenCalledTimes(4);

    const status = await s.verifySchemaVersion();
    expect(status.ok).toBe(true);
    expect(status.type).toBe('demoItems');
  });

  it('applies _setSanitizer dynamically even after backend selection', async () => {
    const s = makeStore({ sanitizeRecord: undefined });
    await s.saveOneNow('itm-1', { id: 'itm-1', title: 'Alpha' });
    expect(await s.loadOne('itm-1')).toEqual({ id: 'itm-1', title: 'Alpha' });

    s._setSanitizer((r) => ({ ...r, tag: 'late' }));
    expect(await s.loadOne('itm-1')).toEqual({ id: 'itm-1', title: 'Alpha', tag: 'late' });
    expect(await s.loadAll()).toEqual([{ id: 'itm-1', title: 'Alpha', tag: 'late' }]);
    expect(await s.loadOneRaw('itm-1')).toEqual({ id: 'itm-1', title: 'Alpha' });
  });

  it('enforces idPattern parity across queueRecordWrite, save/delete, and reads', async () => {
    const s = makeStore();
    expect(() => s.queueRecordWrite('bad/id', async () => {})).toThrow(/demoStore: invalid record id/);
    await expect(s.saveOneNow('bad-id', { id: 'bad-id' })).rejects.toThrow(/invalid record id/);
    await expect(s.deleteOneNow('bad-id')).rejects.toThrow(/invalid record id/);
    expect(await s.loadOne('bad-id')).toBeNull();
    expect(await s.loadOneRaw('bad-id')).toBeNull();
  });

  it('serializes same-id writes via queueRecordWrite while different ids run concurrently', async () => {
    const s = makeStore();
    const order = [];
    await Promise.all([
      s.queueRecordWrite('itm-a', async () => {
        order.push('a1-start');
        await new Promise((r) => setImmediate(r));
        order.push('a1-end');
      }),
      s.queueRecordWrite('itm-a', async () => { order.push('a2'); }),
      s.queueRecordWrite('itm-b', async () => { order.push('b1'); }),
    ]);
    expect(order.indexOf('a1-end')).toBeLessThan(order.indexOf('a2'));
    expect(order).toContain('b1');
  });

  it('supports extendFileBackend projections exposed via delegateMethods', async () => {
    const s = makeStore({
      extendFileBackend: ({ listRaw }) => ({
        listTitles: async () => (await listRaw()).map((r) => r.title).sort(),
      }),
      delegateMethods: ['listTitles'],
    });
    await s.saveOneNow('itm-1', { id: 'itm-1', title: 'B' });
    await s.saveOneNow('itm-2', { id: 'itm-2', title: 'A' });
    expect(await s.listTitles()).toEqual(['A', 'B']);
  });

  it('supports batch reads, writes, deletes, queueRecordBatch, and fires onMutate once per non-empty batch', async () => {
    const onMutate = vi.fn();
    const s = makeStore({ onMutate });

    // Empty batches are no-ops and do not trigger onMutate.
    expect(await s.saveManyNow([])).toEqual([]);
    expect(await s.readRawMany([])).toEqual(new Map());
    expect(await s.loadMany([])).toEqual(new Map());
    await s.deleteManyNow([]);
    expect(onMutate).not.toHaveBeenCalled();

    await s.saveManyNow([
      ['itm-1', { id: 'itm-1', title: 'One' }],
      ['itm-2', { id: 'itm-2', title: 'Two' }],
    ]);
    expect(onMutate).toHaveBeenCalledTimes(1);

    const rawMap = await s.readRawMany(['itm-1', 'itm-2', 'itm-missing']);
    expect(rawMap).toEqual(new Map([
      ['itm-1', { id: 'itm-1', title: 'One' }],
      ['itm-2', { id: 'itm-2', title: 'Two' }],
    ]));

    // loadMany ignores invalid ids and applies sanitizer.
    const loaded = await s.loadMany(['itm-1', 'bad/id', 'itm-2']);
    expect(loaded).toEqual(new Map([
      ['itm-1', { id: 'itm-1', title: 'One', _sanitized: true }],
      ['itm-2', { id: 'itm-2', title: 'Two', _sanitized: true }],
    ]));

    // readRawMany / saveManyNow / deleteManyNow enforce idPattern.
    await expect(s.readRawMany(['bad/id'])).rejects.toThrow(/invalid record id/);
    await expect(s.saveManyNow([['bad/id', { id: 'bad/id' }]])).rejects.toThrow(/invalid record id/);
    await expect(s.deleteManyNow(['bad/id'])).rejects.toThrow(/invalid record id/);

    await s.queueRecordBatch(['itm-2', 'itm-1'], async () => {
      await s.deleteManyNow(['itm-1', 'itm-2']);
    });
    expect(onMutate).toHaveBeenCalledTimes(2);
    expect(await s.listIds()).toEqual([]);
  });
});

describe('createDualCollectionStore — PostgreSQL backend', () => {
  beforeEach(() => {
    forcePgEnv();
    checkHealth.mockReset();
    ensureSchema.mockClear();
  });
  afterEach(() => restoreEnv());

  it('brings up PG (checkHealth → ensureSchema → migrate → loadDb), sanitizes, and skips onMutate inside PG tx', async () => {
    checkHealth.mockResolvedValue({ connected: true });
    const order = [];
    ensureSchema.mockImplementation(async () => { order.push('ensureSchema'); });
    const migrate = vi.fn(async () => { order.push('migrate'); });
    const rows = new Map();
    const dbMod = {
      readRaw: vi.fn(async (id) => rows.get(id) ?? null),
      listIds: vi.fn(async () => [...rows.keys()]),
      listRaw: vi.fn(async () => [...rows.values()]),
      writeRaw: vi.fn(async (id, rec) => { rows.set(id, rec); return rec; }),
      deleteRaw: vi.fn(async (id) => { rows.delete(id); }),
      listNames: vi.fn(async () => [...rows.values()].map((r) => r.name)),
    };
    const loadDb = vi.fn(async () => { order.push('loadDb'); return dbMod; });
    const onMutate = vi.fn();

    const s = createDualCollectionStore({
      dir: join(ROOT, 'pg-demo'),
      type: 'pgDemo',
      schemaVersion: 1,
      idPattern: /^pg-[a-z0-9-]+$/,
      requirement: 'pgDemo requires PostgreSQL',
      migrate,
      loadDb,
      sanitizeRecord: (r) => ({ ...r, clean: true }),
      onMutate,
      pgVerifyMessage: 'collection "pgDemo" @ postgres (#test)',
      extendPgBackend: (db) => ({ listNames: db.listNames }),
      delegateMethods: ['listNames'],
    });

    // verifySchemaVersion under PG short-circuits without touching DB health.
    const verified = await s.verifySchemaVersion();
    expect(verified).toEqual({
      ok: true,
      type: 'pgDemo',
      onDisk: null,
      expected: null,
      message: 'collection "pgDemo" @ postgres (#test)',
    });
    expect(checkHealth).not.toHaveBeenCalled();

    // Concurrent first calls share one PG bring-up.
    await Promise.all([s.prepare(), s.listIds()]);
    expect(order).toEqual(['ensureSchema', 'migrate', 'loadDb']);
    expect(s.getBackendName()).toBe('postgres');

    // Non-tx write bumps onMutate; tx write with { client } defers mutation bump.
    await s.saveOneNow('pg-1', { id: 'pg-1', name: 'One' });
    expect(onMutate).toHaveBeenCalledTimes(1);
    const fakeClient = { query: vi.fn() };
    await s.saveOneNow('pg-2', { id: 'pg-2', name: 'Two' }, { client: fakeClient });
    expect(dbMod.writeRaw).toHaveBeenCalledWith('pg-2', { id: 'pg-2', name: 'Two' }, { client: fakeClient });
    expect(onMutate).toHaveBeenCalledTimes(1);

    // loadOne forwards { client } and applies sanitizer; loadOneRaw stays verbatim.
    expect(await s.loadOne('pg-1', { client: fakeClient })).toEqual({ id: 'pg-1', name: 'One', clean: true });
    expect(dbMod.readRaw).toHaveBeenCalledWith('pg-1', { client: fakeClient });
    expect(await s.loadOneRaw('pg-1')).toEqual({ id: 'pg-1', name: 'One' });
    expect(await s.listNames()).toEqual(['One', 'Two']);

    // ID pattern is enforced on PG too.
    await expect(s.saveOneNow('bad', { id: 'bad' })).rejects.toThrow(/invalid record id/);
    await expect(s.deleteOneNow('bad')).rejects.toThrow(/invalid record id/);

    await s.deleteOneNow('pg-1');
    expect(onMutate).toHaveBeenCalledTimes(2);

    // Batch primitives delegate to PG backend (falling back when db omits batch methods)
    // and invoke onMutate once per non-empty batch (skipped inside PG tx client).
    await s.writeRawMany([
      ['pg-3', { id: 'pg-3', name: 'Three' }],
      ['pg-4', { id: 'pg-4', name: 'Four' }],
    ]);
    expect(onMutate).toHaveBeenCalledTimes(3);
    await s.writeRawMany([['pg-5', { id: 'pg-5', name: 'Five' }]], { client: fakeClient });
    expect(onMutate).toHaveBeenCalledTimes(3);
    expect(await s.loadMany(['pg-3', 'bad', 'pg-4'])).toEqual(new Map([
      ['pg-3', { id: 'pg-3', name: 'Three', clean: true }],
      ['pg-4', { id: 'pg-4', name: 'Four', clean: true }],
    ]));
    await s.deleteRawMany(['pg-3', 'pg-4']);
    expect(onMutate).toHaveBeenCalledTimes(4);
    expect(await s.readRawMany(['pg-3', 'pg-4'])).toEqual(new Map());
  });

  it('throws the requirement error when PostgreSQL is unreachable', async () => {
    checkHealth.mockResolvedValue({ connected: false });
    const s = createDualCollectionStore({
      dir: join(ROOT, 'pg-down'),
      type: 'pgDown',
      schemaVersion: 1,
      requirement: 'pgDown needs PG',
      loadDb: async () => ({}),
    });
    await expect(s.listIds()).rejects.toThrow('pgDown needs PG');
    expect(ensureSchema).not.toHaveBeenCalled();
  });

  it('supports bespoke non-collection mode (dir omitted) across file and PG', async () => {
    checkHealth.mockResolvedValue({ connected: true });
    const pgOps = { listThings: vi.fn(async () => ['pg']) };
    const fileOps = { listThings: vi.fn(async () => ['file']) };
    const s = createDualCollectionStore({
      type: 'bespoke',
      requirement: 'bespoke needs PG',
      loadDb: async () => pgOps,
      extendFileBackend: () => fileOps,
      delegateMethods: ['listThings'],
    });
    expect(await s.listThings()).toEqual(['pg']);
    expect(s.getBackendName()).toBe('postgres');

    restoreEnv();
    s.reset();
    expect(await s.listThings()).toEqual(['file']);
    expect(s.getBackendName()).toBe('file');
  });
});

describe('createSoftDeleteFileOverrides', () => {
  it('filters tombstones by default, stamps type index once (retrying after error), and prunes stale tombstones', async () => {
    const store = new Map();
    const saveTypeIndex = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({});
    const cs = {
      loadOne: async (id) => store.get(id) ?? null,
      loadAll: async () => [...store.values()],
      saveOneNow: async (id, rec) => { store.set(id, rec); return rec; },
      deleteOneNow: async (id) => { store.delete(id); },
      saveTypeIndex,
    };

    const ops = createSoftDeleteFileOverrides(cs);
    // First write fails stamp (caught) and retries on the second write; concurrent writes coalesce.
    await ops.writeRaw('a', { id: 'a', deleted: false });
    await Promise.all([
      ops.writeRaw('b', { id: 'b', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' }),
      ops.writeRaw('c', { id: 'c', deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' }),
    ]);
    expect(saveTypeIndex).toHaveBeenCalledTimes(2);

    expect(await ops.readRaw('b')).toBeNull();
    expect(await ops.readRaw('b', { includeDeleted: true })).toMatchObject({ id: 'b', deleted: true });
    expect((await ops.listIds())).toEqual(['a']);
    expect((await ops.listIds({ includeDeleted: true })).sort()).toEqual(['a', 'b', 'c']);
    expect((await ops.listRaw()).map((r) => r.id)).toEqual(['a']);

    const cutoff = Date.parse('2026-03-01T00:00:00.000Z');
    expect(await ops.listPrunable(cutoff)).toEqual(['b']);
    expect(await ops.isPrunable('b', cutoff)).toBe(true);
    expect(await ops.isPrunable('c', cutoff)).toBe(false);
    expect(await ops.filterPrunableIds(['a', 'b', 'c', 'missing'], cutoff)).toEqual(['b']);
    expect(await ops.readRawMany(['a', 'b'])).toEqual(new Map([['a', { id: 'a', deleted: false }]]));
    expect(await ops.readRawMany(['a', 'b'], { includeDeleted: true })).toEqual(new Map([
      ['a', { id: 'a', deleted: false }],
      ['b', { id: 'b', deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' }],
    ]));
    await ops.writeRawMany([['d', { id: 'd', deleted: false }]]);
    expect(store.has('d')).toBe(true);
    await ops.deleteRawMany(['d']);
    expect(store.has('d')).toBe(false);
    expect(await ops.pruneTombstoned(Number.NaN)).toEqual({ pruned: 0, ids: [] });
    expect(await ops.pruneTombstoned(cutoff)).toEqual({ pruned: 1, ids: ['b'] });
    expect(store.has('b')).toBe(false);
    expect(store.has('c')).toBe(true);
  });

  it('preserves onMutate when sequential file saveManyNow/deleteManyNow fails after a committed prefix, and skips onMutate on zero-commit failure', async () => {
    const onMutate = vi.fn();
    let failSaveId = null;
    let failDeleteId = null;
    const s = createDualCollectionStore({
      dir: join(ROOT, 'file-partial-prefix'),
      type: 'partialPrefix',
      schemaVersion: 1,
      idPattern: /^item-[a-z0-9]+$/,
      loadDb: async () => { throw new Error('unused'); },
      onMutate,
      extendFileBackend: ({ cs }) => {
        const wrappedCs = {
          ...cs,
          saveOneNow: async (id, record) => {
            if (id === failSaveId) throw new Error(`save failed on ${id}`);
            return cs.saveOneNow(id, record);
          },
          deleteOneNow: async (id) => {
            if (id === failDeleteId) throw new Error(`delete failed on ${id}`);
            return cs.deleteOneNow(id);
          },
        };
        return createSoftDeleteFileOverrides(wrappedCs);
      },
    });

    // First-item write failure (0 committed) must NOT fire onMutate and reports no committed IDs.
    failSaveId = 'item-1';
    const writeErr0 = await s.saveManyNow([
      ['item-1', { id: 'item-1', v: 1 }],
      ['item-2', { id: 'item-2', v: 2 }],
    ]).catch((err) => err);
    expect(writeErr0).toBeInstanceOf(Error);
    expect(writeErr0.message).toMatch('save failed on item-1');
    expect(getCommittedBatchIds(writeErr0)).toEqual([]);
    expect(onMutate).toHaveBeenCalledTimes(0);

    // Second-item write failure (item-1 committed) MUST fire onMutate once and report exact ['item-1'].
    failSaveId = 'item-2';
    const writeErr1 = await s.saveManyNow([
      ['item-1', { id: 'item-1', v: 1 }],
      ['item-2', { id: 'item-2', v: 2 }],
    ]).catch((err) => err);
    expect(writeErr1).toBeInstanceOf(Error);
    expect(writeErr1.message).toMatch('save failed on item-2');
    expect(getCommittedBatchIds(writeErr1)).toEqual(['item-1']);
    expect(onMutate).toHaveBeenCalledTimes(1);
    expect(await s.readRaw('item-1')).toMatchObject({ id: 'item-1', v: 1 });

    // Seed item-2 cleanly so both exist before delete tests.
    failSaveId = null;
    await s.saveOneNow('item-2', { id: 'item-2', v: 2 });
    expect(onMutate).toHaveBeenCalledTimes(2);

    // First-item delete failure (0 committed) must NOT fire onMutate and reports no committed IDs.
    failDeleteId = 'item-1';
    const delErr0 = await s.deleteManyNow(['item-1', 'item-2']).catch((err) => err);
    expect(delErr0).toBeInstanceOf(Error);
    expect(delErr0.message).toMatch('delete failed on item-1');
    expect(getCommittedBatchIds(delErr0)).toEqual([]);
    expect(onMutate).toHaveBeenCalledTimes(2);

    // Second-item delete failure (item-1 deleted) MUST fire onMutate once and report exact ['item-1'].
    failDeleteId = 'item-2';
    const delErr1 = await s.deleteManyNow(['item-1', 'item-2']).catch((err) => err);
    expect(delErr1).toBeInstanceOf(Error);
    expect(delErr1.message).toMatch('delete failed on item-2');
    expect(getCommittedBatchIds(delErr1)).toEqual(['item-1']);
    expect(onMutate).toHaveBeenCalledTimes(3);
    expect(await s.readRaw('item-1')).toBeNull();
    expect(await s.readRaw('item-2')).toMatchObject({ id: 'item-2', v: 2 });
  });
});

describe('createMemoizedDualStore', () => {
  it('reuses facade per dir, updates sanitizer, and rebuilds on dir change or reset', () => {
    let currentDir = '/tmp/a';
    const factory = vi.fn((dir, sanitize) => {
      let fn = sanitize;
      return { dir, _setSanitizer: (next) => { fn = next; }, getSanitizer: () => fn };
    });
    const memo = createMemoizedDualStore(() => currentDir, factory);

    const s1 = (r) => r;
    const s2 = (r) => ({ ...r, v: 2 });
    const f1 = memo.get(s1);
    const f2 = memo.get(s2);
    expect(f1).toBe(f2);
    expect(f1.getSanitizer()).toBe(s2);
    expect(factory).toHaveBeenCalledTimes(1);

    currentDir = '/tmp/b';
    const f3 = memo.get(s2);
    expect(f3).not.toBe(f1);
    expect(f3.dir).toBe('/tmp/b');
    expect(factory).toHaveBeenCalledTimes(2);

    memo.reset();
    const f4 = memo.get(s1);
    expect(f4).not.toBe(f3);
    expect(factory).toHaveBeenCalledTimes(3);
  });
});

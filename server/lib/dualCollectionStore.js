/**
 * Shared PG + File dual-backend collection store facade layering pgFileFacade, collectionStore, and per-record write queues.
 *
 * Eliminates boilerplate across collection-record stores that dispatch between PostgreSQL (production) and a
 * per-record `collectionStore` (dev/test escape hatch): owns ID validation, per-record write serialization,
 * dynamic record sanitization, mutation/change-token hooks, boot-time schema verification, and lazy backend delegation.
 */

import { join } from 'node:path';
import { createCollectionStore } from './collectionStore.js';
import { createPgFileFacade, resolvePgBackend, isFileBackend, POSTGRES_SETUP_HINT } from './pgFileFacade.js';
import { createRecordWriteQueue } from './fileWriteQueue.js';
import { createIdValidator } from './recordIdValidation.js';

// Exact record IDs durably persisted/deleted before a non-transactional sequential batch threw.
const committedBatchIdsByError = new WeakMap();

/** Record the exact IDs durably persisted or deleted before a sequential batch threw `err`. */
export function recordCommittedBatchIds(err, ids) {
  if (!err || typeof err !== 'object' || !Array.isArray(ids) || ids.length === 0) return;
  committedBatchIdsByError.set(err, [...ids]);
}

/** Return the exact IDs durably committed before a sequential batch threw `err` (empty on atomic/PG rollback or 0-commit errors). */
export function getCommittedBatchIds(err) {
  return err && typeof err === 'object' ? (committedBatchIdsByError.get(err) ?? []) : [];
}

/** True when a record is soft-deleted with a parseable `deletedAt` strictly older than `beforeMs`. */
export function isTombstoneBefore(record, beforeMs) {
  if (!Number.isFinite(beforeMs) || record?.deleted !== true) return false;
  const t = typeof record.deletedAt === 'string' ? Date.parse(record.deletedAt) : NaN;
  return Number.isFinite(t) && t < beforeMs;
}

/**
 * Shared file-backend overrides for soft-deleting collection stores (e.g. creativeCommissions,
 * commission-feedback). Stamps the type index on first write and filters tombstones by default.
 * Uses `cs.loadOne` / `cs.loadAll` / `cs.saveOneNow` / `cs.deleteOneNow` / `cs.saveTypeIndex`.
 */
export function createSoftDeleteFileOverrides(cs) {
  let stampPromise = null;
  const ensureTypeIndex = () => {
    if (!stampPromise) {
      stampPromise = cs.saveTypeIndex({}).catch(() => { stampPromise = null; });
    }
    return stampPromise;
  };
  const live = (r) => r && r.deleted !== true;
  return {
    readRaw: async (id, { includeDeleted = false } = {}) => {
      const rec = await cs.loadOne(id);
      if (!rec) return null;
      return includeDeleted || live(rec) ? rec : null;
    },
    readRawMany: async (ids, { includeDeleted = false } = {}) => {
      const out = new Map();
      const unique = [...new Set(ids)];
      if (unique.length === 0) return out;
      await Promise.all(unique.map(async (id) => {
        const rec = await cs.loadOne(id);
        if (rec && (includeDeleted || live(rec))) out.set(id, rec);
      }));
      return out;
    },
    listRaw: async ({ includeDeleted = false } = {}) =>
      (await cs.loadAll()).filter((r) => includeDeleted || live(r)),
    listIds: async ({ includeDeleted = false } = {}) =>
      (await cs.loadAll()).filter((r) => includeDeleted || live(r)).map((r) => r.id),
    writeRaw: async (id, record) => {
      await ensureTypeIndex();
      await cs.saveOneNow(id, record);
      return record;
    },
    writeRawMany: async (entries) => {
      const deduped = new Map(entries);
      if (deduped.size === 0) return [];
      await ensureTypeIndex();
      const committedIds = [];
      try {
        for (const [id, record] of deduped) {
          await cs.saveOneNow(id, record);
          committedIds.push(id);
        }
      } catch (err) {
        recordCommittedBatchIds(err, committedIds);
        throw err;
      }
      return [...deduped.values()];
    },
    deleteRawMany: async (ids) => {
      const committedIds = [];
      try {
        for (const id of new Set(ids)) {
          await cs.deleteOneNow(id);
          committedIds.push(id);
        }
      } catch (err) {
        recordCommittedBatchIds(err, committedIds);
        throw err;
      }
    },
    listPrunable: async (olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return [];
      return (await cs.loadAll()).filter((r) => isTombstoneBefore(r, olderThanMs)).map((r) => r.id);
    },
    isPrunable: async (id, olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return false;
      return isTombstoneBefore(await cs.loadOne(id), olderThanMs);
    },
    filterPrunableIds: async (ids, olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return [];
      const unique = [...new Set(ids)].filter(Boolean);
      if (unique.length === 0) return [];
      const checks = await Promise.all(unique.map(async (id) =>
        (isTombstoneBefore(await cs.loadOne(id), olderThanMs) ? id : null)));
      return checks.filter(Boolean);
    },
    pruneTombstoned: async (olderThanMs) => {
      if (!Number.isFinite(olderThanMs)) return { pruned: 0, ids: [] };
      const stale = (await cs.loadAll()).filter((r) => isTombstoneBefore(r, olderThanMs));
      const committedIds = [];
      try {
        for (const r of stale) {
          await cs.deleteOneNow(r.id);
          committedIds.push(r.id);
        }
      } catch (err) {
        recordCommittedBatchIds(err, committedIds);
        throw err;
      }
      return { pruned: committedIds.length, ids: committedIds };
    },
  };
}

/**
 * Memoize a dual-store facade by its resolved data directory so test harnesses that swap `PATHS.data`
 * per test get a fresh facade for each root while production reuses a single instance.
 */
export function createMemoizedDualStore(getDir, factory) {
  let facade = null;
  let facadeDir = null;
  return {
    get: (sanitizeRecord) => {
      const dir = getDir();
      if (facade && facadeDir === dir) {
        if (typeof sanitizeRecord === 'function' && facade._setSanitizer) {
          facade._setSanitizer(sanitizeRecord);
        }
        return facade;
      }
      facade = factory(dir, sanitizeRecord);
      facadeDir = dir;
      return facade;
    },
    reset: () => {
      facade = null;
      facadeDir = null;
    },
  };
}

/**
 * Create a PG + File dual-backend collection store facade.
 *
 * @param {object} opts
 * @param {string} [opts.dir]  Collection root dir for `createCollectionStore`. Omit only for bespoke non-collection file layouts (requires `extendFileBackend`).
 * @param {string} opts.type  Collection type label (persisted in file `index.json` and used in verifier messages).
 * @param {number} [opts.schemaVersion]  File-backend type-index schema version (required when `dir` is set).
 * @param {RegExp} [opts.idPattern]  Optional record ID allowlist enforced on both backends.
 * @param {string} [opts.validatorName]  Store name for `INVALID_RECORD_ID` error messages (defaults to `type`).
 * @param {string} [opts.requirement]  Error message thrown when PostgreSQL is unreachable.
 * @param {() => Promise<void>} [opts.migrate]  Optional one-time file→DB migration run on first PG selection.
 * @param {() => Promise<object>} opts.loadDb  Dynamic `import('./db.js')` loader for the PG leaf module.
 * @param {(record: any) => any} [opts.sanitizeRecord]  Optional record normalizer (updatable via `_setSanitizer`).
 * @param {() => void} [opts.onMutate]  Optional mutation hook (e.g. `bumpChangeToken` / `bumpPipelineMutationEpoch`).
 * @param {string} [opts.pgVerifyMessage]  Custom message for PG `verifySchemaVersion()` status.
 * @param {(ctx: { cs?: object, listRaw?: () => Promise<any[]> }) => object} [opts.extendFileBackend]  Extra or override methods for the file backend.
 * @param {(db: object, ctx: { sanitize: (r: any) => any }) => object} [opts.extendPgBackend]  Extra or override methods for the PG backend.
 * @param {string[]} [opts.delegateMethods]  Backend method names exposed directly on the facade.
 */
export function createDualCollectionStore({
  dir,
  type,
  schemaVersion,
  idPattern,
  validatorName,
  requirement,
  migrate,
  loadDb,
  sanitizeRecord,
  onMutate,
  pgVerifyMessage,
  extendFileBackend,
  extendPgBackend,
  delegateMethods = [],
} = {}) {
  if (typeof type !== 'string' || !type) {
    throw new Error('createDualCollectionStore: `type` is required');
  }
  if (typeof loadDb !== 'function') {
    throw new Error('createDualCollectionStore: `loadDb` is required');
  }
  if (dir !== undefined && (typeof dir !== 'string' || !dir)) {
    throw new Error('createDualCollectionStore: `dir` must be a non-empty string when provided');
  }
  if (dir && (!Number.isInteger(schemaVersion) || schemaVersion < 1)) {
    throw new Error('createDualCollectionStore: `schemaVersion` must be a positive integer when `dir` is provided');
  }
  if (!dir && typeof extendFileBackend !== 'function') {
    throw new Error('createDualCollectionStore: `extendFileBackend` is required when `dir` is omitted');
  }

  let sanitizer = typeof sanitizeRecord === 'function' ? sanitizeRecord : null;
  const applySanitizer = (raw) => (sanitizer ? sanitizer(raw) : raw);

  const isValidId = idPattern
    ? (id) => typeof id === 'string' && idPattern.test(id)
    : () => true;
  const assertValidId = idPattern ? createIdValidator(validatorName || type, idPattern) : null;

  const verifyOkPg = () => ({
    ok: true,
    type,
    onDisk: null,
    expected: null,
    message: pgVerifyMessage || `collection "${type}" @ postgres`,
  });

  const makeFileBackend = () => {
    if (!dir) {
      return { name: 'file', ...extendFileBackend({}) };
    }
    const cs = createCollectionStore({
      dir,
      type,
      schemaVersion,
      sanitizeRecord: applySanitizer,
      ...(idPattern ? { idPattern } : {}),
    });
    const listRaw = async () => {
      if (!sanitizer) return cs.loadAll();
      const ids = await cs.listIds();
      const records = await Promise.all(ids.map((id) => cs.loadOneRaw(id)));
      return records.filter((r) => r != null);
    };
    const base = {
      name: 'file',
      readRaw: (id) => cs.loadOneRaw(id),
      readRawMany: async (ids) => {
        const out = new Map();
        const unique = [...new Set(ids)];
        if (unique.length === 0) return out;
        await Promise.all(unique.map(async (id) => {
          const rec = await cs.loadOneRaw(id);
          if (rec != null) out.set(id, rec);
        }));
        return out;
      },
      readOne: (id) => cs.loadOne(id),
      listIds: () => cs.listIds(),
      listRaw,
      listLiveIds: async () => (await listRaw()).filter((r) => r && r.deleted !== true).map((r) => r.id),
      listTombstoneIdsBefore: async (beforeMs) => (await listRaw())
        .filter((r) => typeof r.id === 'string' && r.id && isTombstoneBefore(r, beforeMs))
        .map((r) => r.id),
      writeRaw: (id, record) => cs.saveOneNow(id, record),
      writeRawMany: async (entries) => {
        const deduped = new Map(entries);
        const committedIds = [];
        try {
          for (const [id, record] of deduped) {
            await cs.saveOneNow(id, record);
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
        return [...deduped.values()];
      },
      deleteRaw: (id) => cs.deleteOneNow(id),
      deleteRawMany: async (ids) => {
        const committedIds = [];
        try {
          for (const id of new Set(ids)) {
            await cs.deleteOneNow(id);
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
      },
      verify: () => cs.verifySchemaVersion(),
    };
    return extendFileBackend ? { ...base, ...extendFileBackend({ cs, listRaw }) } : base;
  };

  const makePgBackend = (db) => {
    if (!dir) {
      return {
        name: 'postgres',
        ...(extendPgBackend ? extendPgBackend(db, { sanitize: applySanitizer }) : db),
      };
    }
    const base = {
      name: 'postgres',
      readRaw: db.readRaw,
      readRawMany: db.readRawMany ?? (async (ids, opts) => {
        const out = new Map();
        for (const id of new Set(ids)) {
          const raw = await (opts !== undefined ? db.readRaw(id, opts) : db.readRaw(id));
          if (raw != null) out.set(id, raw);
        }
        return out;
      }),
      readOne: async (id, ...rest) => {
        const raw = await db.readRaw(id, ...rest);
        return raw ? applySanitizer(raw) : null;
      },
      listIds: db.listIds,
      listRaw: db.listRaw,
      writeRaw: db.writeRaw,
      writeRawMany: db.writeRawMany ?? (async (entries, opts) => {
        const deduped = new Map(entries);
        const out = [];
        const committedIds = [];
        try {
          for (const [id, record] of deduped) {
            out.push(await (opts !== undefined ? db.writeRaw(id, record, opts) : db.writeRaw(id, record)));
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
        return out;
      }),
      deleteRaw: db.deleteRaw,
      deleteRawMany: db.deleteRawMany ?? (async (ids, opts) => {
        const committedIds = [];
        try {
          for (const id of new Set(ids)) {
            await (opts !== undefined ? db.deleteRaw(id, opts) : db.deleteRaw(id));
            committedIds.push(id);
          }
        } catch (err) {
          recordCommittedBatchIds(err, committedIds);
          throw err;
        }
      }),
      verify: async () => verifyOkPg(),
    };
    return extendPgBackend ? { ...base, ...extendPgBackend(db, { sanitize: applySanitizer }) } : base;
  };

  const backendFacade = createPgFileFacade({
    makeFile: makeFileBackend,
    makePg: () => resolvePgBackend({
      requirement: requirement || `${type} requires PostgreSQL — ${POSTGRES_SETUP_HINT}`,
      migrate,
      loadDb,
      makePg: makePgBackend,
    }),
  });
  const { getBackend, getBackendName, reset } = backendFacade;

  const delegated = {};
  for (const method of delegateMethods) {
    delegated[method] = async (...args) => (await getBackend())[method](...args);
  }

  if (!dir) {
    return {
      type,
      getBackendName,
      prepare: async () => { await getBackend(); },
      reset,
      ...delegated,
    };
  }

  const queueRecordWrite = createRecordWriteQueue(assertValidId);
  const { queueRecordBatch } = queueRecordWrite;

  const loadOne = async (id, ...rest) => {
    if (!isValidId(id)) return null;
    return (await getBackend()).readOne(id, ...rest);
  };

  const loadOneRaw = async (id, ...rest) => {
    if (!isValidId(id)) return null;
    return (await getBackend()).readRaw(id, ...rest);
  };

  const readRawMany = async (ids, ...rest) => {
    const list = Array.from(ids);
    if (assertValidId) {
      for (const id of list) assertValidId(id);
    }
    if (list.length === 0) return new Map();
    return (await getBackend()).readRawMany(list, ...rest);
  };

  const loadMany = async (ids, ...rest) => {
    const validIds = Array.from(ids).filter(isValidId);
    if (validIds.length === 0) return new Map();
    const rawMap = await (await getBackend()).readRawMany(validIds, ...rest);
    const out = new Map();
    for (const [id, raw] of rawMap) {
      const clean = applySanitizer(raw);
      if (clean != null) out.set(id, clean);
    }
    return out;
  };

  const loadAll = async (...args) => {
    const raw = await (await getBackend()).listRaw(...args);
    return raw.map((r) => applySanitizer(r)).filter((r) => r != null);
  };

  const saveOneNow = async (id, record, opts) => {
    if (assertValidId) assertValidId(id);
    const backend = await getBackend();
    const out = opts !== undefined
      ? await backend.writeRaw(id, record, opts)
      : await backend.writeRaw(id, record);
    // A PostgreSQL transaction is invisible to sync until commit; callers with
    // an active `client` advance the change token after commit.
    if (onMutate && (!opts?.client || backend.name !== 'postgres')) onMutate();
    return out ?? record;
  };

  const saveManyNow = async (entries, opts) => {
    const list = Array.from(entries);
    if (assertValidId) {
      for (const [id] of list) assertValidId(id);
    }
    if (list.length === 0) return [];
    const backend = await getBackend();
    const shouldMutate = Boolean(onMutate && (!opts?.client || backend.name !== 'postgres'));
    let mutated = false;
    try {
      const out = opts !== undefined
        ? await backend.writeRawMany(list, opts)
        : await backend.writeRawMany(list);
      mutated = true;
      return out ?? list.map(([, record]) => record);
    } catch (err) {
      if (getCommittedBatchIds(err).length > 0) mutated = true;
      throw err;
    } finally {
      if (mutated && shouldMutate) onMutate();
    }
  };

  const deleteOneNow = async (id) => {
    if (assertValidId) assertValidId(id);
    await (await getBackend()).deleteRaw(id);
    if (onMutate) onMutate();
  };

  const deleteManyNow = async (ids, opts) => {
    const list = Array.from(ids);
    if (assertValidId) {
      for (const id of list) assertValidId(id);
    }
    if (list.length === 0) return;
    const backend = await getBackend();
    const shouldMutate = Boolean(onMutate && (!opts?.client || backend.name !== 'postgres'));
    let mutated = false;
    try {
      if (opts !== undefined) await backend.deleteRawMany(list, opts);
      else await backend.deleteRawMany(list);
      mutated = true;
    } catch (err) {
      if (getCommittedBatchIds(err).length > 0) mutated = true;
      throw err;
    } finally {
      if (mutated && shouldMutate) onMutate();
    }
  };

  return {
    dir,
    type,
    recordDir: (id) => join(dir, id),
    _setSanitizer: (fn) => { if (typeof fn === 'function') sanitizer = fn; },
    sanitize: applySanitizer,
    getBackendName,
    prepare: async () => { await getBackend(); },
    reset,

    assertId: assertValidId,

    // Reads
    readRaw: async (id, ...args) => {
      assertValidId?.(id);
      return (await getBackend()).readRaw(id, ...args);
    },
    readRawMany,
    listRaw: async (...args) => (await getBackend()).listRaw(...args),
    listIds: async (...args) => (await getBackend()).listIds(...args),
    loadOne,
    loadOneRaw,
    loadMany,
    loadAll,

    // Writes
    queueRecordWrite,
    queueRecordBatch,
    saveOneNow,
    saveOne: (id, record, opts) => queueRecordWrite(id, () => saveOneNow(id, record, opts)),
    saveManyNow,
    writeRawMany: saveManyNow,
    deleteOneNow,
    deleteOne: (id) => queueRecordWrite(id, () => deleteOneNow(id)),
    deleteManyNow,
    deleteRawMany: deleteManyNow,

    // Boot-time verifier — under PG return ok without forcing backend selection
    // (the early boot verifier runs before the dbReady gate).
    verifySchemaVersion: async () => {
      if (!isFileBackend()) return verifyOkPg();
      return (await getBackend()).verify();
    },

    ...delegated,
  };
}

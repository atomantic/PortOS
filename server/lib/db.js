/**
 * Database Connection Pool
 *
 * PostgreSQL connection pool and `withDatabaseMaintenance(fn)` admission/drain gate for atomic restore
 * and reconciliation.
 *
 * PostgreSQL connection management for the memory system.
 * Uses pg (node-postgres) with a connection pool for efficient query execution.
 */

import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isTestRunner } from './runtimeEnv.js';
import { assertDatabaseAdmission, assertDatabaseAdmissionAsync, createDatabaseMaintenanceJournal } from './databaseMaintenanceJournal.js';
import { assertDatabasePoolAuthority, assertDatabasePoolAuthorityAsync } from './databaseAuthority.js';
import { createDatabaseRestoreRecovery, databaseRestoreRecoveryError } from './databaseRestoreRecovery.js';
import { normalizePgParams } from './pgJson.js';
import { DATABASE_MAINTENANCE_SCHEMA_SQL, databaseMaintenanceSchemaHealthy } from './databaseMaintenanceSchema.js';

const { Pool } = pg;
// Bound database probes, including the export while backup holds its cut.
const DATABASE_PROBE_TIMEOUT_MS = 10_000;

// DATE (OID 1082) ships from node-pg as a JS `Date` at LOCAL midnight, so a caller
// that reads it back with `toISOString().slice(0, 10)` (the ubiquitous `isoDate()`
// pattern — see tribe.js) gets the PREVIOUS day on every server east of UTC. Return
// the raw `YYYY-MM-DD` string Postgres sends instead: every consumer of a DATE
// column in this codebase already accepts (or, per `asDay()` in postRunDb.js,
// specifically tolerates) a plain day-key string (#8451).
pg.types.setTypeParser(1082, (value) => value);

if (!process.env.PGPASSWORD) {
  console.warn('⚠️ PGPASSWORD not set — using default. Set PGPASSWORD env var for production.');
}

// Connection config from environment or defaults. Exported so callers that
// need a SECOND, independent connection to the same database (a raw `pg`
// client outside the pool) don't have to re-derive these defaults and risk
// drifting from them — see server/lib/db.test.js.
// Capture node-postgres's supported TLS environment once, alongside the endpoint.
const poolTls = new pg.Client().connectionParameters;
export const POOL_CONFIG = Object.freeze({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  database: process.env.PGDATABASE || 'portos',
  user: process.env.PGUSER || 'portos',
  password: process.env.PGPASSWORD || 'portos',
  ssl: poolTls.ssl && typeof poolTls.ssl === 'object' ? Object.freeze({ ...poolTls.ssl }) : poolTls.ssl,
  sslnegotiation: poolTls.sslnegotiation || 'postgres',
});

const pool = new Pool({
  ...POOL_CONFIG,
  max: 20,
  idleTimeoutMillis: 30000,
  // 10s (was 2s) — a single-user box periodically runs heavy local workloads
  // (Ollama model pulls, CoS agents) that can briefly delay establishing a
  // fresh loopback connection past a 2s window, causing spurious "timeout
  // exceeded when trying to connect" pool errors against a perfectly healthy
  // Postgres. 10s absorbs the busy moments while still failing fast on a real outage.
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error(`🗄️ Database pool error: ${err.message}`);
});

// pg-pool only installs its error handler while a client is idle. Every
// checked-out client needs a temporary listener of its own because pg emits
// unexpected socket errors while a transaction or other operation is active.
// Keep one stable callback and remove it before release so client reuse cannot
// accumulate listeners.
function logCheckedOutClientError(err) {
  console.error(`🗄️ Checked-out database client error: ${err.message}`);
}

/**
 * Is the configured database a DESIGNATED test database?
 *
 * The test runner must NEVER touch a real (production) Postgres — there is only
 * ONE database per install (`PGDATABASE || 'portos'`), shared by every git
 * worktree, so a DB-backed `*.db.test.js` suite that does `DELETE FROM universes`
 * runs against the user's real authored content. (This is exactly how a CoS
 * agent running the suite in its worktree wiped every universe/series on
 * 2026-06-13.) A database is "safe for destructive tests" only when its name is
 * explicitly a test database (ends in `_test`, or the canonical `portos_test`)
 * or the operator sets `TEST_DB_OK=1` to opt a non-standard name in.
 *
 * Consumed by `checkHealth()` (skips DB suites on a non-test DB) and by pool
 * admission (`assertTestRunnerAdmission`, a hard backstop).
 *
 * @returns {boolean}
 */
export function isTestDatabase() {
  if (process.env.TEST_DB_OK === '1') return true;
  const db = process.env.PGDATABASE || 'portos';
  return /_test$/.test(db) || db === 'portos_test';
}

/**
 * Hard backstop: under the test runner, a non-test database gets NO statement.
 * Row writes would corrupt real records, schema DDL would apply an unmerged
 * branch's upgrades to the live database, and reads would pull live records into
 * test output. Refused at pool admission, so `query()`, `withTransaction()` and
 * `ensureSchema()` all reject before any pool checkout, including for a suite
 * that never gates on `checkHealth()`.
 */
function assertTestRunnerAdmission() {
  if (isTestRunner() && !isTestDatabase()) {
    throw new Error(
      `🛑 Refusing to access non-test database '${process.env.PGDATABASE || 'portos'}' under the test runner. ` +
        'Mock the database layer, point PGDATABASE at a *_test database (e.g. portos_test), or set TEST_DB_OK=1.',
    );
  }
}

// Keep pool and transaction-client calls on the same normalized path while
// preserving pg's string, QueryConfig, and Submittable conventions.
function preparePgQueryArgs(config, rest) {
  if (typeof config === 'string' && Array.isArray(rest[0])) {
    return [config, normalizePgParams(rest[0]), ...rest.slice(1)];
  }
  // A Submittable also carries `values`; only plain QueryConfig objects can be
  // safely copied and normalized.
  if (Array.isArray(config?.values) && Object.getPrototypeOf(config) === Object.prototype) {
    return [{ ...config, values: normalizePgParams(config.values) }, ...rest];
  }
  return [config, ...rest];
}

// Proxy handler that normalizes a pg client's query parameters.
// Defined once at module scope (not per-transaction): the `get` trap receives
// the client as `target`, so a single shared handler guards every client
// withTransaction() wraps — no per-call handler/closure allocation. A Proxy
// (rather than an object-spread copy) is required because pg's client methods
// live on the prototype, which a spread would not carry.
const NORMALIZING_CLIENT_HANDLER = {
  get(target, prop, receiver) {
    if (prop === 'query') {
      return (config, ...rest) => target.query(...preparePgQueryArgs(config, rest));
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
};

// Admission runs coalesced async filesystem probes before any pool checkout,
// then re-verifies in-memory maintenance state. A maintenance operation closes
// admission and drains existing operations (including whole transactions)
// before touching the schema. Only its async context can run reconciliation.
const databaseContext = new AsyncLocalStorage();
const DATABASE_DRAIN_TIMEOUT_MS = 120_000;
let activeOperations = 0;
let resolveDatabaseDrain;
let maintenanceActive = false;
// Durable fence for a committed snapshot restore whose repair is pending
// (#9725). It outlives this process: while the journal exists, only the
// maintenance context that adopted the matching operation may use the pool.
// Exported so the restore service writes the SAME journal this gate reads.
const restoreRecovery = createDatabaseRestoreRecovery(undefined, {
  onChange: () => invalidateAdmissionProbe(),
});
export const databaseRestoreRecovery = restoreRecovery;

/**
 * PostgreSQL reports a missing extension shared library (SQLSTATE 58P01,
 * `could not access file "$libdir/vector"`) the same way for every query that
 * touches the extension. The usual cause is a Homebrew upgrade that replaced
 * the extension bottle with one built only for newer PostgreSQL majors, so
 * the running server can no longer load it. That is an environment fault the
 * user fixes with `npm run setup:db`, not a defect in the calling route.
 */
const LIBDIR_FILE = /\$libdir\/([\w.-]+)/;

/** Map that error to a coded 503 naming the fix; return anything else unchanged. */
export function translateExtensionLibraryError(err) {
  if (err?.code !== '58P01') return err;
  const library = LIBDIR_FILE.exec(err.message || '')?.[1];
  if (!library) return err;
  return Object.assign(
    new Error(`PostgreSQL cannot load the "${library}" extension library, so database features that use it are unavailable. This usually follows a Homebrew upgrade. Use Check & repair under Homebrew in Settings → Software. On a machine without Homebrew, run npm run setup:db.`),
    { status: 503, code: 'DB_EXTENSION_UNAVAILABLE', library, cause: err },
  );
}

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE',
  '57P01', '57P02', '57P03', '53300',
]);
const CONNECTION_ERROR_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
]);

function isConnectionError(err) {
  const code = err?.code;
  if (CONNECTION_ERROR_CODES.has(code)) return true;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code.startsWith('08');
  return CONNECTION_ERROR_MESSAGES.has(err?.message);
}

function translateConnectionError(err) {
  if (!isConnectionError(err) && !(err instanceof AggregateError && err.errors.some(isConnectionError))) return err;
  return Object.assign(new Error(
    'PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.',
    { cause: err },
  ), { status: 503, code: 'DATABASE_UNAVAILABLE' });
}

function maintenanceError() {
  return Object.assign(new Error('Database restore in progress; retry after it finishes.'), {
    status: 503, code: 'DATABASE_MAINTENANCE',
  });
}

function databaseRestoreBusyError() {
  return Object.assign(new Error('Timed out waiting for active database work. Wait for active queries and transactions to finish, then retry.'), {
    status: 409, code: 'DATABASE_RESTORE_BUSY',
  });
}

// The restore operation this async context may act for, if any. Only a live
// maintenance context (or work it started while live) carries one.
const restoreRecoveryContext = (store) => (store?.active ? store.restoreRecoveryId : undefined);

// Generation-tagged, microtask-sealed coalescing for concurrent admission
// checks: callers arriving on the same tick share one parallel set of three
// async stat calls (off-loading I/O and warming the authority cache so
// readFileSync is avoided on the hot path), and the batch seals before fs I/O
// begins so late callers arriving after a cutover or fence publication never
// join an earlier wave's durable guard results. Before each individual
// operation enters fn() (and with zero awaits in between), databaseOperation()
// still runs fresh per-operation synchronous fence checks so a cross-process
// fence published between two operations in the same wave always blocks the
// second operation. During large concurrent bursts, cooperative turn yielding
// keeps peak event-loop lag bounded before the final per-operation check runs.
const ADMISSION_SLICE_BUDGET_MS = 2;
const ADMISSION_SLICE_CHECK_INTERVAL = 16;
let admissionGeneration = 0;
let maintenanceGeneration = 0;
let pendingAdmissionBatch = null;
let admissionSliceOps = 0;
let admissionSliceStart = 0;
let admissionSliceResetScheduled = false;
let pendingAdmissionYield = null;

function invalidateAdmissionProbe({ maintenance = false } = {}) {
  admissionGeneration += 1;
  if (maintenance) maintenanceGeneration += 1;
  pendingAdmissionBatch = null;
}

function ensureAdmissionSliceTracked() {
  if (admissionSliceResetScheduled) return;
  admissionSliceResetScheduled = true;
  admissionSliceOps = 0;
  admissionSliceStart = performance.now();
  const handle = setImmediate(() => {
    admissionSliceResetScheduled = false;
    admissionSliceOps = 0;
  });
  handle.unref?.();
}

function shouldYieldBeforeFinalAdmission() {
  if (pendingAdmissionYield) return true;
  ensureAdmissionSliceTracked();
  admissionSliceOps += 1;
  if (admissionSliceOps < ADMISSION_SLICE_CHECK_INTERVAL) return false;
  if (admissionSliceOps % ADMISSION_SLICE_CHECK_INTERVAL !== 0) return false;
  return (performance.now() - admissionSliceStart) >= ADMISSION_SLICE_BUDGET_MS;
}

function yieldAdmissionTurn() {
  if (!pendingAdmissionYield) {
    pendingAdmissionYield = new Promise((resolve) => {
      setImmediate(() => {
        pendingAdmissionYield = null;
        admissionSliceResetScheduled = false;
        admissionSliceOps = 0;
        resolve();
      });
    });
  }
  return pendingAdmissionYield;
}

async function captureGuardError(check) {
  try {
    await check();
    return null;
  } catch (err) {
    return err;
  }
}

function probeDatabaseAdmission() {
  if (!pendingAdmissionBatch) {
    const generation = admissionGeneration;
    const { promise, resolve } = Promise.withResolvers();
    const batch = { generation, promise };
    pendingAdmissionBatch = batch;
    queueMicrotask(() => {
      if (pendingAdmissionBatch === batch) pendingAdmissionBatch = null;
      Promise.all([
        captureGuardError(() => assertDatabaseAdmissionAsync()),
        captureGuardError(() => assertDatabasePoolAuthorityAsync(POOL_CONFIG)),
        captureGuardError(() => restoreRecovery.assertAdmissionAsync()),
      ]).then((errors) => resolve({ generation, errors }));
    });
  }
  return pendingAdmissionBatch.promise;
}

async function databaseOperation(fn) {
  assertTestRunnerAdmission();
  const parent = databaseContext.getStore();
  const admittedByActiveParent = Boolean(parent?.active);
  const initialRestoreRecoveryId = restoreRecoveryContext(parent);
  const startMaintenanceGeneration = maintenanceGeneration;
  if (admittedByActiveParent) activeOperations += 1;
  let counted = admittedByActiveParent;
  const context = { active: false, restoreRecoveryId: undefined };
  try {
    // A process-local restore context cannot bypass a durable cutover fence,
    // and a pool still naming a cutover's retired backend never reaches it.
    for (;;) {
      const { generation, errors } = await probeDatabaseAdmission();
      const [maintenanceErr, authorityErr, restoreRecoveryErr] = errors;
      if (maintenanceErr) throw maintenanceErr;
      if (authorityErr) throw authorityErr;
      // Fail closed if maintenance is active or ran to completion while the
      // async admission probe was in flight, so an ordinary caller never
      // proceeds across a maintenance generation on stale probe results.
      if (!admittedByActiveParent && !parent?.active
        && (maintenanceActive || maintenanceGeneration !== startMaintenanceGeneration)) {
        throw maintenanceError();
      }
      // If a restore fence changed while this wave was in flight, discard the
      // stale durable guard results and re-probe before admitting.
      if (generation !== admissionGeneration) continue;
      const restoreRecoveryId = restoreRecoveryContext(parent) ?? initialRestoreRecoveryId;
      if (!restoreRecoveryId && restoreRecoveryErr) throw restoreRecoveryErr;
      let yieldedGenerationStale = false;
      while (shouldYieldBeforeFinalAdmission()) {
        await yieldAdmissionTurn();
        if (generation !== admissionGeneration) {
          yieldedGenerationStale = true;
          break;
        }
      }
      if (yieldedGenerationStale) continue;
      // Fresh per-operation synchronous verification with zero awaits before
      // entering fn(), so a fence published by another process or between two
      // operations in the same wave always blocks subsequent pool operations.
      assertDatabaseAdmission();
      assertDatabasePoolAuthority(POOL_CONFIG);
      if (!admittedByActiveParent && !parent?.active
        && (maintenanceActive || maintenanceGeneration !== startMaintenanceGeneration)) {
        throw maintenanceError();
      }
      const finalRestoreRecoveryId = restoreRecoveryContext(parent) ?? initialRestoreRecoveryId;
      if (!finalRestoreRecoveryId) restoreRecovery.assertAdmission();
      context.restoreRecoveryId = finalRestoreRecoveryId;
      break;
    }
    context.active = true;
    if (!counted) {
      activeOperations += 1;
      counted = true;
    }
    try {
      return await databaseContext.run(context, () => fn());
    } catch (err) {
      throw translateConnectionError(translateExtensionLibraryError(err));
    }
  } finally {
    context.active = false;
    if (counted) {
      activeOperations -= 1;
      if (activeOperations === 0) resolveDatabaseDrain?.();
    }
  }
}

async function drainDatabaseOperations() {
  const { promise, resolve, reject } = Promise.withResolvers();
  resolveDatabaseDrain = resolve;
  const deadline = performance.now() + DATABASE_DRAIN_TIMEOUT_MS;
  const timer = setTimeout(() => reject(databaseRestoreBusyError()), DATABASE_DRAIN_TIMEOUT_MS);
  timer.unref?.();
  try {
    await promise;
    // Promise continuations can run ahead of an overdue timer after a stall.
    if (performance.now() >= deadline) throw databaseRestoreBusyError();
  } finally {
    clearTimeout(timer);
    resolveDatabaseDrain = undefined;
  }
}

/**
 * Drain admitted database work within one deadline and reject new work until
 * restore completes or the drain is refused.
 *
 * A pending restore recovery journal refuses entry unless `restoreRecoveryId`
 * names that same operation. `fn` receives `{ adoptRestoreRecovery(id) }`, which
 * lets the restore that just published a journal keep using the database for
 * that operation only; admission for everyone else stays closed until the
 * journal is released.
 */
export async function withDatabaseMaintenance(fn, { restoreRecoveryId } = {}) {
  assertDatabaseAdmission();
  assertDatabasePoolAuthority(POOL_CONFIG);
  if (maintenanceActive || databaseContext.getStore()?.active) throw maintenanceError();
  if (restoreRecoveryId === undefined) restoreRecovery.assertAdmission();
  else if (restoreRecovery.read()?.id !== restoreRecoveryId) throw databaseRestoreRecoveryError();
  maintenanceActive = true;
  invalidateAdmissionProbe({ maintenance: true });
  const context = { active: true, restoreRecoveryId };
  const adoptRestoreRecovery = (id) => {
    if (!context.active || restoreRecovery.read()?.id !== id) throw databaseRestoreRecoveryError();
    context.restoreRecoveryId = id;
    invalidateAdmissionProbe();
  };
  try {
    // Each nested operation counts independently, including work that outlives
    // its admitting transaction. It must settle within the same drain deadline.
    if (activeOperations > 0) await drainDatabaseOperations();
    return await databaseContext.run(context, () => fn({ adoptRestoreRecovery }));
  } finally {
    context.active = false;
    context.restoreRecoveryId = undefined;
    maintenanceActive = false;
    invalidateAdmissionProbe({ maintenance: true });
  }
}

/**
 * Execute a query against the connection pool.
 * @param {string} text - SQL query text with $1, $2, etc. placeholders
 * @param {Array} params - Parameter values; strings are repaired for PostgreSQL (see pgJson.js) and plain objects serialized, here and on the withTransaction client
 * @returns {Promise<pg.QueryResult>}
 */
export async function query(text, params) {
  const args = preparePgQueryArgs(text, params === undefined && typeof text !== 'string' ? [] : [params]);
  return databaseOperation(() => pool.query(...args));
}

/**
 * Read the connected server's PostgreSQL major version (e.g. 17 for 17.10).
 *
 * `server_version_num` is an integer like 170010 → major = floor(n / 10000).
 * Used by the backup service to select a `pg_dump` whose major version is
 * >= the server's: pg_dump aborts with "server version mismatch" when it is
 * older than the server it dumps, which is the common Homebrew footgun where
 * an older `postgresql@NN` keg shadows the running server in PATH.
 *
 * @returns {Promise<number|null>} major version, or null if unreachable/unparseable
 */
export async function getServerMajorVersion() {
  const result = await databaseOperation(() => pool.query({
    text: 'SHOW server_version_num',
    query_timeout: DATABASE_PROBE_TIMEOUT_MS,
  })).catch(() => null);
  const num = parseInt(result?.rows?.[0]?.server_version_num, 10);
  if (!Number.isFinite(num)) return null;
  return Math.floor(num / 10000);
}

/** Keep an independent read-only snapshot alive until pg_dump has consumed it. */
export async function openBackupDatabaseSnapshot() {
  if (isTestRunner() && POOL_CONFIG.database !== 'portos_test') throw new Error('Backup snapshot export requires portos_test under the test runner');
  return databaseOperation(async () => {
    const client = new pg.Client({ ...POOL_CONFIG, application_name: 'portos-backup-snapshot',
      connectionTimeoutMillis: DATABASE_PROBE_TIMEOUT_MS, query_timeout: DATABASE_PROBE_TIMEOUT_MS });
    // An idle connection can fail between export and pg_dump importing it.
    client.on('error', () => console.error('❌ Backup PostgreSQL snapshot connection lost'));
    try {
      await client.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows } = await client.query('SELECT pg_export_snapshot() AS id');
      const id = rows[0]?.id;
      if (!id) throw new Error('PostgreSQL did not return a snapshot ID');
      return { id, close: () => client.end() };
    } catch (error) {
      await client.end();
      throw error;
    }
  });
}

/**
 * Run a function inside a database transaction.
 * Auto-commits on success, rolls back on error.
 * @param {function(pg.PoolClient): Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(fn) {
  const callbacks = [];
  const result = await databaseOperation(() => runTransaction(fn, callbacks));
  for (const callback of callbacks) {
    try {
      callback();
    } catch (err) {
      console.error(`❌ Post-commit database notification failed: ${err?.message || err}`);
    }
  }
  return result;
}

const transactionCallbacks = new WeakMap();

/** Register a synchronous notification on the outer transaction that owns a write. */
export function afterTransactionCommit(client, callback) {
  const callbacks = transactionCallbacks.get(client);
  if (!callbacks) throw new Error('Expected an active withTransaction client');
  callbacks.push(callback);
}

const onceNotifications = new WeakMap();

/**
 * Register a post-commit notification at most once per transaction and key.
 * The client is the per-transaction proxy, so a pooled connection reused
 * by a later transaction starts clean and a rolled-back transaction drops its
 * callbacks along with the marker.
 */
export function afterTransactionCommitOnce(client, key, callback) {
  const keys = onceNotifications.get(client) ?? new Set();
  if (keys.has(key)) return;
  afterTransactionCommit(client, callback);
  keys.add(key);
  onceNotifications.set(client, keys);
}

async function runTransaction(fn, callbacks) {
  const client = await pool.connect();
  client.on('error', logCheckedOutClientError);
  // BEGIN/COMMIT/ROLLBACK below call the raw client directly (no parameters).
  const txClient = new Proxy(client, NORMALIZING_CLIENT_HANDLER);
  let began = false;
  let releaseErr;
  try {
    await client.query('BEGIN');
    began = true;
    transactionCallbacks.set(txClient, callbacks);
    const result = await fn(txClient);
    const commit = await client.query('COMMIT');
    // PostgreSQL reports ROLLBACK if the handler caught a failed SQL statement
    // but left the transaction aborted.
    if (commit?.command === 'ROLLBACK') callbacks.length = 0;
    return result;
  } catch (err) {
    // Swallow a secondary ROLLBACK failure (closed socket, statement_timeout
    // abort, backend termination) so the caller sees the original fn/COMMIT
    // error instead of a masking "query on closed connection" from ROLLBACK.
    // Pass that original error to release() so pg destroys a damaged client
    // rather than returning it to the idle pool for the next checkout to inherit.
    releaseErr = err;
    if (began) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    transactionCallbacks.delete(txClient);
    client.removeListener('error', logCheckedOutClientError);
    client.release(releaseErr);
  }
}

/**
 * Check if the database is reachable and the schema is initialized.
 * @returns {Promise<{connected: boolean, hasSchema: boolean, error?: string}>}
 */
export async function checkHealth() {
  // Test-runner safety gate. Under the test runner the only database we permit
  // is a designated test database (see isTestDatabase). Reporting "disconnected"
  // here makes every DB-backed `*.db.test.js` suite skip via its existing
  // `if (!health.connected)` branch — instead of running DELETE FROM against the
  // developer's real universes/series/writing. Keyed on isTestRunner() (not bare
  // NODE_ENV) so a worktree run that left NODE_ENV unset is still gated. The
  // mocked checkHealth in memoryBackend.test.js / backup.*.test.js is unaffected
  // (it replaces this fn).
  if (isTestRunner() && !isTestDatabase()) {
    return {
      connected: false,
      hasSchema: false,
      hasCatalogSchema: false,
      error: `test runner blocked from non-test database '${process.env.PGDATABASE || 'portos'}' — point PGDATABASE at a *_test database (e.g. portos_test) or set TEST_DB_OK=1`,
    };
  }
  try {
    const result = await databaseOperation(() => pool.query({
      text: `
        SELECT
          EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'memories') AS has_memories,
          EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'memory_links') AS has_links,
          EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name = 'memories' AND column_name = 'sync_sequence') AS has_sync,
          EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'catalog_ingredients') AS has_catalog,
          EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'catalog_scraps') AS has_catalog_scraps
      `,
      query_timeout: DATABASE_PROBE_TIMEOUT_MS,
    }));
    const { has_memories, has_links, has_sync, has_catalog, has_catalog_scraps } = result.rows?.[0] ?? {};
    return {
      connected: true,
      hasSchema: has_memories && has_links && has_sync,
      hasCatalogSchema: has_catalog && has_catalog_scraps,
    };
  } catch (err) {
    console.error(`🗄️ Database health check failed: ${err.message}`);
    // `code` keeps the coded 503 (DATABASE_UNAVAILABLE / DATABASE_MAINTENANCE /
    // DB_EXTENSION_UNAVAILABLE) so lazy backend selectors can answer with it.
    return { connected: false, hasSchema: false, hasCatalogSchema: false, error: err.message, code: err.code };
  }
}

/**
 * Fixed, read-only startup diagnostic through THIS process's actual pool.
 * This does not lift admission, execute caller SQL, advance the journal, or
 * establish that a later ordinary restart used this connection. Only the
 * verification-only entrypoint calls it; all ordinary operations stay fenced.
 */
export async function verifyDatabaseMaintenanceTarget(id) {
  const journal = createDatabaseMaintenanceJournal();
  const refuse = () => Object.assign(new Error('Database target verification refused.'), {
    code: 'DATABASE_TARGET_UNVERIFIED',
  });
  const readTarget = () => {
    const operation = journal.read();
    if (!operation || operation.id !== id || !['verifying', 'verified'].includes(operation.stage)) throw refuse();
    const target = operation.target;
    // Exact saved identity, including the pool's captured host/port; do not
    // infer an endpoint from current mode, mutable env, or a reachable peer.
    if (['host', 'port', 'database', 'user'].some(key => target[key] !== POOL_CONFIG[key])) throw refuse();
    return operation;
  };
  const operation = readTarget();
  if (isTestRunner() && !/_test$/.test(POOL_CONFIG.database) && process.env.TEST_DB_OK !== '1') throw refuse();
  const client = await pool.connect();
  client.on('error', logCheckedOutClientError);
  let discard = false;
  try {
    await client.query({ text: 'BEGIN READ ONLY', query_timeout: 10_000 });
    const { rows } = await client.query({ text: DATABASE_MAINTENANCE_SCHEMA_SQL, query_timeout: 10_000 });
    const health = rows?.[0];
    if (health?.database !== operation.target.database || health?.user !== operation.target.user
      || !databaseMaintenanceSchemaHealthy(health)) throw refuse();
    // A query completing after journal damage/removal/replacement is not proof
    // for that new state. Preserve exactly the operation and stage we read.
    if (JSON.stringify(readTarget()) !== JSON.stringify(operation)) throw refuse();
    return { id, stage: operation.stage, target: operation.target.mode, targetHealthy: true, fenced: true };
  } finally {
    await client.query({ text: 'ROLLBACK', query_timeout: 10_000 }).catch(() => { discard = true; });
    client.removeListener('error', logCheckedOutClientError);
    client.release(discard);
  }
}

// In-flight dedup for ensureSchema(). At boot, two independent fire-and-forget
// callers can race: the Creative Director recovery scan (which lazily selects
// the PG backend and calls ensureSchema) and the boot DB gate. Running the
// idempotent DDL list concurrently can intermittently error or deadlock on
// Postgres system catalogs (concurrent CREATE TABLE/INDEX IF NOT EXISTS contend
// on pg_type / pg_class). Sharing one in-flight promise serializes them; it's
// retained as successful readiness after it settles so sequential store warms
// do not repeat the full DDL block.
//
// That dedup only covers callers IN THIS PROCESS. There is one Postgres per
// install shared by every process that opens it — the server, `portos-cos`,
// and every CoS agent worktree — so a restart during an update routinely
// overlaps an outgoing server (still finishing its shutdown) with an
// incoming one, both calling ensureSchema() at once. Each `DROP TRIGGER IF
// EXISTS` / `CREATE TRIGGER` pair (server/scripts/init-db.sql) is idempotent
// WITHIN one session but not atomic ACROSS sessions: A drops, B's drop is a
// no-op, A creates, B's create then throws "already exists" (#5977). A
// session-level Postgres advisory lock serializes the whole DDL block
// cluster-wide — a dropped connection releases it automatically, so a hard
// kill mid-boot can never strand a later boot waiting forever.
export const SCHEMA_DDL_ADVISORY_LOCK_KEY = 5977001;
let ensureSchemaInFlight = null;
let schemaEnsured = false;
// Every DB-backed store self-runs ensureSchema() when it warms its backend at
// boot (memory, creative-director, media index, catalog, universe/story/writers
// stores, pipeline series/issues, plus the boot DB gate). Those warm
// sequentially, so in-flight dedup alone cannot collapse them. Successful
// readiness lasts for this process; a restart still applies that version's
// complete upgrade list. Failed attempts remain retryable.
let schemaUpgradeLogged = false;

/**
 * Apply idempotent schema upgrades to an existing database.
 * Each statement uses IF NOT EXISTS so it's safe to run on every startup.
 * Add new ALTER TABLE statements here when the schema evolves.
 *
 * Concurrent calls share an execution; later calls reuse successful readiness.
 * `force` explicitly reapplies the current process's DDL for repair tooling.
 */
export async function ensureSchema(options = {}) {
  return databaseOperation(() => ensureSchemaReady(options));
}

/**
 * Owned function signatures declared by the schema DDL: name -> argument type
 * lists. Argument names, modes and defaults are stripped so each list can be
 * resolved through `to_regprocedure`.
 */
function ownedFunctionSignatures(statements) {
  const owned = new Map();
  const pattern = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(([^)]*)\)/gi;
  for (const sql of statements) {
    for (const [, name, rawArgs] of sql.matchAll(pattern)) {
      const types = rawArgs.split(',').map((arg) => arg.trim()).filter(Boolean).map((arg) => {
        const words = arg.replace(/\s+(?:DEFAULT|=)\s.*$/i, '').replace(/^(?:IN|INOUT|VARIADIC)\s+/i, '').split(/\s+/);
        return words.length > 1 ? words.slice(1).join(' ') : words[0];
      });
      if (!owned.has(name)) owned.set(name, []);
      owned.get(name).push(types);
    }
  }
  return owned;
}

// `CREATE OR REPLACE FUNCTION` only replaces the same argument list, so an
// overload another branch left behind survives a forced reset and can later
// collide with a restore. Drops public overloads of schema-owned names that no
// owned definition declares. Test database only: on a real install an unknown
// overload may belong to the operator.
async function dropStrayOwnedFunctionOverloads(client, statements) {
  for (const [name, signatures] of ownedFunctionSignatures(statements)) {
    const ownedOids = [];
    for (const types of signatures) {
      const { rows: [row] } = await client.query('SELECT to_regprocedure($1)::oid AS oid', [`public.${name}(${types.join(',')})`]);
      if (!row?.oid) { ownedOids.length = 0; break; }
      ownedOids.push(row.oid);
    }
    if (!ownedOids.length) continue;
    const { rows } = await client.query(
      `SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = $1 AND p.prokind = 'f' AND NOT (p.oid = ANY($2::oid[]))`,
      [name, ownedOids],
    );
    for (const { signature } of rows) {
      await client.query(`DROP FUNCTION ${signature}`);
      console.warn(`🧹 Dropped stray test-database function overload ${signature}`);
    }
  }
}

async function ensureSchemaReady({ force = false } = {}) {
  if (ensureSchemaInFlight) return ensureSchemaInFlight;
  if (schemaEnsured && !force) return;
  schemaEnsured = false;
  ensureSchemaInFlight = ensureSchemaImpl({ force }).then(() => { schemaEnsured = true; })
    .finally(() => { ensureSchemaInFlight = null; });
  return ensureSchemaInFlight;
}

async function ensureSchemaImpl({ force = false } = {}) {
  // The DDL composer is imported lazily, not at module load. `db.js` is reached
  // by ~400 server test files through pgFileFacade.js, and eagerly importing
  // ./db/schema/index.js pulled its 17 per-domain DDL modules into every one of
  // those import graphs — ~7k module instantiations per suite run, for
  // statement arrays only this function ever reads (#6009). Resolved BEFORE the
  // advisory lock below, so no other booting process waits on a module load,
  // and once per boot inside a path already awaiting Postgres, so it costs
  // nothing at runtime. vi.mock('./db/schema/index.js') still intercepts it —
  // the mock registry covers dynamic imports too, which is what
  // lib/db.test.js's bad-DDL injection relies on.
  const { buildUpgradeDdl, buildCatalogDdl } = await import('./db/schema/index.js');

  // ⚠️ Boot CREATE INDEX lock window. Every `CREATE INDEX IF NOT EXISTS` below
  // (and in the catalogDDL block, incl. the HNSW vector index on catalog_scraps)
  // runs as a plain, non-CONCURRENT build. The FIRST time an index materializes
  // on a table that ALREADY holds many rows, Postgres takes a SHARE lock that
  // blocks writes (INSERT/UPDATE/DELETE) to that table until the build finishes —
  // so an existing install upgrading into a new index sees a one-time write stall
  // at boot proportional to that table's row count (HNSW builds are the slowest).
  //   Why this is left as-is rather than switched to CONCURRENTLY:
  //   - Fresh installs (the common case) build every index on an EMPTY table, so
  //     the lock is effectively instant — there is nothing to block.
  //   - CREATE INDEX CONCURRENTLY cannot run inside a transaction block, needs its
  //     own retry/cleanup path (a failed CONCURRENT build leaves an INVALID index
  //     that must be dropped by hand), and roughly doubles build time — fragile to
  //     run unattended on every boot for a stall that only bites large-table upgrades.
  //   If a future index must land on a table known to already carry a large row
  //   count on existing installs, note that the standard db-migration runner
  //   (server/scripts/run-db-migrations.js) wraps every migration in a
  //   withTransaction() block, so CREATE INDEX CONCURRENTLY CANNOT run there
  //   either — it must be issued from a dedicated non-transactional path (a
  //   standalone maintenance script / manual step run outside any transaction).
  //   See docs/STORAGE.md ("Boot schema upgrades & lock windows").
  // Serialize the whole DDL block cluster-wide with a session-level advisory
  // lock — see SCHEMA_DDL_ADVISORY_LOCK_KEY above. Held on a single dedicated
  // client (NOT the pool) for the entire block, released in `finally` on both
  // the success and throw path. Session-level, not transaction-scoped: none of
  // this runs inside a transaction (the non-CONCURRENT index builds above are
  // deliberately not wrapped in one either — see the comment block above), so
  // nothing here may be wrapped in withTransaction()/BEGIN.
  const client = await pool.connect();
  client.on('error', logCheckedOutClientError);
  try {
    const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SCHEMA_DDL_ADVISORY_LOCK_KEY]);
    if (!locked) {
      // Another process is already running this block — normal during a boot
      // overlap, but pg_advisory_lock's blocking wait is otherwise silent (no
      // lock_timeout applies to advisory locks), so a peer stalled mid-DDL
      // (e.g. the large-table index build documented above) would look like a
      // hung boot with zero log output.
      console.log('🗄️ Database schema DDL lock held by another process — waiting…');
      await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_DDL_ADVISORY_LOCK_KEY]);
    }

    const upgrades = buildUpgradeDdl();
    for (const sql of upgrades) {
      await client.query(sql);
    }

    // Catalog block: every statement below is idempotent (CREATE IF NOT EXISTS
    // / CREATE OR REPLACE FUNCTION / DROP TRIGGER IF EXISTS + CREATE TRIGGER),
    // so we run the whole list once per process rather than gating on table
    // presence. A previous probe that early-returned on "all four tables exist"
    // would skip the indexes / functions / triggers if the prior boot crashed
    // between the table CREATEs and the artifact CREATEs — leaving the schema
    // marked ready while update triggers and HNSW indexes were never installed.
    // Cost on a fully-applied install is ~30 Postgres no-op parses (<10ms).

    const catalogDDL = buildCatalogDdl();

    for (const sql of catalogDDL) {
      await client.query(sql);
    }
    if (force && isTestDatabase()) await dropStrayOwnedFunctionOverloads(client, [...upgrades, ...catalogDDL]);
    if (!schemaUpgradeLogged) {
      console.log('🗄️ Database schema upgrades applied');
      schemaUpgradeLogged = true;
    }
  } finally {
    // A session-level advisory lock is tied to the CONNECTION, not the
    // checkout — release(false) alone would return a still-locked connection
    // to the pool, and every later ensureSchema() call (in this process AND
    // every other process, since the lock is cluster-wide) would then block
    // forever waiting on a lock nobody will ever release. If the unlock
    // itself fails, destroy the connection instead: closing it releases the
    // lock automatically, same as a hard kill mid-boot.
    const unlocked = await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_DDL_ADVISORY_LOCK_KEY]).then(() => true, () => false);
    client.removeListener('error', logCheckedOutClientError);
    client.release(!unlocked);
  }
}

/**
 * Gracefully shut down the pool.
 */
export async function close() {
  await pool.end();
}

/**
 * Convert pgvector string representation to float array.
 * pgvector returns vectors as '[0.1,0.2,...]' strings.
 */
export function pgvectorToArray(vec) {
  if (Array.isArray(vec)) return vec;
  if (typeof vec === 'string') {
    return vec.replace(/^\[|\]$/g, '').split(',').map(Number);
  }
  return null;
}

/**
 * Format a float array (or pgvector string) as pgvector literal '[0.1,0.2,...]'
 */
export function arrayToPgvector(arr) {
  if (!arr) return null;
  if (typeof arr === 'string') return arr;
  return `[${arr.join(',')}]`;
}

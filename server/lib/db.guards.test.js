/**
 * Test-runner safety guards in db.js (incident #1248-follow-up).
 *
 * On 2026-06-13 a CoS agent ran the server test suite in its worktree; the
 * DB-backed `*.db.test.js` suites — which connect to the single real `portos`
 * Postgres and run `DELETE FROM universes` — wiped every universe/series when the
 * agent's process was torn down before their snapshot-restore could finish.
 *
 * These guards make the test runner refuse to touch a NON-test database:
 *   - isTestDatabase()  — names a DB safe for destructive tests.
 *   - isTestRunner()    — detects the runner via NODE_ENV=test OR the VITEST env
 *                         var (set in every vitest worker), so a worktree run
 *                         that left NODE_ENV unset is still gated. Now declared in
 *                         lib/runtimeEnv.js (the file guards need it too, and must
 *                         not import `pg`), still covered here because these DB
 *                         guards are what it was introduced for.
 *   - checkHealth()     — reports "disconnected" under the test runner on a real
 *                         DB so every db-backed suite skips via its existing branch.
 *   - query(), withTransaction(), ensureSchema() — hard backstop: refuse at pool
 *                         admission, so no read, row write or schema statement
 *                         reaches a non-test DB even if a suite never gates on
 *                         checkHealth.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { isTestDatabase, checkHealth, getServerMajorVersion, query, withTransaction, ensureSchema, translateExtensionLibraryError } from './db.js';
import { isTestRunner } from './runtimeEnv.js';

const poolQuery = vi.hoisted(() => vi.fn(async () => ({ rows: [] })));
vi.mock('pg', async (importOriginal) => ({
  default: {
    ...(await importOriginal()).default,
    Pool: function Pool() { return { query: poolQuery, on: vi.fn() }; },
  },
}));

// NODE_ENV is 'test' throughout (vitest default); we vary PGDATABASE / TEST_DB_OK.
const saved = {};
function setEnv(key, value) {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(saved)) delete saved[k];
});

describe('isTestDatabase', () => {
  it('treats the production default name as NOT a test DB', () => {
    setEnv('PGDATABASE', undefined); // → defaults to 'portos'
    setEnv('TEST_DB_OK', undefined);
    expect(isTestDatabase()).toBe(false);
  });

  it('treats an explicit production name as NOT a test DB', () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', undefined);
    expect(isTestDatabase()).toBe(false);
  });

  it('accepts the canonical portos_test name', () => {
    setEnv('PGDATABASE', 'portos_test');
    setEnv('TEST_DB_OK', undefined);
    expect(isTestDatabase()).toBe(true);
  });

  it('accepts any *_test database name', () => {
    setEnv('PGDATABASE', 'myfork_test');
    setEnv('TEST_DB_OK', undefined);
    expect(isTestDatabase()).toBe(true);
  });

  it('honors the TEST_DB_OK=1 override even on a non-test name', () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', '1');
    expect(isTestDatabase()).toBe(true);
  });

  it('ignores TEST_DB_OK values other than "1"', () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', 'true');
    expect(isTestDatabase()).toBe(false);
  });
});

describe('isTestRunner', () => {
  it('is true under NODE_ENV=test', () => {
    setEnv('NODE_ENV', 'test');
    setEnv('VITEST', undefined);
    expect(isTestRunner()).toBe(true);
  });

  it('is true via VITEST even when NODE_ENV is not "test"', () => {
    // The leak path: a worktree wrapper sets NODE_ENV=development, so backend
    // selectors keyed on bare NODE_ENV quietly choose Postgres. VITEST is still
    // set, so the runner is still detected and the guard stays armed.
    setEnv('NODE_ENV', 'development');
    setEnv('VITEST', 'true');
    expect(isTestRunner()).toBe(true);
  });

  it('is false outside the runner (no NODE_ENV=test, no VITEST)', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('VITEST', undefined);
    expect(isTestRunner()).toBe(false);
  });
});

describe('checkHealth test-runner gate', () => {
  it('reports disconnected on a non-test DB under the test runner', async () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', undefined);
    const health = await checkHealth();
    expect(health.connected).toBe(false);
    expect(health.hasSchema).toBe(false);
    expect(health.error).toMatch(/test runner blocked/i);
  });

  it('reports disconnected via VITEST even when NODE_ENV is not "test"', async () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', undefined);
    setEnv('NODE_ENV', 'development');
    setEnv('VITEST', 'true');
    const health = await checkHealth();
    expect(health.connected).toBe(false);
  });
});

describe('bounded database probes', () => {
  it('passes a per-query deadline to PostgreSQL and reports a timed-out health probe as disconnected', async () => {
    setEnv('PGDATABASE', 'portos_test');
    poolQuery.mockRejectedValueOnce(new Error('Query read timeout'));
    await expect(checkHealth()).resolves.toEqual({
      connected: false, hasSchema: false, hasCatalogSchema: false, error: 'Query read timeout',
    });
    expect(poolQuery).toHaveBeenLastCalledWith({
      text: expect.stringContaining('information_schema.tables'), query_timeout: 10_000,
    });
  });

  it('passes a per-query deadline to PostgreSQL and leaves the version unknown on timeout', async () => {
    setEnv('PGDATABASE', 'portos_test');
    poolQuery.mockRejectedValueOnce(new Error('Query read timeout'));
    await expect(getServerMajorVersion()).resolves.toBeNull();
    expect(poolQuery).toHaveBeenLastCalledWith({ text: 'SHOW server_version_num', query_timeout: 10_000 });
  });
});

describe('pool admission on a non-test database (#25283)', () => {
  const REFUSED = /Refusing to access non-test database 'portos'/;
  const armProd = () => {
    setEnv('PGDATABASE', 'portos');
    setEnv('TEST_DB_OK', undefined);
    poolQuery.mockClear();
  };

  it.each([
    ['a read', 'SELECT 1'],
    ['schema DDL', 'CREATE TABLE IF NOT EXISTS example (id text)'],
    ['a row write', 'DELETE FROM universes'],
    ['a QueryConfig', { text: 'SELECT data FROM universes', values: [] }],
  ])('refuses %s before it reaches the pool', async (_label, statement) => {
    armProd();
    await expect(query(statement)).rejects.toThrow(REFUSED);
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it('refuses withTransaction and ensureSchema before any checkout', async () => {
    armProd();
    const work = vi.fn();
    await expect(withTransaction(work)).rejects.toThrow(REFUSED);
    await expect(ensureSchema()).rejects.toThrow(REFUSED);
    expect(work).not.toHaveBeenCalled();
  });

  it('refuses via VITEST even when NODE_ENV is not "test"', async () => {
    armProd();
    setEnv('NODE_ENV', 'development');
    setEnv('VITEST', 'true');
    await expect(query('SELECT 1')).rejects.toThrow(REFUSED);
  });

  it('admits a non-test name under TEST_DB_OK=1', async () => {
    armProd();
    setEnv('TEST_DB_OK', '1');
    await query('SELECT 1');
    expect(poolQuery).toHaveBeenCalledOnce();
  });

  it('normalizes QueryConfig values before passing them to node-postgres', async () => {
    setEnv('PGDATABASE', 'portos_test');
    setEnv('TEST_DB_OK', undefined);
    poolQuery.mockClear();
    await query({ text: 'SELECT $1', values: ['bad\ud800\0value'] });
    expect(poolQuery).toHaveBeenCalledWith({ text: 'SELECT $1', values: ['bad��value'] });
  });
});

const pgError = (code, message) => Object.assign(new Error(message), { code });

describe('translateExtensionLibraryError', () => {
  it('turns a missing extension library into a coded 503 naming the fix', () => {
    const original = pgError('58P01', 'could not access file "$libdir/vector": No such file or directory');
    const err = translateExtensionLibraryError(original);
    expect(err).not.toBe(original);
    expect(err).toMatchObject({ status: 503, code: 'DB_EXTENSION_UNAVAILABLE', library: 'vector', cause: original });
    expect(err.message).toContain('"vector"');
    expect(err.message).toContain('Check & repair under Homebrew in Settings → Software');
    expect(err.message).toContain('npm run setup:db');
  });

  it('leaves other undefined-file errors and other SQLSTATEs alone', () => {
    const otherFile = pgError('58P01', 'could not open file "base/16384/1234": No such file or directory');
    const unique = pgError('23505', 'duplicate key value violates unique constraint');
    expect(translateExtensionLibraryError(otherFile)).toBe(otherFile);
    expect(translateExtensionLibraryError(unique)).toBe(unique);
    expect(translateExtensionLibraryError(undefined)).toBeUndefined();
  });
});

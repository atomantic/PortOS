import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({
  dataRoot: null,
  lstatGate: null,
  fsErrorForPath: null,
  syncCalls: [],
  asyncCalls: [],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  const track = (name, fn) => (...args) => {
    fixture.syncCalls.push({ name, path: String(args[0]) });
    return fn(...args);
  };
  return {
    ...actual,
    lstatSync: track('lstatSync', actual.lstatSync),
    statSync: track('statSync', actual.statSync),
    readFileSync: track('readFileSync', actual.readFileSync),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    lstat: vi.fn(async (path, ...rest) => {
      const target = String(path);
      fixture.asyncCalls.push({ name: 'lstat', path: target });
      if (fixture.lstatGate && target === join(fixture.dataRoot, 'database-maintenance')) {
        await fixture.lstatGate.promise;
      }
      if (fixture.fsErrorForPath?.path === target) throw fixture.fsErrorForPath.error;
      return actual.lstat(path, ...rest);
    }),
    stat: vi.fn(async (path, ...rest) => {
      const target = String(path);
      fixture.asyncCalls.push({ name: 'stat', path: target });
      if (fixture.fsErrorForPath?.path === target) throw fixture.fsErrorForPath.error;
      return actual.stat(path, ...rest);
    }),
    readFile: vi.fn(async (path, ...rest) => {
      const target = String(path);
      fixture.asyncCalls.push({ name: 'readFile', path: target });
      return actual.readFile(path, ...rest);
    }),
  };
});

vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  fixture.dataRoot = mkdtempSync(joinPath(tmpdir(), 'portos-async-admission-'));
  return { ...actual, PATHS: { ...actual.PATHS, data: fixture.dataRoot } };
});

const pool = vi.hoisted(() => ({
  query: vi.fn(async () => ({ rows: [{ ok: 1 }] })),
  connect: vi.fn(async () => ({
    query: vi.fn(async () => ({ rows: [] })),
    on: vi.fn(),
    removeListener: vi.fn(),
    release: vi.fn(),
  })),
  on: vi.fn(),
}));

vi.mock('pg', async (importOriginal) => ({
  default: {
    Client: (await importOriginal()).default.Client,
    Pool: vi.fn(function Pool() { return pool; }),
    types: { setTypeParser: vi.fn() },
  },
}));

const { POOL_CONFIG, query, withTransaction, withDatabaseMaintenance } = await import('./db.js');
const { createDatabaseAuthority } = await import('./databaseAuthority.js');

const maintenanceDir = join(fixture.dataRoot, 'database-maintenance');
const authorityFile = join(fixture.dataRoot, 'database-authority.json');
const restoreRecoveryFile = join(fixture.dataRoot, 'database-restore-recovery.json');

beforeEach(() => {
  vi.stubEnv('PGDATABASE', 'portos_test');
  rmSync(maintenanceDir, { recursive: true, force: true });
  rmSync(authorityFile, { force: true });
  rmSync(restoreRecoveryFile, { force: true });
  fixture.lstatGate = null;
  fixture.fsErrorForPath = null;
  fixture.syncCalls.length = 0;
  fixture.asyncCalls.length = 0;
  vi.clearAllMocks();
});

afterAll(() => {
  rmSync(fixture.dataRoot, { recursive: true, force: true });
});

describe('coalesced async database admission', () => {
  it('invokes zero synchronous stat/lstat/readFile calls on query() and withTransaction()', async () => {
    await expect(query('SELECT 1')).resolves.toEqual({ rows: [{ ok: 1 }] });
    await expect(withTransaction(client => client.query('SELECT 2'))).resolves.toEqual({ rows: [] });
    expect(fixture.syncCalls).toEqual([]);
    expect(pool.query).toHaveBeenCalledOnce();
    expect(pool.connect).toHaveBeenCalledOnce();
  });

  it('coalesces a 2,000-query concurrent burst into a single async admission wave', async () => {
    const results = await Promise.all(Array.from({ length: 2000 }, () => query('SELECT 1')));
    expect(results).toHaveLength(2000);
    expect(fixture.syncCalls).toEqual([]);
    expect(fixture.asyncCalls.filter(c => c.path === maintenanceDir && c.name === 'lstat')).toHaveLength(1);
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'stat')).toHaveLength(1);
    expect(fixture.asyncCalls.filter(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toHaveLength(1);
    expect(pool.query).toHaveBeenCalledTimes(2000);
  });

  it('rejects subsequent query() and withTransaction() with exact 503 codes when fences appear', async () => {
    // 1. Maintenance directory fence
    mkdirSync(maintenanceDir, { recursive: true });
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });
    await expect(withTransaction(() => {})).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });
    rmSync(maintenanceDir, { recursive: true, force: true });

    // 2. Retired authority record
    const retiredSource = {
      mode: 'native',
      host: POOL_CONFIG.host,
      port: POOL_CONFIG.port,
      database: POOL_CONFIG.database,
      user: POOL_CONFIG.user,
    };
    const activeTarget = { ...retiredSource, mode: 'docker', port: POOL_CONFIG.port + 100 };
    writeFileSync(authorityFile, JSON.stringify({
      version: 1,
      operationId: '11111111-1111-4111-8111-111111111111',
      releasedAt: new Date().toISOString(),
      source: retiredSource,
      target: activeTarget,
    }));
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_RETIRED_BACKEND' });
    await expect(withTransaction(() => {})).rejects.toMatchObject({ status: 503, code: 'DATABASE_RETIRED_BACKEND' });
    rmSync(authorityFile, { force: true });

    // 3. Restore recovery fence
    writeFileSync(restoreRecoveryFile, '{}');
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    await expect(withTransaction(() => {})).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('fails closed on non-ENOENT filesystem errors with matching coded 503 errors', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    fixture.fsErrorForPath = { path: maintenanceDir, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });

    fixture.fsErrorForPath = { path: authorityFile, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });

    fixture.fsErrorForPath = { path: restoreRecoveryFile, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('caches databaseAuthority metadata by ino:size:mtimeMs and only re-reads when the file changes', async () => {
    const authority = createDatabaseAuthority(fixture.dataRoot);
    const otherSource = { mode: 'native', host: 'localhost', port: 5439, database: 'other_db', user: 'portos' };
    const target = { mode: 'docker', host: 'localhost', port: 5561, database: 'portos_test', user: 'portos' };
    const writeRecord = (operationId) => writeFileSync(authorityFile, JSON.stringify({
      version: 1,
      operationId,
      releasedAt: new Date().toISOString(),
      source: otherSource,
      target,
    }));

    writeRecord('22222222-2222-4222-8222-222222222222');
    fixture.asyncCalls.length = 0;

    await authority.assertPoolAsync(target);
    await authority.assertPoolAsync(target);
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'stat')).toHaveLength(2);
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'readFile')).toHaveLength(1);

    // Bump mtime and write a new operationId -> triggers a single async re-read
    writeRecord('33333333-3333-4333-8333-333333333333');
    const future = new Date(Date.now() + 5000);
    utimesSync(authorityFile, future, future);

    const updated = await authority.assertPoolAsync(target);
    expect(updated.operationId).toBe('33333333-3333-4333-8333-333333333333');
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'readFile')).toHaveLength(2);
  });

  it('rejects ordinary queries if withDatabaseMaintenance begins while an async admission probe is awaiting', async () => {
    fixture.lstatGate = Promise.withResolvers();
    const pendingQuery = query('SELECT racing');

    // Allow the query to enter probeDatabaseAdmission() and pause on lstat
    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
    });

    const maintenanceEntered = Promise.withResolvers();
    const releaseMaintenance = Promise.withResolvers();
    const maintenance = withDatabaseMaintenance(async () => {
      maintenanceEntered.resolve();
      await releaseMaintenance.promise;
    });

    // Maintenance starts immediately because the probing query has not incremented activeOperations
    await maintenanceEntered.promise;

    // Now unblock the async admission probe while maintenanceActive is true
    fixture.lstatGate.resolve();

    await expect(pendingQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });
    expect(pool.query).not.toHaveBeenCalled();

    releaseMaintenance.resolve();
    await maintenance;

    // Subsequent queries succeed once maintenance finishes
    await expect(query('SELECT after')).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(pool.query).toHaveBeenCalledOnce();
  });
});

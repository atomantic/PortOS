import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({
  dataRoot: null,
  lstatGate: null,
  lstatGatePath: null,
  fsErrorForPath: null,
  syncErrorForPath: null,
  syncCalls: [],
  asyncCalls: [],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  const track = (name, fn) => (...args) => {
    const target = String(args[0]);
    fixture.syncCalls.push({ name, path: target, options: args[1] });
    if (fixture.syncErrorForPath?.path === target) throw fixture.syncErrorForPath.error;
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
      if (fixture.lstatGate && target === (fixture.lstatGatePath ?? join(fixture.dataRoot, 'database-maintenance'))) {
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

const { POOL_CONFIG, query, withTransaction, withDatabaseMaintenance, databaseRestoreRecovery } = await import('./db.js');
const { createDatabaseAuthority } = await import('./databaseAuthority.js');
const { createDatabaseRestoreRecovery } = await import('./databaseRestoreRecovery.js');

const maintenanceDir = join(fixture.dataRoot, 'database-maintenance');
const authorityFile = join(fixture.dataRoot, 'database-authority.json');
const restoreRecoveryFile = join(fixture.dataRoot, 'database-restore-recovery.json');

beforeEach(() => {
  vi.stubEnv('PGDATABASE', 'portos_test');
  rmSync(maintenanceDir, { recursive: true, force: true });
  rmSync(authorityFile, { force: true });
  rmSync(restoreRecoveryFile, { force: true });
  fixture.lstatGate = null;
  fixture.lstatGatePath = null;
  fixture.fsErrorForPath = null;
  fixture.syncErrorForPath = null;
  fixture.syncCalls.length = 0;
  fixture.asyncCalls.length = 0;
  vi.clearAllMocks();
});

afterAll(() => {
  rmSync(fixture.dataRoot, { recursive: true, force: true });
});

describe('coalesced async database admission', () => {
  it('avoids readFileSync on query() and withTransaction() by warming authority cache asynchronously', async () => {
    const otherSource = { mode: 'native', host: 'localhost', port: 5439, database: 'other_db', user: 'portos' };
    const target = {
      mode: 'docker',
      host: POOL_CONFIG.host,
      port: POOL_CONFIG.port,
      database: POOL_CONFIG.database,
      user: POOL_CONFIG.user,
    };
    writeFileSync(authorityFile, JSON.stringify({
      version: 1,
      operationId: '00000000-0000-4000-8000-000000000001',
      releasedAt: new Date().toISOString(),
      source: otherSource,
      target,
    }));
    fixture.syncCalls.length = 0;
    fixture.asyncCalls.length = 0;

    await expect(query('SELECT 1')).resolves.toEqual({ rows: [{ ok: 1 }] });
    await expect(withTransaction(client => client.query('SELECT 2'))).resolves.toEqual({ rows: [] });
    expect(fixture.syncCalls.filter(c => c.name === 'readFileSync')).toEqual([]);
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'readFile')).toHaveLength(1);
    expect(pool.query).toHaveBeenCalledOnce();
    expect(pool.connect).toHaveBeenCalledOnce();
  });

  it('coalesces a 2,000-query concurrent burst into a single async admission wave while preserving per-operation final checks and zero readFileSync', async () => {
    const results = await Promise.all(Array.from({ length: 2000 }, () => query('SELECT 1')));
    expect(results).toHaveLength(2000);
    expect(fixture.asyncCalls.filter(c => c.path === maintenanceDir && c.name === 'lstat')).toHaveLength(1);
    expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'stat')).toHaveLength(1);
    expect(fixture.asyncCalls.filter(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toHaveLength(1);
    expect(fixture.syncCalls.filter(c => c.path === maintenanceDir && c.name === 'lstatSync')).toHaveLength(2000);
    expect(fixture.syncCalls.filter(c => c.path === authorityFile && c.name === 'statSync')).toHaveLength(2000);
    expect(fixture.syncCalls.filter(c => c.path === restoreRecoveryFile && c.name === 'lstatSync')).toHaveLength(2000);
    expect(fixture.syncCalls.filter(c => c.name === 'readFileSync')).toEqual([]);
    expect(pool.query).toHaveBeenCalledTimes(2000);
  });

  it('uses { throwIfNoEntry: false } on hot-path sync fence checks and still fails closed on non-ENOENT sync errors', async () => {
    await expect(query('SELECT 1')).resolves.toEqual({ rows: [{ ok: 1 }] });
    const maintSync = fixture.syncCalls.filter(c => c.path === maintenanceDir && c.name === 'lstatSync');
    const authSync = fixture.syncCalls.filter(c => c.path === authorityFile && c.name === 'statSync');
    const restoreSync = fixture.syncCalls.filter(c => c.path === restoreRecoveryFile && c.name === 'lstatSync');
    expect(maintSync).toHaveLength(1);
    expect(authSync).toHaveLength(1);
    expect(restoreSync).toHaveLength(1);
    expect(maintSync[0].options).toEqual({ throwIfNoEntry: false });
    expect(authSync[0].options).toEqual({ throwIfNoEntry: false });
    expect(restoreSync[0].options).toEqual({ throwIfNoEntry: false });

    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    fixture.syncErrorForPath = { path: maintenanceDir, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });

    fixture.syncErrorForPath = { path: authorityFile, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });

    fixture.syncErrorForPath = { path: restoreRecoveryFile, error: eacces };
    await expect(query('SELECT 1')).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    expect(pool.query).toHaveBeenCalledOnce();
  });

  it('fails closed on real ENOTDIR authority paths (symlink through regular file and non-directory parent)', async () => {
    const regularFile = join(fixture.dataRoot, 'regular-file');
    writeFileSync(regularFile, 'not-a-directory');
    try {
      // 1. Parent path component is a regular file -> real ENOTDIR on authority read()
      const parentNotDirAuthority = createDatabaseAuthority(regularFile);
      expect(() => parentNotDirAuthority.read()).toThrow(expect.objectContaining({
        status: 503,
        code: 'DATABASE_MAINTENANCE',
      }));

      // 2. database-authority.json symlinked through a regular file -> real ENOTDIR
      //    while both other fence files are absent.
      symlinkSync(join(regularFile, 'child'), authorityFile);
      const authority = createDatabaseAuthority(fixture.dataRoot);
      expect(() => authority.read()).toThrow(expect.objectContaining({
        status: 503,
        code: 'DATABASE_MAINTENANCE',
      }));
      await expect(query('SELECT direct_enotdir')).rejects.toMatchObject({
        status: 503,
        code: 'DATABASE_MAINTENANCE',
      });
      rmSync(authorityFile, { force: true });

      // 3. Same ENOTDIR symlink appearing between the async probe and final sync check
      //    must still fail closed before fn() runs.
      fixture.lstatGate = Promise.withResolvers();
      const midProbeQuery = query('SELECT mid_probe_enotdir');
      await vi.waitFor(() => {
        expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
        expect(fixture.asyncCalls.some(c => c.path === authorityFile && c.name === 'stat')).toBe(true);
      });
      await new Promise(resolve => setImmediate(resolve));

      symlinkSync(join(regularFile, 'child'), authorityFile);
      fixture.lstatGate.resolve();

      await expect(midProbeQuery).rejects.toMatchObject({
        status: 503,
        code: 'DATABASE_MAINTENANCE',
      });
      expect(pool.query).not.toHaveBeenCalled();
      rmSync(authorityFile, { force: true });

      // 4. Dangling symlink (ENOENT target) still behaves identically to plain statSync -> null.
      symlinkSync(join(fixture.dataRoot, 'missing-target'), authorityFile);
      expect(authority.read()).toBeNull();
    } finally {
      rmSync(authorityFile, { force: true });
      rmSync(regularFile, { force: true });
    }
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

  it('rejects early and late queries when maintenance publishes a durable restore journal and fails repair while lstat is held', async () => {
    fixture.lstatGate = Promise.withResolvers();
    const earlyQuery = query('SELECT early');

    // Wait for the early wave to enter maintenance-marker lstat and for its
    // async restore-recovery probe to observe ENOENT before the journal exists.
    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
      expect(fixture.asyncCalls.some(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toBe(true);
    });
    // Flush one turn so the restore-recovery ENOENT promise settles while lstatGate stays held.
    await new Promise(resolve => setImmediate(resolve));

    let record;
    await expect(withDatabaseMaintenance(async ({ adoptRestoreRecovery }) => {
      record = databaseRestoreRecovery.begin({
        snapshotId: 'snap-race-1',
        dumpSha256: 'a'.repeat(64),
        feedPositions: [{ sequencename: 'memories_sync_feed_seq', last_value: '100' }],
      });
      adoptRestoreRecovery(record.id);
      throw new Error('synthetic repair failure');
    })).rejects.toThrow('synthetic repair failure');

    // maintenanceActive is now false again, while the real durable restore journal remains on disk.
    expect(databaseRestoreRecovery.read()?.id).toBe(record.id);

    // Start a late query AFTER the fence is published and maintenance has returned.
    const lateQuery = query('SELECT late');
    await vi.waitFor(() => {
      expect(fixture.asyncCalls.filter(c => c.path === maintenanceDir && c.name === 'lstat')).toHaveLength(2);
    });

    // Register both rejection expectations before releasing the held lstat so neither
    // promise rejects without an attached handler on the same turn.
    const earlyRejection = expect(earlyQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });
    const lateRejection = expect(lateQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });

    // Unblock the held maintenance-marker lstat for both waves.
    fixture.lstatGate.resolve();

    // Early query spanned an entire maintenance generation -> fails closed.
    // Late query must NOT join the stale wave -> observes the durable restore journal.
    await Promise.all([earlyRejection, lateRejection]);
    expect(pool.query).not.toHaveBeenCalled();

    // Clean up durable restore journal via the matching recovery operation.
    databaseRestoreRecovery.release(record.id);
    await expect(query('SELECT recovered')).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(pool.query).toHaveBeenCalledOnce();
  });

  it('rejects both early and late callers on stale durable authority results across cross-process cutover while lstat is held', async () => {
    fixture.lstatGate = Promise.withResolvers();
    const earlyQuery = query('SELECT before_cutover');

    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
      expect(fixture.asyncCalls.some(c => c.path === authorityFile && c.name === 'stat')).toBe(true);
    });
    await new Promise(resolve => setImmediate(resolve));

    // Simulate a cross-process cutover publishing a retired authority record.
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
      operationId: '44444444-4444-4444-8444-444444444444',
      releasedAt: new Date().toISOString(),
      source: retiredSource,
      target: activeTarget,
    }));

    // Late caller arrives after cutover while earlyQuery's lstat is still held.
    const lateQuery = query('SELECT after_cutover');
    await vi.waitFor(() => {
      expect(fixture.asyncCalls.filter(c => c.path === authorityFile && c.name === 'stat')).toHaveLength(2);
    });

    const earlyRejection = expect(earlyQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_RETIRED_BACKEND' });
    const lateRejection = expect(lateQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_RETIRED_BACKEND' });

    fixture.lstatGate.resolve();

    await Promise.all([earlyRejection, lateRejection]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rejects an early query when an external process publishes a durable restore journal while maintenance lstat is held', async () => {
    const externalRestoreRecovery = createDatabaseRestoreRecovery(fixture.dataRoot);
    fixture.lstatGate = Promise.withResolvers();
    const earlyQuery = query('SELECT early_external_restore');

    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
      expect(fixture.asyncCalls.some(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toBe(true);
    });
    // Allow the early async restore probe to observe ENOENT while maintenance lstat stays held.
    await new Promise(resolve => setImmediate(resolve));

    // Publish a real durable restore journal via an independent handle (no in-process onChange hook).
    const record = externalRestoreRecovery.begin({
      snapshotId: 'snap-external-race',
      dumpSha256: 'c'.repeat(64),
      feedPositions: [{ sequencename: 'memories_sync_feed_seq', last_value: '250' }],
    });

    fixture.lstatGate.resolve();

    await expect(earlyQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    expect(pool.query).not.toHaveBeenCalled();

    externalRestoreRecovery.release(record.id);
    await expect(query('SELECT after_external_release')).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(pool.query).toHaveBeenCalledOnce();
  });

  it('rejects an early query when an external process creates the maintenance fence while restore lstat is held', async () => {
    fixture.lstatGatePath = restoreRecoveryFile;
    fixture.lstatGate = Promise.withResolvers();
    const earlyQuery = query('SELECT early_external_maintenance');

    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
      expect(fixture.asyncCalls.some(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toBe(true);
    });
    await new Promise(resolve => setImmediate(resolve));

    // External process publishes the maintenance directory fence after the early maintenance probe returned ENOENT.
    mkdirSync(maintenanceDir, { recursive: true });

    fixture.lstatGate.resolve();

    await expect(earlyQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_MAINTENANCE' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('re-probes and rejects an in-flight query when databaseRestoreRecovery.begin() publishes a fence mid-probe', async () => {
    fixture.lstatGate = Promise.withResolvers();
    const pendingQuery = query('SELECT during_begin');

    await vi.waitFor(() => {
      expect(fixture.asyncCalls.some(c => c.path === maintenanceDir && c.name === 'lstat')).toBe(true);
      expect(fixture.asyncCalls.some(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toBe(true);
    });
    await new Promise(resolve => setImmediate(resolve));

    const record = databaseRestoreRecovery.begin({
      snapshotId: 'snap-direct-begin',
      dumpSha256: 'b'.repeat(64),
      feedPositions: [],
    });

    fixture.lstatGate.resolve();
    await expect(pendingQuery).rejects.toMatchObject({ status: 503, code: 'DATABASE_RESTORE_RECOVERY' });
    expect(pool.query).not.toHaveBeenCalled();

    databaseRestoreRecovery.release(record.id);
  });

  it('blocks a second same-wave query when the first pool.query publishes an actual durable restore fence via an external handle', async () => {
    const externalRestoreRecovery = createDatabaseRestoreRecovery(fixture.dataRoot);
    let record;
    pool.query.mockImplementationOnce(async () => {
      record = externalRestoreRecovery.begin({
        snapshotId: 'snap-same-wave-fence',
        dumpSha256: 'd'.repeat(64),
        feedPositions: [{ sequencename: 'memories_sync_feed_seq', last_value: '300' }],
      });
      return { rows: [{ ok: 1 }] };
    });

    const firstQuery = query('SELECT first_in_wave');
    const secondQuery = query('SELECT second_in_wave');

    // Attach both settlement handlers before awaiting either promise.
    const firstResult = expect(firstQuery).resolves.toEqual({ rows: [{ ok: 1 }] });
    const secondRejection = expect(secondQuery).rejects.toMatchObject({
      status: 503,
      code: 'DATABASE_RESTORE_RECOVERY',
    });

    await Promise.all([firstResult, secondRejection]);
    expect(fixture.asyncCalls.filter(c => c.path === restoreRecoveryFile && c.name === 'lstat')).toHaveLength(1);
    expect(pool.query).toHaveBeenCalledOnce();

    externalRestoreRecovery.release(record.id);
    await expect(query('SELECT after_release')).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('blocks a second same-wave query when the first pool.query publishes a maintenance fence or retired authority', async () => {
    pool.query.mockImplementationOnce(async () => {
      mkdirSync(maintenanceDir, { recursive: true });
      return { rows: [{ ok: 1 }] };
    });

    const firstMaint = query('SELECT first_before_maint');
    const secondMaint = query('SELECT second_after_maint');
    const firstMaintResult = expect(firstMaint).resolves.toEqual({ rows: [{ ok: 1 }] });
    const secondMaintRejection = expect(secondMaint).rejects.toMatchObject({
      status: 503,
      code: 'DATABASE_MAINTENANCE',
    });
    await Promise.all([firstMaintResult, secondMaintRejection]);
    expect(pool.query).toHaveBeenCalledOnce();
    rmSync(maintenanceDir, { recursive: true, force: true });

    const retiredSource = {
      mode: 'native',
      host: POOL_CONFIG.host,
      port: POOL_CONFIG.port,
      database: POOL_CONFIG.database,
      user: POOL_CONFIG.user,
    };
    const activeTarget = { ...retiredSource, mode: 'docker', port: POOL_CONFIG.port + 100 };
    pool.query.mockImplementationOnce(async () => {
      writeFileSync(authorityFile, JSON.stringify({
        version: 1,
        operationId: '55555555-5555-4555-8555-555555555555',
        releasedAt: new Date().toISOString(),
        source: retiredSource,
        target: activeTarget,
      }));
      return { rows: [{ ok: 1 }] };
    });

    const firstCutover = query('SELECT first_before_cutover');
    const secondCutover = query('SELECT second_after_cutover');
    const firstCutoverResult = expect(firstCutover).resolves.toEqual({ rows: [{ ok: 1 }] });
    const secondCutoverRejection = expect(secondCutover).rejects.toMatchObject({
      status: 503,
      code: 'DATABASE_RETIRED_BACKEND',
    });
    await Promise.all([firstCutoverResult, secondCutoverRejection]);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });
});

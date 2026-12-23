import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMaintenanceJournal, maintenanceError } from './maintenanceJournal.js';

const roots = [];
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'maintenance-journal-async-'));
  roots.push(root);
  return root;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('maintenanceJournal async I/O', () => {
  it('yields the event loop during lock contention while timers and HTTP handlers continue to run', async () => {
    const root = makeRoot();
    const syncCalls = vi.fn(() => { throw new Error('unexpected sync syscall'); });
    const io = { ...fs, fsyncSync: syncCalls, openSync: syncCalls, writeFileSync: syncCalls, readFileSync: syncCalls };
    const journal = createMaintenanceJournal(root, { io, ioPromises: fsPromises, lockRetryAttempts: 100, lockRetryDelayMs: 5 });
    // Initialize directory
    await journal.transactionAsync(() => {});

    // Simulate a competing process (e.g. portos-cos-runner) holding the transaction lock
    mkdirSync(journal.lock, { mode: 0o700 });

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks += 1; }, 5);
    const atomicsWait = vi.spyOn(Atomics, 'wait');

    try {
      const txPromise = journal.transactionAsync(state => {
        state.hold = null;
        return 'committed';
      });

      // While transactionAsync is polling the contended lock, HTTP requests and timers must keep running
      const httpRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(httpRes.status).toBe(200);
      expect(await httpRes.text()).toBe('ok');
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(timerTicks).toBeGreaterThanOrEqual(2);

      // Release the simulated peer lock and confirm transactionAsync commits cleanly
      rmSync(journal.lock, { recursive: true, force: true });
      await expect(txPromise).resolves.toBe('committed');
      expect(atomicsWait).not.toHaveBeenCalled();
      expect(syncCalls).not.toHaveBeenCalled();
    } finally {
      clearInterval(ticker);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('serializes concurrent same-process transactionAsync calls in FIFO order without lock contention', async () => {
    const root = makeRoot();
    let eexistCount = 0;
    const io = {
      ...fs,
      mkdirSync(path, options) {
        try { return fs.mkdirSync(path, options); }
        catch (err) {
          if (err.code === 'EEXIST') eexistCount += 1;
          throw err;
        }
      },
    };
    const journal = createMaintenanceJournal(root, { io, ioPromises: fsPromises, lockRetryAttempts: 5, lockRetryDelayMs: 5 });
    const order = [];
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        journal.transactionAsync(state => {
          order.push(idx);
          return state.revision + 1;
        })
      )
    );
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(results).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(eexistCount).toBe(0);
    expect((await journal.readForStatusAsync()).revision).toBe(10);
  });

  it('caches readForStatusAsync until the journal file changes and preserves error codes', async () => {
    const root = makeRoot();
    let reads = 0;
    const ioPromises = {
      ...fsPromises,
      async readFile(...args) {
        reads += 1;
        return fsPromises.readFile(...args);
      },
    };
    const journal = createMaintenanceJournal(root, { ioPromises });
    await journal.transactionAsync(() => {});
    const before = reads;
    await journal.readForStatusAsync();
    await journal.readForStatusAsync();
    await journal.readForStatusAsync();
    expect(reads - before).toBeLessThanOrEqual(1);

    // Refused MAINTENANCE_HELD does not poison the queue or mark uncertain
    await expect(journal.transactionAsync(() => { throw maintenanceError('MAINTENANCE_HELD'); }))
      .rejects.toMatchObject({ code: 'MAINTENANCE_HELD', status: 503 });
    await expect(journal.transactionAsync(() => { throw maintenanceError('MAINTENANCE_STALE'); }))
      .rejects.toMatchObject({ code: 'MAINTENANCE_STALE', status: 409 });
    expect(journal.isUncertain()).toBe(false);
    await expect(journal.transactionAsync(() => 'ok')).resolves.toBe('ok');
  });

  it('coordinates a same-process sync transaction during an in-flight transactionAsync without deadlocking or losing updates', async () => {
    const root = makeRoot();
    let releaseAsyncWrite;
    const asyncWriteStarted = new Promise(resolve => { releaseAsyncWrite = resolve; });
    let resumeWrite;
    const holdWrite = new Promise(resolve => { resumeWrite = resolve; });
    const ioPromises = {
      ...fsPromises,
      async open(filePath, flags, mode) {
        const handle = await fsPromises.open(filePath, flags, mode);
        if (flags === 'wx') {
          const origWrite = handle.writeFile.bind(handle);
          handle.writeFile = async (...args) => {
            releaseAsyncWrite();
            await holdWrite;
            return origWrite(...args);
          };
        }
        return handle;
      },
    };
    const journal = createMaintenanceJournal(root, { ioPromises, lockRetryAttempts: 5, lockRetryDelayMs: 5 });
    const asyncOpId = '00000000-0000-4000-8000-000000000001';
    const syncOpId = '00000000-0000-4000-8000-000000000002';
    const asyncTx = journal.transactionAsync(state => {
      state.operations.push({ id: asyncOpId, kind: 'settlement', resource: 'async', pid: process.pid, startedAt: new Date().toISOString() });
      return 'async-done';
    });
    await asyncWriteStarted;
    // Invoke sync transaction() while transactionAsync() holds the on-disk lock
    const syncRes = journal.transaction(state => {
      state.operations.push({ id: syncOpId, kind: 'media', resource: 'sync', pid: process.pid, startedAt: new Date().toISOString() });
      return 'sync-done';
    });
    expect(syncRes).toBe('sync-done');
    resumeWrite();
    await expect(asyncTx).resolves.toBe('async-done');
    const finalState = await journal.readForStatusAsync();
    expect(finalState.operations.map(op => op.id)).toEqual([asyncOpId, syncOpId]);
    expect(finalState.revision).toBe(2);
    expect(journal.isUncertain()).toBe(false);
  });

  it('never deadlocks when sync transaction() runs immediately alongside rapid transactionAsync() calls', async () => {
    const root = makeRoot();
    const journal = createMaintenanceJournal(root, { lockRetryAttempts: 10, lockRetryDelayMs: 5 });
    const pending = [];
    for (let i = 0; i < 10; i++) {
      pending.push(journal.transactionAsync(state => {
        state.operations.push({ id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, kind: 'async', resource: `a-${i}`, pid: process.pid, startedAt: new Date().toISOString() });
      }));
      journal.transaction(state => {
        state.operations.push({ id: `00000000-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`, kind: 'sync', resource: `s-${i}`, pid: process.pid, startedAt: new Date().toISOString() });
      });
    }
    await Promise.all(pending);
    const finalState = await journal.readForStatusAsync();
    expect(finalState.operations).toHaveLength(20);
    expect(finalState.revision).toBe(20);
    expect(journal.isUncertain()).toBe(false);
  });

  it('never submits an async rename and preserves acknowledged sync writes on crash/reopen at every async suspension point', async () => {
    const root = makeRoot();
    const makeOp = (suffix, kind) => ({
      id: `00000000-0000-4000-8000-000000000${suffix}`,
      kind,
      resource: `res-${suffix}`,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    const reopenRead = () => createMaintenanceJournal(root).read();

    // Seed an initial state.json so readAsync exercises ioPromises.readFile
    const seed = createMaintenanceJournal(root);
    seed.transaction(state => { state.operations.push(makeOp('001', 'seed')); });

    let pauseRead = false;
    let onReadPaused;
    let releaseRead;
    let pauseWrite = false;
    let onWritePaused;
    let releaseWrite;
    let pauseDirSync = false;
    let onDirSyncPaused;
    let releaseDirSync;

    const asyncRename = vi.fn(() => { throw new Error('unexpected async rename'); });
    const renameHistory = [];
    const io = {
      ...fs,
      renameSync(from, to) {
        const snapshot = JSON.parse(fs.readFileSync(from, 'utf8'));
        renameHistory.push({ revision: snapshot.revision, ids: snapshot.operations.map(op => op.id) });
        return fs.renameSync(from, to);
      },
    };
    const ioPromises = {
      ...fsPromises,
      rename: asyncRename,
      async readFile(...args) {
        if (pauseRead) {
          pauseRead = false;
          onReadPaused();
          await new Promise(resolve => { releaseRead = resolve; });
        }
        return fsPromises.readFile(...args);
      },
      async open(filePath, flags, mode) {
        const handle = await fsPromises.open(filePath, flags, mode);
        if (flags === 'wx' && pauseWrite) {
          pauseWrite = false;
          const origWrite = handle.writeFile.bind(handle);
          handle.writeFile = async (...args) => {
            onWritePaused();
            await new Promise(resolve => { releaseWrite = resolve; });
            return origWrite(...args);
          };
        } else if (flags === 'r' && pauseDirSync) {
          pauseDirSync = false;
          const origSync = handle.sync.bind(handle);
          handle.sync = async (...args) => {
            onDirSyncPaused();
            await new Promise(resolve => { releaseDirSync = resolve; });
            return origSync(...args);
          };
        }
        return handle;
      },
    };
    const journal = createMaintenanceJournal(root, { io, ioPromises, lockRetryAttempts: 5, lockRetryDelayMs: 5 });

    // 1. Interleave during readAsync: sync write is immediately durable on reopen and retained after async commits
    pauseRead = true;
    const readPaused = new Promise(resolve => { onReadPaused = resolve; });
    const tx1 = journal.transactionAsync(state => { state.operations.push(makeOp('101', 'async')); });
    await readPaused;
    journal.transaction(state => { state.operations.push(makeOp('102', 'sync')); });
    expect(reopenRead().operations.map(op => op.id)).toEqual([makeOp('001', 'seed').id, makeOp('102', 'sync').id]);
    releaseRead();
    await tx1;
    expect(reopenRead().operations.map(op => op.id)).toEqual([
      makeOp('001', 'seed').id, makeOp('102', 'sync').id, makeOp('101', 'async').id,
    ]);

    // 2. Two sync writes during publishAsyncState: each is immediately durable on reopen and superseded async never renames
    pauseWrite = true;
    const writePaused = new Promise(resolve => { onWritePaused = resolve; });
    const tx2 = journal.transactionAsync(state => { state.operations.push(makeOp('201', 'async')); });
    await writePaused;
    journal.transaction(state => { state.operations.push(makeOp('202', 'sync')); });
    expect(reopenRead().revision).toBe(5);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('202', 'sync').id);
    journal.transaction(state => { state.operations.push(makeOp('203', 'sync')); });
    expect(reopenRead().revision).toBe(6);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('203', 'sync').id);
    const renamesBeforeResume = renameHistory.length;
    releaseWrite();
    await tx2;
    // Superseded async tx must NOT rename its stale pending file over state.json
    expect(renameHistory.length).toBe(renamesBeforeResume);
    expect(reopenRead().revision).toBe(6);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('201', 'async').id);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('202', 'sync').id);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('203', 'sync').id);

    // 3. Interleave during post-rename directory sync: state.json is already updated before sync runs and never reverts
    pauseDirSync = true;
    const dirSyncPaused = new Promise(resolve => { onDirSyncPaused = resolve; });
    const tx3 = journal.transactionAsync(state => { state.operations.push(makeOp('301', 'async')); });
    await dirSyncPaused;
    expect(reopenRead().revision).toBe(7);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('301', 'async').id);
    journal.transaction(state => { state.operations.push(makeOp('302', 'sync')); });
    expect(reopenRead().revision).toBe(8);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('302', 'sync').id);
    releaseDirSync();
    await tx3;
    expect(reopenRead().revision).toBe(8);
    expect(reopenRead().operations.map(op => op.id)).toContain(makeOp('302', 'sync').id);

    // Every single rename to state.json was strictly monotonic — never regressed to an older revision
    for (let i = 1; i < renameHistory.length; i++) {
      expect(renameHistory[i].revision).toBeGreaterThan(renameHistory[i - 1].revision);
    }
    expect(asyncRename).not.toHaveBeenCalled();
    expect(journal.isUncertain()).toBe(false);
  });

  it('fails closed without renaming if a piggybacking sync transaction trips uncertain while async write is in flight', async () => {
    const root = makeRoot();
    let onWritePaused;
    const writePaused = new Promise(resolve => { onWritePaused = resolve; });
    let releaseWrite;
    const holdWrite = new Promise(resolve => { releaseWrite = resolve; });
    let failSyncRename = false;
    const renameSpy = vi.fn((from, to) => {
      if (failSyncRename) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
      return fs.renameSync(from, to);
    });
    const io = { ...fs, renameSync: renameSpy };
    const ioPromises = {
      ...fsPromises,
      async open(filePath, flags, mode) {
        const handle = await fsPromises.open(filePath, flags, mode);
        if (flags === 'wx') {
          const origWrite = handle.writeFile.bind(handle);
          handle.writeFile = async (...args) => {
            onWritePaused();
            await holdWrite;
            return origWrite(...args);
          };
        }
        return handle;
      },
    };
    const journal = createMaintenanceJournal(root, { io, ioPromises, lockRetryAttempts: 5, lockRetryDelayMs: 5 });
    const asyncTx = journal.transactionAsync(state => {
      state.operations.push({ id: '00000000-0000-4000-8000-000000000401', kind: 'async', resource: 'a', pid: process.pid, startedAt: new Date().toISOString() });
    });
    await writePaused;

    failSyncRename = true;
    expect(() => journal.transaction(state => {
      state.operations.push({ id: '00000000-0000-4000-8000-000000000402', kind: 'sync', resource: 's', pid: process.pid, startedAt: new Date().toISOString() });
    })).toThrow(/needs recovery/);
    expect(journal.isUncertain()).toBe(true);

    // Clear the injected rename error before resuming asyncTx to prove asyncTx itself refuses to publish
    failSyncRename = false;
    const callsBeforeResume = renameSpy.mock.calls.length;
    releaseWrite();
    await expect(asyncTx).rejects.toMatchObject({ code: 'MAINTENANCE_UNAVAILABLE' });
    expect(renameSpy.mock.calls.length).toBe(callsBeforeResume);
    expect(fs.existsSync(journal.lock)).toBe(true);
    expect(createMaintenanceJournal(root).read().operations).toEqual([]);
  });

  it('fails closed and keeps the lock if superseded sync publish is missing from disk when async resumes', async () => {
    const root = makeRoot();
    let onWritePaused;
    const writePaused = new Promise(resolve => { onWritePaused = resolve; });
    let releaseWrite;
    const holdWrite = new Promise(resolve => { releaseWrite = resolve; });
    // Simulate a torn/unpersisted sync rename where renameSync does not update state.json
    const renameSpy = vi.fn(() => {});
    const io = { ...fs, renameSync: renameSpy };
    const ioPromises = {
      ...fsPromises,
      async open(filePath, flags, mode) {
        const handle = await fsPromises.open(filePath, flags, mode);
        if (flags === 'wx') {
          const origWrite = handle.writeFile.bind(handle);
          handle.writeFile = async (...args) => {
            onWritePaused();
            await holdWrite;
            return origWrite(...args);
          };
        }
        return handle;
      },
    };
    const journal = createMaintenanceJournal(root, { io, ioPromises, lockRetryAttempts: 5, lockRetryDelayMs: 5 });
    const asyncTx = journal.transactionAsync(state => {
      state.operations.push({ id: '00000000-0000-4000-8000-000000000501', kind: 'async', resource: 'a', pid: process.pid, startedAt: new Date().toISOString() });
    });
    await writePaused;

    // Piggybacking sync transaction believes it published rev 2, but state.json was never updated on disk
    journal.transaction(state => {
      state.operations.push({ id: '00000000-0000-4000-8000-000000000502', kind: 'sync', resource: 's', pid: process.pid, startedAt: new Date().toISOString() });
    });
    const renamesBeforeResume = renameSpy.mock.calls.length;
    releaseWrite();

    // Resuming async transaction re-reads state.json, detects revision 0 < 2, marks uncertain, and preserves lock
    await expect(asyncTx).rejects.toMatchObject({ code: 'MAINTENANCE_UNAVAILABLE' });
    expect(journal.isUncertain()).toBe(true);
    expect(renameSpy.mock.calls.length).toBe(renamesBeforeResume);
    expect(fs.existsSync(journal.lock)).toBe(true);
  });
});

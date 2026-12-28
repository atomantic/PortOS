import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from './mockPathsDataRoot.js';
import { afterEach, describe, expect, it, vi, afterAll } from 'vitest';
import { rmSync } from 'node:fs';
import { _backupSnapshotWaitersForTests, assertBackupSnapshotCutAvailable, backupPublicationAdmissionStatus, acquireBackupSnapshotCut, recoverDeadBackupCut, runOutsideBackupAssetPublication, withBackupAssetPublication } from './backupSnapshotBoundary.js';

// The admission lease is minted from PATHS.data (backupSharedAdmission.js). Redirect
// PATHS so it lands in an OS temp dir: a checkout nested under the install's data/
// (a CoS claim worktree) would otherwise resolve PATHS.data to its own data/, and the
// real-data write guard refuses the lease write. Lazy because these suites import
// their SUT statically and vi.mock is hoisted above any const here.
vi.mock('./paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-backup-boundary-'),
}));

afterAll(cleanupTempDataRoots);

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

afterEach(() => vi.useRealTimers());

describe('backup snapshot publication admission', () => {
  it('drains a whole admitted workflow and holds a new one through the cut', async () => {
    const rowWrite = deferred();
    const first = withBackupAssetPublication(async () => {
      await withBackupAssetPublication(async () => rowWrite.promise);
      return 'published';
    });
    let cutReady = false;
    const cut = acquireBackupSnapshotCut().then(release => {
      cutReady = true;
      return release;
    });
    let secondStarted = false;
    const second = withBackupAssetPublication(() => { secondStarted = true; });
    await Promise.resolve();
    expect(cutReady).toBe(false);
    expect(secondStarted).toBe(false);

    rowWrite.resolve();
    expect(await first).toBe('published');
    const release = await cut;
    expect(secondStarted).toBe(false);
    release();
    await second;
    expect(secondStarted).toBe(true);
  });

  it('lets only the current owner reopen admission and refuses a competing or nested cut', async () => {
    const releaseFirst = await acquireBackupSnapshotCut();
    await expect(acquireBackupSnapshotCut()).rejects.toThrow('already owned');
    releaseFirst();
    releaseFirst();

    const releaseSecond = await acquireBackupSnapshotCut();
    releaseFirst(); // a stale release from the earlier cut must not open this one
    let admitted = false;
    const waiting = withBackupAssetPublication(() => { admitted = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(admitted).toBe(false);
    releaseSecond();
    await waiting;
    expect(admitted).toBe(true);

    await withBackupAssetPublication(async () => {
      await expect(acquireBackupSnapshotCut()).rejects.toThrow('inside an asset publication');
    });
  });

  it('reopens admission when an admitted workflow cannot drain', async () => {
    const firstEntered = deferred();
    const rowWrite = deferred();
    const first = withBackupAssetPublication(() => {
      firstEntered.resolve();
      return rowWrite.promise;
    });
    await firstEntered.promise;
    vi.useFakeTimers();
    const cut = acquireBackupSnapshotCut({ timeoutMs: 100 });
    const rejected = expect(cut).rejects.toThrow('Timed out draining asset publications');
    const next = vi.fn();
    const waiting = withBackupAssetPublication(next);
    expect(_backupSnapshotWaitersForTests()).toEqual({ publications: 1, drains: 1 });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    await waiting;
    expect(next).toHaveBeenCalledOnce();
    rowWrite.resolve();
    await first;
  });

  it.each([false, true])('retains explicit rollback uncertainty after local callbacks settle (caught nested=%s)', async nested => {
    const error = Object.assign(new Error('rollback incomplete'), { backupPublicationUncertain: true });
    try {
      if (nested) {
        await withBackupAssetPublication(async () => {
          await withBackupAssetPublication(async () => { throw error; }).catch(() => {});
        });
      } else {
        await expect(withBackupAssetPublication(async () => { throw error; })).rejects.toBe(error);
      }
      const owners = backupPublicationAdmissionStatus().publications;
      expect(owners).toEqual([expect.objectContaining({ kind: 'publication', uncertain: true })]);
      expect(error).toMatchObject({ recoveryPath: owners[0].path, backupPublicationOwner: { id: owners[0].id, path: owners[0].path } });
      await expect(acquireBackupSnapshotCut({ timeoutMs: 10 })).rejects.toMatchObject({
        code: 'BACKUP_SNAPSHOT_BUSY', blockers: [expect.objectContaining({ id: owners[0].id, uncertain: true })],
      });
      // Successful rollback failures do not leave another recovery owner.
      await expect(withBackupAssetPublication(async () => { throw new Error('rolled back'); })).rejects.toThrow('rolled back');
      expect(backupPublicationAdmissionStatus().publications).toHaveLength(1);
    } finally {
      // Explicit fixture teardown, never a production stale-owner recovery.
      for (const owner of backupPublicationAdmissionStatus().publications) rmSync(owner.path, { recursive: true });
    }
    const release = await acquireBackupSnapshotCut();
    release();
  });

  it('bounds a local publication wait without releasing the cut or leaving a queued callback', async () => {
    vi.useFakeTimers();
    const release = await acquireBackupSnapshotCut();
    const work = vi.fn();
    try {
      const pending = withBackupAssetPublication(work, { timeoutMs: 50 });
      const rejected = expect(pending).rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY',
        owner: expect.objectContaining({ kind: 'snapshot' }) });
      await vi.advanceTimersByTimeAsync(50);
      await rejected;
      expect(work).not.toHaveBeenCalled();
      await expect(acquireBackupSnapshotCut()).rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY' });
    } finally { release(); }
    await Promise.resolve();
    expect(work).not.toHaveBeenCalled();
    await expect(withBackupAssetPublication(() => 'recovered')).resolves.toBe('recovered');
  });

  // Uniquely catches a finished output failing because a backup cut outlasted one admission wait.
  it('keeps a patient publication waiting through a long cut, noting each wait, then runs it once', async () => {
    vi.useFakeTimers();
    const release = await acquireBackupSnapshotCut();
    const work = vi.fn(() => 'saved');
    const onWait = vi.fn();
    const pending = withBackupAssetPublication(work, { timeoutMs: 1_000, waitNoticeMs: 100, onWait });
    await vi.advanceTimersByTimeAsync(350);
    expect(onWait).toHaveBeenCalledTimes(3);
    expect(work).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toBe('saved');
    expect(work).toHaveBeenCalledOnce();
  });

  it('lets a listener spawned by an admitted workflow join it only while that workflow holds its lease', async () => {
    const listenerWrite = deferred();
    let listener;
    let later;
    const emitter = withBackupAssetPublication(async () => {
      runOutsideBackupAssetPublication(() => {
        listener = withBackupAssetPublication(async () => listenerWrite.promise);
        later = new Promise(resolve => setImmediate(resolve)).then(() => withBackupAssetPublication(() => 'late'));
      });
    });
    let cutReady = false;
    const cut = acquireBackupSnapshotCut().then(release => {
      cutReady = true;
      return release;
    });
    await emitter;
    await new Promise(resolve => setImmediate(resolve));
    expect(cutReady).toBe(false); // the cut also waits for the spawned listener
    listenerWrite.resolve();
    await listener;
    const release = await cut;
    let lateRan = false;
    later.then(() => { lateRan = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(lateRan).toBe(false); // admitted after the spawner finished: waits behind the cut
    release();
    expect(await later).toBe('late');
  });

  it('keeps parent lease alive until runOutsideBackupAssetPublication listener finishes delayed async tryPublicationAsync', async () => {
    const { backupSharedAdmission } = await import('./backupSharedAdmission.js');
    const origTryPub = backupSharedAdmission.tryPublicationAsync.bind(backupSharedAdmission);
    const releaseListenerReg = deferred();
    let callCount = 0;
    const spy = vi.spyOn(backupSharedAdmission, 'tryPublicationAsync').mockImplementation(async (opts) => {
      callCount += 1;
      if (callCount === 2) await releaseListenerReg.promise;
      return origTryPub(opts);
    });
    const listenerWork = deferred();
    let listenerEntered = false;
    let listener;
    try {
      const parent = withBackupAssetPublication(async () => {
        runOutsideBackupAssetPublication(() => {
          listener = withBackupAssetPublication(async () => {
            listenerEntered = true;
            return listenerWork.promise;
          });
        });
      });
      let cutReady = false;
      const cut = acquireBackupSnapshotCut().then(rel => { cutReady = true; return rel; });
      // Parent callback returned, but listener's tryPublicationAsync is still pending:
      // neither parent nor cut may drain until listener finishes registering.
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(cutReady).toBe(false);
      expect(listenerEntered).toBe(false);
      releaseListenerReg.resolve();
      await parent;
      await vi.waitFor(() => expect(listenerEntered).toBe(true));
      expect(cutReady).toBe(false);
      listenerWork.resolve('listener-done');
      expect(await listener).toBe('listener-done');
      const release = await cut;
      expect(cutReady).toBe(true);
      release();
    } finally {
      spy.mockRestore();
    }
  });

  it('drains a publication that is still mid-tryPublicationAsync when a cut is requested', async () => {
    const { backupSharedAdmission } = await import('./backupSharedAdmission.js');
    const origTryPub = backupSharedAdmission.tryPublicationAsync.bind(backupSharedAdmission);
    const tryPubStarted = deferred();
    const releaseTryPub = deferred();
    const spy = vi.spyOn(backupSharedAdmission, 'tryPublicationAsync').mockImplementationOnce(async (opts) => {
      tryPubStarted.resolve();
      await releaseTryPub.promise;
      return origTryPub(opts);
    });
    const workGate = deferred();
    let workEntered = false;
    try {
      const first = withBackupAssetPublication(async () => {
        workEntered = true;
        return workGate.promise;
      });
      await tryPubStarted.promise;
      let cutReady = false;
      const cut = acquireBackupSnapshotCut().then(rel => { cutReady = true; return rel; });
      expect(_backupSnapshotWaitersForTests()).toEqual({ publications: 0, drains: 1 });
      expect(cutReady).toBe(false);
      releaseTryPub.resolve();
      await vi.waitFor(() => expect(workEntered).toBe(true));
      expect(cutReady).toBe(false);
      workGate.resolve('done');
      expect(await first).toBe('done');
      const release = await cut;
      expect(cutReady).toBe(true);
      release();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not spuriously block a mid-tryPublicationAsync publication when a draining cut times out and releases', async () => {
    const { backupSharedAdmission } = await import('./backupSharedAdmission.js');
    const origTryPub = backupSharedAdmission.tryPublicationAsync.bind(backupSharedAdmission);
    const releaseTryPub = deferred();
    const spy = vi.spyOn(backupSharedAdmission, 'tryPublicationAsync').mockImplementationOnce(async (opts) => {
      // Simulate the cut timing out and releasing after tryPublicationAsync has started.
      await releaseTryPub.promise;
      return origTryPub(opts);
    });
    vi.useFakeTimers();
    try {
      const first = withBackupAssetPublication(() => 'completed');
      const cut = acquireBackupSnapshotCut({ timeoutMs: 100 });
      const rejected = expect(cut).rejects.toThrow('Timed out draining asset publications');
      const next = vi.fn();
      const waiting = withBackupAssetPublication(next);
      expect(_backupSnapshotWaitersForTests()).toEqual({ publications: 1, drains: 1 });
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      await waiting;
      expect(next).toHaveBeenCalledOnce();
      releaseTryPub.resolve();
      expect(await first).toBe('completed');
    } finally {
      spy.mockRestore();
    }
  });

  it('uses async admission APIs on acquireBackupSnapshotCut, recoverDeadBackupCut, and assertBackupSnapshotCutAvailable without sync calls', async () => {
    const { backupSharedAdmission } = await import('./backupSharedAdmission.js');
    const syncCutPending = vi.spyOn(backupSharedAdmission, 'cutPending');
    const syncReclaim = vi.spyOn(backupSharedAdmission, 'reclaimDeadPublications');
    const syncPublications = vi.spyOn(backupSharedAdmission, 'publications');
    const syncDeadCut = vi.spyOn(backupSharedAdmission, 'deadCut');
    const asyncCutPending = vi.spyOn(backupSharedAdmission, 'cutPendingAsync');
    const asyncReclaim = vi.spyOn(backupSharedAdmission, 'reclaimDeadPublicationsAsync');
    const asyncPublications = vi.spyOn(backupSharedAdmission, 'publicationsAsync');
    const asyncDeadCut = vi.spyOn(backupSharedAdmission, 'deadCutAsync');
    try {
      await assertBackupSnapshotCutAvailable();
      expect(asyncCutPending).toHaveBeenCalled();
      expect(syncCutPending).not.toHaveBeenCalled();

      expect(await recoverDeadBackupCut()).toBe(false);
      expect(asyncDeadCut).toHaveBeenCalledWith('backup');
      expect(syncDeadCut).not.toHaveBeenCalled();

      const release = await acquireBackupSnapshotCut();
      release();
      expect(asyncReclaim).toHaveBeenCalledOnce();
      expect(asyncPublications).toHaveBeenCalled();
      expect(syncCutPending).not.toHaveBeenCalled();
      expect(syncReclaim).not.toHaveBeenCalled();
      expect(syncPublications).not.toHaveBeenCalled();
      expect(syncDeadCut).not.toHaveBeenCalled();
    } finally {
      syncCutPending.mockRestore();
      syncReclaim.mockRestore();
      syncPublications.mockRestore();
      syncDeadCut.mockRestore();
      asyncCutPending.mockRestore();
      asyncReclaim.mockRestore();
      asyncPublications.mockRestore();
      asyncDeadCut.mockRestore();
    }
  });
});

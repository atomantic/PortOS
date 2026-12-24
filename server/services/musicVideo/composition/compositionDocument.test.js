/**
 * Composition document durability and backup-boundary tests (#21367):
 * - Post-commit presentation errors in `storeVersionNow` preserve the committed
 *   folder on disk matching the stored project record, while pre-commit errors
 *   still remove the unreferenced folder.
 * - `acquireBackupSnapshotCut()` defers `acceptGeneratedDocument`,
 *   `discardGeneratedDocument`, `detachDocument`, and `pruneDocumentVersions`,
 *   and drains in-flight prunes before capturing a snapshot cut.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

vi.mock('../../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-composition-doc-'),
}));
vi.mock('../../../lib/databaseMaintenanceJournal.js', () => ({ assertDatabaseAdmission: () => {} }));

const checkinHook = vi.hoisted(() => ({ impl: null }));
vi.mock('../catalogCheckin.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    withCatalogCheckin: vi.fn((project, options) => (checkinHook.impl
      ? checkinHook.impl(project, options, actual.withCatalogCheckin)
      : actual.withCatalogCheckin(project, options))),
  };
});

const listHook = vi.hoisted(() => ({ calls: [], impl: null }));
vi.mock('../projects/projects.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listProjects: vi.fn(async (options) => {
      listHook.calls.push(options);
      if (listHook.impl) return listHook.impl(options, actual.listProjects);
      return actual.listProjects(options);
    }),
  };
});

const { PATHS } = await import('../../../lib/paths.js');
const projects = await import('../projects/projects.js');
const {
  acceptGeneratedDocument,
  detachDocument,
  discardGeneratedDocument,
  importDocumentTemplate,
  stageGeneratedDocument,
} = await import('./compositionDocument.js');
const { saveCut, deleteCut } = await import('../cuts/cuts.js');
const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../../lib/backupSnapshotBoundary.js');

afterAll(() => cleanupTempDataRoots());

beforeEach(() => {
  checkinHook.impl = null;
  listHook.impl = null;
  listHook.calls = [];
});

const waitFor = (assertion) => vi.waitFor(assertion, { timeout: 15_000 });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const versionDirs = async (projectId) => {
  const root = join(PATHS.data, 'music-video', projectId, 'composition');
  const entries = await readdir(root).catch(() => []);
  return entries.filter((name) => !name.startsWith('.')).sort();
};

const generatedStub = () => [{ rel: 'generated.js', data: Buffer.from('window.PORTOS_MV_GENERATED = {};') }];

describe('compositionDocument post-commit preservation', () => {
  it('preserves the committed folder on a post-commit presentation error and still removes unreferenced folders on pre-commit error', async () => {
    const created = await projects.createProject({ name: 'Example Song' });
    checkinHook.impl = async (project) => project;
    await projects.mutateProjectRecord(created.id, (current) => ({
      project: { ...current, castAndSets: { source: 'catalog' } },
    }));
    let postCommitCalls = 0;
    checkinHook.impl = async (project) => {
      // Fail only on the post-commit presentation read after the new document pointer persisted.
      if (project.composition?.document?.directory) {
        postCommitCalls += 1;
        throw new Error('simulated post-commit catalog checkin failure');
      }
      return project;
    };

    await expect(importDocumentTemplate(created.id)).rejects.toThrow('simulated post-commit catalog checkin failure');
    expect(postCommitCalls).toBe(1);

    const stored = await projects.getStoredProjectRecord(created.id);
    const committedDir = stored.composition?.document?.directory;
    expect(committedDir).toMatch(new RegExp(`^music-video/${created.id}/composition/doc-`));
    expect(existsSync(join(PATHS.data, committedDir, 'index.html'))).toBe(true);
    expect(await versionDirs(created.id)).toHaveLength(1);

    // Pre-commit rejection must still remove the newly staged folder without touching the committed one.
    checkinHook.impl = async (project) => project;
    await expect(stageGeneratedDocument(created.id, generatedStub(), {
      verifyCurrent: () => { throw new Error('simulated pre-commit guard failure'); },
    })).rejects.toThrow('simulated pre-commit guard failure');
    expect(await versionDirs(created.id)).toHaveLength(1);
    expect(existsSync(join(PATHS.data, committedDir, 'index.html'))).toBe(true);
  });
});

describe('compositionDocument saved cuts', () => {
  it('keeps a replaced version while a saved cut uses it, and prunes it once the cut is gone', async () => {
    const created = await projects.createProject({ name: 'Example Cut Song' });
    const first = (await importDocumentTemplate(created.id)).document;
    const cut = await saveCut(created.id, { label: 'First composition' });
    await importDocumentTemplate(created.id);
    expect(existsSync(join(PATHS.data, first.directory, 'index.html'))).toBe(true);
    await deleteCut(created.id, cut.id);
    await importDocumentTemplate(created.id);
    expect(existsSync(join(PATHS.data, first.directory))).toBe(false);
  });
});

describe('compositionDocument backup snapshot boundary', () => {
  it('defers import commit and prune while a backup cut is held, and drains an in-flight prune before granting a cut', async () => {
    const created = await projects.createProject({ name: 'Example Backup Song' });
    const first = (await importDocumentTemplate(created.id)).document;
    const firstAbs = join(PATHS.data, first.directory);
    expect(existsSync(firstAbs)).toBe(true);

    // 1. Holding a cut defers both the pointer update and pruning the prior version.
    const release = await acquireBackupSnapshotCut();
    let second;
    try {
      const importing = importDocumentTemplate(created.id);
      await waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      expect((await projects.getStoredProjectRecord(created.id)).composition.document.directory).toBe(first.directory);
      expect(existsSync(firstAbs)).toBe(true);
      expect(await versionDirs(created.id)).toHaveLength(2);
      release();
      second = (await importing).document;
    } finally {
      release();
    }
    expect((await projects.getStoredProjectRecord(created.id)).composition.document.directory).toBe(second.directory);
    expect(existsSync(firstAbs)).toBe(false);
    expect(await versionDirs(created.id)).toHaveLength(1);
    expect(listHook.calls).toContainEqual({ stored: true, includeDeleted: true });

    // 2. A cut requested while pruneDocumentVersions is running drains until prune finishes.
    const enteredPrune = deferred();
    const allowPrune = deferred();
    listHook.impl = async (options, actualList) => {
      enteredPrune.resolve();
      await allowPrune.promise;
      return actualList(options);
    };
    const thirdImport = importDocumentTemplate(created.id);
    await enteredPrune.promise;
    let cutAcquired = false;
    const cutPromise = acquireBackupSnapshotCut().then((releaseCut) => {
      cutAcquired = true;
      return releaseCut;
    });
    try {
      await waitFor(() => expect(_backupSnapshotWaitersForTests().drains).toBeGreaterThanOrEqual(1));
      expect(cutAcquired).toBe(false);
      // Old version has not been removed while prune is paused, and the cut waits for it.
      expect(existsSync(join(PATHS.data, second.directory))).toBe(true);
      allowPrune.resolve();
      const releaseCut = await cutPromise;
      try {
        const third = (await thirdImport).document;
        expect(existsSync(join(PATHS.data, second.directory))).toBe(false);
        expect(existsSync(join(PATHS.data, third.directory))).toBe(true);
      } finally {
        releaseCut();
      }
    } finally {
      allowPrune.resolve();
      (await cutPromise)();
    }
  });

  it('defers acceptGeneratedDocument, discardGeneratedDocument, and detachDocument until the backup cut releases', async () => {
    const created = await projects.createProject({ name: 'Example Switch Song' });
    const initial = (await importDocumentTemplate(created.id)).document;
    const candidateA = (await stageGeneratedDocument(created.id, generatedStub())).document;
    expect(await versionDirs(created.id)).toHaveLength(2);

    // acceptGeneratedDocument
    const releaseAccept = await acquireBackupSnapshotCut();
    try {
      const accepting = acceptGeneratedDocument(created.id, candidateA.directory);
      await waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      const duringAccept = await projects.getStoredProjectRecord(created.id);
      expect(duringAccept.composition.document.directory).toBe(initial.directory);
      expect(duringAccept.composition.documentDraft.directory).toBe(candidateA.directory);
      expect(existsSync(join(PATHS.data, initial.directory))).toBe(true);
      releaseAccept();
      await accepting;
    } finally {
      releaseAccept();
    }
    const afterAccept = await projects.getStoredProjectRecord(created.id);
    expect(afterAccept.composition.document.directory).toBe(candidateA.directory);
    expect(afterAccept.composition.documentDraft).toBeUndefined();
    expect(existsSync(join(PATHS.data, initial.directory))).toBe(false);
    expect(existsSync(join(PATHS.data, candidateA.directory))).toBe(true);

    // discardGeneratedDocument
    const candidateB = (await stageGeneratedDocument(created.id, generatedStub())).document;
    expect(await versionDirs(created.id)).toHaveLength(2);
    const releaseDiscard = await acquireBackupSnapshotCut();
    try {
      const discarding = discardGeneratedDocument(created.id, candidateB.directory);
      await waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      const duringDiscard = await projects.getStoredProjectRecord(created.id);
      expect(duringDiscard.composition.documentDraft.directory).toBe(candidateB.directory);
      expect(existsSync(join(PATHS.data, candidateB.directory))).toBe(true);
      releaseDiscard();
      await discarding;
    } finally {
      releaseDiscard();
    }
    const afterDiscard = await projects.getStoredProjectRecord(created.id);
    expect(afterDiscard.composition.document.directory).toBe(candidateA.directory);
    expect(afterDiscard.composition.documentDraft).toBeUndefined();
    expect(existsSync(join(PATHS.data, candidateB.directory))).toBe(false);
    expect(existsSync(join(PATHS.data, candidateA.directory))).toBe(true);

    // detachDocument
    const releaseDetach = await acquireBackupSnapshotCut();
    try {
      const detaching = detachDocument(created.id);
      await waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      const duringDetach = await projects.getStoredProjectRecord(created.id);
      expect(duringDetach.composition.document.directory).toBe(candidateA.directory);
      expect(existsSync(join(PATHS.data, candidateA.directory))).toBe(true);
      releaseDetach();
      await detaching;
    } finally {
      releaseDetach();
    }
    const afterDetach = await projects.getStoredProjectRecord(created.id);
    expect(afterDetach.composition.document).toBeUndefined();
    expect(existsSync(join(PATHS.data, candidateA.directory))).toBe(false);
    expect(await versionDirs(created.id)).toEqual([]);
  });
});

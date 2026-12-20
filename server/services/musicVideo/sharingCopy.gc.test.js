/**
 * Sharing-copy GC fences: `cleanupInterruptedSharingCopy` (via `releaseUnusedSharingCopy`)
 * defers unlinks during a backup snapshot cut, serializes with `withProjectMediaMutation`,
 * and preserves sharing copies referenced by live or tombstoned projects.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-sharing-gc-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
const projects = await import('./projects/projects.js');
const sharing = await import('./sharingCopy.js');

afterAll(() => cleanupTempDataRoots());

describe('sharing copy GC fences', () => {
  it('defers unlinks during a backup snapshot cut, serializes with project mutations, and retains live and tombstoned copies', async () => {
    await mkdir(PATHS.videos, { recursive: true });
    const live = await projects.createProject({ name: 'Live Sharing Project' });
    const tombstoned = await projects.createProject({ name: 'Tombstoned Sharing Project' });

    const liveJobId = '11111111-1111-4111-8111-111111111111';
    const tombJobId = '22222222-2222-4222-8222-222222222222';
    const orphanJobId = '33333333-3333-4333-8333-333333333333';
    const racedJobId = '44444444-4444-4444-8444-444444444444';
    const fileOf = jobId => `music-video-sharing-${jobId}.mp4`;
    const pathOf = jobId => join(PATHS.videos, fileOf(jobId));

    for (const jobId of [liveJobId, tombJobId, orphanJobId, racedJobId]) {
      await writeFile(pathOf(jobId), 'synthetic sharing mp4');
    }
    await projects.mutateProjectRecord(live.id, current => ({
      project: { ...current, publishKit: { sharingCopy: { version: 1, filename: fileOf(liveJobId) } } },
    }));
    await projects.mutateProjectRecord(tombstoned.id, current => ({
      project: { ...current, publishKit: { sharingCopy: { version: 1, filename: fileOf(tombJobId) } } },
    }));
    await projects.deleteProject(tombstoned.id);

    const releaseCut = await acquireBackupSnapshotCut();
    let cleanup;
    try {
      cleanup = sharing.cleanupInterruptedSharingCopy(orphanJobId);
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      expect(existsSync(pathOf(orphanJobId))).toBe(true);
    } finally {
      releaseCut();
    }
    await cleanup;
    expect(existsSync(pathOf(orphanJobId))).toBe(false);

    await sharing.cleanupInterruptedSharingCopy(liveJobId);
    await sharing.cleanupInterruptedSharingCopy(tombJobId);
    expect(existsSync(pathOf(liveJobId))).toBe(true);
    expect(existsSync(pathOf(tombJobId))).toBe(true);

    let releaseMutation;
    const mutationHeld = new Promise(resolve => { releaseMutation = resolve; });
    let entered;
    const mutationEntered = new Promise(resolve => { entered = resolve; });
    const writer = projects.withProjectMediaMutation(async ({ mutateProjectRecord }) => {
      entered();
      await mutationHeld;
      await mutateProjectRecord(live.id, current => ({
        project: { ...current, publishKit: { ...current.publishKit, sharingCopy: { version: 1, filename: fileOf(racedJobId) } } },
      }));
    });
    await mutationEntered;
    const racedCleanup = sharing.cleanupInterruptedSharingCopy(racedJobId);
    await new Promise(resolve => setImmediate(resolve));
    expect(existsSync(pathOf(racedJobId))).toBe(true);
    releaseMutation();
    await Promise.all([writer, racedCleanup]);
    expect(existsSync(pathOf(racedJobId))).toBe(true);
  });
});

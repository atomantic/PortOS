import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { execGit } from '../lib/execGit.js';
import { atomicWrite, PATHS, readJSONFile } from '../lib/fileUtils.js';
import { getAppById } from './apps.js';
import { dashboardEvents } from './dashboardEvents.js';
import { annotateMissingCheckouts, compactBranchReconcileOutcomes, getBranchReconcileOutcome, getBranchReconcileOutcomes, recordBranchReconcileOutcome, recordHeldCheckoutRetirement } from './branchReconcileOutcome.js';
import { updateSchedule } from './taskScheduleStore.js';

vi.mock('../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  const paths = makePathsProxy(actual, { dataRoot: () => lazyTempDataRoot('portos-reconcile-outcome-') }).PATHS;
  return { ...actual, PATHS: paths, atomicWrite: vi.fn(actual.atomicWrite), readJSONFile: vi.fn(actual.readJSONFile) };
});
vi.mock('../lib/execGit.js', async importOriginal => ({ ...await importOriginal(), execGit: vi.fn() }));
vi.mock('./apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('./taskScheduleStore.js', async importOriginal => {
  const store = await importOriginal();
  return { ...store, updateSchedule: vi.fn(store.updateSchedule) };
});

function scheduleStatus(outcomes) {
  return { tasks: { 'branch-reconcile': { reconcileOutcomes: outcomes }, security: { enabled: true } } };
}

function getOutcomes(status) {
  return status.tasks['branch-reconcile'].reconcileOutcomes;
}

function absentBranch(args) {
  if (args[0] === 'for-each-ref') return { exitCode: 0, stdout: '', stderr: '' };
  if (args[0] === 'show-ref') return { exitCode: 2 };
  if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${join(PATHS.cos, 'git')}\n`, stderr: '' };
  return { exitCode: 0 };
}

function missingRow(branch) {
  return { branch, path: join(PATHS.cos, 'missing', branch), reason: 'checkout-retained' };
}

async function seedOutcome(appId, remaining) {
  return recordBranchReconcileOutcome(appId, { status: 'incomplete', reason: 'retirement-pending', remaining });
}

describe('schedule branch inventory annotations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAppById.mockImplementation(async id => ({ id, repoPath: join(PATHS.cos, id) }));
    execGit.mockImplementation(async args => absentBranch(args));
  });

  afterAll(cleanupTempDataRoots);

  it('returns missing and empty inventories without any extra schedule read or Git call', async () => {
    const status = scheduleStatus({ absent: { status: 'incomplete' }, empty: { status: 'complete', remaining: [] } });
    expect(await annotateMissingCheckouts(status)).toBe(status);
    expect(getAppById).not.toHaveBeenCalled();
    expect(execGit).not.toHaveBeenCalled();
    expect(readJSONFile).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
  });

  it('preserves unreadable refs and makes no queue turn, write, or event when rows are unchanged', async () => {
    const unresolved = await seedOutcome('unreadable', [missingRow('fix/unreadable')]);
    const status = scheduleStatus({ unreadable: unresolved, empty: { status: 'complete', remaining: [] } });
    const before = structuredClone(status);
    execGit.mockImplementation(async args => ({ exitCode: ['for-each-ref', 'show-ref'].includes(args[0]) ? 1 : 0 }));
    const onChange = vi.fn();
    dashboardEvents.on('cos:schedule:changed', onChange);
    vi.clearAllMocks();

    try {
      expect(await annotateMissingCheckouts(status)).toEqual(before);
      expect(execGit).toHaveBeenCalledWith(['show-ref', '--exists', 'refs/heads/fix/unreadable'], expect.any(String), expect.any(Object));
      expect(getAppById.mock.calls).toEqual([['unreadable']]);
      expect(readJSONFile).toHaveBeenCalledTimes(1);
      expect(updateSchedule).not.toHaveBeenCalled();
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      dashboardEvents.off('cos:schedule:changed', onChange);
    }
  });

  it('annotates pruned rows from multiple apps in memory without any schedule write', async () => {
    const first = await seedOutcome('one', [missingRow('fix/one')]);
    const second = await seedOutcome('two', [missingRow('fix/two')]);
    vi.clearAllMocks();

    const status = await annotateMissingCheckouts(scheduleStatus({ one: first, two: second }));

    for (const appId of ['one', 'two']) {
      expect(getOutcomes(status)[appId].remaining).toEqual([]);
      expect((await getBranchReconcileOutcome(appId)).remaining).toEqual(appId === 'one' ? first.remaining : second.remaining);
    }
    expect(updateSchedule).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('serves full inventories on demand, narrowed to one app, still without writing', async () => {
    await seedOutcome('one', [missingRow('fix/one')]);
    const two = await seedOutcome('two', [{ branch: 'fix/two', reason: 'remote-branch-held' }]);
    vi.clearAllMocks();

    expect(Object.keys(await getBranchReconcileOutcomes())).toEqual(expect.arrayContaining(['one', 'two']));
    expect(await getBranchReconcileOutcomes({ appId: 'two' })).toEqual({ two });
    expect(updateSchedule).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
  });

  it('holds a missing prunable detached registration rather than treating disk absence as retirement', async () => {
    const row = { path: join(PATHS.cos, 'missing-prunable'), detached: true, head: 'a'.repeat(40), reason: 'worktree-prunable' };
    const outcome = await seedOutcome('prunable', [row]);
    const status = await annotateMissingCheckouts(scheduleStatus({ prunable: outcome }));
    expect(getOutcomes(status).prunable.remaining).toEqual([{ ...row, checkoutMissing: true }]);
  });

  it('records a checkout-only archive while retaining a named branch as its own pending item', async () => {
    const row = { branch: 'fix/widget', path: join(PATHS.cos, 'broken'), head: 'a'.repeat(40), reason: 'worktree-prunable' };
    await seedOutcome('named-prunable', [row]);
    const result = await recordHeldCheckoutRetirement('named-prunable', { ...row, checkoutOnly: true, branchDeleted: false, archiveDir: '/fixture/archive' });
    expect(result.remaining).toEqual([{ branch: row.branch, head: row.head, locked: false, lockReason: null, reason: 'branch-cleanup-pending' }]);
    expect(result.retired).toEqual([expect.objectContaining({ archiveDir: '/fixture/archive', branchDeleted: false })]);
    const status = compactBranchReconcileOutcomes(scheduleStatus({ 'named-prunable': result }));
    expect(getOutcomes(status)['named-prunable'].archiveCount).toBe(1);
  });

  it('compacts outcomes to counts, dropping the checkout and remote arrays', () => {
    const rows = [{ branch: 'a', reason: 'x' }, { branch: 'b', reason: 'remote-branch-held' }, { branch: 'c', branchMissing: true, reason: 'x' }];
    const status = compactBranchReconcileOutcomes(scheduleStatus({
      one: { status: 'incomplete', reason: 'r', updatedAt: 'u', remaining: rows, remoteInventory: { reported: ['x', 'y'] }, retired: [{}], supersededSourceEvidence: { release: '/example/release' } },
      two: { status: 'incomplete' },
    }));
    expect(getOutcomes(status).one).toEqual({ status: 'incomplete', reason: 'r', updatedAt: 'u', remainingCount: 1, historicalCount: 1, remoteCount: 3, retiredCount: 1 });
    expect(getOutcomes(status).two).toMatchObject({ remainingCount: null, historicalCount: 0 });
  });
});

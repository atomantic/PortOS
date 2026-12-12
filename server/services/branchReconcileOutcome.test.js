import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { execGit } from '../lib/execGit.js';
import { atomicWrite, PATHS, readJSONFile } from '../lib/fileUtils.js';
import { getAppById } from './apps.js';
import { dashboardEvents } from './dashboardEvents.js';
import { annotateMissingCheckouts, getBranchReconcileOutcome, recordBranchReconcileOutcome } from './branchReconcileOutcome.js';
import { ensureExecutionRecord, readScheduleSnapshot, updateSchedule } from './taskScheduleStore.js';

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
  if (args[0] === 'show-ref') return { exitCode: 2 };
  if (args[0] === 'rev-parse') return { exitCode: 0, stdout: join(PATHS.cos, 'git') };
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
    execGit.mockImplementation(async args => ({ exitCode: args[0] === 'show-ref' ? 1 : 0 }));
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

  it('persists pruned rows from multiple apps in one schedule queue turn', async () => {
    const first = await seedOutcome('one', [missingRow('fix/one')]);
    const second = await seedOutcome('two', [missingRow('fix/two')]);
    vi.clearAllMocks();

    const status = await annotateMissingCheckouts(scheduleStatus({ one: first, two: second }));

    expect(readJSONFile).toHaveBeenCalledTimes(2);
    expect(updateSchedule).toHaveBeenCalledTimes(1);
    expect(atomicWrite).toHaveBeenCalledTimes(1);
    for (const appId of ['one', 'two']) {
      const outcome = getOutcomes(status)[appId];
      expect(outcome.remaining).toEqual([]);
      expect(await getBranchReconcileOutcome(appId)).toEqual(outcome);
    }
  });

  it('allows unrelated writes during Git observation and returns newer inventory without overwriting it', async () => {
    const original = await seedOutcome('racing', [missingRow('fix/old')]);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    execGit.mockImplementation(async args => {
      if (args[0] === 'show-ref') {
        started.resolve();
        await release.promise;
      }
      return absentBranch(args);
    });

    const annotation = annotateMissingCheckouts(scheduleStatus({ racing: original }));
    let writer;
    try {
      await Promise.race([started.promise, annotation.then(() => {
        throw new Error('Schedule annotation finished without inspecting the ref');
      })]);
      const writeCompleted = vi.fn();
      writer = updateSchedule(schedule => {
        ensureExecutionRecord(schedule, 'security').count = 17;
        return { changed: true };
      }).then(writeCompleted);
      await vi.waitFor(() => expect(writeCompleted).toHaveBeenCalledOnce(), { timeout: 3000 });
      const newer = await seedOutcome('racing', [{ branch: 'fix/new', reason: 'remote-branch-held' }]);

      release.resolve();
      expect(getOutcomes(await annotation).racing).toEqual(newer);
      expect(await getBranchReconcileOutcome('racing')).toEqual(newer);
      expect((await readScheduleSnapshot()).executions['task:security'].count).toBe(17);
    } finally {
      release.resolve();
      await Promise.allSettled([annotation, writer]);
    }
  });
});

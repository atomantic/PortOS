/** A live DB restore replaces cos_agents/cos_tasks under the in-memory CoS caches (#23742). */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'cos-db-restore-caches-' });
vi.mock('../lib/fileUtils.js', async (importOriginal) => makeProxy(await importOriginal()));
vi.mock('../lib/db.js', () => ({
  databaseRestoreRecovery: { release: vi.fn(async () => {}) },
  ensureSchema: vi.fn(async () => {}),
  query: vi.fn(async () => ({ rows: [] })),
  withDatabaseMaintenance: vi.fn(),
}));
vi.mock('../lib/backupSnapshotBoundary.js', () => ({ acquireBackupSnapshotCut: vi.fn() }));
vi.mock('../lib/maintenanceAdmission.js', () => ({ maintenance: {} }));
vi.mock('../scripts/run-db-migrations.js', () => ({ runDbMigrations: vi.fn(async () => {}) }));
vi.mock('./usage/usage.js', () => ({ reloadRestoredUsageLedger: vi.fn(async () => {}) }));
vi.mock('../scripts/migrateCatalogPayload.js', () => ({ migrateCatalogPayload: vi.fn(async () => {}) }));
vi.mock('../scripts/repairUniverseTags.js', () => ({ repairUniverseTags: vi.fn(async () => {}) }));
vi.mock('./mediaAssetIndex/db.js', () => ({ reconcileMediaAssets: vi.fn(async () => {}) }));
vi.mock('./peer/peerExecutionRestore.js', () => ({ finishPeerExecutionRestore: vi.fn(async () => {}) }));
vi.mock('./syncCursors.js', () => ({ rewindPostgresSyncCursors: vi.fn(async () => 0) }));
vi.mock('./privacy/privacyBrokers.js', () => ({ resetBrokerSeedCache: vi.fn() }));
vi.mock('./tribe/outreachCache.js', () => ({ invalidateUnansweredThreadsCache: vi.fn() }));
vi.mock('./mediaUsage.js', () => ({ invalidateMediaUsageCache: vi.fn() }));
vi.mock('./dataIntrospection.js', () => ({ resetIntrospectionCache: vi.fn() }));
vi.mock('./systemResources.js', () => ({ resetSystemResourceReportCache: vi.fn() }));
vi.mock('./agent/agentRunEventLog.js', () => ({ appendMindEvent: vi.fn(async () => ({ appended: true })) }));

const COS_DIR = join(tempRoot, 'cos');
afterAll(cleanup);

const agent = (id) => ({ id, taskId: `task-${id}`, status: 'completed', startedAt: '2026-01-01T00:00:00.000Z', metadata: {} });
const task = (id) => ({ id: `task-${id}`, priority: 'MEDIUM', status: 'pending', description: id, taskType: 'internal', metadata: {} });

const load = async () => {
  vi.resetModules();
  const state = await import('./cos/cosState.js');
  const agents = await import('./cos/cosAgentRepository.js');
  const tasksRepo = await import('./cos/cosTaskRepository.js');
  const workingSet = await import('./cos/cosTaskWorkingSet.js');
  const { repairCommittedRestore } = await import('./backupRestoreRecovery.js');
  const { planListSave } = await import('../lib/cos/cosTaskRows.js');
  return { state, agents, tasksRepo, workingSet, repairCommittedRestore, planListSave };
};

// Replace the stored rows the way a restore does: the counter restarts at the
// snapshot's value, with no regard for what this process cached.
const restoreAgents = async ({ agents }, rows, bumps) => {
  agents.__resetCosAgentRepository();
  for (let i = 0; i < bumps; i += 1) await agents.__seedCosAgents(i === bumps - 1 ? rows : {});
};
const restoreTasks = async ({ tasksRepo, planListSave }, source, tasks, bumps) => {
  tasksRepo.__resetCosTaskRepository();
  for (let i = 0; i < bumps; i += 1) {
    const current = await tasksRepo.loadTaskWorkingSet(source);
    const next = i === bumps - 1 ? tasks : [];
    await tasksRepo.applyTaskListSave(source, { ...planListSave({ previous: current.rows, next, source }), expectedVersions: { [source]: current.version } });
  }
};

beforeEach(() => {
  rmSync(COS_DIR, { recursive: true, force: true });
  mkdirSync(COS_DIR, { recursive: true });
});

describe('repairCommittedRestore CoS cache invalidation', () => {
  // bumps 1 = equal counter to the cached one, bumps 3 = a higher counter
  // than the cached one; the cached copy is at version 1 in both.
  it.each([['an equal', 1], ['a different', 3]])('serves restored agents and keeps them through the next save with %s version', async (_label, bumps) => {
    const ctx = await load();
    await ctx.agents.__seedCosAgents({ 'agent-pre': agent('agent-pre') });
    const before = await ctx.state.loadState();
    expect(Object.keys(before.agents)).toEqual(['agent-pre']);

    await restoreAgents(ctx, { 'agent-restored': agent('agent-restored') }, bumps);
    expect(await ctx.repairCommittedRestore({ id: 'op', feedPositions: [], snapshotId: 's' })).toMatchObject({ status: 'ok' });

    const after = await ctx.state.loadState();
    expect(Object.keys(after.agents)).toEqual(['agent-restored']);
    after.agents['agent-restored'].status = 'failed';
    await ctx.state.saveState(after);
    const stored = (await ctx.agents.loadAgentRows()).rows.map((row) => JSON.parse(row.body));
    expect(stored).toEqual([expect.objectContaining({ id: 'agent-restored', status: 'failed' })]);
  });

  it.each([['an equal', 2], ['a lower', 1]])('serves restored tasks and does not resurrect pre-restore ones with %s version', async (_label, bumps) => {
    const ctx = await load();
    const { tasksRepo, workingSet } = ctx;
    // Push the cached queue to version 2 so a restore can land equal or lower.
    const seedTasks = async (tasks) => {
      const current = await tasksRepo.loadTaskWorkingSet('internal');
      await tasksRepo.applyTaskListSave('internal', { ...ctx.planListSave({ previous: current.rows, next: tasks, source: 'internal' }), expectedVersions: { internal: current.version } });
    };
    await seedTasks([task('pre-1')]);
    await seedTasks([task('pre-1'), task('pre-2')]);
    expect((await workingSet.readTaskFile('internal')).map((t) => t.id)).toEqual(['task-pre-1', 'task-pre-2']);

    await restoreTasks(ctx, 'internal', [task('restored')], bumps);
    await ctx.repairCommittedRestore({ id: 'op', feedPositions: [], snapshotId: 's' });

    const expected = ['task-restored'];
    const tasks = await workingSet.readTaskFile('internal');
    expect(tasks.map((t) => t.id)).toEqual(expected);
    // A write planned against the re-read snapshot must not bring back pre-1/pre-2.
    const next = [...tasks, task('added')];
    await workingSet.writeTaskList('internal', next, tasks);
    expect((await tasksRepo.loadTaskWorkingSet('internal')).rows.map((r) => r.task.id)).toEqual([...expected, 'task-added']);
  });
});

describe('repairCommittedRestore DB-backed cache invalidation', () => {
  it('resets the broker seed latch and the outreach, media-usage and DB stats caches before reopening admission', async () => {
    const { repairCommittedRestore } = await load();
    const { databaseRestoreRecovery } = await import('../lib/db.js');
    const resets = [
      (await import('./privacy/privacyBrokers.js')).resetBrokerSeedCache,
      (await import('./tribe/outreachCache.js')).invalidateUnansweredThreadsCache,
      (await import('./mediaUsage.js')).invalidateMediaUsageCache,
      (await import('./dataIntrospection.js')).resetIntrospectionCache,
      (await import('./systemResources.js')).resetSystemResourceReportCache,
    ];
    resets.forEach((fn) => fn.mockClear());
    databaseRestoreRecovery.release.mockClear();

    expect(await repairCommittedRestore({ id: 'op', feedPositions: [], snapshotId: 's' })).toMatchObject({ status: 'ok' });

    const release = databaseRestoreRecovery.release.mock.invocationCallOrder[0];
    for (const fn of resets) {
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.invocationCallOrder[0]).toBeLessThan(release);
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mock = vi.hoisted(() => ({
  // The shared launcher resolves update.sh from PATHS.root, so the delegation
  // is gated on the app record pointing at this checkout — point it at the
  // per-test temp repo instead.
  paths: { root: '' },
  updateDefaultBranch: vi.fn(),
  updatePinned: vi.fn(),
  recoveryPlan: vi.fn(),
  applyRecovery: vi.fn(),
  statusStrict: vi.fn(),
  addTask: vi.fn(),
  spawn: vi.fn(),
  startPortosSelfUpdate: vi.fn(),
  dashboardOpen: vi.fn(),
  dashboardRunning: vi.fn(),
  dashboardHandle: { on: vi.fn() },
  restart: vi.fn(),
  ecosystemRestart: vi.fn(),
  restartEidoverse: vi.fn(),
  syncEidoverseStart: vi.fn(),
  status: vi.fn(),
  logs: vi.fn(),
  runningNames: vi.fn(),
  syncFork: vi.fn(),
  nativeStatus: vi.fn(),
  nativeCommand: vi.fn(),
  nativeOperate: vi.fn(),
  time: 0,
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: mock.paths, dataPath: (...parts) => join(mock.paths.root, ...parts), sleep: async (ms) => { mock.time += ms; } };
});
vi.mock('./git/sync.js', () => ({ updateDefaultBranch: mock.updateDefaultBranch }));
vi.mock('./eidoverse/eidoversePinnedCheckout.js', () => ({ updatePinnedEidoverseCheckout: mock.updatePinned }));
vi.mock('./pm2.js', () => ({
  restartApp: mock.restart,
  // Same restart outcome as restartApp; ecosystemRestart records the routing.
  restartFromEcosystem: (name, cwd, pm2Home) => {
    mock.ecosystemRestart(name, cwd, pm2Home);
    return mock.restart(name, pm2Home);
  },
  getAppStatusStrict: mock.statusStrict,
  getProcessesToRestartOnUpdate: mock.runningNames,
  listProcessesStrict: async () => {
    const status = await mock.status();
    if (Array.isArray(status)) return status;
    return mock.runningNames.mock.calls.at(-1)[0].map(name => ({ name, ...status }));
  },
  getLogs: mock.logs,
}));
vi.mock('../lib/bufferedSpawn.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, bufferedSpawnOrThrow: mock.spawn };
});
vi.mock('./appRuntime/lifecycleCommands.js', async importOriginal => ({
  ...await importOriginal(),
  readAppLifecycleStatus: mock.nativeStatus,
  runAppLifecycleCommand: mock.nativeCommand,
  operateAppLifecycle: mock.nativeOperate,
}));
vi.mock('./portosSelfUpdate.js', () => ({ startPortosSelfUpdate: mock.startPortosSelfUpdate }));
vi.mock('../lib/detachedSpawn.js', () => ({
  isDetachedRunning: mock.dashboardRunning,
  spawnDetached: mock.dashboardOpen,
}));
vi.mock('./managedAppRepositories.js', () => ({ syncManagedAppFork: mock.syncFork }));
vi.mock('./cos/cosTaskStore.js', () => ({ addTask: mock.addTask }));

vi.mock('./eidoverse/eidoverseUpdateRehearsal.js', async original => ({
  ...await original(), prepareEidoverseUpdateRehearsal: async (...args) => mock.recoveryPlan.getMockImplementation()
    ? mock.recoveryPlan(...args) : (await original()).prepareEidoverseUpdateRehearsal(...args),
}));
vi.mock('./eidoverse/eidoverseManagedRecovery.js', () => ({ applyEidoverseManagedRecovery: mock.applyRecovery }));

vi.mock('./eidoverse/eidoverseLaunch.js', () => ({
  restartEidoverseProcess: mock.restartEidoverse,
  syncEidoverseStartCommand: mock.syncEidoverseStart,
}));
vi.mock('../lib/commandExists.js', () => ({ commandOutput: vi.fn(async command => command === 'bun' ? '1.4.5' : null) }));
vi.mock('./apps.js', () => ({}));
vi.mock('./repoCloner.js', () => ({}));

import { updateApp } from './appUpdater.js';

describe('managed app updates', () => {
  let repo;

  beforeEach(async () => {
    vi.clearAllMocks();
    mock.time = 0;
    mock.recoveryPlan.mockReset();
    mock.applyRecovery.mockReset();
    vi.spyOn(performance, 'now').mockImplementation(() => mock.time);
    repo = await mkdtemp(join(tmpdir(), 'portos-app-updater-'));
    mock.paths.root = repo;
    await mkdir(join(repo, 'client'));
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { setup: 'example-setup' } }));
    await writeFile(join(repo, 'client', 'package.json'), JSON.stringify({}));
    mock.updateDefaultBranch.mockResolvedValue({ branch: 'main', output: 'Already up to date' });
    mock.spawn.mockResolvedValue({ stdout: '', stderr: '' });
    mock.startPortosSelfUpdate.mockResolvedValue({ started: true, tag: 'v9.9.9' });
    mock.dashboardRunning.mockResolvedValue(false);
    mock.dashboardOpen.mockResolvedValue(mock.dashboardHandle);
    mock.restart.mockResolvedValue({ success: true });
    mock.restartEidoverse.mockResolvedValue({ success: true });
    mock.syncEidoverseStart.mockImplementation(async (app) => app);
    mock.status.mockReset().mockResolvedValue({ status: 'online', pm_id: 1, restarts: 1 });
    mock.logs.mockResolvedValue('');
    mock.runningNames.mockImplementation(async (names) => names);
    mock.addTask.mockResolvedValue({ id: 'sys-conflict' });
    mock.syncFork.mockResolvedValue({
      alreadyUpToDate: false,
      fullName: 'example-owner/example-app',
      source: 'example-org/example-app',
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(mock.dashboardOpen.mock.calls
      .map(([, , options]) => options?.controlDir)
      .filter(Boolean)
      .map((controlDir) => rm(controlDir, { recursive: true, force: true })));
    await rm(repo, { recursive: true, force: true });
  });

  it.each(['online', 'stopped'])('runs only the configured update command and preserves the previous %s state', async status => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { 'portos:update': 'unwanted-update' } }));
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh');
    mock.nativeStatus.mockResolvedValue(status);
    const app = { name: 'Example app', repoPath: repo, lifecycle: { statusPort: 9000 }, pm2ProcessNames: ['old'], updateCommand: 'npm run prepare-app' };
    const result = await updateApp(app, vi.fn());
    expect(result.success).toBe(true);
    expect(mock.nativeCommand).toHaveBeenCalledExactlyOnceWith(app, 'update', 'npm run prepare-app');
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.runningNames).not.toHaveBeenCalled();
    if (status === 'online') expect(mock.nativeOperate).toHaveBeenCalledExactlyOnceWith(app, 'restart');
    else expect(mock.nativeOperate).not.toHaveBeenCalled();
  });

  it('does not update an app when its supervisor status is unknown', async () => {
    mock.nativeStatus.mockResolvedValue('unknown');
    const result = await updateApp({ repoPath: repo, lifecycle: { statusPort: 9000 } }, vi.fn());
    expect(result.success).toBe(false);
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.nativeCommand).not.toHaveBeenCalled();
    expect(mock.nativeOperate).not.toHaveBeenCalled();
  });

  it('uses the Bun portos:update script without inheriting PortOS install or build steps', async () => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { 'portos:update': 'example-update', setup: 'example-setup', build: 'vite build' } }));
    const emit = vi.fn();
    const companionRepo = join(repo, '..', 'eidoverse-video');
    const bunCommand = join(repo, 'tools with spaces', 'bun');
    const result = await updateApp({
      name: 'Example Bun App',
      type: 'bun',
      repoPath: repo,
      companionRepoPaths: [companionRepo],
      pm2ProcessNames: ['example-bun'],
      startCommands: [`"${bunCommand}" --env-file=.env.portos server/server.ts`],
    }, emit);

    expect(result.success).toBe(true);
    expect(mock.updateDefaultBranch).toHaveBeenNthCalledWith(1, repo);
    expect(mock.updateDefaultBranch).toHaveBeenNthCalledWith(2, companionRepo);
    expect(mock.spawn).toHaveBeenCalledWith(bunCommand, ['run', 'portos:update'], expect.objectContaining({ cwd: repo }));
    expect(mock.spawn).not.toHaveBeenCalledWith('npm', expect.anything(), expect.anything());
    expect(emit).toHaveBeenCalledWith('git-pull:companion-1', 'done', 'Already up to date');
    expect(emit).toHaveBeenCalledWith('app-update', 'done', 'App update routine complete');
    expect(mock.restart).toHaveBeenCalledExactlyOnceWith('example-bun', undefined);
  });

  it('installs Worlds root and client in order between pulling both repositories and restarting', async () => {
    const companion = join(repo, 'video');
    const app = { id: 'example-worlds', type: 'bun', repoPath: repo, companionRepoPaths: [companion], pm2ProcessNames: ['eidoverse-worlds'] };
    const emit = vi.fn();
    const result = await updateApp(app, emit);

    expect(result.success).toBe(true);
    expect(mock.spawn.mock.calls).toEqual([repo, join(repo, 'client')].map(cwd => [
      'bun', ['install', '--frozen-lockfile'], expect.objectContaining({ cwd }),
    ]));
    expect(mock.updateDefaultBranch.mock.invocationCallOrder.at(-1)).toBeLessThan(mock.spawn.mock.invocationCallOrder[0]);
    expect(mock.spawn.mock.invocationCallOrder[1]).toBeLessThan(mock.restartEidoverse.mock.invocationCallOrder[0]);
    expect(mock.restartEidoverse).toHaveBeenCalledExactlyOnceWith(app);
    expect(mock.restart).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('app-update', 'done', 'Eidoverse Worlds dependencies installed');
  });

  it('returns the Worlds installer error without restarting when the client install fails', async () => {
    mock.spawn.mockResolvedValueOnce({ stdout: '', stderr: '' }).mockRejectedValueOnce(new Error('frozen lockfile changed'));
    const emit = vi.fn();
    const result = await updateApp({ type: 'bun', repoPath: repo, pm2ProcessNames: ['eidoverse-worlds'] }, emit);

    expect(result.success).toBe(false);
    expect(result.steps.at(-1)).toEqual({ step: 'app-update', success: false, message: 'frozen lockfile changed' });
    expect(emit).toHaveBeenCalledWith('app-update', 'error', 'frozen lockfile changed');
    expect(mock.restartEidoverse).not.toHaveBeenCalled();
    expect(mock.restart).not.toHaveBeenCalled();
  });

  it.each([
    ['errored', 10, 'PM2 reports errored'],
    ['stopped', 10, 'PM2 reports stopped'],
    ['online', 12, 'restarted at least twice'],
  ])('fails an update when the restarted process reports %s and %i total restarts', async (status, restarts, detail) => {
    mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 })
      .mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 10 })
      .mockResolvedValueOnce({ status, pm_id: 1, restarts });
    mock.logs.mockResolvedValue('an earlier error\r\nmissing runtime dependency\r\n\r\n');
    const emit = vi.fn();
    const result = await updateApp({ repoPath: repo, pm2ProcessNames: ['example-api'], pm2Home: '/example/pm2' }, emit);

    const message = expect.stringMatching(new RegExp(`example-api: ${detail}.*missing runtime dependency$`));
    expect(result.success).toBe(false);
    expect(result.steps.at(-1)).toEqual({ step: 'restart', success: false, message });
    expect(emit).toHaveBeenCalledWith('restart', 'error', message);
    expect(mock.logs).toHaveBeenCalledWith('example-api', 10, '/example/pm2', { errorOnly: true });
  });

  it('excludes the requested restart and observes an online process for ten seconds', async () => {
    mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 })
      .mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 10 })
      .mockResolvedValue({ status: 'online', pm_id: 1, restarts: 11 });
    const result = await updateApp({ repoPath: repo, pm2ProcessNames: ['example-api'] }, vi.fn());

    expect(result.success).toBe(true);
    expect(result.steps.at(-1)).toEqual({ step: 'restart', success: true });
    expect(mock.time).toBe(10_000);
    expect(mock.logs).not.toHaveBeenCalled();
  });

  // The deadline is a real 10 s timer, so these fake only setTimeout and move the fake clock to the deadline
  // when the stuck read is in flight, the way a real watch would reach it.
  describe('when a PM2 read never settles before the deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function stallNextRead(settle) {
      let markStalled;
      const stalled = new Promise(resolve => { markStalled = resolve; });
      mock.status.mockImplementationOnce(() => {
        markStalled();
        return new Promise(settle);
      });
      return stalled;
    }

    it('judges the restart by the last read that completed, not the deadline', async () => {
      mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 })
        .mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 10 })
        .mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 10 });
      let failStalledRead;
      const stalled = stallNextRead((_resolve, reject) => { failStalledRead = reject; });

      const run = updateApp({ repoPath: repo, pm2ProcessNames: ['example-api'] }, vi.fn());
      await stalled;
      mock.time = 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;

      expect(result.steps.at(-1)).toEqual({ step: 'restart', success: true });
      // The stalled read rejecting after the deadline won must not surface as an unhandled rejection.
      failStalledRead(new Error('PM2 went away'));
      await new Promise(resolve => process.nextTick(resolve));
    });

    it('still reports an unverified status when no read completed before the deadline', async () => {
      mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 });
      const stalled = stallNextRead(() => {});

      const run = updateApp({ repoPath: repo, pm2ProcessNames: ['example-api'] }, vi.fn());
      await stalled;
      mock.time = 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;

      expect(result.steps.at(-1)).toEqual({
        step: 'restart', success: false, message: 'example-api: PM2 status could not be verified',
      });
    });
  });

  it('counts crashes that happen before the first status read of a recreated PM2 entry', async () => {
    mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 })
      .mockResolvedValue({ status: 'online', pm_id: 2, restarts: 2 });
    const result = await updateApp({ type: 'bun', repoPath: repo, pm2ProcessNames: ['eidoverse-worlds'] }, vi.fn());

    expect(result.steps.at(-1)).toMatchObject({ step: 'restart', success: false,
      message: expect.stringContaining('eidoverse-worlds: restarted at least twice') });
  });

  it('counts crashes of an entry recreated from the ecosystem under the deleted entry\'s pm_id', async () => {
    // PM2 reuses ids once its list empties, so the recreated entry matches the old one by pm_id
    // while its restart counter starts again at zero.
    mock.restart.mockResolvedValue({ success: true, recreated: ['example-api'] });
    mock.status.mockResolvedValueOnce({ status: 'online', pm_id: 1, restarts: 9 })
      .mockResolvedValue({ status: 'online', pm_id: 1, restarts: 2 });
    const result = await updateApp({ id: 'example-managed-app', repoPath: repo, pm2ProcessNames: ['example-api'] }, vi.fn());

    expect(mock.ecosystemRestart).toHaveBeenCalledExactlyOnceWith('example-api', repo, undefined);
    expect(result.steps.at(-1)).toMatchObject({ step: 'restart', success: false,
      message: expect.stringContaining('example-api: restarted at least twice') });
  });

  it('checks every PM2 instance sharing a process name', async () => {
    const instances = [1, 2].map(pm_id => ({ name: 'example-api', status: 'online', pm_id, restarts: 4 }));
    mock.status.mockResolvedValueOnce(instances)
      .mockResolvedValue([{ ...instances[0], restarts: 5 }, { ...instances[1], restarts: 7 }]);
    const result = await updateApp({ repoPath: repo, pm2ProcessNames: ['example-api'] }, vi.fn());

    expect(result.success).toBe(false);
    expect(result.steps.at(-1).message).toContain('example-api: restarted at least twice');
  });

  it('blocks legacy Eidoverse saves before fork sync, pull, build, or restart', async () => {
    await mkdir(join(repo, 'worlds', 'garden'), { recursive: true });
    await writeFile(join(repo, 'worlds', 'garden', 'log.jsonl'), 'legacy');
    const emit = vi.fn();
    const app = { repoPath: repo, type: 'bun', pm2ProcessNames: ['eidoverse-worlds'] };
    await expect(updateApp(app, emit, { syncFork: true })).rejects.toMatchObject({
      code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
    });
    expect(emit).toHaveBeenCalledWith('eidoverse-world-check', 'failed', expect.stringContaining('garden'));
    expect(mock.syncFork).not.toHaveBeenCalled();
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.restartEidoverse).not.toHaveBeenCalled();
  });

  it('holds a selected world with an exact blocker before a fork sync can change the target', async () => {
    await mkdir(join(repo, 'worlds', 'garden'), { recursive: true });
    await mkdir(join(repo, 'eidoverse'));
    await writeFile(join(repo, 'worlds', 'garden', 'log.jsonl'), 'legacy');
    await writeFile(join(repo, 'eidoverse', 'portos-world.json'), '{"world":"garden"}');
    const emit = vi.fn();
    await expect(updateApp({ repoPath: repo, pm2ProcessNames: ['eidoverse-worlds'] }, emit, { syncFork: true }))
      .rejects.toMatchObject({ context: { worldUpgrade: { reason: 'fork-sync-pending' } } });
    expect(emit).toHaveBeenCalledWith('eidoverse-world-check', 'failed', expect.stringContaining('resulting commit'));
    expect(mock.syncFork).not.toHaveBeenCalled();
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.restartEidoverse).not.toHaveBeenCalled();
  });

  it.each(['online', 'stopped', 'held'])('resumes the usual update after verified recovery (%s)', async state => {
    const world = join(repo, 'worlds', 'garden');
    await mkdir(world, { recursive: true });
    await mkdir(join(repo, 'eidoverse'));
    await writeFile(join(world, 'log.jsonl'), 'synthetic-legacy');
    await writeFile(join(repo, 'eidoverse', 'portos-world.json'), '{"world":"garden"}');
    const plan = { branch: 'portos', commit: 'a'.repeat(40), credential: { session: 'b'.repeat(64) } };
    mock.recoveryPlan.mockResolvedValue({ status: 'ready', plan });
    mock.statusStrict.mockResolvedValue({ status: state === 'stopped' ? 'stopped' : 'online' });
    mock.updatePinned.mockResolvedValue({ branch: plan.branch, success: true });
    mock.applyRecovery.mockImplementation(async () => {
      if (state === 'held') throw new Error('Recovery could not verify completion');
      await rm(join(world, 'log.jsonl'));
      await writeFile(join(world, 'world.jsonl'), '{"kind":"genesis","body":{"dialect":"eidoverse-log","v":4}}\n');
    });
    const emit = vi.fn();
    const app = { repoPath: repo, type: 'bun', pm2ProcessNames: ['eidoverse-worlds'] };
    const outcome = updateApp(app, emit, { eidoverseSession: plan.credential.session });
    if (state === 'held') await expect(outcome).rejects.toThrow('Recovery could not verify');
    else await expect(outcome).resolves.toMatchObject({ success: true });
    expect(mock.updatePinned).toHaveBeenCalledExactlyOnceWith(repo, { commit: plan.commit, branch: plan.branch });
    expect(mock.applyRecovery).toHaveBeenCalledAfter(mock.updatePinned);
    expect(mock.applyRecovery).toHaveBeenCalledAfter(mock.spawn);
    expect(mock.restartEidoverse).toHaveBeenCalledTimes(state === 'online' ? 1 : 0);
    if (state === 'online') expect(mock.restartEidoverse).toHaveBeenCalledAfter(mock.applyRecovery);
    expect(JSON.stringify(emit.mock.calls)).not.toContain(plan.credential.session);
  });

  it('rechecks right before restarting if a legacy save appeared while updating', async () => {
    const world = join(repo, 'worlds', 'garden');
    mock.spawn.mockImplementationOnce(async () => {
      await mkdir(world, { recursive: true });
      await writeFile(join(world, 'log.jsonl'), 'legacy');
      return { stdout: '', stderr: '' };
    });
    const app = { repoPath: repo, updateCommand: 'npm run setup', pm2ProcessNames: ['eidoverse-worlds'] };
    await expect(updateApp(app, vi.fn())).rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED' });
    expect(mock.updateDefaultBranch).toHaveBeenCalled();
    expect(mock.restartEidoverse).not.toHaveBeenCalled();
  });

  it('queues a CoS agent and stops the update when the pull hits a conflict', async () => {
    mock.updateDefaultBranch.mockResolvedValueOnce({
      success: false,
      branch: 'main',
      conflict: true,
      error: 'CONFLICT (content): Merge conflict in server/index.js',
    });
    const emit = vi.fn();

    const result = await updateApp({
      id: 'example-app',
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['example-app'],
    }, emit);

    expect(result.success).toBe(false);
    expect(result.steps).toEqual([expect.objectContaining({ step: 'git-pull', success: false })]);
    expect(emit).toHaveBeenCalledWith('git-pull', 'error', expect.stringContaining('Chief of Staff agent'));
    expect(mock.addTask).toHaveBeenCalledWith(
      expect.objectContaining({
        description: `Resolve git conflict in Example App at ${repo}`,
        app: 'example-app',
        priority: 'HIGH',
      }),
      'internal',
    );
    expect(mock.addTask.mock.calls[0][0].context).toContain('Merge conflict in server/index.js');
    // The conflict is upstream of every mutating step — nothing may run on a
    // checkout that is mid-rebase or carrying conflict markers.
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.restart).not.toHaveBeenCalled();
  });

  it('queues a CoS agent for a companion repository conflict', async () => {
    const companionRepo = join(repo, '..', 'example-companion');
    mock.updateDefaultBranch
      .mockResolvedValueOnce({ branch: 'main', output: 'Already up to date' })
      .mockResolvedValueOnce({ success: false, branch: 'main', conflict: true, error: 'CONFLICT (content): x' });
    const emit = vi.fn();

    const result = await updateApp({
      id: 'example-app',
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      companionRepoPaths: [companionRepo],
      pm2ProcessNames: ['example-app'],
    }, emit);

    expect(result.success).toBe(false);
    expect(emit).toHaveBeenCalledWith('git-pull:companion-1', 'error', expect.stringContaining('Chief of Staff agent'));
    // `app` routes the agent's workspace to the app's PRIMARY repoPath, so a
    // companion conflict must NOT claim it — the agent would land in a checkout
    // that isn't even conflicted. The absolute path steers it instead.
    expect(mock.addTask).toHaveBeenCalledWith(
      expect.objectContaining({
        description: `Resolve git conflict in Example App at ${companionRepo}`,
        app: null,
        context: expect.stringContaining(companionRepo),
      }),
      'internal',
    );
    expect(mock.restart).not.toHaveBeenCalled();
  });

  it('syncs a detected fork before pulling when the managed update requests it', async () => {
    const emit = vi.fn();
    const managed = { name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: [] };

    await updateApp(managed, emit, { syncFork: true });

    expect(mock.syncFork).toHaveBeenCalledWith(managed, { includeRuntimeBranch: true });
    expect(mock.syncFork.mock.invocationCallOrder[0]).toBeLessThan(mock.updateDefaultBranch.mock.invocationCallOrder[0]);
    expect(emit).toHaveBeenCalledWith(
      'git-sync-fork',
      'done',
      'Synced example-owner/example-app from example-org/example-app',
    );
  });

  it('passes the exact merged fork revision to the checkout verifier', async () => {
    const runtimeMerge = { source: 'main', target: 'portos', head: 'a'.repeat(40) };
    mock.syncFork.mockResolvedValueOnce({
      fullName: 'example-owner/example-app', source: 'example-org/example-app', runtimeMerge,
    });
    const managed = { name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: [] };

    await updateApp(managed, vi.fn(), { syncFork: true });

    expect(mock.updateDefaultBranch).toHaveBeenCalledWith(repo, { expectedRuntime: runtimeMerge });
  });

  it('does not pull or restart when GitHub refuses to merge the configured runtime branch', async () => {
    const conflict = Object.assign(new Error('Resolve the conflicting branches on GitHub, then retry.'), {
      code: 'FORK_RUNTIME_MERGE_CONFLICT',
    });
    mock.syncFork.mockRejectedValueOnce(conflict);
    const managed = { name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: ['example'] };

    await expect(updateApp(managed, vi.fn(), { syncFork: true })).rejects.toBe(conflict);
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.restart).not.toHaveBeenCalled();
  });

  it('hands PortOS\'s own update to the shared launcher and returns without awaiting update.sh', async () => {
    // PortOS is a managed app, so App Management updates route through here —
    // and update.sh's `pm2 delete` tree-kills the server that would be this
    // spawn's PPID parent, taking the script down mid-delete (#5976). The
    // shared launcher owns the detached spawn that survives it, the preflight
    // and the update lock; this path must not re-roll any of them, and must
    // not await a script that outlives the process awaiting it.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');
    await writeFile(join(repo, 'package.json'), JSON.stringify({ version: '2.56.0' }));
    const emit = vi.fn();

    const result = await updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['portos-server', 'portos-cos', 'portos-browser'],
    }, emit, { acknowledgeFork: true });

    expect(result).toMatchObject({ success: true, selfUpdateStarted: true });
    // `refresh`, because the git-pull step above already moved the checkout —
    // a reconcile's out-of-sync gate would only be re-asking whether that pull
    // happened. No `io`: App Management renders the run from `onStep`, and
    // mirroring the same frames onto portos:update:* would double the fan-out.
    expect(mock.startPortosSelfUpdate).toHaveBeenCalledWith({
      acknowledgeFork: true,
      acknowledgePersistentMindImageBackup: false,
      preflightAlreadyRun: true,
      mode: 'refresh',
      onStep: emit,
    });
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
    // Never "done": the script is still running, and claiming completion is
    // what let the Git tab clear its progress row mid-update.
    expect(emit).not.toHaveBeenCalledWith('app-update', 'done', expect.anything());
    expect(emit).toHaveBeenCalledWith(
      'app-update', 'running', 'PortOS update running — this process restarts as part of it',
    );
  });

  it('leaves the PM2 restart to update.sh instead of double-restarting PortOS', async () => {
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');
    const emit = vi.fn();

    const result = await updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['portos-server', 'portos-cos'],
    }, emit);

    expect(mock.restart).not.toHaveBeenCalled();
    expect(result.steps.some((step) => step.step === 'restart')).toBe(false);
    expect(emit).not.toHaveBeenCalledWith('restart', expect.anything(), expect.anything());
    // update.sh runs open-ui-in-browser.js itself once the ecosystem is back.
    expect(mock.dashboardOpen).not.toHaveBeenCalled();
  });

  it('surfaces a refused PortOS update instead of reporting success', async () => {
    // Only the LAUNCH is awaited, so the failures this path can still report
    // are the launcher's own refusals (preflight, the lock, a spawn that never
    // started) — not a step the script failed at after the process was gone.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 1\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 1\n');
    mock.startPortosSelfUpdate.mockRejectedValue(new Error('1 CoS agent is running'));

    await expect(updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['portos-server'],
    }, vi.fn())).rejects.toThrow('1 CoS agent is running');
  });

  it('propagates the shared launcher\'s "already in progress" refusal', async () => {
    // The atomic lock now lives in the launcher, shared with
    // POST /api/update/execute — the two entry points into update.sh must not
    // launch it concurrently, and this path must not swallow that refusal.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');
    mock.startPortosSelfUpdate.mockRejectedValue(new Error('Update already in progress'));

    await expect(updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['portos-server'],
    }, vi.fn())).rejects.toThrow(/already in progress/i);
  });

  it('still delegates when the record spells this checkout differently', async () => {
    // repoPath is user-editable and not force-synced, so a trailing slash or a
    // '..' segment is a realistic spelling — and treating it as "not this
    // checkout" would silently re-arm the attached spawn of #5976.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');

    await updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: `${repo}/client/..`,
      pm2ProcessNames: ['portos-server'],
    }, vi.fn());

    expect(mock.startPortosSelfUpdate).toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('does not delegate when the PortOS record points outside this checkout', async () => {
    // launchUpdate resolves update.sh from PATHS.root, not from the record —
    // delegating a record aimed elsewhere would run a different script than the
    // one the update was configured to run.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');
    mock.paths.root = join(repo, 'somewhere-else');

    await updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['portos-server'],
    }, vi.fn());

    expect(mock.startPortosSelfUpdate).not.toHaveBeenCalled();
    expect(mock.spawn).toHaveBeenCalled();
    expect(mock.restart).toHaveBeenCalledWith('portos-server', undefined);
    // PortOS cannot delete and recreate its own server mid-update.
    expect(mock.ecosystemRestart).not.toHaveBeenCalled();
  });

  it('keeps a non-PortOS app on the attached spawn and its own PM2 restart', async () => {
    // The detached launcher is PortOS-only — it hard-codes this checkout's
    // update script, which is not another app's update routine.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');

    await updateApp({
      id: 'example-managed-app',
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['example-app'],
    }, vi.fn());

    expect(mock.startPortosSelfUpdate).not.toHaveBeenCalled();
    expect(mock.spawn).toHaveBeenCalled();
    expect(mock.restart).toHaveBeenCalledWith('example-app', undefined);
    // Recreated from the pulled ecosystem config, so a changed launcher applies.
    expect(mock.ecosystemRestart).toHaveBeenCalledExactlyOnceWith('example-app', repo, undefined);
  });

  it('updates a stopped app\'s checkout without starting it', async () => {
    mock.runningNames.mockResolvedValue([]);
    const emit = vi.fn();

    const result = await updateApp({
      id: 'example-managed-app',
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      pm2ProcessNames: ['example-app'],
      pm2Home: '/example/pm2',
    }, emit);

    expect(result.success).toBe(true);
    expect(mock.runningNames).toHaveBeenCalledWith(['example-app'], '/example/pm2');
    expect(mock.updateDefaultBranch).toHaveBeenCalledWith(repo);
    expect(mock.restart).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('restart', 'skipped', expect.stringContaining('not running'));
    expect(result.steps).toContainEqual(expect.objectContaining({ step: 'restart', skipped: true }));
  });

  it('restarts only the processes that were running before the update began', async () => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { 'portos:update': 'example-update' } }));
    mock.runningNames.mockResolvedValueOnce(['example-ui']);

    await updateApp({ id: 'example-managed-app', name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: ['example-api', 'example-ui'] }, vi.fn());

    expect(mock.restart.mock.calls).toEqual([['example-ui', undefined]]);
    // Read before the routine runs, so a routine that stops its own processes
    // cannot turn a running app into a skipped restart.
    expect(mock.runningNames.mock.invocationCallOrder[0]).toBeLessThan(mock.updateDefaultBranch.mock.invocationCallOrder[0]);
    expect(mock.runningNames.mock.invocationCallOrder[0]).toBeLessThan(mock.spawn.mock.invocationCallOrder[0]);
  });

  it('honors a custom update command configured on the PortOS record', async () => {
    // Delegating here would silently run update.sh instead of what the user
    // configured, so the explicit command keeps the ordinary attached path.
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');

    await updateApp({
      id: 'portos-default',
      name: 'PortOS',
      type: 'express',
      repoPath: repo,
      updateCommand: 'npm run update',
      pm2ProcessNames: ['portos-server'],
    }, vi.fn());

    expect(mock.startPortosSelfUpdate).not.toHaveBeenCalled();
    expect(mock.spawn).toHaveBeenCalledWith('npm', ['run', 'update'], expect.objectContaining({ cwd: repo }));
    expect(mock.restart).toHaveBeenCalledWith('portos-server', undefined);
    // This path still restarts PortOS itself, so it still owns the dashboard
    // handoff — only the delegated one hands that to update.sh.
    expect(mock.dashboardOpen).toHaveBeenCalled();
    expect(mock.dashboardOpen.mock.invocationCallOrder[0]).toBeLessThan(mock.restart.mock.invocationCallOrder[0]);
  });

  it('passes a pinned commit to the self-updater, and refuses a routine that would pull the tip instead', async () => {
    await writeFile(join(repo, 'update.sh'), '#!/bin/sh\nexit 0\n');
    await writeFile(join(repo, 'update.ps1'), 'exit 0\n');
    const app = { id: 'portos-default', name: 'PortOS', type: 'express', repoPath: repo, pm2ProcessNames: ['portos-server'] };
    const targetCommit = 'a'.repeat(40);

    await updateApp(app, vi.fn(), { automatic: true, targetCommit });
    expect(mock.startPortosSelfUpdate).toHaveBeenCalledWith(expect.objectContaining({ mode: 'refresh', targetCommit }));

    mock.startPortosSelfUpdate.mockClear();
    const refused = await updateApp({ ...app, updateCommand: 'npm run update' }, vi.fn(), { automatic: true, targetCommit });
    expect(refused.success).toBe(false);
    expect(mock.startPortosSelfUpdate).not.toHaveBeenCalled();
    expect(mock.updateDefaultBranch).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('runs an explicit update command before restarting', async () => {
    const emit = vi.fn();
    const managed = {
      id: 'example-managed-app',
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      updateCommand: 'npm run update',
      pm2ProcessNames: ['example-app'],
    };

    const result = await updateApp(managed, emit);

    expect(result.success).toBe(true);
    expect(result.steps.some((step) => step.step === 'app-update' && step.success)).toBe(true);
    expect(mock.spawn).toHaveBeenCalledWith(
      'npm',
      ['run', 'update'],
      expect.objectContaining({ cwd: repo }),
    );
    const updateCall = mock.spawn.mock.invocationCallOrder[
      mock.spawn.mock.calls.findIndex((call) => call[0] === 'npm' && call[1]?.[1] === 'update')
    ];
    expect(updateCall).toBeLessThan(mock.restart.mock.invocationCallOrder[0]);
    expect(emit).toHaveBeenCalledWith('app-update', 'done', 'App update routine complete');
  });

  it('runs the dedicated package script when no explicit update command is configured', async () => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { 'portos:update': 'vite build' } }));
    const emit = vi.fn();

    await updateApp({ name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: [] }, emit);

    expect(mock.spawn).toHaveBeenCalledWith(
      'npm',
      ['run', 'portos:update'],
      expect.objectContaining({ cwd: repo }),
    );
    expect(emit).toHaveBeenCalledWith('app-update', 'done', 'App update routine complete');
  });

  it('recognizes a conventional repository update script', async () => {
    // The convention is platform-specific: a POSIX host looks for update.sh and
    // executes it directly, while Windows looks for update.ps1 and hands it to
    // powershell. Assert the shape for the host actually running the suite.
    const isWindows = process.platform === 'win32';
    const scriptName = isWindows ? 'update.ps1' : 'update.sh';
    const scriptPath = join(repo, scriptName);
    await writeFile(scriptPath, isWindows ? 'exit 0\n' : '#!/bin/sh\nexit 0\n');
    const emit = vi.fn();

    await updateApp({ name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: [] }, emit);

    expect(mock.spawn).toHaveBeenCalledWith(
      isWindows ? 'powershell' : scriptPath,
      isWindows ? ['-ExecutionPolicy', 'Bypass', '-File', scriptPath] : [],
      expect.objectContaining({ cwd: repo }),
    );
  });

  it('defaults to checkout update and restart without guessing package lifecycle steps', async () => {
    const emit = vi.fn();

    await updateApp({ name: 'Example App', type: 'express', repoPath: repo, pm2ProcessNames: [] }, emit);

    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.updateDefaultBranch).toHaveBeenCalledWith(repo);
    expect(emit).not.toHaveBeenCalledWith('app-update', expect.anything(), expect.anything());
  });

  it('refuses a disallowed update command before restarting', async () => {
    const emit = vi.fn();

    await expect(updateApp({
      name: 'Example App',
      type: 'express',
      repoPath: repo,
      updateCommand: 'rm -rf /',
      pm2ProcessNames: ['example-app'],
    }, emit)).rejects.toThrow(/Update command is not allowed/);

    expect(mock.restart).not.toHaveBeenCalled();
  });
});

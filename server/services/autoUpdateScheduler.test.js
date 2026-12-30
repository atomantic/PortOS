import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  watch: vi.fn(),
  git: vi.fn(),
  settings: vi.fn(),
  settingsWithStatus: vi.fn(),
  processing: vi.fn(),
  selfUpdate: vi.fn(),
  appUpdate: vi.fn(),
  prepareRepo: vi.fn(),
  readRepo: vi.fn(),
  queueRepair: vi.fn(),
  fingerprint: vi.fn(),
  status: vi.fn(),
  gateState: vi.fn(),
  recordRuntime: vi.fn(),
  schedule: vi.fn(),
  cancel: vi.fn(),
  reconcilePending: vi.fn(),
  bootCommit: vi.fn(),
  gh: vi.fn(),
  origin: vi.fn(),
  anonymous: vi.fn(),
}));
vi.mock('./github/github.js', () => ({ execGh: deps.gh }));
vi.mock('../lib/gitRemote.js', () => ({ getOriginInfo: deps.origin }));
vi.mock('../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: deps.anonymous }));
vi.mock('../../scripts/lib/dependencyReconcile.js', () => ({ isDependencyReconcilePending: deps.reconcilePending }));

vi.mock('../lib/fsWatcher.js', () => ({ watchPaths: deps.watch }));
vi.mock('../lib/execGit.js', () => ({ execGit: deps.git }));

vi.mock('./eventScheduler.js', () => ({ schedule: deps.schedule, cancel: deps.cancel }));
vi.mock('./settings.js', () => ({
  getSettings: deps.settings,
  getSettingsWithStatus: deps.settingsWithStatus,
  settingsEvents: { on: vi.fn(), emit: vi.fn() },
}));
vi.mock('./activeProcessing.js', () => ({ getSystemActivity: deps.processing }));
vi.mock('./portosSelfUpdate.js', () => ({ startPortosSelfUpdate: deps.selfUpdate }));
vi.mock('./appUpdateRunner.js', () => ({ runAppUpdate: deps.appUpdate }));
vi.mock('./updateRepoReadiness.js', () => ({
  checkUpdateRepoReadiness: deps.readRepo,
  prepareUpdateRepo: deps.prepareRepo,
  queueRepoRepairTask: deps.queueRepair,
  readRepoRepairFingerprint: deps.fingerprint,
}));
vi.mock('./installState.js', () => ({ getBootCommit: deps.bootCommit }));
vi.mock('./updateChecker.js', () => ({
  getUpdateStatus: deps.status,
  getAutoUpdateGateState: deps.gateState,
  recordAutoUpdateRuntime: deps.recordRuntime,
}));

const { startAutoUpdateScheduler, runAutoUpdateTick, syncAutoUpdateSchedule, updateBaselineAt, repairDispatchDue, __resetAutoUpdateSchedulerForTests } =
  await import('./autoUpdateScheduler.js');

const { __resetCiPassedCommitForTests } = await import('./ciPassedCommit.js');
const { noteSystemActivity, resetSystemActivityNotifyForTests } = await import('./systemActivityNotify.js');

const GREEN = 'b'.repeat(40);
const LOCAL_TIP = 'c'.repeat(40);
const ciRuns = (sha) => JSON.stringify({ total_count: sha ? 1 : 0, workflow_runs: sha ? [{ head_sha: sha }] : [] });
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const idleSnapshot = { activity: { idle: true, blockers: [] } };
// A checkout state first seen long enough ago that a repair may be queued for it.
const settled = () => ({ fingerprint: 'state-a', since: iso(Date.now() - HOUR) });

// What `git log HEAD..origin/main` and `git show origin/main:package.json` report.
function incomingMain(args, { messages = ['fix: keep the cooldown\n'], version = '9.1.0' } = {}) {
  if (args[0] === 'log') return { exitCode: 0, stdout: messages.map(message => `${message}\x1e`).join('\n') };
  if (args[0] === 'show') return { exitCode: 0, stdout: JSON.stringify({ version }) };
  // The green commit is on origin/main and HEAD lacks it.
  if (args[0] === 'merge-base') return { exitCode: args[3] === 'HEAD' ? 1 : 0, stdout: '' };
  if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${LOCAL_TIP}\n` };
  return { exitCode: 0, stdout: '' };
}
const readyVerdict = { ready: true, needsAgent: false, behind: 3, defaultBranch: 'main', reasons: [], repairable: [] };

beforeEach(() => {
  __resetAutoUpdateSchedulerForTests();
  Object.values(deps).forEach((mock) => mock.mockReset());
  deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'release', minIntervalHours: 6 } });
  // getSettingsWithStatus defaults to wrapping getSettings as a clean read
  // (`corrupt: false`) — corrupt-read tests override it directly.
  deps.settingsWithStatus.mockImplementation(async () => ({ corrupt: false, settings: await deps.settings() }));
  deps.gateState.mockResolvedValue({
    runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null, repairQueuedAt: null },
    lastUpdateResult: null,
    updateInProgress: false,
  });
  deps.recordRuntime.mockResolvedValue({});
  deps.status.mockResolvedValue({
    currentVersion: '9.0.0',
    updateAvailable: true,
    latestRelease: { version: '9.9.9' },
    installState: { outOfSync: false },
  });
  deps.git.mockImplementation(async (args) => incomingMain(args));
  deps.readRepo.mockResolvedValue(readyVerdict);
  deps.fingerprint.mockResolvedValue('state-a');
  deps.prepareRepo.mockResolvedValue({ verdict: readyVerdict, actions: [] });
  deps.processing.mockResolvedValue(idleSnapshot);
  deps.selfUpdate.mockResolvedValue({ started: true, tag: 'v9.9.9' });
  deps.appUpdate.mockResolvedValue({ ok: true });
  deps.reconcilePending.mockReturnValue(false);
  __resetCiPassedCommitForTests();
  deps.origin.mockResolvedValue({ hasOrigin: true, isGithub: true, owner: 'example-owner', repo: 'example-repo' });
  deps.gh.mockResolvedValue(ciRuns(GREEN));
  deps.anonymous.mockRejectedValue(new Error('fetch failed'));
});

describe('automatic update dispatch', () => {
  // The whole design constraint: an automatic update must be the SAME action
  // the matching button performs, through the same service — not a second
  // implementation that could drift from the preflights and the launch rules.
  it('runs the release channel through the Update page launcher', async () => {
    const io = recordingOperatorIo();
    await expect(runAutoUpdateTick({ io })).resolves.toMatchObject({ ran: true, channel: 'release' });
    expect(deps.selfUpdate).toHaveBeenCalledWith({ io, mode: 'release', automatic: true });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it('runs the main channel through the App Management update runner', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
    const io = recordingOperatorIo();
    await expect(runAutoUpdateTick({ io })).resolves.toMatchObject({ ran: true, channel: 'main' });
    expect(deps.appUpdate).toHaveBeenCalledWith({ io, appId: 'portos-default', automatic: true, targetCommit: GREEN });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  // Stamped at the LAUNCH, not at a completion this process does not live to
  // see — update.sh pm2-deletes the server partway through, and a restart that
  // lands before the result is recorded would otherwise fire a second update.
  it('records the run at launch time', async () => {
    await runAutoUpdateTick({ io: {} });
    expect(deps.recordRuntime).toHaveBeenCalledWith(expect.objectContaining({ lastRunAt: expect.any(String) }));
  });

  // The cooldown is stamped off this answer, so an update that did not run must
  // not report one — otherwise one failed dispatch suppresses every retry for
  // the whole interval while nothing has happened.
  it('does not start the cooldown when the update failed to run', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
    deps.appUpdate.mockResolvedValue({ ok: false, reason: 'failed', message: 'the update did not complete' });
    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'launch-failed' });
    expect(deps.recordRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ lastRunAt: expect.any(String) }));
  });
});

describe('automatic update gates', () => {
  describe('reconcile locally advanced main during cooldown', () => {
    const currentCommit = 'a'.repeat(40);
    beforeEach(() => {
      deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
      deps.gateState.mockResolvedValue({
        runtime: { armedAt: iso(Date.now() - 48 * HOUR) },
        lastUpdateResult: { success: true, completedAt: iso(Date.now() - HOUR) },
        updateInProgress: false,
      });
      deps.bootCommit.mockReturnValue('b'.repeat(40));
      deps.git.mockResolvedValue({ exitCode: 0, stdout: currentCommit });
      deps.status.mockResolvedValue({ installState: { currentCommit, runningStaleCode: true, outOfSync: true } });
      deps.readRepo.mockResolvedValue({ ...readyVerdict, branch: 'main' });
    });

    it('pins the already-checked-out commit and does not fetch or prepare the repository', async () => {
      const io = recordingOperatorIo();
      await expect(runAutoUpdateTick({ io })).resolves.toMatchObject({ ran: true, channel: 'main' });
      expect(deps.readRepo).toHaveBeenCalledExactlyOnceWith({ fetch: false });
      expect(deps.selfUpdate).toHaveBeenCalledExactlyOnceWith({ io, automatic: true, mode: 'reconcile', localHead: currentCommit });
      expect(deps.appUpdate).not.toHaveBeenCalled();
      expect(deps.prepareRepo).not.toHaveBeenCalled();
    });

    it('stops the repair settle clock when it reads a blocked checkout', async () => {
      const state = await deps.gateState();
      deps.gateState.mockResolvedValue({ ...state, runtime: { ...state.runtime, repairSettle: settled() } });
      deps.readRepo.mockResolvedValue({ ...readyVerdict, ready: false, branch: 'main' });
      await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'repo-not-ready' });
      expect(deps.recordRuntime).toHaveBeenCalledWith({ repairSettle: null });
    });

    it('does not inspect or launch a healthy unchanged checkout', async () => {
      deps.bootCommit.mockReturnValue(currentCommit);
      await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
      expect(deps.status).not.toHaveBeenCalled();
      expect(deps.selfUpdate).not.toHaveBeenCalled();
    });

    it('does not reconcile a branch switch without a forward advance', async () => {
      deps.status.mockResolvedValue({ installState: { currentCommit, runningStaleCode: false, outOfSync: true } });
      await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
      expect(deps.selfUpdate).not.toHaveBeenCalled();
    });

    it('defers repair while there is executing work', async () => {
      deps.processing.mockResolvedValue({ activity: { blockers: [{ kind: 'media-running:video', label: 'Rendering' }] } });
      await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'busy' });
      expect(deps.selfUpdate).not.toHaveBeenCalled();
    });

    it('does not repeat a recent failed update on each scheduler tick', async () => {
      const state = await deps.gateState();
      deps.gateState.mockResolvedValue({ ...state, lastUpdateResult: { success: false, completedAt: iso(Date.now() - 120_000) } });
      await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
      expect(deps.status).not.toHaveBeenCalled();
      expect(deps.selfUpdate).not.toHaveBeenCalled();
    });
  });

  it('logs cooldown by reason while persisting every changing detail', async () => {
    const start = Date.now();
    const baseline = start - (6 * HOUR - 10 * 60_000);
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(baseline), lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (let minute = 0; minute < 10; minute += 1) {
        vi.setSystemTime(start + minute * 60_000);
        await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
      }
      const skipWrites = deps.recordRuntime.mock.calls
        .map(([patch]) => patch.lastSkip)
        .filter(Boolean);
      expect(skipWrites).toHaveLength(10);
      expect(skipWrites.map(({ detail }) => detail)).toEqual([
        '10 minute(s) left of the 6h minimum interval',
        '9 minute(s) left of the 6h minimum interval',
        '8 minute(s) left of the 6h minimum interval',
        '7 minute(s) left of the 6h minimum interval',
        '6 minute(s) left of the 6h minimum interval',
        '5 minute(s) left of the 6h minimum interval',
        '4 minute(s) left of the 6h minimum interval',
        '3 minute(s) left of the 6h minimum interval',
        '2 minute(s) left of the 6h minimum interval',
        '1 minute(s) left of the 6h minimum interval',
      ]);
      expect(logSpy).toHaveBeenCalledTimes(1);

      deps.gateState.mockResolvedValue({ runtime: { armedAt: iso(baseline) }, updateInProgress: true });
      await runAutoUpdateTick({ io: {} });
      expect(logSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      logSpy.mockRestore();
    }
  });

  it('preserves durable queued work rather than requiring the backlog to drain', async () => {
    deps.processing.mockResolvedValue({ activity: { idle: false, blockers: [
      { kind: 'media-queued:video', label: '2 video renders queued', count: 2 },
      { kind: 'agents-queued', label: '1 CoS task queued', count: 1 },
      { kind: 'mind-queued', label: '1 message queued', count: 1 },
    ] } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(deps.selfUpdate).toHaveBeenCalledWith(expect.objectContaining({ automatic: true }));
  });
  it('waits for a film batch, also between two of its shots', async () => {
    deps.processing.mockResolvedValue({ activity: { idle: false, blockers: [{ kind: 'render-queued:film', label: '3 film jobs queued', count: 3 }] } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy', detail: '3 film jobs queued' });
  });
  it('does nothing while the feature is off', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: false } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'disabled' });
    expect(deps.gateState).not.toHaveBeenCalled();
  });

  // The cooldown rejects 71 of every 72 ticks at the default interval, and
  // `getUpdateStatus()` walks every file under client/src — so it must not be
  // paid before the gate that discards it.
  it('waits out the minimum interval without reading the update status', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: null, lastRunAt: iso(Date.now() - 2 * HOUR) },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(deps.status).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  // A user who updated manually an hour ago has reset the clock; an automatic
  // update queued behind that would restart the install for nothing.
  it('measures the interval from a manual update too', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null },
      lastUpdateResult: { completedAt: iso(Date.now() - HOUR) },
      updateInProgress: false,
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
  });

  it('stands down while actual work is running', async () => {
    deps.processing.mockResolvedValue({
      activity: { idle: false, blockers: [{ kind: 'media-running:video', label: '2 video renders running', count: 2 }] },
    });
    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'busy', detail: '2 video renders running' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  // An unreadable activity snapshot is not an idle one — the tick must not fall
  // through to a restart because the check itself failed.
  it('stands down when the activity snapshot cannot be read', async () => {
    deps.processing.mockRejectedValue(new Error('unreadable'));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'activity-unknown' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  it('does not restart the install when there is nothing to update to', async () => {
    deps.status.mockResolvedValue({
      updateAvailable: false, latestRelease: { version: '1.0.0' }, installState: { outOfSync: false },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'up-to-date' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  it('updates on the main channel only while origin is actually ahead', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
    deps.readRepo.mockResolvedValue({ ...readyVerdict, behind: 0 });
    deps.status.mockResolvedValue({
      updateAvailable: true, latestRelease: { version: '9.9.9' }, installState: { outOfSync: false },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'up-to-date' });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it('updates an up-to-date main checkout when a lockfile-driven dependency reconcile is pending (#17511)', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
    deps.readRepo.mockResolvedValue({ ...readyVerdict, behind: 0 });
    deps.reconcilePending.mockReturnValue(true);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true, channel: 'main' });
    expect(deps.appUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('breaking upgrade gate', () => {
  const useMain = () => deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });

  it('leaves a major release for a human who has read its notes', async () => {
    deps.status.mockResolvedValue({ currentVersion: '2.141.0', updateAvailable: true, latestRelease: { version: '3.0.0' }, installState: { outOfSync: false } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'major-release', detail: expect.stringContaining('v3.0.0 is a major release') });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
    expect(deps.prepareRepo).not.toHaveBeenCalled();
  });

  it('still takes a minor release unattended', async () => {
    deps.status.mockResolvedValue({ currentVersion: '2.141.0', updateAvailable: true, latestRelease: { version: '2.142.0' }, installState: { outOfSync: false } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(deps.selfUpdate).toHaveBeenCalledTimes(1);
  });

  it('refuses when the running version cannot be read', async () => {
    deps.status.mockResolvedValue({ updateAvailable: true, latestRelease: { version: '2.142.0' }, installState: { outOfSync: false } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'version-unknown' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  it('stops main at incoming commits that mark a breaking change', async () => {
    useMain();
    deps.git.mockImplementation(async (args) => incomingMain(args, {
      messages: ['fix: keep the cooldown\n', 'feat!: retire the example integration\n\nBREAKING CHANGE: its data is deleted.\n'],
    }));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'breaking-change', detail: expect.stringContaining('1 incoming commit(s)') });
    expect(deps.appUpdate).not.toHaveBeenCalled();
    expect(deps.git).toHaveBeenCalledWith(['log', '--format=%B%x1e', `HEAD..${GREEN}`], expect.any(String), { ignoreExitCode: true });
  });

  it('stops main when origin is already on the next major version', async () => {
    useMain();
    deps.git.mockImplementation(async (args) => incomingMain(args, { version: '10.0.0' }));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'major-release' });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it('refuses main when the incoming range cannot be read', async () => {
    useMain();
    deps.git.mockImplementation(async (args) => (args[0] === 'log' ? { exitCode: 128, stdout: '' } : incomingMain(args)));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'breaking-check-unavailable' });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });
});

describe('main channel installs the newest commit CI passed', () => {
  beforeEach(() => deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } }));

  const launched = () => deps.appUpdate.mock.calls[0]?.[0];
  const contains = (heldByHead, onOrigin = 0) => deps.git.mockImplementation(async (args) => (args[0] === 'merge-base'
    ? { exitCode: args[3] === 'HEAD' ? heldByHead : onOrigin, stdout: '' }
    : incomingMain(args)));
  const ghError = (message, fields) => Object.assign(new Error(message), fields);
  const notFound = ghError('gh: Not Found (HTTP 404)', { ghExitCode: 1, ghStderr: 'gh: Not Found (HTTP 404)' });
  const answer = (status, body) => ({ status, ok: status === 200, text: async () => body });

  it('updates to exactly the newest successful push run on the default branch', async () => {
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true, detail: `${GREEN.slice(0, 10)}, the newest commit CI passed` });
    expect(launched().targetCommit).toBe(GREEN);
    expect(deps.gh).toHaveBeenCalledWith(['api', '--hostname', 'github.com',
      'repos/example-owner/example-repo/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1',
    ], expect.any(Number), { backoffKey: 'auto-update-ci' });
    expect(deps.git).toHaveBeenCalledWith(['merge-base', '--is-ancestor', GREEN, 'refs/remotes/origin/main'], expect.any(String), { ignoreExitCode: true });
  });

  it.each([[2, '2 newer commits wait for CI'], [1, '1 newer commit waits for CI']])('waits when the checkout already has that commit (%i behind)', async (behind, detail) => {
    deps.readRepo.mockResolvedValue({ ...readyVerdict, behind });
    contains(0);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'waiting-for-ci', detail });
    expect(deps.appUpdate).not.toHaveBeenCalled();
    expect(deps.recordRuntime).toHaveBeenCalledWith({ lastSkip: expect.objectContaining({ reason: 'waiting-for-ci', detail }) });
  });

  it('repairs an out-of-sync install without moving past the checked-out commit', async () => {
    contains(0);
    deps.status.mockResolvedValue({ currentVersion: '9.0.0', installState: { outOfSync: true } });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(launched().targetCommit).toBe(LOCAL_TIP);
  });

  it('pins a repair run on a checkout with nothing to pull, without asking CI', async () => {
    deps.readRepo.mockResolvedValue({ ...readyVerdict, behind: 0 });
    deps.reconcilePending.mockReturnValue(true);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(launched().targetCommit).toBe(LOCAL_TIP);
    expect(deps.gh).not.toHaveBeenCalled();
  });

  it('says that CI failed when nothing newer can be installed until it passes', async () => {
    contains(0);
    const red = 'd'.repeat(40);
    deps.gh.mockImplementation(async ([, , , path]) => (path.includes('status=completed')
      ? JSON.stringify({ total_count: 1, workflow_runs: [{ head_sha: red, conclusion: 'failure' }] }) : ciRuns(GREEN)));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({
      ran: false, reason: 'waiting-for-ci', detail: `3 newer commits wait for CI. CI failed on ${red.slice(0, 10)}, so they wait until a newer commit passes`,
    });
  });

  it.each([
    ['a firewall blocks gh', ghError('gh', { ghExitCode: 1, ghStderr: 'error connecting to api.github.com: bad file descriptor' }), /outbound firewall.*allow the gh binary/],
    ['the account may not read Actions', ghError('gh', { ghExitCode: 1, ghStderr: 'gh: Resource not accessible by personal access token (HTTP 403)' }), /may not read GitHub Actions/],
    ['gh is missing', ghError('spawn gh ENOENT', { code: 'ENOENT' }), /Install the GitHub CLI/],
    ['the account cannot see the repository', notFound, /not visible to the gh account/],
  ])('names the cause and the remedy when %s', async (_, failure, remedy) => {
    deps.gh.mockRejectedValue(failure);
    const detail = expect.stringMatching(remedy);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'ci-check-unavailable', detail });
    // Later checks fail in the gh backoff, which no longer says why.
    if (failure !== notFound) deps.gh.mockRejectedValue(ghError('backing off', { code: 'GH_BACKOFF_ACTIVE' }));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ detail });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no successful push run', () => deps.gh.mockResolvedValue(ciRuns(null))],
    ['a repository gh can see has no CI workflow', () => deps.gh.mockRejectedValueOnce(notFound).mockResolvedValue('{}')],
    ['origin is not on GitHub', () => deps.origin.mockResolvedValue({ hasOrigin: true, isGithub: false })],
  ])('follows origin/main when %s', async (_, arrange) => {
    arrange();
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true, detail: '3 commit(s) behind origin/main' });
    expect(launched()).not.toHaveProperty('targetCommit');
  });

  it.each([
    ['the call failed', () => deps.gh.mockRejectedValue(ghError('HTTP 502', { ghExitCode: 1, ghStderr: 'gh: Bad Gateway (HTTP 502)' }))],
    ['gh is backing off after a signed-in failure', () => deps.gh.mockRejectedValue(ghError('backing off', { code: 'GH_BACKOFF_ACTIVE' }))],
    ['the answer is not JSON', () => deps.gh.mockResolvedValue('<html>')],
    ['the answer has no run list', () => deps.gh.mockResolvedValue('{}')],
    ['the run list is empty but counts runs', () => deps.gh.mockResolvedValue('{"total_count":4,"workflow_runs":[]}')],
    ['the commit is too short', () => deps.gh.mockResolvedValue(ciRuns('b'.repeat(39)))],
    ['the commit looks like an option', () => deps.gh.mockResolvedValue(ciRuns('--upload-pack=example'))],
    ['the origin remote cannot be read', () => deps.origin.mockRejectedValue(new Error('git timed out'))],
    ['the commit is not on origin/main', () => contains(1, 1)],
    ['the commit is unknown locally', () => contains(1, 128)],
    ['HEAD cannot be compared', () => contains(128)],
  ])('stands down when %s', async (_, arrange) => {
    arrange();
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'ci-check-unavailable' });
    expect(deps.appUpdate).not.toHaveBeenCalled();
    expect(deps.prepareRepo).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', ghError('spawn gh ENOENT', { code: 'ENOENT' })],
    ['signed out', ghError('auth', { ghExitCode: 4, ghStderr: 'To get started with GitHub CLI, please run:  gh auth login' })],
    ['blocked by a firewall', ghError('gh', { ghExitCode: 1, ghStderr: 'dial tcp: connect: bad file descriptor' })],
  ])('reads anonymously while gh is %s, including through the gh backoff', async (_, failure) => {
    deps.gh.mockRejectedValueOnce(failure).mockRejectedValue(ghError('backing off', { code: 'GH_BACKOFF_ACTIVE' }));
    deps.anonymous.mockResolvedValue(answer(200, ciRuns(GREEN)));
    await runAutoUpdateTick({ io: {} });
    await runAutoUpdateTick({ io: {} });
    expect(deps.appUpdate.mock.calls.map(([call]) => call.targetCommit)).toEqual([GREEN, GREEN]);
    expect(deps.anonymous.mock.calls[0][0]).toBe('https://api.github.com/repos/example-owner/example-repo/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1');
    expect(deps.anonymous.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
  });

  it('stands down during a known GitHub quota wait without an anonymous retry', async () => {
    const retryAt = Date.now() + 60_000;
    deps.gh.mockRejectedValue(ghError('Waiting for GitHub quota', { code: 'GITHUB_QUOTA_WAIT', retryAt }));
    deps.anonymous.mockResolvedValue(answer(200, ciRuns(GREEN)));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'ci-check-unavailable', detail: expect.stringContaining('quota') });
    expect(deps.anonymous).not.toHaveBeenCalled();
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['is rate limited', () => deps.anonymous.mockResolvedValue(answer(403, '{}'))],
    ['cannot be reached', () => deps.anonymous.mockRejectedValue(new Error('fetch failed'))],
  ])('stands down when the anonymous read %s', async (_, arrange) => {
    deps.gh.mockRejectedValue(ghError('spawn gh ENOENT', { code: 'ENOENT' }));
    arrange();
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'ci-check-unavailable' });
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  it('follows origin/main after an anonymous 404 only when the repository is public', async () => {
    deps.gh.mockRejectedValue(ghError('spawn gh ENOENT', { code: 'ENOENT' }));
    deps.anonymous.mockResolvedValue(answer(404, '{}'));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'ci-check-unavailable', detail: expect.stringContaining('without signing in') });
    deps.anonymous.mockResolvedValueOnce(answer(404, '{}')).mockResolvedValue(answer(200, '{}'));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(launched()).not.toHaveProperty('targetCommit');
  });

  it('is not held back by a breaking commit newer than the one CI passed', async () => {
    deps.git.mockImplementation(async (args) => incomingMain(args, args.includes(`HEAD..${GREEN}`) || args[1] === `${GREEN}:package.json`
      ? {}
      : { messages: ['feat!: retire the example integration\n'], version: '10.0.0' }));
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(launched().targetCommit).toBe(GREEN);
  });
});

describe('checkout readiness gate', () => {
  const notReady = {
    ready: false, needsAgent: true, behind: 3, defaultBranch: 'main',
    summary: 'the working tree has uncommitted changes',
    reasons: ['uncommitted-changes'], repairable: [],
  };
  const gate = (runtime) => ({
    runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null, repairQueuedAt: null, ...runtime },
    lastUpdateResult: null,
    updateInProgress: false,
  });
  beforeEach(() => { deps.gateState.mockResolvedValue(gate({ repairSettle: settled() })); });

  it('refuses to update a checkout that is not clean on the default branch', async () => {
    deps.readRepo.mockResolvedValue(notReady);
    deps.queueRepair.mockResolvedValue({ id: 'task-1' });
    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'repo-not-ready' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  // The repairs run `git checkout` in the PRIMARY checkout. Doing that before
  // the idle gate would branch-jack a live `useWorktree: false` CoS agent, so
  // nothing may be written until the install is proven idle.
  it('never writes to the checkout before the idle gate passes', async () => {
    deps.processing.mockResolvedValue({ activity: { idle: false, blockers: [{ label: '1 CoS agent running' }] } });
    deps.readRepo.mockResolvedValue({ ...readyVerdict, ready: false, needsAgent: false, repairable: ['checkout-default'] });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });
    expect(deps.prepareRepo).not.toHaveBeenCalled();
  });

  it('repairs a mechanically-fixable checkout after the idle gate, without an agent', async () => {
    deps.readRepo.mockResolvedValue({ ...readyVerdict, ready: false, needsAgent: false, repairable: ['checkout-default'] });
    deps.prepareRepo.mockResolvedValue({ verdict: readyVerdict, actions: ['switched to main'] });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(deps.queueRepair).not.toHaveBeenCalled();
    expect(deps.prepareRepo).toHaveBeenCalledTimes(1);
  });

  it('queues an agent only for what no script may safely repair', async () => {
    deps.readRepo.mockResolvedValue(notReady);
    deps.queueRepair.mockResolvedValue({ id: 'task-1' });
    await runAutoUpdateTick({ io: {} });
    expect(deps.queueRepair).toHaveBeenCalledTimes(1);
    expect(deps.prepareRepo).not.toHaveBeenCalled();
  });

  // #27921: a refused origin fetch is an outage, not a checkout problem. No
  // agent for it, no launch, no cooldown stamp, and no "up to date" claim.
  it('stands down as fetch-failed without queuing a repair, launching, or stamping lastRunAt', async () => {
    deps.readRepo.mockResolvedValue({ ready: false, needsAgent: false, reasons: ['fetch-failed'], summary: 'could not fetch from origin', repairable: [], ahead: null, behind: null });
    deps.queueRepair.mockResolvedValue({ id: 'task-1' });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'fetch-failed' });
    expect(deps.recordRuntime).toHaveBeenCalledWith({ lastSkip: expect.objectContaining({ reason: 'fetch-failed', detail: 'could not fetch from origin' }) });
    expect(deps.recordRuntime).toHaveBeenCalledWith({ repairSettle: null });
    expect(deps.queueRepair).not.toHaveBeenCalled();
    expect(deps.prepareRepo).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();
    expect(deps.recordRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ lastRunAt: expect.any(String) }));
  });

  it('leaves the agent unqueued when the user switched that off', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, minIntervalHours: 6, resolveBlockersWithAgent: false } });
    deps.readRepo.mockResolvedValue(notReady);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ reason: 'repo-not-ready' });
    expect(deps.queueRepair).not.toHaveBeenCalled();
  });

  // #12227: a live owner makes the repair agent stand down, so dispatching it
  // would only burn the cooldown. Defer, and repair on the first tick after
  // the owners release the checkout.
  describe('active checkout owners', () => {
    const owned = { ...notReady, reasons: ['agent-at-work', 'unpushed-commits'], summary: 'a CoS agent is working in this checkout' };

    it('neither queues a repair nor stamps the cooldown while an agent holds the checkout', async () => {
      deps.readRepo.mockResolvedValue(owned);
      deps.queueRepair.mockResolvedValue({ id: 'task-1' });
      await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'repo-not-ready' });
      expect(deps.queueRepair).not.toHaveBeenCalled();
      expect(deps.recordRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ repairQueuedAt: expect.any(String) }));
      expect(deps.prepareRepo).not.toHaveBeenCalled();
      expect(deps.selfUpdate).not.toHaveBeenCalled();
    });

    it('does not dispatch repair or update when agent ownership is unreadable', async () => {
      deps.readRepo.mockResolvedValue({ ...owned, reasons: ['agent-check-unreadable', 'unpushed-commits'] });
      await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'repo-not-ready' });
      expect(deps.queueRepair).not.toHaveBeenCalled();
      expect(deps.appUpdate).not.toHaveBeenCalled();
    });

    it('dispatches exactly one repair once ownership clears, then honours the cooldown', async () => {
      deps.queueRepair.mockResolvedValue({ id: 'task-1' });
      deps.readRepo.mockResolvedValue(owned);
      await runAutoUpdateTick({ io: {} });
      expect(deps.queueRepair).not.toHaveBeenCalled();

      deps.readRepo.mockResolvedValue({ ...notReady, reasons: ['unpushed-commits'] });
      deps.gateState.mockResolvedValue(gate({ repairSettle: settled() }));
      await runAutoUpdateTick({ io: {} });
      expect(deps.queueRepair).toHaveBeenCalledTimes(1);
      const [[{ repairQueuedAt }]] = deps.recordRuntime.mock.calls.filter(([patch]) => typeof patch.repairQueuedAt === 'string');

      deps.queueRepair.mockClear();
      deps.gateState.mockResolvedValue({
        runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null, repairQueuedAt, repairSettle: settled() },
        lastUpdateResult: null,
        updateInProgress: false,
      });
      await runAutoUpdateTick({ io: {} });
      expect(deps.queueRepair).not.toHaveBeenCalled();
    });
  });

  // The core regression (#7468): a repair agent that stands down without
  // fixing the tree must not be re-queued every 5-minute tick forever.
  // `addTask`'s dedup only holds while that task stays open, and
  // `agentFinalization` marks it `completed` regardless of whether the
  // checkout ended up clean — so nothing but the `repairQueuedAt` gate can
  // bound the re-dispatch. Still `repo-not-ready`, not `cooldown` — the
  // update-cooldown reason must not be reused here (see next test).
  it('does not queue a second repair agent on the tick after the first one completed', async () => {
    deps.readRepo.mockResolvedValue(notReady);
    deps.queueRepair.mockResolvedValue({ id: 'task-1' });

    await runAutoUpdateTick({ io: {} });
    expect(deps.queueRepair).toHaveBeenCalledTimes(1);
    const stampCalls = deps.recordRuntime.mock.calls.filter(([patch]) => typeof patch.repairQueuedAt === 'string');
    expect(stampCalls).toHaveLength(1);
    const [[{ repairQueuedAt }]] = stampCalls;

    // The repair task is done by the next tick (whether or not it fixed
    // anything, same as agentFinalization marking it `completed` either way),
    // but the checkout is STILL not ready, so the repair-dispatch gate above
    // is what has to hold, not the update cooldown.
    deps.queueRepair.mockClear();
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null, repairQueuedAt, repairSettle: settled() },
      lastUpdateResult: null,
      updateInProgress: false,
    });

    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'repo-not-ready' });
    expect(deps.queueRepair).not.toHaveBeenCalled();
  });

  // The bug the reviewer of the first draft of this fix caught: folding the
  // repair-dispatch timestamp into the UPDATE cooldown would mean a checkout
  // the repair agent fixes in minutes still can't update for the rest of the
  // interval. It must update on the very next idle tick instead.
  it('updates on the next tick once the repair agent actually fixed the checkout', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null, repairQueuedAt: iso(Date.now() - 60_000) },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.readRepo.mockResolvedValue(readyVerdict);

    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: true });
    expect(deps.queueRepair).not.toHaveBeenCalled();
  });

  // A failed enqueue (`queueRepoRepairTask` returns null on its own caught
  // error) must not stamp the gate — otherwise one failed dispatch locks out
  // every retry for the whole cooldown window while nothing was queued.
  it('does not stamp the repair gate when the enqueue itself failed', async () => {
    deps.readRepo.mockResolvedValue(notReady);
    deps.queueRepair.mockResolvedValue(null);

    await runAutoUpdateTick({ io: {} });
    expect(deps.recordRuntime).not.toHaveBeenCalledWith(expect.objectContaining({ repairQueuedAt: expect.any(String) }));
  });
});

describe('checkout repair waits for a checkout that stopped changing', () => {
  const MINUTE = 60_000;
  const blocked = { ready: false, needsAgent: true, behind: 0, defaultBranch: 'main', reasons: ['uncommitted-changes'], repairable: [] };
  let runtime;
  let clock;
  // One scheduler tick `minutes` after the first.
  const tickAt = (minutes) => {
    vi.setSystemTime(clock + minutes * MINUTE);
    return runAutoUpdateTick({ io: {} });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clock = Date.parse('2026-01-01T00:00:00Z');
    vi.setSystemTime(clock);
    runtime = { armedAt: iso(clock - 48 * HOUR) };
    deps.gateState.mockImplementation(async () => ({ runtime: { ...runtime }, lastUpdateResult: null, updateInProgress: false }));
    deps.recordRuntime.mockImplementation(async (patch) => Object.assign(runtime, patch));
    deps.readRepo.mockResolvedValue(blocked);
    deps.queueRepair.mockResolvedValue({ id: 'task-1' });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('queues exactly one repair once one state has held for 30 minutes', async () => {
    await tickAt(0);
    await tickAt(29);
    expect(deps.queueRepair).not.toHaveBeenCalled();
    await tickAt(30);
    await tickAt(35);
    expect(deps.queueRepair).toHaveBeenCalledExactlyOnceWith(blocked, { expectedFingerprint: 'state-a' });
  });

  it('restarts the clock when the content, branch or head changes', async () => {
    await tickAt(0);
    deps.fingerprint.mockResolvedValue('state-b');
    await tickAt(30);
    await tickAt(59);
    expect(deps.queueRepair).not.toHaveBeenCalled();
    await tickAt(60);
    expect(deps.queueRepair).toHaveBeenCalledTimes(1);
  });

  it('does not count a failed capture as unchanged', async () => {
    await tickAt(0);
    deps.fingerprint.mockResolvedValueOnce(null);
    await tickAt(30);
    await tickAt(35);
    expect(deps.queueRepair).not.toHaveBeenCalled();
  });

  it('restarts the clock when the capture at enqueue time fails', async () => {
    await tickAt(0);
    deps.queueRepair.mockResolvedValueOnce({ changedTo: null });
    await tickAt(30);
    await tickAt(35);
    expect(runtime.repairSettle).toEqual({ fingerprint: 'state-a', since: iso(clock + 35 * MINUTE) });
    expect(deps.queueRepair).toHaveBeenCalledTimes(1);
  });

  it('clears the clock on a ready read', async () => {
    await tickAt(0);
    deps.readRepo.mockResolvedValueOnce(readyVerdict);
    await tickAt(10);
    expect(runtime.repairSettle).toBeNull();
  });

  it('restarts the clock when the checkout changed between the settled read and the enqueue', async () => {
    await tickAt(0);
    deps.queueRepair.mockResolvedValueOnce({ changedTo: 'state-b' });
    await tickAt(30);
    expect(runtime.repairSettle).toEqual({ fingerprint: 'state-b', since: iso(clock + 30 * MINUTE) });
    expect(runtime.repairQueuedAt).toBeUndefined();
  });
});

describe('runtime-write failure handling', () => {
  // The core regression (#7530): a persistence outage on the FIRST tick
  // after enabling was reported as an ordinary, freshly-armed cooldown
  // (`updateBaselineAt` falls back to `now` with no `armedAt`), forever —
  // indistinguishable from nothing to report. It must surface as its own
  // reason and never fall through to the update/repair checks.
  it('reports a persistence-unavailable outcome when the initial arming write fails, without reaching the update gates', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: null, lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.recordRuntime.mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));

    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'runtime-persistence-unavailable' });
    expect(deps.status).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();
    expect(deps.appUpdate).not.toHaveBeenCalled();
  });

  // Repeated ticks against a still-broken write must keep reporting the same
  // outcome (the read never sees a persisted armedAt), not silently drift
  // back into a normal cooldown once the "first tick after enabling" framing
  // no longer applies.
  it('keeps reporting persistence-unavailable across repeated ticks while the write stays broken, without flooding the log', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: null, lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.recordRuntime.mockRejectedValue(new Error('disk full'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = await runAutoUpdateTick({ io: {} });
    const second = await runAutoUpdateTick({ io: {} });
    const third = await runAutoUpdateTick({ io: {} });
    expect(first).toMatchObject({ ran: false, reason: 'runtime-persistence-unavailable' });
    expect(second).toMatchObject({ ran: false, reason: 'runtime-persistence-unavailable' });
    expect(third).toMatchObject({ ran: false, reason: 'runtime-persistence-unavailable' });
    // One log line for the 'arm' operation, no matter how many ticks it fails
    // on — dedup is per operation, not per call.
    const armFailures = errorSpy.mock.calls.filter(([line]) => line.includes('runtime write failed (arm)'));
    expect(armFailures).toHaveLength(1);
    errorSpy.mockRestore();
  });

  // Once the write actually lands, the tick must fall through to ordinary
  // gating again — a transient outage must not wedge the scheduler forever.
  it('resumes normal cooldown behavior once the arming write recovers', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: null, lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.recordRuntime.mockRejectedValueOnce(new Error('disk full'));
    deps.recordRuntime.mockResolvedValue({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const first = await runAutoUpdateTick({ io: {} });
    expect(first).toMatchObject({ ran: false, reason: 'runtime-persistence-unavailable' });

    // The write now lands (recovery), stamping `armedAt` at "now" — correctly
    // still a fresh cooldown, since this install has never updated before.
    const second = await runAutoUpdateTick({ io: {} });
    expect(second).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(logSpy.mock.calls.some(([line]) => line.includes('runtime write recovered (arm)'))).toBe(true);
    const [{ armedAt }] = deps.recordRuntime.mock.calls.find(([patch]) => typeof patch.armedAt === 'string');
    logSpy.mockRestore();

    // A later tick reads that now-persisted `armedAt`, well outside the
    // interval — ordinary gating resumes with no lingering persistence flag.
    deps.gateState.mockResolvedValue({
      runtime: { armedAt, lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(armedAt) + 7 * HOUR);
    const third = await runAutoUpdateTick({ io: {} });
    vi.useRealTimers();
    expect(third).toMatchObject({ ran: true, channel: 'release' });
    expect(third.persistenceWarning).toBeUndefined();
  });

  // A write failure recording an ORDINARY stand-down (cooldown, busy, …) must
  // not be discarded silently — it still has to log something a person can
  // find, distinct from the tick's own reported reason.
  it('logs, but does not otherwise change, a runtime write failure while recording an ordinary skip', async () => {
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 2 * HOUR), lastRunAt: null, repairQueuedAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.recordRuntime.mockRejectedValue(new Error('disk full'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('runtime write failed (skip)'));
    errorSpy.mockRestore();
  });

  // The launch itself must never be treated as undone or retried because its
  // OWN bookkeeping write failed afterward — the maintenance journal's update
  // reservation, not this write, is what guards against a second launch.
  // The caller instead gets an explicit degradation flag.
  it('preserves the launched outcome and flags a post-launch record failure without retrying', async () => {
    deps.recordRuntime.mockImplementation((patch) => {
      if (patch && typeof patch.lastRunAt === 'string') return Promise.reject(new Error('disk full'));
      return Promise.resolve({});
    });

    const result = await runAutoUpdateTick({ io: {} });
    expect(result).toMatchObject({ ran: true, channel: 'release', persistenceWarning: expect.any(String) });
    expect(deps.selfUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('poll registration', () => {
  it('registers nothing while the feature is off, and cancels a live poll', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: false } });
    await expect(syncAutoUpdateSchedule()).resolves.toBe(false);
    expect(deps.schedule).not.toHaveBeenCalled();
    expect(deps.cancel).toHaveBeenCalledWith('portos-auto-update');
  });

  it('registers one interval poll when enabled, and is idempotent across saves', async () => {
    await expect(syncAutoUpdateSchedule({ autoUpdate: { enabled: true } })).resolves.toBe(true);
    expect(deps.schedule).toHaveBeenCalledTimes(1);
    expect(deps.schedule.mock.calls[0][0]).toMatchObject({ id: 'portos-auto-update', type: 'interval' });
    // Channel/interval are re-read inside the handler, so changing one must not
    // churn the registration.
    await syncAutoUpdateSchedule({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 12 } });
    expect(deps.schedule).toHaveBeenCalledTimes(1);
  });
});

/**
 * #8428: a boot-time read of settings.json that is unreadable/malformed must
 * not be treated as "auto-update off". Before this, `getSettings()` collapsed
 * that failure to `{}`, so `resolveAutoUpdateConfig({})` resolved `disabled`
 * and the scheduler cached that as a confirmed signature — permanently, since
 * nothing re-triggers a sync until the next successful settings save.
 */
describe('poll registration: corrupt settings read at boot (#8428)', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('logs an error and registers nothing on a corrupt boot read, without logging "off"', async () => {
    deps.settingsWithStatus.mockResolvedValueOnce({ corrupt: true, settings: {} });
    await expect(syncAutoUpdateSchedule()).resolves.toBe(false);

    expect(deps.schedule).not.toHaveBeenCalled();
    expect(deps.cancel).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('❌ scheduler: Automatic updates: settings unreadable'));
  });

  it('does not cancel an already-registered poll when a later read is corrupt', async () => {
    await expect(syncAutoUpdateSchedule({ autoUpdate: { enabled: true } })).resolves.toBe(true);
    expect(deps.schedule).toHaveBeenCalledTimes(1);

    deps.settingsWithStatus.mockResolvedValueOnce({ corrupt: true, settings: {} });
    await expect(syncAutoUpdateSchedule()).resolves.toBe(true);

    expect(deps.cancel).not.toHaveBeenCalled();
    expect(deps.schedule).toHaveBeenCalledTimes(1);
  });

  it('arms the job when the shared corrupt-read retry fires', async () => {
    vi.useFakeTimers();
    try {
      deps.settingsWithStatus.mockResolvedValueOnce({ corrupt: true, settings: {} });
      await startAutoUpdateScheduler();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(deps.schedule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'portos-auto-update' }));
    } finally {
      __resetAutoUpdateSchedulerForTests();
      vi.useRealTimers();
    }
  });

  it('registers once a later clean read succeeds, without a settings:updated save', async () => {
    deps.settingsWithStatus.mockResolvedValueOnce({ corrupt: true, settings: {} });
    await expect(syncAutoUpdateSchedule()).resolves.toBe(false);
    expect(deps.schedule).not.toHaveBeenCalled();

    // Simulate the boot retry / settings:invalidated re-sync firing after a
    // later clean read — the default mockImplementation resolves cleanly now.
    await expect(syncAutoUpdateSchedule()).resolves.toBe(true);
    expect(deps.schedule).toHaveBeenCalledTimes(1);
  });
});

describe('interval baseline', () => {
  it('prefers the most recent of the scheduler run, the manual update, and the arming point', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(updateBaselineAt(
      { lastRunAt: '2026-01-01T00:00:00Z', armedAt: '2025-12-01T00:00:00Z' },
      { completedAt: '2026-01-01T12:00:00Z' },
      now,
    )).toBe(Date.parse('2026-01-01T12:00:00Z'));
  });

  // Without a baseline the interval would be measured from the epoch and the
  // first tick after enabling would fire immediately.
  it('falls back to now when nothing has ever been recorded', () => {
    const now = 1_000_000;
    expect(updateBaselineAt({}, null, now)).toBe(now);
  });

  // #7468: a repair-agent dispatch must NOT feed this baseline. A fixed
  // checkout has to update on the very next tick, not wait out the same
  // interval a second time — that throttling lives in `repairDispatchDue`.
  it('ignores a repair-agent dispatch entirely', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(updateBaselineAt(
      { repairQueuedAt: '2026-01-01T23:59:00Z', armedAt: '2025-12-01T00:00:00Z' },
      null,
      now,
    )).toBe(Date.parse('2025-12-01T00:00:00Z'));
  });
});

describe('repair-dispatch cooldown', () => {
  const MIN_INTERVAL_MS = 6 * HOUR;

  // The regression this whole fix targets: a repair agent that stands down
  // must cost one dispatch per window, not one per 5-minute tick.
  it('refuses a re-dispatch before the interval has elapsed', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(repairDispatchDue(
      { repairQueuedAt: iso(now - HOUR) },
      MIN_INTERVAL_MS,
      now,
    )).toBe(false);
  });

  it('allows a re-dispatch once the interval has elapsed', () => {
    const now = Date.parse('2026-01-02T00:00:00Z');
    expect(repairDispatchDue(
      { repairQueuedAt: iso(now - 7 * HOUR) },
      MIN_INTERVAL_MS,
      now,
    )).toBe(true);
  });

  it('allows the first dispatch when nothing has ever been queued', () => {
    expect(repairDispatchDue({}, MIN_INTERVAL_MS, Date.now())).toBe(true);
  });
});


describe('updater status invalidation', () => {
  afterEach(() => {
    __resetAutoUpdateSchedulerForTests();
    vi.useRealTimers();
  });

  it('coalesces persisted runtime/config changes and external refs without polling status', async () => {
    vi.useFakeTimers();
    const listeners = new Map();
    const watcher = { on: vi.fn((event, handler) => { listeners.set(event, handler); return watcher; }), close: vi.fn() };
    deps.watch.mockReturnValue(watcher);
    deps.git.mockResolvedValue({ stdout: '.git' });
    const io = recordingOperatorIo();
    await startAutoUpdateScheduler(io);
    await vi.advanceTimersByTimeAsync(100);
    expect(io.emit).toHaveBeenCalledWith('portos:auto-update:changed', {});
    io.emit.mockClear();

    // A channel/interval edit must invalidate even though registration still
    // has enabled:true. An unrelated save must remain silent.
    const changed = { autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 12 } };
    await syncAutoUpdateSchedule(changed);
    await syncAutoUpdateSchedule(changed);
    await vi.advanceTimersByTimeAsync(100);
    expect(io.emit).toHaveBeenCalledTimes(1);
    await syncAutoUpdateSchedule(changed);
    await vi.advanceTimersByTimeAsync(100);
    expect(io.emit).toHaveBeenCalledTimes(1);
    io.emit.mockClear();

    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now()) }, lastUpdateResult: null, updateInProgress: false,
    });
    await runAutoUpdateTick();
    await runAutoUpdateTick();
    await vi.advanceTimersByTimeAsync(100);
    expect(io.emit).toHaveBeenCalledTimes(1);
    expect(deps.status).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();
    io.emit.mockClear();

    listeners.get('all')('change', 'HEAD');
    listeners.get('all')('change', 'refs/heads/main');
    await vi.advanceTimersByTimeAsync(100);
    expect(io.emit).toHaveBeenCalledTimes(1);
    expect(deps.watch.mock.calls[0][0].every(path => !path.endsWith('index'))).toBe(true);
    // Keep the watcher persistent so it holds the event loop like the old one.
    expect(deps.watch.mock.calls[0][1]).toMatchObject({ persistent: true });
    __resetAutoUpdateSchedulerForTests();
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });
});

describe('activity-driven recheck after busy stand-down', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSystemActivityNotifyForTests();
  });

  afterEach(() => {
    __resetAutoUpdateSchedulerForTests();
    resetSystemActivityNotifyForTests();
    vi.useRealTimers();
  });

  it('starts the update as soon as the running agent finishes without waiting for the 5-minute timer, even with queued agents', async () => {
    const watcher = { on: vi.fn().mockReturnThis(), close: vi.fn() };
    deps.watch.mockReturnValue(watcher);
    deps.git.mockImplementation(async (args) => (args[0] === 'rev-parse' ? { exitCode: 0, stdout: '.git' } : incomingMain(args)));
    const io = recordingOperatorIo();
    await startAutoUpdateScheduler(io);

    deps.processing.mockResolvedValue({
      activity: {
        idle: false,
        blockers: [
          { kind: 'agents-running', label: '1 CoS agent running', count: 1 },
          { kind: 'agents-queued', label: '2 CoS tasks queued', count: 2 },
        ],
      },
    });
    await expect(runAutoUpdateTick()).resolves.toMatchObject({ ran: false, reason: 'busy' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();

    // Agent finishes while queued tasks remain; update should launch promptly.
    deps.processing.mockResolvedValue({
      activity: {
        idle: false,
        blockers: [{ kind: 'agents-queued', label: '2 CoS tasks queued', count: 2 }],
      },
    });
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(100);

    expect(deps.selfUpdate).toHaveBeenCalledExactlyOnceWith({ io, mode: 'release', automatic: true });

    // Once launched, the listener is removed so further activity causes no extra checks.
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();
  });

  it('does not start or fetch while a second operation is still running, then starts when it ends', async () => {
    deps.processing.mockResolvedValue({
      activity: {
        idle: false,
        blockers: [
          { kind: 'agents-running', label: '1 CoS agent running', count: 1 },
          { kind: 'media-running:video', label: '1 video render running', count: 1 },
        ],
      },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    deps.gh.mockClear();

    // First operation ends, second is still running.
    deps.processing.mockResolvedValue({
      activity: {
        idle: false,
        blockers: [{ kind: 'media-running:video', label: '1 video render running', count: 1 }],
      },
    });
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(1000);

    expect(deps.processing).toHaveBeenCalledTimes(1);
    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.gh).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();

    // Second operation finishes; now the update starts.
    deps.processing.mockResolvedValue(idleSnapshot);
    noteSystemActivity('media', 'completion');
    await vi.advanceTimersByTimeAsync(1000);

    expect(deps.selfUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not trigger extra checks on activity when there is no update, during cooldown, or after another stand-down', async () => {
    // 1. No update available
    deps.status.mockResolvedValue({
      currentVersion: '9.0.0', updateAvailable: false, latestRelease: { version: '9.0.0' }, installState: { outOfSync: false },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'up-to-date' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();

    // 2. Cooldown
    deps.status.mockResolvedValue({
      currentVersion: '9.0.0', updateAvailable: true, latestRelease: { version: '9.9.9' }, installState: { outOfSync: false },
    });
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: iso(Date.now() - HOUR) },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'cooldown' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();

    // 3. Breaking change (major release)
    deps.gateState.mockResolvedValue({
      runtime: { armedAt: iso(Date.now() - 48 * HOUR), lastRunAt: null },
      lastUpdateResult: null,
      updateInProgress: false,
    });
    deps.status.mockResolvedValue({
      currentVersion: '9.0.0', updateAvailable: true, latestRelease: { version: '10.0.0' }, installState: { outOfSync: false },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'major-release' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();

    // 4. Stood down for busy, then became major-release on recheck -> disarms listener.
    deps.status.mockResolvedValue({
      currentVersion: '9.0.0', updateAvailable: true, latestRelease: { version: '9.9.9' }, installState: { outOfSync: false },
    });
    deps.processing.mockResolvedValue({
      activity: { idle: false, blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }] },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });

    deps.processing.mockResolvedValue(idleSnapshot);
    deps.status.mockResolvedValue({
      currentVersion: '9.0.0', updateAvailable: true, latestRelease: { version: '10.0.0' }, installState: { outOfSync: false },
    });
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.selfUpdate).not.toHaveBeenCalled();

    deps.processing.mockClear();
    deps.readRepo.mockClear();
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();
  });

  it('coalesces a burst of activity changes into one check at most once per second without git fetch or GitHub calls per change', async () => {
    deps.settings.mockResolvedValue({ autoUpdate: { enabled: true, channel: 'main', minIntervalHours: 6 } });
    deps.processing.mockResolvedValue({
      activity: { idle: false, blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }] },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();
    deps.gh.mockClear();

    // Burst 1 while still busy: 5 activity events coalesce into 1 activity read and 0 fetch/GitHub calls.
    noteSystemActivity('llm', 'start');
    noteSystemActivity('llm', 'completion');
    noteSystemActivity('agents', 'queued');
    noteSystemActivity('media', 'queued');
    noteSystemActivity('agents', 'drained');
    await vi.advanceTimersByTimeAsync(500);

    expect(deps.processing).toHaveBeenCalledTimes(1);
    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.gh).not.toHaveBeenCalled();

    // Burst 2 inside the 1-second throttle window: held back until 1s after the first check.
    deps.processing.mockResolvedValue(idleSnapshot);
    noteSystemActivity('llm', 'completion');
    noteSystemActivity('agents', 'completion');
    noteSystemActivity('agents', 'drained');
    await vi.advanceTimersByTimeAsync(400);
    expect(deps.processing).toHaveBeenCalledTimes(1);
    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.gh).not.toHaveBeenCalled();

    // Once the 1-second window elapses, exactly one full check runs and launches the update.
    await vi.advanceTimersByTimeAsync(200);
    expect(deps.readRepo).toHaveBeenCalledTimes(1);
    expect(deps.gh).toHaveBeenCalledTimes(1);
    expect(deps.appUpdate).toHaveBeenCalledTimes(1);
  });

  it('removes the activity listener and cancels pending rechecks when automatic updates are turned off', async () => {
    await syncAutoUpdateSchedule({ autoUpdate: { enabled: true } });
    deps.processing.mockResolvedValue({
      activity: { idle: false, blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }] },
    });
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });
    deps.processing.mockClear();
    deps.readRepo.mockClear();

    // Queue a coalesced check, then turn automatic updates off before it fires.
    deps.processing.mockResolvedValue(idleSnapshot);
    noteSystemActivity('agents', 'completion');
    await syncAutoUpdateSchedule({ autoUpdate: { enabled: false } });
    await vi.advanceTimersByTimeAsync(2000);

    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();

    // Subsequent activity events also do nothing.
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.processing).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });

  it('does not miss a completion delivered while the initial busy activity read is still pending', async () => {
    let resolveInitialRead;
    deps.processing.mockImplementationOnce(() => new Promise((resolve) => { resolveInitialRead = resolve; }));

    const tickPromise = runAutoUpdateTick({ io: {} });
    await vi.waitFor(() => expect(resolveInitialRead).toBeTypeOf('function'));

    // The last agent finishes and announces completion before the initial read resolves.
    deps.processing.mockResolvedValue(idleSnapshot);
    noteSystemActivity('agents', 'completion');
    resolveInitialRead({
      activity: { idle: false, blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }] },
    });

    await expect(tickPromise).resolves.toMatchObject({ ran: false, reason: 'busy' });
    expect(deps.selfUpdate).not.toHaveBeenCalled();

    // The missed completion still triggers a recheck without waiting for the 5-minute poll.
    await vi.advanceTimersByTimeAsync(100);
    expect(deps.selfUpdate).toHaveBeenCalledTimes(1);
  });

  it('discards a stale idle activity read after automatic updates are disabled and re-armed', async () => {
    await syncAutoUpdateSchedule({ autoUpdate: { enabled: true } });
    const busySnapshot = {
      activity: { idle: false, blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }] },
    };
    deps.processing.mockResolvedValue(busySnapshot);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });

    // Start an activity read that stays pending while auto-update is turned off and re-armed.
    let resolveStaleRead;
    deps.processing.mockImplementationOnce(() => new Promise((resolve) => { resolveStaleRead = resolve; }));
    noteSystemActivity('agents', 'completion');
    await vi.advanceTimersByTimeAsync(100);
    expect(resolveStaleRead).toBeTypeOf('function');

    await syncAutoUpdateSchedule({ autoUpdate: { enabled: false } });
    await syncAutoUpdateSchedule({ autoUpdate: { enabled: true } });
    deps.processing.mockResolvedValue(busySnapshot);
    await expect(runAutoUpdateTick({ io: {} })).resolves.toMatchObject({ ran: false, reason: 'busy' });

    deps.readRepo.mockClear();
    deps.selfUpdate.mockClear();
    // Resolving the stale pre-disable read as idle must not trigger a full tick under the new watch.
    resolveStaleRead(idleSnapshot);
    await Promise.resolve();
    await Promise.resolve();

    expect(deps.readRepo).not.toHaveBeenCalled();
    expect(deps.selfUpdate).not.toHaveBeenCalled();
  });
});

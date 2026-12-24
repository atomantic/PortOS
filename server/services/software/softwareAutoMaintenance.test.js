import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import {
  DEFAULT_SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS,
  SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX,
  SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN,
  resolveSoftwareAutoMaintenanceConfig,
  storableSoftwareAutoMaintenanceConfig,
} from '../../lib/sharedSchemas.js';

const mockDeps = vi.hoisted(() => ({
  schedule: vi.fn(),
  cancel: vi.fn(),
  settings: vi.fn(),
  settingsWithStatus: vi.fn(),
}));

vi.mock('../eventScheduler.js', () => ({
  schedule: mockDeps.schedule,
  cancel: mockDeps.cancel,
}));
vi.mock('../settings.js', () => ({
  getSettings: mockDeps.settings,
  getSettingsWithStatus: mockDeps.settingsWithStatus,
  settingsEvents: { on: vi.fn(), emit: vi.fn() },
}));

const {
  HOMEBREW_REPAIR_COOLDOWN_MS,
  SOFTWARE_AUTO_MAINTENANCE_POLL_INTERVAL_MS,
  __resetSoftwareAutoMaintenanceForTests,
  getSoftwareAutoMaintenanceStatus,
  hasRepairableHomebrewFallout,
  isHarnessBusyWithCosAgent,
  maintenanceBaselineAt,
  repairCooldownDue,
  runSoftwareAutoMaintenanceTick,
  selectSafeHomebrewFormulae,
  selectUpdatableHarnesses,
  startSoftwareAutoMaintenanceScheduler,
  stopSoftwareAutoMaintenanceScheduler,
  syncSoftwareAutoMaintenanceSchedule,
} = await import('./softwareAutoMaintenance.js');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function makeDeps(overrides = {}) {
  const runtimeState = {
    armedAt: iso(NOW - 48 * HOUR),
    lastRunAt: null,
    lastCheckedAt: null,
    lastAttemptAt: null,
    lastRepairRunAt: null,
    lastSkip: null,
    lastOutcome: null,
    ...(overrides.initialRuntime || {}),
  };
  const writeRuntime = vi.fn(async (patch) => {
    Object.assign(runtimeState, patch);
    return { ...runtimeState };
  });
  const lockRelease = vi.fn();
  const softwareJobLock = {
    acquireSoftwareJob: vi.fn(() => ({ release: lockRelease })),
    assertSoftwareJobAvailable: vi.fn(),
  };
  const homebrew = {
    getHomebrewStatus: vi.fn(async () => ({ supported: true, packages: [], problems: [] })),
    startHomebrewJob: vi.fn(async () => ({ started: true, jobId: 'brew-job-1' })),
  };
  const deps = {
    now: () => NOW,
    platform: 'darwin',
    findBrew: () => '/opt/homebrew/bin/brew',
    getSettings: vi.fn(async () => ({
      softwareAutoMaintenance: {
        enabled: true,
        minIntervalHours: 24,
        autoRepairHomebrewFallout: false,
        upgradeSafeHomebrewFormulae: false,
        updateYtDlp: false,
        updateHarnesses: false,
        updateSplash: false,
      },
    })),
    supportsManagedSplash: () => true,
    getSplashRuntimeStatus: vi.fn(async () => ({
      supported: true,
      installed: true,
      managed: true,
      state: 'running',
      version: '1.9.0',
      targetVersion: '1.9.0',
      updateAvailable: false,
      operation: null,
      installing: false,
    })),
    isLocalEndpointBusy: vi.fn(() => false),
    upgradeSplashRuntime: vi.fn(async () => ({ success: true, version: '1.9.0', restarted: true })),
    recordSoftwareMaintenance: vi.fn(async () => {}),
    resetProviderReadinessCache: vi.fn(),
    syncRuntimeProviderModels: vi.fn(async () => {}),
    runtimeUpdateEvents: { emit: vi.fn() },
    readRuntime: vi.fn(async () => ({ ...runtimeState })),
    writeRuntime,
    getSystemActivity: vi.fn(async () => ({ activity: { idle: true, blockers: [] } })),
    softwareJobLock,
    homebrew,
    getYtDlpUpdateStatus: vi.fn(async () => ({ installed: true, updateAvailable: false, canUpdate: true, job: null })),
    runYtDlpUpdate: vi.fn(async () => ({ ok: true, message: 'yt-dlp updated' })),
    listHarnesses: vi.fn(async () => []),
    listHarnessEnablement: vi.fn(async () => []),
    getAgents: vi.fn(async () => []),
    canUpdateHarness: vi.fn(() => true),
    runHarnessAction: vi.fn(async () => ({ ok: true, frame: { type: 'complete', message: 'updated' } })),
    ...overrides,
  };
  return { deps, runtimeState, lockRelease };
}

beforeEach(() => {
  __resetSoftwareAutoMaintenanceForTests();
  Object.values(mockDeps).forEach((fn) => fn.mockReset());
  mockDeps.settings.mockResolvedValue({});
  mockDeps.settingsWithStatus.mockImplementation(async () => ({ corrupt: false, settings: await mockDeps.settings() }));
});

afterEach(() => {
  __resetSoftwareAutoMaintenanceForTests();
});

describe('softwareAutoMaintenance config schema defaults & bounds', () => {
  it('ships default-off for master and every category toggle', () => {
    const resolved = resolveSoftwareAutoMaintenanceConfig(undefined);
    expect(resolved).toEqual({
      enabled: false,
      minIntervalHours: DEFAULT_SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS,
      minIntervalMs: DEFAULT_SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS * HOUR,
      autoRepairHomebrewFallout: false,
      upgradeSafeHomebrewFormulae: false,
      updateYtDlp: false,
      updateHarnesses: false,
      updateSplash: false,
    });
    expect(storableSoftwareAutoMaintenanceConfig(undefined)).toEqual({
      enabled: false,
      minIntervalHours: 24,
      autoRepairHomebrewFallout: false,
      upgradeSafeHomebrewFormulae: false,
      updateYtDlp: false,
      updateHarnesses: false,
      updateSplash: false,
    });
  });

  it('clamps minIntervalHours to server bounds (6–168h)', () => {
    expect(resolveSoftwareAutoMaintenanceConfig({ minIntervalHours: 1 }).minIntervalHours).toBe(SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MIN);
    expect(resolveSoftwareAutoMaintenanceConfig({ minIntervalHours: 999 }).minIntervalHours).toBe(SOFTWARE_AUTO_MAINTENANCE_MIN_INTERVAL_HOURS_MAX);
    expect(resolveSoftwareAutoMaintenanceConfig({ minIntervalHours: 'nope' }).minIntervalHours).toBe(24);
  });
});

describe('pure helper filters', () => {
  it('strictly selects only kind === formula && risk === safe and excludes restarting runtimes', () => {
    const packages = [
      { name: 'jq', kind: 'formula', risk: 'safe' },
      { name: 'ripgrep', kind: 'formula', risk: 'safe' },
      { name: 'jq', kind: 'formula', risk: 'safe' },
      { name: 'ffmpeg', kind: 'formula', risk: 'caution' },
      { name: 'postgresql@17', kind: 'formula', risk: 'breaking' },
      { name: 'openssl@3', kind: 'formula', risk: 'pinned' },
      { name: 'docker', kind: 'cask', risk: 'safe' },
      { name: 'node', kind: 'formula', risk: 'safe' },
      { name: 'node@22', kind: 'formula', risk: 'safe' },
      { name: 'pm2', kind: 'formula', risk: 'safe' },
    ];
    expect(selectSafeHomebrewFormulae([...packages, { name: 'ignored', kind: 'formula', risk: 'safe', ignored: true }])).toEqual(['jq', 'ripgrep']);
  });

  it('identifies repairable Homebrew fallout (pgvector and pyenv Python only)', () => {
    expect(hasRepairableHomebrewFallout([])).toBe(false);
    expect(hasRepairableHomebrewFallout([{ id: 'postgres-extensions', label: 'pgvector broken' }])).toBe(true);
    expect(hasRepairableHomebrewFallout([{
      id: 'python:/Users/test/.pyenv/versions/3.12.0/bin/python',
      label: 'pyenv Python 3.12.0 does not start',
      repair: 'Repair rebuilds it with `pyenv install --force 3.12.0`.',
    }])).toBe(true);
    expect(hasRepairableHomebrewFallout([{
      id: 'python:/opt/custom/bin/python',
      label: 'Python at /opt/custom/bin/python does not start',
      repair: 'Recreate this environment from a working Python.',
    }])).toBe(false);
  });

  it('detects active CoS agents running on a harness by harnessId, command, or providerId', () => {
    const claude = { id: 'claude', vendor: 'claude', command: 'claude', providers: [{ id: 'claude-cli', enabled: true }] };
    expect(isHarnessBusyWithCosAgent(claude, [])).toBe(false);
    expect(isHarnessBusyWithCosAgent(claude, [{ status: 'completed', metadata: { harnessId: 'claude' } }])).toBe(false);
    expect(isHarnessBusyWithCosAgent(claude, [{ status: 'running', metadata: { harnessId: 'claude' } }])).toBe(true);
    expect(isHarnessBusyWithCosAgent(claude, [{ status: 'running', metadata: { providerCommand: '/usr/local/bin/claude' } }])).toBe(true);
    expect(isHarnessBusyWithCosAgent(claude, [{ status: 'running', metadata: { providerId: 'claude-cli' } }])).toBe(true);
    expect(isHarnessBusyWithCosAgent(claude, [{ status: 'running', metadata: { harnessId: 'codex' } }])).toBe(false);
  });

  it('filters updatable harnesses to installed, enabled, updatable, and not busy with an active CoS agent', () => {
    const harnesses = [
      { id: 'claude', vendor: 'claude', command: 'claude', installed: true, updateAvailable: true, latestVersion: '2.0.0', providers: [{ id: 'p-claude', enabled: true }] },
      { id: 'codex', vendor: 'codex', command: 'codex', installed: true, updateAvailable: true, latestVersion: '1.5.0', providers: [{ id: 'p-codex', enabled: true }] },
      { id: 'opencode', vendor: 'opencode', command: 'opencode', installed: true, updateAvailable: true, latestVersion: '1.2.0', providers: [{ id: 'p-oc', enabled: false }] },
      { id: 'grok', vendor: 'grok', command: 'grok', installed: true, updateAvailable: true, latestVersion: '1.3.0', providers: [{ id: 'p-grok', enabled: true }] },
      { id: 'pi', vendor: 'pi', command: 'pi', installed: false, updateAvailable: true, latestVersion: '1.0.0', providers: [{ id: 'p-pi', enabled: true }] },
    ];
    const result = selectUpdatableHarnesses(harnesses, {
      enablement: [{ id: 'grok', source: 'setting', enabled: false }],
      runningAgents: [{ status: 'running', metadata: { harnessId: 'codex' } }],
    });
    expect(result.eligible.map((h) => h.id)).toEqual(['claude']);
    expect(result.skippedActive.map((h) => h.id)).toEqual(['codex']);
  });

  it('computes maintenance baseline and repair retry cooldown accurately', () => {
    expect(maintenanceBaselineAt({ armedAt: iso(NOW - 10 * HOUR), lastRunAt: iso(NOW - 5 * HOUR) }, NOW)).toBe(NOW - 5 * HOUR);
    expect(repairCooldownDue({ lastRepairRunAt: null }, NOW)).toBe(true);
    expect(repairCooldownDue({ lastRepairRunAt: iso(NOW - 30 * MINUTE) }, NOW)).toBe(false);
    expect(repairCooldownDue({ lastRepairRunAt: iso(NOW - HOMEBREW_REPAIR_COOLDOWN_MS) }, NOW)).toBe(true);
  });
});

describe('runSoftwareAutoMaintenanceTick gates', () => {
  it('does nothing when disabled', async () => {
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({ softwareAutoMaintenance: { enabled: false, updateYtDlp: true } })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toEqual({ ran: false, reason: 'disabled' });
    expect(deps.getSystemActivity).not.toHaveBeenCalled();
    expect(deps.softwareJobLock.acquireSoftwareJob).not.toHaveBeenCalled();
  });

  it('stands down when no supported categories are enabled', async () => {
    const { deps } = makeDeps({
      platform: 'linux',
      findBrew: () => null,
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, upgradeSafeHomebrewFormulae: true },
      })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'no-categories-enabled' });
    expect(deps.getSystemActivity).not.toHaveBeenCalled();
  });

  it('stamps armedAt on first tick and waits out minIntervalHours before running regular updates', async () => {
    const { deps, runtimeState } = makeDeps({
      initialRuntime: { armedAt: null, lastRunAt: null },
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(runtimeState.armedAt).toBe(iso(NOW));
    expect(deps.getSystemActivity).not.toHaveBeenCalled();
  });

  it('stands down with cooldown when minIntervalHours has not elapsed since lastRunAt', async () => {
    const { deps } = makeDeps({
      initialRuntime: { armedAt: iso(NOW - 72 * HOUR), lastRunAt: iso(NOW - 10 * HOUR) },
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(deps.getSystemActivity).not.toHaveBeenCalled();
  });

  it('stands down with busy when host has active work (CoS agents, renders, media jobs)', async () => {
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
      getSystemActivity: vi.fn(async () => ({
        activity: {
          idle: false,
          blockers: [{ kind: 'agents-running', label: '1 CoS agent running', count: 1 }],
        },
      })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'busy', detail: '1 CoS agent running' });
    expect(deps.softwareJobLock.acquireSoftwareJob).not.toHaveBeenCalled();
    expect(deps.runYtDlpUpdate).not.toHaveBeenCalled();
  });

  it('stands down when softwareJobLock is already held', async () => {
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
    });
    deps.softwareJobLock.acquireSoftwareJob.mockImplementation(() => {
      const err = new Error('A Homebrew job is already running. Try again when it finishes.');
      err.code = 'SOFTWARE_JOB_BUSY';
      throw err;
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'busy' });
    expect(deps.runYtDlpUpdate).not.toHaveBeenCalled();
  });

  it('upgrades strictly safe Homebrew formulae and releases coordination lock before startHomebrewJob', async () => {
    const io = recordingOperatorIo();
    const { deps, lockRelease, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, upgradeSafeHomebrewFormulae: true },
      })),
    });
    deps.homebrew.getHomebrewStatus.mockResolvedValue({
      supported: true,
      problems: [],
      packages: [
        { name: 'jq', kind: 'formula', risk: 'safe' },
        { name: 'ffmpeg', kind: 'formula', risk: 'caution' },
        { name: 'postgresql@17', kind: 'formula', risk: 'breaking' },
        { name: 'openssl@3', kind: 'formula', risk: 'pinned' },
        { name: 'iterm2', kind: 'cask', risk: 'safe' },
      ],
    });
    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: true, actions: ['homebrew-upgrade:jq'] });
    expect(lockRelease).toHaveBeenCalledTimes(1);
    expect(deps.homebrew.startHomebrewJob).toHaveBeenCalledWith({
      kind: 'upgrade',
      names: ['jq'],
      acknowledgeRisk: false,
      acknowledgeBusy: false,
      io,
    });
    expect(runtimeState.lastRunAt).toBe(iso(NOW));
  });

  it('runs autoRepairHomebrewFallout promptly even inside regular cooldown and enforces 60m repair cooldown', async () => {
    const io = recordingOperatorIo();
    const { deps, runtimeState } = makeDeps({
      initialRuntime: { armedAt: iso(NOW - 5 * MINUTE), lastRunAt: iso(NOW - 5 * MINUTE), lastRepairRunAt: null },
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: {
          enabled: true,
          minIntervalHours: 24,
          autoRepairHomebrewFallout: true,
          upgradeSafeHomebrewFormulae: true,
        },
      })),
    });
    deps.homebrew.getHomebrewStatus.mockResolvedValue({
      supported: true,
      packages: [{ name: 'jq', kind: 'formula', risk: 'safe' }],
      problems: [{ id: 'postgres-extensions', label: 'pgvector does not load' }],
    });

    const first = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(first).toEqual({ ran: true, actions: ['homebrew-repair'] });
    expect(deps.homebrew.startHomebrewJob).toHaveBeenCalledWith({ kind: 'repair', acknowledgeBusy: false, io });
    expect(runtimeState.lastRepairRunAt).toBe(iso(NOW));

    // 30 minutes later: repair retry cooldown (60m) must block re-running repair.
    deps.homebrew.startHomebrewJob.mockClear();
    deps.now = () => NOW + 30 * MINUTE;
    const second = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(second).toMatchObject({ ran: false, reason: 'cooldown' });
    expect(deps.homebrew.startHomebrewJob).not.toHaveBeenCalled();

    // 61 minutes later: repair retry cooldown has elapsed and repair runs again.
    deps.now = () => NOW + 61 * MINUTE;
    const third = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(third).toEqual({ ran: true, actions: ['homebrew-repair'] });
  });

  it('does not starve yt-dlp or harness updates when Homebrew fallout repair and regular updates are both due', async () => {
    const io = recordingOperatorIo();
    const { deps, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: {
          enabled: true,
          minIntervalHours: 24,
          autoRepairHomebrewFallout: true,
          upgradeSafeHomebrewFormulae: true,
          updateYtDlp: true,
          updateHarnesses: true,
        },
      })),
      getYtDlpUpdateStatus: vi.fn(async () => ({
        installed: true,
        version: '2026.01.01',
        latestVersion: '2026.02.01',
        updateAvailable: true,
        canUpdate: true,
        job: null,
      })),
      listHarnesses: vi.fn(async () => [
        { id: 'claude', vendor: 'claude', command: 'claude', installed: true, updateAvailable: true, latestVersion: '2.0.0', providers: [{ id: 'claude-cli', enabled: true }] },
      ]),
    });
    deps.homebrew.getHomebrewStatus.mockResolvedValue({
      supported: true,
      packages: [{ name: 'jq', kind: 'formula', risk: 'safe' }],
      problems: [{ id: 'postgres-extensions', label: 'pgvector does not load' }],
    });

    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: true, actions: ['yt-dlp', 'harness:claude', 'homebrew-repair'] });
    expect(deps.runYtDlpUpdate).toHaveBeenCalledTimes(1);
    expect(deps.runHarnessAction).toHaveBeenCalledWith({ runtime: 'claude', action: 'update', io });
    expect(deps.homebrew.startHomebrewJob).toHaveBeenCalledTimes(1);
    expect(deps.homebrew.startHomebrewJob).toHaveBeenCalledWith({ kind: 'repair', acknowledgeBusy: false, io });
    expect(runtimeState.lastRepairRunAt).toBe(iso(NOW));
    expect(runtimeState.lastRunAt).toBe(iso(NOW));
  });

  it('updates yt-dlp when updateAvailable && canUpdate', async () => {
    const io = recordingOperatorIo();
    const { deps, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
      getYtDlpUpdateStatus: vi.fn(async () => ({
        installed: true,
        version: '2026.01.01',
        latestVersion: '2026.02.01',
        updateAvailable: true,
        canUpdate: true,
        job: null,
      })),
    });
    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: true, actions: ['yt-dlp'] });
    expect(deps.runYtDlpUpdate).toHaveBeenCalledWith({ io });
    expect(runtimeState.lastRunAt).toBe(iso(NOW));
  });

  it('updates enabled harnesses and skips harnesses with an active CoS agent', async () => {
    const io = recordingOperatorIo();
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateHarnesses: true },
      })),
      listHarnesses: vi.fn(async () => [
        { id: 'claude', vendor: 'claude', command: 'claude', installed: true, updateAvailable: true, latestVersion: '2.0.0', providers: [{ id: 'claude-cli', enabled: true }] },
        { id: 'codex', vendor: 'codex', command: 'codex', installed: true, updateAvailable: true, latestVersion: '1.5.0', providers: [{ id: 'codex-cli', enabled: true }] },
      ]),
      getAgents: vi.fn(async () => [
        { id: 'agent-1', status: 'running', metadata: { harnessId: 'codex' } },
      ]),
    });

    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: true, actions: ['harness:claude'], skippedHarnesses: ['codex'] });
    expect(deps.runHarnessAction).toHaveBeenCalledTimes(1);
    expect(deps.runHarnessAction).toHaveBeenCalledWith({ runtime: 'claude', action: 'update', io });
  });

  it('re-checks active CoS agents immediately before launching each harness update', async () => {
    const io = recordingOperatorIo();
    const getAgents = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'agent-late', status: 'running', metadata: { harnessId: 'claude' } }]);
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateHarnesses: true },
      })),
      listHarnesses: vi.fn(async () => [
        { id: 'claude', vendor: 'claude', command: 'claude', installed: true, updateAvailable: true, latestVersion: '2.0.0', providers: [{ id: 'claude-cli', enabled: true }] },
      ]),
      getAgents,
    });
    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: false, reason: 'harness-busy' });
    expect(deps.runHarnessAction).not.toHaveBeenCalled();
  });

  it('fails closed without updating harnesses or consuming the cooldown when enablement read fails', async () => {
    const io = recordingOperatorIo();
    const { deps, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateHarnesses: true },
      })),
      listHarnesses: vi.fn(async () => [
        { id: 'grok', vendor: 'grok', command: 'grok', installed: true, updateAvailable: true, latestVersion: '1.5.0', providers: [{ id: 'grok-cli', enabled: true }] },
      ]),
      listHarnessEnablement: vi.fn(async () => { throw new Error('settings unreadable'); }),
    });
    const res = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(res).toMatchObject({ ran: false, reason: 'launch-failed' });
    expect(deps.runHarnessAction).not.toHaveBeenCalled();
    expect(runtimeState.lastCheckedAt).toBeNull();
  });

  it('does not stamp lastCheckedAt as up-to-date when a category probe fails', async () => {
    const { deps, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true },
      })),
      getYtDlpUpdateStatus: vi.fn(async () => { throw new Error('probe failed'); }),
    });
    const res = await runSoftwareAutoMaintenanceTick({ deps });
    expect(res).toMatchObject({ ran: false, reason: 'launch-failed', detail: 'yt-dlp: could not read update status' });
    expect(runtimeState.lastCheckedAt).toBeNull();
  });
});

describe('scheduler registration and status snapshot', () => {
  it('registers interval when enabled and cancels immediately when disabled', async () => {
    mockDeps.settings.mockResolvedValue({ softwareAutoMaintenance: { enabled: false } });
    await expect(startSoftwareAutoMaintenanceScheduler(recordingOperatorIo())).resolves.toBe(false);
    expect(mockDeps.schedule).not.toHaveBeenCalled();

    await expect(syncSoftwareAutoMaintenanceSchedule({ softwareAutoMaintenance: { enabled: true, minIntervalHours: 12 } })).resolves.toBe(true);
    expect(mockDeps.schedule).toHaveBeenCalledWith(expect.objectContaining({
      id: 'portos-software-auto-maintenance',
      type: 'interval',
      intervalMs: SOFTWARE_AUTO_MAINTENANCE_POLL_INTERVAL_MS,
    }));

    await expect(syncSoftwareAutoMaintenanceSchedule({ softwareAutoMaintenance: { enabled: false } })).resolves.toBe(false);
    expect(mockDeps.cancel).toHaveBeenCalledWith('portos-software-auto-maintenance');
    stopSoftwareAutoMaintenanceScheduler();
  });

  it('returns default-off status without probing activity when disabled, and includes activity + nextRunAt when enabled', async () => {
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({ softwareAutoMaintenance: { enabled: false } })),
    });
    const offStatus = await getSoftwareAutoMaintenanceStatus({ deps });
    expect(offStatus.config.enabled).toBe(false);
    expect(offStatus.activity).toBeNull();
    expect(offStatus.nextRunAt).toBeNull();
    expect(offStatus.bounds.minIntervalHours).toEqual({ min: 6, max: 168 });

    deps.getSettings.mockResolvedValue({
      softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateYtDlp: true, autoRepairHomebrewFallout: true },
    });
    deps.readRuntime.mockResolvedValue({
      armedAt: iso(NOW - 2 * HOUR),
      lastRunAt: iso(NOW - 2 * HOUR),
      lastCheckedAt: null,
      lastAttemptAt: null,
      lastRepairRunAt: iso(NOW - 15 * MINUTE),
      lastSkip: null,
      lastOutcome: null,
    });
    const onStatus = await getSoftwareAutoMaintenanceStatus({ deps });
    expect(onStatus.config.enabled).toBe(true);
    expect(onStatus.platform).toEqual({ isMacOs: true, homebrewSupported: true, splashSupported: true });
    expect(onStatus.activity).toEqual({ idle: true, blockers: [] });
    expect(onStatus.nextRunAt).toBe(iso(NOW + 22 * HOUR));
    expect(onStatus.nextRepairAt).toBe(iso(NOW + 45 * MINUTE));
  });

  it('resolves the real homebrewUpgrades module on darwin when deps.findBrew is omitted', async () => {
    const status = await getSoftwareAutoMaintenanceStatus({
      deps: {
        platform: 'darwin',
        getSettings: vi.fn(async () => ({ softwareAutoMaintenance: { enabled: false } })),
        readRuntime: vi.fn(async () => ({})),
      },
    });
    expect(status.platform.isMacOs).toBe(true);
    expect(typeof status.platform.homebrewSupported).toBe('boolean');
    expect(typeof status.platform.splashSupported).toBe('boolean');
  });
});

describe('Splash runtime auto-maintenance category', () => {
  it('stops, updates, and restarts a running managed Splash runtime when idle and not in use', async () => {
    const io = recordingOperatorIo();
    const { deps, runtimeState } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateSplash: true },
      })),
      getSplashRuntimeStatus: vi.fn(async () => ({
        supported: true,
        installed: true,
        managed: true,
        state: 'running',
        version: '1.7.8',
        targetVersion: '1.9.0',
        updateAvailable: true,
        operation: null,
        installing: false,
      })),
      upgradeSplashRuntime: vi.fn(async ({ onProgress }) => {
        onProgress('Stopping Splash before updating.');
        return { success: true, version: '1.9.0', previousVersion: '1.7.8', restarted: true };
      }),
    });

    const result = await runSoftwareAutoMaintenanceTick({ io, deps });
    expect(result).toMatchObject({ ran: true, actions: ['splash'], errors: [] });
    expect(deps.upgradeSplashRuntime).toHaveBeenCalledOnce();
    expect(deps.resetProviderReadinessCache).toHaveBeenCalledOnce();
    expect(deps.runtimeUpdateEvents.emit).toHaveBeenCalledWith('changed');
    expect(deps.syncRuntimeProviderModels).toHaveBeenCalledWith({ kind: 'splash', io, waitForReady: null });
    expect(deps.recordSoftwareMaintenance).toHaveBeenCalledWith(expect.objectContaining({
      area: 'software',
      component: 'Splash',
      kind: 'splash-upgrade',
      before: '1.7.8',
      after: '1.9.0',
    }));
    expect(io.emit).toHaveBeenCalledWith('software:changed', { reason: 'splash' });
    expect(io.emit).toHaveBeenCalledWith('localLlm:progress', expect.objectContaining({
      event: 'complete',
      runtime: 'splash',
      message: 'Splash: update complete and restarted.',
    }));
    expect(runtimeState.lastRunAt).toBe(iso(NOW));
  });

  it('skips Splash when its local endpoint is actively serving a request', async () => {
    const { deps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateSplash: true },
      })),
      getSplashRuntimeStatus: vi.fn(async () => ({
        supported: true, installed: true, managed: true, state: 'running',
        version: '1.7.8', targetVersion: '1.9.0', updateAvailable: true,
      })),
      isLocalEndpointBusy: vi.fn(() => true),
    });

    const result = await runSoftwareAutoMaintenanceTick({ deps });
    expect(result).toMatchObject({ ran: false, reason: 'splash-busy', detail: 'Splash is currently serving a request' });
    expect(deps.upgradeSplashRuntime).not.toHaveBeenCalled();
  });

  it('skips Splash when an external server is occupying the port or host becomes busy mid-tick', async () => {
    const { deps: externalDeps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateSplash: true },
      })),
      getSplashRuntimeStatus: vi.fn(async () => ({
        supported: true, installed: true, managed: false, state: 'external',
        version: '1.7.8', targetVersion: '1.9.0', updateAvailable: true,
      })),
    });
    const externalResult = await runSoftwareAutoMaintenanceTick({ deps: externalDeps });
    expect(externalResult).toMatchObject({ ran: false, reason: 'splash-busy', detail: 'an external Splash server is using the port' });
    expect(externalDeps.upgradeSplashRuntime).not.toHaveBeenCalled();

    const getSystemActivity = vi.fn()
      .mockResolvedValueOnce({ activity: { idle: true, blockers: [] } })
      .mockResolvedValueOnce({ activity: { idle: false, blockers: [{ kind: 'llm-running', label: '1 LLM run running', count: 1 }] } });
    const { deps: busyDeps } = makeDeps({
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateSplash: true },
      })),
      getSystemActivity,
      getSplashRuntimeStatus: vi.fn(async () => ({
        supported: true, installed: true, managed: true, state: 'running',
        version: '1.7.8', targetVersion: '1.9.0', updateAvailable: true,
      })),
    });
    const busyResult = await runSoftwareAutoMaintenanceTick({ deps: busyDeps });
    expect(busyResult).toMatchObject({ ran: false, reason: 'splash-busy', detail: '1 LLM run running' });
    expect(busyDeps.upgradeSplashRuntime).not.toHaveBeenCalled();
  });

  it('stands down with no-categories-enabled when only updateSplash is enabled on an unsupported host', async () => {
    const { deps } = makeDeps({
      platform: 'linux',
      findBrew: () => null,
      supportsManagedSplash: () => false,
      getSettings: vi.fn(async () => ({
        softwareAutoMaintenance: { enabled: true, minIntervalHours: 24, updateSplash: true },
      })),
    });
    const result = await runSoftwareAutoMaintenanceTick({ deps });
    expect(result).toMatchObject({ ran: false, reason: 'no-categories-enabled' });
    expect(deps.upgradeSplashRuntime).not.toHaveBeenCalled();
  });
});

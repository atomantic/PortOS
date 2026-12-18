import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSettings, getSettingsWithStatus, runBackup, runScanPass, closeDb } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getSettingsWithStatus: vi.fn(),
  runBackup: vi.fn(),
  runScanPass: vi.fn(),
  closeDb: vi.fn(async () => {}),
}));

vi.mock('./settings.js', () => ({
  getSettings, getSettingsWithStatus,
  settingsEvents: { on: vi.fn() },
  updateSettingsWith: vi.fn(async () => ({})),
  flushSettingsLedger: vi.fn(async () => {}),
}));
vi.mock('./backup.js', () => ({ runBackup, getState: vi.fn(async () => ({ lastRun: null })) }));
vi.mock('./userTimezone.js', () => ({
  getUserTimezone: vi.fn(async () => 'UTC'),
  getTimezoneUpdatedAt: vi.fn(async () => null),
}));
vi.mock('./privacy/privacySubjects.js', () => ({
  listSubjects: vi.fn(async () => [{ id: 'example-subject', activeScopes: ['broker_scan'] }]),
}));
vi.mock('./privacy/privacyScan.js', () => ({ runScanPass }));
vi.mock('./privacy/privacyOptOut.js', () => ({ runOptOutPass: vi.fn(async () => ({})) }));

// Keep the real shutdown ordering and event scheduler while replacing host effects.
vi.mock('../lib/managedDaemon.js', () => ({ stopIdleReaper: vi.fn() }));
vi.mock('../lib/hostShutdown.js', () => ({
  markHostShuttingDown: vi.fn(),
  writeHostShutdownMarker: vi.fn(async () => {}),
}));
vi.mock('../lib/credentialBootstrap.js', () => ({ signalDetachedGroups: vi.fn() }));
vi.mock('../lib/db.js', () => ({ close: closeDb }));
vi.mock('./agent/agentState.js', () => ({ activeAgents: new Map(), dispatchingAgentIds: new Set() }));

const BOOT_DELAY_MS = 5 * 60_000;

let shutdown;
let drainWindowMs;

const startShutdown = () => {
  const io = { close: (done) => done() };
  const hostProcess = { on: vi.fn(), exit: vi.fn(), stdin: {}, env: {} };
  shutdown({ io }, { hostProcess });
  const [, stop] = hostProcess.on.mock.calls.find(([event]) => event === 'SIGTERM');
  return stop();
};

let scheduler;
let backupScheduler;
let privacyScheduler;
let registerShutdownHook;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-19T12:00:00.000Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  getSettings.mockResolvedValue({
    backup: { enabled: true, destPath: '/example-backups', cronExpression: '0 0 * * *' },
    privacy: { recheck: { enabled: true, cronExpression: '0 4 * * 0', enabledAt: '2026-10-01T00:00:00.000Z' } },
  });
  getSettingsWithStatus.mockImplementation(async () => ({ corrupt: false, settings: await getSettings() }));
  runBackup.mockResolvedValue({ success: true });
  runScanPass.mockResolvedValue({});
  // The real registry: the scheduler registers its own quiesce/drain hooks and shutdown finds them there.
  ({ registerShutdownHook } = await import('../lib/lifecycle/shutdownHooks.js'));
  registerShutdownHook('usage:flush', async () => {});
  scheduler = await import('./eventScheduler.js');
  backupScheduler = await import('./backupScheduler.js');
  privacyScheduler = await import('./privacy/privacyRecheckScheduler.js');
  ({ registerShutdownHandlers: shutdown, HTTP_DRAIN_WINDOW_MS: drainWindowMs } = await import('./bootstrap/shutdown.js'));
});
afterEach(() => {
  backupScheduler?.stopBackupScheduler();
  privacyScheduler?.stopPrivacyRecheckScheduler();
  scheduler?.cancelAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

for (const kind of ['backup', 'privacy']) {
  describe(`${kind} catch-up shutdown`, () => {
    const start = () => kind === 'backup'
      ? backupScheduler.startBackupScheduler()
      : privacyScheduler.startPrivacyRecheckScheduler({ catchUpMissedSlot: true });
    const stop = () => kind === 'backup'
      ? backupScheduler.stopBackupScheduler()
      : privacyScheduler.stopPrivacyRecheckScheduler();
    const work = () => kind === 'backup' ? runBackup : runScanPass;

    it('cannot start a pending catch-up after quiescence', async () => {
      await start();
      await startShutdown();
      await vi.advanceTimersByTimeAsync(BOOT_DELAY_MS);
      expect(work()).not.toHaveBeenCalled();
      expect(scheduler.getStats()).toMatchObject({ activeEvents: 0, activeTimers: 0 });
    });

    it('cancels a pending catch-up when its scheduler stops', async () => {
      await start();
      stop();
      await vi.advanceTimersByTimeAsync(BOOT_DELAY_MS);
      expect(work()).not.toHaveBeenCalled();
    });

    it('drains a started catch-up before teardown even after cancellation', async () => {
      let release;
      work().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await start();
      await vi.advanceTimersByTimeAsync(BOOT_DELAY_MS - 1);
      expect(work()).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(work()).toHaveBeenCalledOnce();
      const closing = startShutdown();
      stop();
      await vi.advanceTimersByTimeAsync(drainWindowMs - 1);
      expect(closeDb).not.toHaveBeenCalled();
      release();
      await closing;
      expect(closeDb).toHaveBeenCalledOnce();
    });

    it('keeps the existing shutdown deadline when the catch-up stalls', async () => {
      let release;
      work().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await start();
      await vi.advanceTimersByTimeAsync(BOOT_DELAY_MS);
      expect(work()).toHaveBeenCalledOnce();
      const closing = startShutdown();
      await vi.advanceTimersByTimeAsync(drainWindowMs - 1);
      expect(closeDb).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(closeDb).toHaveBeenCalledOnce();
      release();
      await scheduler.drain();
    });
  });
}

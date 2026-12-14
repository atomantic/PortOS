import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const scheduleMock = vi.fn();
const cancelMock = vi.fn();
const isInstanceFeatureEnabledMock = vi.fn(async () => true);
const settingsEvents = new EventEmitter();
let registeredEvent = null;
vi.mock('./settings.js', () => ({ settingsEvents }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: isInstanceFeatureEnabledMock }));
vi.mock('./eventScheduler.js', () => ({
  schedule: (event) => { registeredEvent = event; return scheduleMock(event); },
  cancel: (id) => { registeredEvent = null; return cancelMock(id); },
  getEvent: () => registeredEvent,
}));

const { createSettingsGatedScheduler, createSyncScheduler } = await import('./createSettingsGatedScheduler.js');

let logs;
let logSpy;

beforeEach(() => {
  scheduleMock.mockClear();
  cancelMock.mockClear();
  isInstanceFeatureEnabledMock.mockReset();
  isInstanceFeatureEnabledMock.mockResolvedValue(true);
  registeredEvent = null;
  logs = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((line) => { logs.push(line); });
});

afterEach(() => {
  logSpy.mockRestore();
  settingsEvents.removeAllListeners();
});

const build = (getConfig, runSync = vi.fn(), getLastRunAt = undefined, extra = {}) => ({
  start: createSyncScheduler({
    id: 'demo-sync',
    label: 'Demo',
    icon: '🧪',
    source: 'demoScheduler',
    getConfig,
    runSync,
    getLastRunAt,
    ...extra,
  }),
  runSync,
});

describe('createSyncScheduler', () => {
  it('reconciles enable, cadence change, unrelated save, and disable after boot', async () => {
    let config = { enabled: false, intervalMinutes: 25 };
    const { start } = build(async () => config);
    await start();
    expect(scheduleMock).not.toHaveBeenCalled();

    config = { enabled: true, intervalMinutes: 25 };
    settingsEvents.emit('settings:updated');
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0][0].intervalMs).toBe(25 * 60 * 1000);
    expect(scheduleMock.mock.calls[0][0].handler).toBeTypeOf('function');

    settingsEvents.emit('settings:updated');
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);

    config = { enabled: true, intervalMinutes: 40 };
    settingsEvents.emit('settings:updated');
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(2);
    expect(scheduleMock.mock.calls[1][0].intervalMs).toBe(40 * 60 * 1000);

    config = { enabled: false, intervalMinutes: 40 };
    settingsEvents.emit('settings:updated');
    await start();
    expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo-sync');
  });

  it('applies an overlapping settings save after boot reconciliation', async () => {
    const bootConfig = Promise.withResolvers();
    const getConfig = vi.fn()
      .mockReturnValueOnce(bootConfig.promise)
      .mockResolvedValue({ enabled: false, intervalMinutes: 25 });
    const { start } = build(getConfig);

    const boot = start();
    settingsEvents.emit('settings:updated');
    await Promise.resolve();
    expect(getConfig).toHaveBeenCalledTimes(1);

    bootConfig.resolve({ enabled: true, intervalMinutes: 25 });
    await boot;
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo-sync');
    expect(registeredEvent).toBeNull();
  });

  it('no-ops (and never schedules) when disabled in settings', async () => {
    const { start } = build(vi.fn(async () => ({ enabled: false, intervalMinutes: 25 })));

    await start();
    await start();
    await start();
    await start();

    expect(scheduleMock).not.toHaveBeenCalled();
    expect(logs.filter((line) => line === '🧪 Demo sync scheduler: disabled in settings — skipping')).toHaveLength(1);
  });

  it('logs disabled state again after each enabled transition', async () => {
    let config = { enabled: false, intervalMinutes: 25 };
    const { start } = build(async () => config);
    await start();
    await start();
    config = { enabled: true, intervalMinutes: 25 };
    await start();
    config = { enabled: false, intervalMinutes: 25 };
    await start();
    await start();

    expect(logs.filter((line) => line === '🧪 Demo sync scheduler: disabled in settings — skipping')).toHaveLength(2);
  });

  it('registers one interval job with the domain id, interval, and metadata source', async () => {
    const { start } = build(vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })));

    await start();

    expect(scheduleMock).toHaveBeenCalledTimes(1);
    const [event] = scheduleMock.mock.calls[0];
    expect(event.id).toBe('demo-sync');
    expect(event.type).toBe('interval');
    // Minutes → ms, so a cadence change in settings can't silently become seconds.
    expect(event.intervalMs).toBe(25 * 60 * 1000);
    expect(event.metadata).toEqual({ source: 'demoScheduler' });
    expect(logs).toContain('🧪 Demo sync scheduler: registered every 25min');
  });

  it.each([0, -5, NaN, Infinity, undefined])('skips a sync interval of %s', async (intervalMinutes) => {
    const { start } = build(async () => ({ enabled: true, intervalMinutes }));

    await start();

    expect(scheduleMock).not.toHaveBeenCalled();
  });

  it('runs the sync on tick while still enabled', async () => {
    const { start, runSync } = build(vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })));

    await start();
    await scheduleMock.mock.calls[0][0].handler();

    expect(runSync).toHaveBeenCalledTimes(1);
  });

  it('re-reads enabled per tick so disabling in settings stops runs without a restart', async () => {
    const getConfig = vi.fn()
      .mockResolvedValueOnce({ enabled: true, intervalMinutes: 25 })
      .mockResolvedValue({ enabled: false, intervalMinutes: 25 });
    const { start, runSync } = build(getConfig);

    await start();
    await scheduleMock.mock.calls[0][0].handler();

    expect(runSync).not.toHaveBeenCalled();
    expect(logs).toContain('🧪 Demo sync scheduler: disabled since registration — skipping run');
  });

  it('keeps the registration interval locked even when settings change mid-flight', async () => {
    const getConfig = vi.fn()
      .mockResolvedValueOnce({ enabled: true, intervalMinutes: 25 })
      .mockResolvedValue({ enabled: true, intervalMinutes: 480 });
    const { start, runSync } = build(getConfig);

    await start();
    await scheduleMock.mock.calls[0][0].handler();

    expect(scheduleMock.mock.calls[0][0].intervalMs).toBe(25 * 60 * 1000);
    expect(runSync).toHaveBeenCalledTimes(1);
  });

  it('throws when runSync reports a detected failure via { ok: false }, so the run is recorded failed (#7549)', async () => {
    const runSync = vi.fn(async () => ({ ok: false, error: 'Full Disk Access required' }));
    const { start } = build(vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })), runSync);

    await start();

    await expect(scheduleMock.mock.calls[0][0].handler()).rejects.toThrow('Full Disk Access required');
  });

  it('does not throw when runSync succeeds with { ok: true }', async () => {
    const runSync = vi.fn(async () => ({ ok: true }));
    const { start } = build(vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })), runSync);

    await start();

    await expect(scheduleMock.mock.calls[0][0].handler()).resolves.toBeUndefined();
  });

  it('passes getLastRunAt reader result to schedule() (#12624)', async () => {
    const lastRunAt = '2026-10-20T12:00:00.000Z';
    const getLastRunAt = vi.fn(async () => lastRunAt);
    const { start } = build(
      vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })),
      vi.fn(),
      getLastRunAt
    );

    await start();

    expect(getLastRunAt).toHaveBeenCalledTimes(1);
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0][0].lastRunAt).toBe(lastRunAt);
  });

  it('handles failing getLastRunAt gracefully by scheduling with null lastRunAt (#12624)', async () => {
    const getLastRunAt = vi.fn(async () => { throw new Error('disk read failed'); });
    const { start } = build(
      vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })),
      vi.fn(),
      getLastRunAt
    );

    await start();

    expect(getLastRunAt).toHaveBeenCalledTimes(1);
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0][0].lastRunAt).toBeNull();
  });

  it('does not query isInstanceFeatureEnabled when featureId is omitted', async () => {
    const { start, runSync } = build(vi.fn(async () => ({ enabled: true, intervalMinutes: 25 })));

    await start();
    await scheduleMock.mock.calls[0][0].handler();

    expect(isInstanceFeatureEnabledMock).not.toHaveBeenCalled();
    expect(runSync).toHaveBeenCalledTimes(1);
  });

  it('omits registration at boot when featureId is disabled even if user sync is enabled', async () => {
    isInstanceFeatureEnabledMock.mockResolvedValue(false);
    const getConfig = vi.fn(async () => ({ enabled: true, intervalMinutes: 25 }));
    const getLastRunAt = vi.fn(async () => null);
    const { start } = build(getConfig, vi.fn(), getLastRunAt, { featureId: 'demo-feature' });

    await start();
    await start();

    expect(isInstanceFeatureEnabledMock).toHaveBeenCalledWith('demo-feature');
    expect(scheduleMock).not.toHaveBeenCalled();
    expect(getConfig).not.toHaveBeenCalled();
    expect(getLastRunAt).not.toHaveBeenCalled();
    expect(logs.filter((line) => line === '🧪 Demo sync scheduler: feature disabled on this instance — skipping')).toHaveLength(1);
  });

  it('cancels active job on settings:updated when featureId turns off and re-arms on re-enable', async () => {
    let featureEnabled = true;
    let config = { enabled: true, intervalMinutes: 30 };
    isInstanceFeatureEnabledMock.mockImplementation(async () => featureEnabled);
    const { start } = build(async () => config, vi.fn(), undefined, { featureId: 'demo-feature' });

    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);

    featureEnabled = false;
    settingsEvents.emit('settings:updated');
    await start();
    expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo-sync');
    expect(registeredEvent).toBeNull();

    // Re-enabling while user sync is off must stay unregistered.
    config = { enabled: false, intervalMinutes: 30 };
    featureEnabled = true;
    settingsEvents.emit('settings:updated');
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);

    // Re-enabling while user sync is on re-arms immediately.
    featureEnabled = false;
    settingsEvents.emit('settings:updated');
    await start();
    config = { enabled: true, intervalMinutes: 30 };
    featureEnabled = true;
    settingsEvents.emit('settings:updated');
    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(2);
    expect(registeredEvent).not.toBeNull();
  });

  it('re-checks isInstanceFeatureEnabled at tick time and skips runSync when disabled', async () => {
    let featureEnabled = true;
    isInstanceFeatureEnabledMock.mockImplementation(async () => featureEnabled);
    const getConfig = vi.fn(async () => ({ enabled: true, intervalMinutes: 25 }));
    const { start, runSync } = build(getConfig, vi.fn(), undefined, { featureId: 'demo-feature' });

    await start();
    const handler = scheduleMock.mock.calls[0][0].handler;

    featureEnabled = false;
    await handler();

    expect(runSync).not.toHaveBeenCalled();
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(logs).toContain('🧪 Demo sync scheduler: feature disabled since registration — skipping run');
  });

  it('cancels active feature-gated job when settings:invalidated fires and feature fails closed', async () => {
    let featureEnabled = true;
    isInstanceFeatureEnabledMock.mockImplementation(async () => featureEnabled);
    const { start } = build(async () => ({ enabled: true, intervalMinutes: 25 }), vi.fn(), undefined, { featureId: 'demo-feature' });

    await start();
    expect(scheduleMock).toHaveBeenCalledTimes(1);

    featureEnabled = false;
    settingsEvents.emit('settings:invalidated');
    await start();
    expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo-sync');
    expect(registeredEvent).toBeNull();
  });
});

describe('strict settings recovery', () => {
  it('coalesces failed reads, preserves the job, and applies a recovered disable', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const readSettings = vi.fn(async () => ({ settings: { active: true } }));
    const { reconcile, stop } = createSettingsGatedScheduler({
      id: 'demo', label: 'Demo', source: 'Demo',
      readSettings,
      toRegistration: ({ active }) => active ? { intervalMs: 60_000 } : null,
      run: vi.fn(),
    });
    try {
      await reconcile();
      readSettings.mockResolvedValueOnce({ corrupt: true }).mockResolvedValueOnce({ corrupt: true });
      await reconcile();
      await reconcile();
      expect(cancelMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      readSettings.mockResolvedValue({ settings: { active: false } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo');
      expect(scheduleMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop();
      vi.useRealTimers();
      error.mockRestore();
    }
  });
});

describe('settings update retry', () => {
  let scheduler;
  let readSettings;
  let toRegistration;
  let errorSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    readSettings = vi.fn(async () => ({ settings: { active: true } }));
    toRegistration = vi.fn(({ active }) => active ? { intervalMs: 60_000 } : null);
    scheduler = createSettingsGatedScheduler({
      id: 'demo', label: 'Demo', source: 'Demo', useSettingsSnapshot: false,
      readSettings, toRegistration, run: vi.fn(),
    });
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
    errorSpy.mockRestore();
  });

  it('coalesces failures and preserves the active job until the fresh read succeeds', async () => {
    await scheduler.reconcile();
    readSettings.mockRejectedValueOnce(new Error('DB unavailable'));
    toRegistration.mockRejectedValueOnce(new Error('inventory read failed'));
    settingsEvents.emit('settings:updated');
    settingsEvents.emit('settings:updated');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(readSettings).toHaveBeenCalledTimes(3);
    expect(cancelMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    readSettings.mockRejectedValueOnce(new Error('DB still unavailable'));
    await vi.advanceTimersByTimeAsync(1);
    expect(readSettings).toHaveBeenCalledTimes(4);
    expect(cancelMock).not.toHaveBeenCalled();

    readSettings.mockResolvedValue({ settings: { active: false } });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(readSettings).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelMock).toHaveBeenCalledExactlyOnceWith('demo');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying after the last backoff delay', async () => {
    readSettings.mockRejectedValue(new Error('DB unavailable'));
    settingsEvents.emit('settings:updated');

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(readSettings).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards a due retry when an in-flight reconciliation succeeds', async () => {
    readSettings.mockRejectedValueOnce(new Error('DB unavailable'));
    settingsEvents.emit('settings:updated');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    const pendingRead = Promise.withResolvers();
    readSettings.mockReturnValueOnce(pendingRead.promise);
    const save = scheduler.reconcile();
    await vi.advanceTimersByTimeAsync(5_000);
    pendingRead.resolve({ settings: { active: true } });
    await save;
    await vi.advanceTimersByTimeAsync(0);
    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry a failed read after the scheduler has stopped', async () => {
    const pendingRead = Promise.withResolvers();
    readSettings.mockReturnValueOnce(pendingRead.promise);
    settingsEvents.emit('settings:updated');
    await vi.advanceTimersByTimeAsync(0);
    expect(readSettings).toHaveBeenCalledTimes(1);

    scheduler.stop();
    pendingRead.reject(new Error('DB unavailable'));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

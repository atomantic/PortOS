import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const getDataRoot = () => lazyTempDataRoot('portos-stacker-news-scheduler-');
const scheduleSpy = vi.fn();
const cancelSpy = vi.fn();
const scheduledHandlers = new Map();
const listAccounts = vi.fn();
const getAccount = vi.fn();
const listTerritories = vi.fn();
const syncAccount = vi.fn();
const emit = vi.fn();

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: getDataRoot }));
vi.mock('./userActions.js', () => ({ recordUserAction: vi.fn(async () => ({ id: 'evt' })) }));
vi.mock('./socketIo.js', () => ({ emitToOperators: (...args) => emit(...args) }));
vi.mock('./eventScheduler.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    schedule: (config) => {
      scheduledHandlers.set(config.id, config.handler);
      scheduleSpy(config);
      return actual.schedule(config);
    },
    cancel: (id) => {
      cancelSpy(id);
      return actual.cancel(id);
    },
  };
});
vi.mock('./stackerNews.js', () => ({ listAccounts, getAccount, listTerritories, syncAccount }));

const { saveSettings, refreshSettingsIfChangedOnDisk, __resetSettingsCache, flushSettingsLedger } = await import('./settings.js');
const { getEvent, cancelAll } = await import('./eventScheduler.js');
const { reconcileStackerNewsSchedulers, stopStackerNewsSchedulers } = await import('./stackerNewsScheduler.js');

let logSpy;

describe('Stacker News scheduler', () => {
  beforeEach(async () => {
    stopStackerNewsSchedulers();
    cancelAll();
    scheduledHandlers.clear();
    await rm(join(getDataRoot(), 'settings.json'), { force: true });
    __resetSettingsCache();
    vi.clearAllMocks();
    listAccounts.mockResolvedValue([]);
    listTerritories.mockResolvedValue([]);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    stopStackerNewsSchedulers();
    cancelAll();
    await flushSettingsLedger();
    logSpy.mockRestore();
  });

  afterAll(cleanupTempDataRoots);

  it('only arms explicitly enabled monitoring accounts and does not sync at registration', async () => {
    listAccounts.mockResolvedValue([
      { id: 'enabled', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
      { id: 'quiet', enabled: true, monitoringEnabled: false, monitoringIntervalMinutes: 15 },
    ]);
    listTerritories.mockImplementation(async (id) => id === 'enabled' ? [{ monitoringEnabled: null }] : [{ monitoringEnabled: null }]);

    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(1);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(scheduleSpy.mock.calls[0][0]).toMatchObject({
      id: 'stacker-news-sync:enabled',
      type: 'interval',
      intervalMs: 900_000,
      metadata: { source: 'stackerNewsScheduler', accountId: 'enabled' },
    });
    expect(getEvent('stacker-news-sync:enabled')).not.toBeNull();
    expect(getEvent('stacker-news-sync:quiet')).toBeNull();
    expect(syncAccount).not.toHaveBeenCalled();
  });

  it('skips invalid monitoring intervals and still arms healthy accounts', async () => {
    listAccounts.mockResolvedValue([
      ...[0, -5, NaN, Infinity, undefined].map((monitoringIntervalMinutes, index) => ({
        id: `invalid-${index}`, enabled: true, monitoringEnabled: true, monitoringIntervalMinutes,
      })),
      { id: 'healthy', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
    ]);
    listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);

    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(1);
    expect(scheduleSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: 'stacker-news-sync:healthy', intervalMs: 900_000,
    }));
  });

  it('never arms account-only monitoring without an effectively monitored territory', async () => {
    listAccounts.mockResolvedValue([{ id: 'dormant', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 }]);
    for (const territories of [[], [{ monitoringEnabled: false }]]) {
      listTerritories.mockResolvedValue(territories);
      await expect(reconcileStackerNewsSchedulers()).resolves.toBe(0);
    }
    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(syncAccount).not.toHaveBeenCalled();
  });

  it('arms a territory-level opt-in and rechecks the effective setting before syncing', async () => {
    const account = { id: 'territory-opt-in', enabled: true, monitoringEnabled: false, monitoringIntervalMinutes: 30 };
    listAccounts.mockResolvedValue([account]);
    listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);
    getAccount.mockResolvedValue(account);

    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(1);
    const handler = scheduledHandlers.get('stacker-news-sync:territory-opt-in');
    await handler();
    expect(syncAccount).toHaveBeenCalledWith('territory-opt-in');
    expect(emit).toHaveBeenCalledWith('stacker-news:changed', { accountId: 'territory-opt-in' });
    expect(emit).toHaveBeenCalledTimes(1);

    listTerritories.mockResolvedValue([{ monitoringEnabled: false }]);
    await handler();
    expect(syncAccount).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('arms 0 jobs at boot while stacker-news or the comms group is disabled', async () => {
    listAccounts.mockResolvedValue([
      { id: 'acct-1', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
    ]);
    listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);

    await saveSettings({ instanceFeatures: { 'stacker-news': { enabled: false } } });
    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(0);
    expect(getEvent('stacker-news-sync:acct-1')).toBeNull();
    expect(listAccounts).not.toHaveBeenCalled();

    await saveSettings({ instanceFeatureGroups: { comms: { enabled: false } } });
    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(0);
    expect(getEvent('stacker-news-sync:acct-1')).toBeNull();
    expect(listAccounts).not.toHaveBeenCalled();
    expect(scheduleSpy).not.toHaveBeenCalled();
  });

  it('cancels all jobs immediately on stacker-news disable, skips in-flight ticks, and re-arms on re-enable without restart', async () => {
    const accounts = [
      { id: 'acct-1', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
      { id: 'acct-2', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 30 },
    ];
    listAccounts.mockResolvedValue(accounts);
    listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);
    getAccount.mockImplementation(async (id) => accounts.find((acct) => acct.id === id) ?? null);

    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(2);
    expect(getEvent('stacker-news-sync:acct-1')).not.toBeNull();
    expect(getEvent('stacker-news-sync:acct-2')).not.toBeNull();
    const capturedHandler = scheduledHandlers.get('stacker-news-sync:acct-1');

    // Disabling stacker-news cancels all jobs via settings:updated without calling reconcile manually.
    await saveSettings({ instanceFeatures: { 'stacker-news': { enabled: false } } });
    await vi.waitFor(() => {
      expect(getEvent('stacker-news-sync:acct-1')).toBeNull();
      expect(getEvent('stacker-news-sync:acct-2')).toBeNull();
    });

    // An in-flight tick captured prior to cancellation skips immediately.
    await capturedHandler();
    expect(getAccount).not.toHaveBeenCalled();
    expect(syncAccount).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();

    // Re-enabling stacker-news reconciles via settings:updated and re-arms enabled accounts.
    await saveSettings({ instanceFeatures: { 'stacker-news': { enabled: true } } });
    await vi.waitFor(() => {
      expect(getEvent('stacker-news-sync:acct-1')).not.toBeNull();
      expect(getEvent('stacker-news-sync:acct-2')).not.toBeNull();
    });
  });

  it('cancels all jobs when the comms group is disabled, skips in-flight ticks, and re-arms on re-enable', async () => {
    const accounts = [
      { id: 'acct-a', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 20 },
      { id: 'acct-b', enabled: true, monitoringEnabled: false, monitoringIntervalMinutes: 20 },
    ];
    listAccounts.mockResolvedValue(accounts);
    listTerritories.mockImplementation(async (id) => id === 'acct-a' ? [{ monitoringEnabled: true }] : [{ monitoringEnabled: false }]);
    getAccount.mockImplementation(async (id) => accounts.find((acct) => acct.id === id) ?? null);

    await expect(reconcileStackerNewsSchedulers()).resolves.toBe(1);
    expect(getEvent('stacker-news-sync:acct-a')).not.toBeNull();
    const capturedHandler = scheduledHandlers.get('stacker-news-sync:acct-a');

    await saveSettings({ instanceFeatureGroups: { comms: { enabled: false } } });
    await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-a')).toBeNull());

    await capturedHandler();
    expect(syncAccount).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();

    // Explicit per-feature override stays armed even while comms group is off.
    await saveSettings({
      instanceFeatureGroups: { comms: { enabled: false } },
      instanceFeatures: { 'stacker-news': { enabled: true } },
    });
    await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-a')).not.toBeNull());

    // Inheriting again under disabled comms disarms, then re-enabling comms re-arms only enabled accounts.
    await saveSettings({ instanceFeatureGroups: { comms: { enabled: false } } });
    await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-a')).toBeNull());

    await saveSettings({ instanceFeatureGroups: { comms: { enabled: true } } });
    await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-a')).not.toBeNull());
    expect(getEvent('stacker-news-sync:acct-b')).toBeNull();
  });

  it('cancels active jobs when settings:invalidated fires and re-arms after recovery', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      listAccounts.mockResolvedValue([
        { id: 'acct-1', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
      ]);
      listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);

      await expect(reconcileStackerNewsSchedulers()).resolves.toBe(1);
      expect(getEvent('stacker-news-sync:acct-1')).not.toBeNull();

      // Corrupt settings.json makes the re-read emit settings:invalidated and fail closed.
      await writeFile(join(getDataRoot(), 'settings.json'), '{not-valid-json', 'utf8');
      await refreshSettingsIfChangedOnDisk();
      await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-1')).toBeNull());

      // Restoring valid settings.json and reloading re-arms without restart.
      await writeFile(join(getDataRoot(), 'settings.json'), '{}', 'utf8');
      await refreshSettingsIfChangedOnDisk();
      await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-1')).not.toBeNull());
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('serializes overlapping reconciliation so a concurrent disable cannot be overwritten by an in-flight enable', async () => {
    const pendingAccounts = Promise.withResolvers();
    listAccounts.mockReturnValueOnce(pendingAccounts.promise);
    listTerritories.mockResolvedValue([{ monitoringEnabled: true }]);

    const inFlight = reconcileStackerNewsSchedulers();
    await vi.waitFor(() => expect(listAccounts).toHaveBeenCalledTimes(1));

    // Feature disabled while the first reconcile is still awaiting listAccounts().
    await saveSettings({ instanceFeatures: { 'stacker-news': { enabled: false } } });

    pendingAccounts.resolve([
      { id: 'acct-race', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15 },
    ]);
    await inFlight;

    // The queued disable reconciliation must run after and cancel the job.
    await vi.waitFor(() => expect(getEvent('stacker-news-sync:acct-race')).toBeNull());
    expect(cancelSpy).toHaveBeenCalledWith('stacker-news-sync:acct-race');
  });
});

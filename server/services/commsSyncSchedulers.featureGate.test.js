import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const imessageRunSyncMock = vi.fn(async () => ({ ok: true }));
const signalRunSyncMock = vi.fn(async () => ({ ok: true }));
const scheduledHandlers = new Map();

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-comms-sync-gate-') }));

vi.mock('./userActions.js', () => ({
  recordUserAction: vi.fn(async () => ({ id: 'evt' })),
}));

vi.mock('./eventScheduler.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    schedule: (config) => {
      scheduledHandlers.set(config.id, config.handler);
      return actual.schedule(config);
    },
  };
});

vi.mock('./imessageSync.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runSync: imessageRunSyncMock,
    readSyncState: vi.fn(async () => ({ lastRunAt: null })),
  };
});

vi.mock('./signalSync.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runSync: signalRunSyncMock,
    readSyncState: vi.fn(async () => ({ lastRunAt: null })),
  };
});

const { saveSettings, __resetSettingsCache, flushSettingsLedger } = await import('./settings.js');
const { getEvent, cancelAll } = await import('./eventScheduler.js');
const { getImessageConfig } = await import('./imessageSync.js');
const { getSignalConfig } = await import('./signalSync.js');
const { startImessageScheduler } = await import('./imessageScheduler.js');
const { startSignalScheduler } = await import('./signalScheduler.js');

let logSpy;

beforeEach(() => {
  cancelAll();
  scheduledHandlers.clear();
  __resetSettingsCache();
  imessageRunSyncMock.mockClear();
  signalRunSyncMock.mockClear();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  cancelAll();
  await flushSettingsLedger();
  logSpy.mockRestore();
});

afterAll(cleanupTempDataRoots);

describe('iMessage and Signal sync scheduler instance feature gating (#21388)', () => {
  it('omits registration at boot when imessage, signal, or comms group is disabled while leaving configs intact', async () => {
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatures: {
        imessage: { enabled: false },
        signal: { enabled: false },
      },
    });
    await Promise.all([startImessageScheduler(), startSignalScheduler()]);

    expect(getEvent('imessage-sync')).toBeNull();
    expect(getEvent('signal-sync')).toBeNull();
    // Direct-link settings drawers still read persisted sync config unchanged.
    expect(await getImessageConfig()).toEqual({ enabled: true, intervalMinutes: 30 });
    expect(await getSignalConfig()).toEqual({ enabled: true, intervalMinutes: 60 });

    // Inheriting under a disabled comms group also blocks boot registration.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatureGroups: { comms: { enabled: false } },
    });
    await Promise.all([startImessageScheduler(), startSignalScheduler()]);

    expect(getEvent('imessage-sync')).toBeNull();
    expect(getEvent('signal-sync')).toBeNull();
  });

  it('cancels active jobs immediately on feature or comms-group disable and re-arms on re-enable without calling start again', async () => {
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
    });
    await Promise.all([startImessageScheduler(), startSignalScheduler()]);

    expect(getEvent('imessage-sync')).not.toBeNull();
    expect(getEvent('signal-sync')).not.toBeNull();

    // Disable only iMessage — settings:updated cancels imessage-sync, leaves signal-sync active.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatures: { imessage: { enabled: false } },
    });
    await vi.waitFor(() => expect(getEvent('imessage-sync')).toBeNull());
    expect(getEvent('signal-sync')).not.toBeNull();

    // Re-enable iMessage — settings:updated immediately re-arms imessage-sync.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatures: { imessage: { enabled: true } },
    });
    await vi.waitFor(() => expect(getEvent('imessage-sync')).not.toBeNull());
    expect(getEvent('signal-sync')).not.toBeNull();

    // Disable Signal alone — settings:updated cancels signal-sync, leaves imessage-sync active.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatures: { signal: { enabled: false } },
    });
    await vi.waitFor(() => expect(getEvent('signal-sync')).toBeNull());
    expect(getEvent('imessage-sync')).not.toBeNull();

    // Re-enable both under default inheritance, then disable the entire comms group.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
    });
    await vi.waitFor(() => expect(getEvent('signal-sync')).not.toBeNull());
    expect(getEvent('imessage-sync')).not.toBeNull();

    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatureGroups: { comms: { enabled: false } },
    });
    await vi.waitFor(() => {
      expect(getEvent('imessage-sync')).toBeNull();
      expect(getEvent('signal-sync')).toBeNull();
    });

    // Re-enabling comms re-arms only the domain whose user sync is enabled.
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: false, intervalMinutes: 60 },
      instanceFeatureGroups: { comms: { enabled: true } },
    });
    await vi.waitFor(() => expect(getEvent('imessage-sync')).not.toBeNull());
    expect(getEvent('signal-sync')).toBeNull();
  });

  it('skips tick execution when feature or comms group is disabled after registration', async () => {
    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
    });
    await Promise.all([startImessageScheduler(), startSignalScheduler()]);

    const imessageHandler = scheduledHandlers.get('imessage-sync');
    const signalHandler = scheduledHandlers.get('signal-sync');
    expect(imessageHandler).toBeTypeOf('function');
    expect(signalHandler).toBeTypeOf('function');

    await saveSettings({
      imessage: { enabled: true, intervalMinutes: 30 },
      signal: { enabled: true, intervalMinutes: 60 },
      instanceFeatureGroups: { comms: { enabled: false } },
    });

    await imessageHandler();
    await signalHandler();

    expect(imessageRunSyncMock).not.toHaveBeenCalled();
    expect(signalRunSyncMock).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(getEvent('imessage-sync')).toBeNull();
      expect(getEvent('signal-sync')).toBeNull();
    });
  });
});

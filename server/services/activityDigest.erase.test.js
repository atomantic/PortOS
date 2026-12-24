import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('digest-erase-') }));
afterAll(cleanupTempDataRoots);

// refreshDigestsAfterErase against an in-memory Daily Log and Timeline. The
// store-backed paths are covered by activityDigestErase.db.test.js.
const state = vi.hoisted(() => ({ journals: {}, events: {}, settings: {}, updateSettings: null }));
vi.mock('../lib/settingsStore.js', () => ({
  createSettingsStore: () => ({ get: async () => state.settings, update: (patch, ...rest) => (state.updateSettings ? state.updateSettings(patch, ...rest) : patch) }),
}));
vi.mock('./humanActivity.js', () => ({
  getDaySummary: vi.fn(async ({ date }) => ({ events: state.events[date] || [] })),
}));
vi.mock('./brain/brainJournal.js', async () => {
  const { replaceMarkedSection } = await import('../lib/markedSection.js');
  return {
    isIsoDate: () => true,
    getJournal: vi.fn(async (date) => (date in state.journals ? { content: state.journals[date] } : null)),
    upsertAutoSection: vi.fn(async (date, body, markers) => {
      state.journals[date] = replaceMarkedSection(state.journals[date] || '', body, markers);
    }),
  };
});
// Every day but one has a memory copy. The real copies are in activityDigestErase.db.test.js.
vi.mock('./brain/brainMemoryBridge.js', () => ({
  bridgeKey: (type, id) => `${type}:${id}`,
  loadBridgeMap: vi.fn(async () => ({ 'journals:2026-07-04': 'mem-4', 'journals:2026-07-05': 'mem-5' })),
  refreshDailyLogMemory: vi.fn(async () => {}),
}));
vi.mock('./askConversations.js', () => ({ eraseSources: vi.fn(async () => 0) }));
vi.mock('./tribe.js', () => ({ getPerson: vi.fn(async () => null) }));
vi.mock('./provider/providers.js', () => ({
  getProviderById: vi.fn(async () => ({ id: 'example-provider', type: 'api', enabled: true, defaultModel: 'example-model' })),
}));
vi.mock('./promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('./privacy/runPurge.js', async (original) => {
  const { purgeStoredRunsBySource } = await original();
  return { purgeStoredRunsBySource: vi.fn(purgeStoredRunsBySource) };
});

import { eraseSources } from './askConversations.js';
import { getJournal, upsertAutoSection } from './brain/brainJournal.js';
import { refreshDailyLogMemory } from './brain/brainMemoryBridge.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { purgeStoredRunsBySource } from './privacy/runPurge.js';
import { PATHS } from '../lib/fileUtils.js';
import { refreshDigestsAfterErase, runDigestForDate } from './activityDigest.js';

const DAY = '2026-07-04';
const OTHER_DAY = '2026-07-05';
const meeting = (title) => ({ kind: 'calendar.event', title, participants: [] });
const savedRun = async (id, source) => {
  await mkdir(join(PATHS.runs, id), { recursive: true });
  await writeFile(join(PATHS.runs, id, 'metadata.json'), JSON.stringify({ id, source }));
  await writeFile(join(PATHS.runs, id, 'prompt.txt'), 'Meetings: Secret plan');
};
const hasRun = (id) => existsSync(join(PATHS.runs, id));

describe('refreshDigestsAfterErase (#26075)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.journals = {};
    state.events = {};
    state.settings = { provider: 'example-provider' };
    runPromptThroughProvider.mockResolvedValue({ text: 'I met about the secret plan.' });
  });

  it('rebuilds a narrative digest as bullets without a provider call', async () => {
    state.journals[DAY] = 'My own note';
    state.events[DAY] = [meeting('Secret plan'), meeting('Standup')];
    await runDigestForDate(DAY);
    expect(state.journals[DAY]).toContain('I met about the secret plan.');
    runPromptThroughProvider.mockClear();

    state.events[DAY] = [meeting('Standup')];
    await refreshDigestsAfterErase([DAY]);

    expect(state.journals[DAY]).toMatch(/^My own note\n\n/);
    expect(state.journals[DAY]).toContain('- Standup');
    expect(state.journals[DAY]).not.toMatch(/secret plan/i);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('writes neither a day without a digest nor a day that lost no events', async () => {
    state.settings = {};
    state.events[OTHER_DAY] = [meeting('Standup')];
    await runDigestForDate(OTHER_DAY);
    state.journals[DAY] = 'My own note';
    state.events[DAY] = [meeting('Standup')];
    upsertAutoSection.mockClear();

    await refreshDigestsAfterErase([DAY, '2026-07-06']);
    await refreshDigestsAfterErase([]);

    expect(upsertAutoSection).not.toHaveBeenCalled();
    expect(state.journals[DAY]).toBe('My own note');
    expect(refreshDailyLogMemory).not.toHaveBeenCalled();
    expect(eraseSources).not.toHaveBeenCalled();
  });

  it('rewrites the memory copy of each refreshed day, then blanks what Ask cited from those (#26184)', async () => {
    state.settings = {};
    for (const date of [DAY, OTHER_DAY, '2026-07-06']) {
      state.events[date] = [meeting('Secret plan')];
      await runDigestForDate(date);
      state.events[date] = [];
    }
    const entryAtRefresh = [];
    refreshDailyLogMemory.mockImplementation(async (date) => { entryAtRefresh.push(state.journals[date]); });

    await refreshDigestsAfterErase([DAY, OTHER_DAY, '2026-07-06']);

    expect(refreshDailyLogMemory.mock.calls).toEqual([[DAY, 'mem-4'], [OTHER_DAY, 'mem-5']]);
    expect(entryAtRefresh).toEqual(['', '']);
    expect(eraseSources).toHaveBeenCalledOnce();
    expect(eraseSources.mock.invocationCallOrder[0]).toBeGreaterThan(refreshDailyLogMemory.mock.invocationCallOrder[1]);
    const [matches] = eraseSources.mock.lastCall;
    expect(['memory:mem-4', 'memory:mem-5', 'memory:mem-6', 'goal:mem-4'].filter((id) => matches({ id })))
      .toEqual(['memory:mem-4', 'memory:mem-5']);
  });

  it('goes on to the other copies when one cannot be rewritten, then reports the first failure', async () => {
    state.settings = {};
    for (const date of [DAY, OTHER_DAY]) {
      state.events[date] = [meeting('Secret plan')];
      await runDigestForDate(date);
      state.events[date] = [];
    }
    refreshDailyLogMemory.mockRejectedValueOnce(new Error('Database unavailable'));
    eraseSources.mockRejectedValueOnce(new Error('File is locked'));

    await expect(refreshDigestsAfterErase([DAY, OTHER_DAY])).rejects.toThrow('Database unavailable');
    expect(refreshDailyLogMemory).toHaveBeenCalledTimes(2);
    expect(eraseSources.mock.lastCall[0]({ id: 'memory:mem-4' })).toBe(true);
  });

  it('keeps a draft that was waiting on its provider from writing the erased details back', async () => {
    state.events[DAY] = [meeting('Secret plan'), meeting('Standup')];
    let answer;
    runPromptThroughProvider.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const draft = runDigestForDate(DAY);
    await vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalled());

    state.events[DAY] = [meeting('Standup')];
    await refreshDigestsAfterErase([DAY]);
    answer({ text: 'I met about the secret plan.' });

    expect(await draft).toMatchObject({ drafted: true, usedLlm: false });
    expect(state.journals[DAY]).toContain('- Standup');
    expect(state.journals[DAY]).not.toMatch(/secret plan/i);
  });

  it('refreshes the remaining days when one fails, then reports the failure', async () => {
    state.settings = {};
    for (const date of [DAY, OTHER_DAY]) {
      state.events[date] = [meeting('Secret plan')];
      await runDigestForDate(date);
      state.events[date] = [];
    }
    getJournal.mockRejectedValueOnce(new Error('Storage unavailable'));

    await expect(refreshDigestsAfterErase([DAY, OTHER_DAY])).rejects.toThrow('Storage unavailable');
    expect(state.journals[OTHER_DAY]).toBe('');
  });

  it('removes the saved narrative runs of any day and no other run, and only when an event was erased (#26116)', async () => {
    await savedRun('digest-run', 'activity-digest');
    await savedRun('other-run', 'insights-narrative');

    await refreshDigestsAfterErase([]);
    expect(hasRun('digest-run')).toBe(true);

    await refreshDigestsAfterErase([DAY]);
    expect(hasRun('digest-run')).toBe(false);
    expect(hasRun('other-run')).toBe(true);
  });

  it('removes the run of a draft that was open during the erase', async () => {
    state.events[DAY] = [meeting('Secret plan')];
    let answer;
    runPromptThroughProvider.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const draft = runDigestForDate(DAY);
    await vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalled());

    await refreshDigestsAfterErase([DAY]);
    await savedRun('late-run', 'activity-digest');
    answer({ text: 'I met about the secret plan.' });
    await draft;

    expect(hasRun('late-run')).toBe(false);
  });

  it('still refreshes the digests when the saved runs cannot be removed, then reports the failure', async () => {
    state.settings = {};
    state.events[DAY] = [meeting('Secret plan')];
    await runDigestForDate(DAY);
    state.events[DAY] = [];
    purgeStoredRunsBySource.mockRejectedValueOnce(new Error('Folder is locked'));

    await expect(refreshDigestsAfterErase([DAY])).rejects.toThrow('Folder is locked');
    expect(state.journals[DAY]).toBe('');
  });
});

// A draft on a machine with no Timeline events for the day must not clear the
// section another machine wrote: journal entries sync, the Timeline does not.
describe('runDigestForDate with no local events (#26179)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.journals = {};
    state.events = {};
    state.settings = {};
    state.updateSettings = vi.fn(async (patch) => patch);
    runPromptThroughProvider.mockResolvedValue({ text: 'I met about the standup.' });
  });

  it('leaves an existing digest section and the entry alone', async () => {
    state.journals[DAY] = 'My own note';
    state.events[DAY] = [meeting('Standup')];
    await runDigestForDate(DAY);
    const before = state.journals[DAY];
    upsertAutoSection.mockClear();

    state.events[DAY] = [];
    expect(await runDigestForDate(DAY)).toMatchObject({ drafted: false, reason: 'no-activity' });

    expect(upsertAutoSection).not.toHaveBeenCalled();
    expect(state.journals[DAY]).toBe(before);
    expect(state.journals[DAY]).toContain('- Standup');
  });

  it('writes nothing when there is no section and no events', async () => {
    state.journals[DAY] = 'My own note';
    upsertAutoSection.mockClear();

    expect(await runDigestForDate(DAY)).toMatchObject({ reason: 'no-activity' });

    expect(upsertAutoSection).not.toHaveBeenCalled();
    expect(state.journals[DAY]).toBe('My own note');
  });

  it('still stamps the scheduler run', async () => {
    await runDigestForDate(DAY, { recordRun: true });
    expect(state.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ lastRunDate: DAY }));
  });

  it('removes the section when the last event of the day is erased while its draft runs', async () => {
    state.settings = { provider: 'example-provider' };
    state.journals[DAY] = 'My own note';
    state.events[DAY] = [meeting('Secret plan')];
    await runDigestForDate(DAY);
    expect(state.journals[DAY]).toContain('- Secret plan');
    state.events[DAY] = [meeting('Standup')];
    let answer;
    runPromptThroughProvider.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const draft = runDigestForDate(DAY);
    await vi.waitFor(() => expect(runPromptThroughProvider).toHaveBeenCalled());

    state.events[DAY] = [];
    await refreshDigestsAfterErase([DAY]);
    answer({ text: 'unused' });

    expect(await draft).toMatchObject({ drafted: false, reason: 'no-activity' });
    expect(state.journals[DAY]).toBe('My own note');
  });
});

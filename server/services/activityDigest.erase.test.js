import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('digest-erase-') }));
afterAll(cleanupTempDataRoots);

// refreshDigestsAfterErase against an in-memory Daily Log and Timeline. The
// store-backed paths are covered by activityDigestErase.db.test.js.
const state = vi.hoisted(() => ({ journals: {}, events: {}, settings: {} }));
vi.mock('../lib/settingsStore.js', () => ({
  createSettingsStore: () => ({ get: async () => state.settings, update: async (patch) => patch }),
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
vi.mock('./tribe.js', () => ({ getPerson: vi.fn(async () => null) }));
vi.mock('./provider/providers.js', () => ({
  getProviderById: vi.fn(async () => ({ id: 'example-provider', type: 'api', enabled: true, defaultModel: 'example-model' })),
}));
vi.mock('./promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('./privacy/runPurge.js', async (original) => {
  const { purgeStoredRunsBySource } = await original();
  return { purgeStoredRunsBySource: vi.fn(purgeStoredRunsBySource) };
});

import { getJournal, upsertAutoSection } from './brain/brainJournal.js';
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

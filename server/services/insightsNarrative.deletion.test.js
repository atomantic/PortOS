import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

vi.mock('../lib/paths.js', async importOriginal => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-insights-narrative-del-') });
});
vi.mock('./provider/providerExecutionReadiness.js', () => ({
  ensureManagedRuntimeReady: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('./provider/providers.js', () => ({
  getActiveProvider: vi.fn(),
  getProviderById: vi.fn(),
}));
vi.mock('./aiProvider.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, callProviderAISimple: vi.fn() };
});
vi.mock('./mortalLoomStore.js', () => ({
  isMortalLoomEnabled: vi.fn(async () => false),
  mlArrayIfEnabled: vi.fn(async () => null),
  mlGetProfileIfEnabled: vi.fn(async () => null),
  readDailyLogIfEnabled: vi.fn(async () => null),
}));
vi.mock('./settings.js', () => ({
  getSettings: vi.fn(async () => ({ timezone: 'UTC' })),
}));

const { cleanupTempDataRoots } = await import('../lib/mockPathsDataRoot.js');
const { PATHS, atomicWrite } = await import('../lib/fileUtils.js');
const { callProviderAISimple } = await import('./aiProvider.js');
const { getActiveProvider } = await import('./provider/providers.js');
const { getCrossDomainNarrative, refreshCrossDomainNarrative } = await import('./insightsService.js');
const { addBloodTest, removeBloodTest } = await import('./meatspace/meatspaceHealth.js');
const { deleteHealthDay, writeDayFile } = await import('./appleHealthIngest.js');
const { logDrink, removeDrink } = await import('./meatspace/meatspaceAlcohol.js');
const { logNicotine, removeNicotine } = await import('./meatspace/meatspaceNicotine.js');
const { deleteMarker } = await import('./genome.js');
const { addTasteEntry, deleteTasteEntry } = await import('./digitalTwin/tasteMemory.js');
const { applyMeatspaceRemote } = await import('./dataSync/categories/meatspace.js');
const { applyDigitalTwinRemote } = await import('./digitalTwin/digital-twin-sync.js');
const { ROW_TOMBSTONES_KEY } = await import('../lib/meatspaceRowIdentity.js');
const { DAILY_LOG_TOMBSTONES_KEY } = await import('./meatspace/meatspaceDailyLog.js');

const narrativeFile = () => join(PATHS.data, 'insights', 'narrative.json');
const insightsRunDir = () => join(PATHS.runs, 'run-insights-legacy');
const otherRunDir = () => join(PATHS.runs, 'run-other-feature');

async function seedNarrativeAndRuns() {
  await atomicWrite(narrativeFile(), {
    text: 'Cached narrative referencing personal records.',
    previousText: 'Older cached narrative.',
    generatedAt: '2026-06-01T00:00:00.000Z',
    previousGeneratedAt: '2026-05-01T00:00:00.000Z',
    model: 'model-1',
  });
  await atomicWrite(join(insightsRunDir(), 'metadata.json'), {
    id: 'run-insights-legacy',
    source: 'insights-narrative',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
  await atomicWrite(join(otherRunDir(), 'metadata.json'), {
    id: 'run-other-feature',
    source: 'other-feature',
    createdAt: '2026-06-01T00:00:00.000Z',
  });
}

function expectCleared() {
  expect(existsSync(narrativeFile())).toBe(false);
  expect(existsSync(insightsRunDir())).toBe(false);
  expect(existsSync(otherRunDir())).toBe(true);
}

function expectIntact() {
  expect(existsSync(narrativeFile())).toBe(true);
  expect(existsSync(insightsRunDir())).toBe(true);
  expect(existsSync(otherRunDir())).toBe(true);
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const dir of [
    join(PATHS.data, 'insights'),
    PATHS.runs,
    PATHS.meatspace,
    PATHS.health,
    PATHS.digitalTwin,
  ]) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  }
  await seedNarrativeAndRuns();
});

afterAll(cleanupTempDataRoots);

describe('local upstream deletions clear cached Insights narrative and legacy runs', () => {
  it('clears on removeBloodTest and leaves cache intact when id is missing', async () => {
    const added = await addBloodTest({ date: '2026-06-01', ldl: 110 });
    expect(await removeBloodTest('non-existent-id')).toBeNull();
    expectIntact();

    const removed = await removeBloodTest(added.id);
    expect(removed?.id).toBe(added.id);
    expectCleared();
    await expect(getCrossDomainNarrative()).resolves.toEqual({ available: false, reason: 'not_generated' });
  });

  it('clears on deleteHealthDay and leaves cache intact when day is missing', async () => {
    expect(await deleteHealthDay('2026-06-02')).toBeNull();
    expectIntact();

    await writeDayFile('2026-06-02', { date: '2026-06-02', metrics: { step_count: [{ qty: 5000 }] } });
    const removed = await deleteHealthDay('2026-06-02');
    expect(removed).toEqual({ date: '2026-06-02' });
    expectCleared();
  });

  it('clears on alcohol and nicotine event removal and ignores missing events', async () => {
    const loggedDrink = await logDrink({ name: 'Example IPA', oz: 12, abv: 6, count: 1, date: '2026-06-01' });
    expect(await removeDrink('2026-06-01', 99)).toBeNull();
    expectIntact();

    expect(await removeDrink('2026-06-01', 0, loggedDrink.drink.id)).toBeTruthy();
    expectCleared();

    await seedNarrativeAndRuns();
    const loggedNicotine = await logNicotine({ product: 'Example Pouch', mgPerUnit: 3, count: 1, date: '2026-06-01' });
    expect(await removeNicotine('2026-06-01', 0, loggedNicotine.item.id)).toBeTruthy();
    expectCleared();
  });

  it('clears on deleteMarker and leaves cache intact when marker is missing', async () => {
    await atomicWrite(join(PATHS.meatspace, 'genome.json'), {
      uploaded: true,
      uploadedAt: '2026-06-01T00:00:00.000Z',
      filename: 'synthetic.txt',
      snpCount: 1,
      build: 'Build 37',
      savedMarkers: {
        'marker-1': { rsid: 'rs1799945', gene: 'HFE', name: 'HFE H63D', category: 'iron', genotype: 'C/G', status: 'concern' },
      },
      lastScanAt: null,
    });

    expect(await deleteMarker('missing-marker')).toEqual({ error: 'Marker not found' });
    expectIntact();

    expect(await deleteMarker('marker-1')).toEqual({ success: true });
    expectCleared();
  });

  it('clears on deleteTasteEntry', async () => {
    const entry = await addTasteEntry({ kind: 'like', domain: 'music', text: 'Sparse arrangements.' });
    expectIntact();

    await deleteTasteEntry(entry.id);
    expectCleared();
  });
});

describe('peer-synced tombstone deletions clear cached Insights narrative and legacy runs', () => {
  it('clears when applyMeatspaceRemote tombstones a blood test, but not on non-delete updates', async () => {
    const added = await addBloodTest({ date: '2026-06-01', ldl: 110 });

    await applyMeatspaceRemote({
      'blood-tests.json': {
        tests: [
          { id: 'peer-blood-2', date: '2026-06-05', hdl: 65, createdAt: '2026-06-05T00:00:00.000Z' },
        ],
      },
    });
    expectIntact();

    await applyMeatspaceRemote({
      'blood-tests.json': {
        tests: [],
        [ROW_TOMBSTONES_KEY]: [{ id: added.id, deletedAt: new Date(Date.now() + 60_000).toISOString() }],
      },
    });
    expectCleared();
  });

  it('clears when applyMeatspaceRemote tombstones an alcohol/nicotine event, but not on additions or date moves', async () => {
    const logged = await logDrink({ name: 'Example Lager', oz: 12, abv: 5, count: 1, date: '2026-06-01' });

    // Non-delete: remote adds a drink and moves the existing drink to a new date.
    const movedAt = new Date(Date.now() + 30_000).toISOString();
    await applyMeatspaceRemote({
      'daily-log.json': {
        entries: [
          {
            date: '2026-06-02',
            alcohol: {
              drinks: [
                { ...logged.drink, updatedAt: movedAt },
                { id: 'peer-drink-2', name: 'Example Cider', oz: 12, abv: 5, count: 1, createdAt: movedAt, updatedAt: movedAt },
              ],
              standardDrinks: 2,
            },
          },
        ],
      },
    });
    expectIntact();

    // Tombstone deletion of the drink clears narrative + legacy runs.
    await applyMeatspaceRemote({
      'daily-log.json': {
        entries: [],
        [DAILY_LOG_TOMBSTONES_KEY]: [{ id: logged.drink.id, deletedAt: new Date(Date.now() + 60_000).toISOString() }],
      },
    });
    expectCleared();
  });

  it('clears when applyDigitalTwinRemote tombstones a taste memory entry, but not on non-delete updates', async () => {
    const entry = await addTasteEntry({ kind: 'like', domain: 'music', text: 'Warm analog synths.' });

    // Non-delete update: remote adds another live entry and edits the existing one.
    const editAt = new Date(Date.now() + 30_000).toISOString();
    await applyDigitalTwinRemote({
      taste: {
        memory: {
          version: 1,
          entries: [
            { ...entry, text: 'Warm analog synths and tape delay.', updatedAt: editAt, ownerAt: editAt },
            {
              id: 'peer-taste-2', kind: 'dislike', domain: 'film', text: 'Shaky cam.',
              evidence: [], confidence: 3, source: 'owner', pinned: false,
              updatedAt: editAt, ownerAt: editAt, deletedAt: null,
            },
          ],
          learnedAt: null,
          evidenceThrough: null,
        },
      },
    });
    expectIntact();

    // Remote tombstone sets deletedAt on the live entry -> clears narrative + legacy runs.
    const deleteAt = new Date(Date.now() + 60_000).toISOString();
    await applyDigitalTwinRemote({
      taste: {
        memory: {
          version: 1,
          entries: [
            {
              ...entry,
              deletedAt: deleteAt,
              updatedAt: deleteAt,
              ownerAt: deleteAt,
            },
          ],
          learnedAt: null,
          evidenceThrough: null,
        },
      },
    });
    expectCleared();
  });
});

describe('in-flight narrative refresh cannot resurrect deleted data', () => {
  beforeEach(() => {
    getActiveProvider.mockResolvedValue({
      id: 'provider-1',
      name: 'Example Provider',
      type: 'api',
      endpoint: 'https://api.example.com/v1',
      defaultModel: 'model-1',
    });
  });

  it('discards an in-flight refresh when a local delete commits mid-generation', async () => {
    const entry = await addTasteEntry({ kind: 'like', domain: 'music', text: 'Sparse arrangements.' });
    const requested = Promise.withResolvers();
    const providerResponse = Promise.withResolvers();
    callProviderAISimple.mockImplementationOnce(() => {
      requested.resolve();
      return providerResponse.promise;
    });

    const refresh = refreshCrossDomainNarrative();
    try {
      await requested.promise;
      await deleteTasteEntry(entry.id);
    } finally {
      providerResponse.resolve({ text: 'Stale narrative mentioning sparse arrangements.' });
      await refresh;
    }

    await expect(refresh).resolves.toEqual({ available: false, reason: 'not_generated' });
    expectCleared();
  });

  it('discards an in-flight refresh when a peer-synced tombstone delete commits mid-generation', async () => {
    const added = await addBloodTest({ date: '2026-06-01', ldl: 110 });
    await addTasteEntry({ kind: 'like', domain: 'music', text: 'Dry drums.' });
    const requested = Promise.withResolvers();
    const providerResponse = Promise.withResolvers();
    callProviderAISimple.mockImplementationOnce(() => {
      requested.resolve();
      return providerResponse.promise;
    });

    const refresh = refreshCrossDomainNarrative();
    try {
      await requested.promise;
      await applyMeatspaceRemote({
        'blood-tests.json': {
          tests: [],
          [ROW_TOMBSTONES_KEY]: [{ id: added.id, deletedAt: new Date(Date.now() + 60_000).toISOString() }],
        },
      });
    } finally {
      providerResponse.resolve({ text: 'Stale narrative mentioning LDL 110.' });
      await refresh;
    }

    await expect(refresh).resolves.toEqual({ available: false, reason: 'not_generated' });
    expectCleared();
  });
});

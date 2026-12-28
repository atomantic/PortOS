import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const fault = vi.hoisted(() => ({ path: null }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original();
  return { ...fs, readFile: (...args) => String(args[0]) === fault.path
    ? Promise.reject(Object.assign(new Error('injected read failure'), { code: 'EACCES' }))
    : fs.readFile(...args) };
});
vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-personal-read-safety-'),
  overrides: { dataPath: (...parts) => join(lazyTempDataRoot('portos-personal-read-safety-'), ...parts) },
}));
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-personal-read-safety-'),
  overrides: { dataPath: (...parts) => join(lazyTempDataRoot('portos-personal-read-safety-'), ...parts) },
}));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: async () => 'UTC', userLocalToday: async () => '2026-01-02' }));
vi.mock('./characterSkills.js', () => ({ getCharacterSkills: async () => [] }));
vi.mock('./characterMetrics.js', () => ({ getCharacterMetrics: async () => [] }));
vi.mock('./characterSignals.js', () => ({ createSignalContext: () => () => null }));
vi.mock('./cos/cosTaskStore.js', () => ({ getAllTasks: async () => ({ user: { tasks: [] }, cos: { tasks: [] } }) }));
vi.mock('./jira.js', () => ({}));
vi.mock('./provider/providers.js', () => ({ getActiveProvider: async () => null, getProviderById: async () => null }));
vi.mock('./aiProvider.js', () => ({ callProviderAISimple: vi.fn(), parseLLMJSON: vi.fn() }));
vi.mock('./promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('../lib/db.js', () => ({ query: async () => ({ rows: [] }), ensureSchema: async () => {} }));
vi.mock('./brain/brainStorage.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { brainEvents: new EventEmitter(), now: () => new Date().toISOString(),
    getAll: async () => [], listStoredIds: async () => [], getById: async () => null };
});
vi.mock('./obsidian.js', () => ({}));
vi.mock('./notifications.js', () => ({ addNotification: vi.fn(), completeNotificationActions: async () => [], NOTIFICATION_TYPES: {}, exists: async () => false }));
vi.mock('./calendarSync.js', () => ({
  getEvents: async () => ({ events: [{ id: 'example', accountId: 'example-account' }], total: 1 }),
  withCalendarAccountWrite: async (_accountId, write) => write(),
}));
vi.mock('./calendarAccounts.js', () => ({}));
vi.mock('./identity.js', () => ({ reconcileCalendarProgress: vi.fn(), getGoals: async () => ({ goals: [] }) }));

vi.mock('./settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { settingsEvents: new EventEmitter(), getSettings: async () => ({
    mortalloom: { enabled: false, path: join(lazyTempDataRoot('portos-personal-read-safety-'), 'mortal-source.json') },
  }) };
});
vi.mock('./cos/cosAgentLifecycle.js', () => ({ getAgents: async () => [] }));
vi.mock('./digitalTwin/digital-twin-meta.js', () => ({ loadMeta: async () => ({}), saveMeta: vi.fn(), withMetaLock: (fn) => fn(), digitalTwinEvents: { emit: vi.fn() } }));

import { PATHS } from '../lib/fileUtils.js';
let { mergeIntoDay } = {};
let { saveStory, updateConfig } = {};
let { updateCharacterFields } = {};
let { confirmEvent } = {};
let { updateBirthDate } = {};
let { addCustomDrink, logDrink } = {};
let { addActivity, addLifeEvent } = {};
let { addCustomProduct, logNicotine } = {};
let { setKochLevel } = {};
let { saveStoredPostSession, saveStoredTrainingRun } = {};
let { aggregateTwinEvidence } = {};
let { listJournals, _clearObsidianLocationsCacheForTest } = {};

let { updatePostConfig } = {};
let { createMemoryItem } = {};
let { createLearnDeck } = {};
let { applySessionToReviewSchedule } = {};
let { recordUserAction } = {};
let { getDigitalTwinSnapshot, applyDigitalTwinRemote } = {};


// Load service boundaries only after the isolated filesystem and dependency mocks are installed.
beforeAll(async () => {
  ({ mergeIntoDay } = await import('./appleHealthIngest.js'));
  ({ saveStory, updateConfig } = await import('./autobiography.js'));
  ({ updateCharacterFields } = await import('./character.js'));
  ({ confirmEvent } = await import('./dailyReview.js'));
  ({ updateBirthDate } = await import('./meatspace/meatspace.js'));
  ({ addCustomDrink, logDrink } = await import('./meatspace/meatspaceAlcohol.js'));
  ({ addActivity, addLifeEvent } = await import('./meatspace/meatspaceCalendar.js'));
  ({ addCustomProduct, logNicotine } = await import('./meatspace/meatspaceNicotine.js'));
  ({ setKochLevel } = await import('./meatspace/meatspacePostMorse.js'));
  ({ saveStoredPostSession, saveStoredTrainingRun } = await import('./postRunStore.js'));
  ({ aggregateTwinEvidence } = await import('./twinEnrichment.js'));
  ({ listJournals, _clearObsidianLocationsCacheForTest } = await import('./brain/brainJournal.js'));
  ({ updatePostConfig } = await import('./meatspace/meatspacePost.js'));
  ({ createMemoryItem } = await import('./meatspace/meatspacePostMemory.js'));
  ({ createLearnDeck } = await import('./meatspace/meatspacePostLearn.js'));
  ({ applySessionToReviewSchedule } = await import('./meatspace/meatspacePostReview.js'));
  ({ recordUserAction } = await import('./userActions.js'));
  ({ getDigitalTwinSnapshot, applyDigitalTwinRemote } = await import('./digitalTwin/digital-twin-sync.js'));
});

let importToPortOS;
beforeAll(async () => { ({ importToPortOS } = await import('./mortalLoomStore.js')); });

const cases = [
  ['alcohol daily log', () => join(PATHS.meatspace, 'daily-log.json'), () => logDrink({ name: 'Example', oz: 12, abv: 5, date: '2026-01-02' })],
  ['nicotine daily log', () => join(PATHS.meatspace, 'daily-log.json'), () => logNicotine({ product: 'Example', mgPerUnit: 1, date: '2026-01-02' })],
  ['blood pressure', () => join(PATHS.meatspace, 'health-metrics.json'), async () => {
    const { addBloodPressureReading } = await import('./meatspace/meatspaceHealth.js');
    return addBloodPressureReading({ date: '2026-01-02', systolic: 120, diastolic: 80 });
  }],
  ['workouts', () => join(PATHS.meatspace, 'workouts.json'), async () => {
    const { addWorkout } = await import('./meatspace/meatspaceHealth.js');
    return addWorkout({ date: '2026-01-02', type: 'Example exercise' });
  }],
  ['POST config', () => join(PATHS.meatspace, 'post-config.json'), () => updatePostConfig({ enabled: true })],
  ['Learn decks', () => join(PATHS.meatspace, 'post-learn-decks.json'), () => createLearnDeck({ title: 'Example', cards: [{ prompt: 'Example', answer: 'Example' }] })],
  ['memory items', () => join(PATHS.meatspace, 'post-memory-items.json'), () => createMemoryItem({ title: 'Example', lines: ['Example line'] })],
  ['review schedule', () => join(PATHS.meatspace, 'post-review-schedule.json'), () => applySessionToReviewSchedule({ masteredSkills: [{ skillId: 'example' }] })],
  ['user actions', () => join(PATHS.data, 'user-action-events.json'), () => recordUserAction({ type: 'cos.task.create', dedupeKey: 'example', actor: 'user' })],
  ['health day', () => join(PATHS.health, '2026-01-02.json'), () => mergeIntoDay('2026-01-02', 'steps', [{ date: '2026-01-02T12:00:00Z', qty: 1 }])],
  ['autobiography stories', () => join(PATHS.digitalTwin, 'autobiography/stories.json'), () => saveStory({ promptId: 'childhood-0', content: 'Example memory' })],
  ['autobiography config', () => join(PATHS.digitalTwin, 'autobiography/config.json'), () => updateConfig({ enabled: true })],
  ['character', () => join(PATHS.data, 'character.json'), () => updateCharacterFields({ name: 'Example character' })],
  ['daily review', () => join(PATHS.calendar, 'daily-reviews/2026-01-02.json'), () => confirmEvent('2026-01-02', { eventId: 'example', happened: false })],
  ['meatspace config', () => join(PATHS.meatspace, 'config.json'), () => updateBirthDate('2000-01-01', { syncGoals: false })],
  ['custom drinks', () => join(PATHS.meatspace, 'custom-drinks.json'), () => addCustomDrink({ name: 'Example', oz: 12, abv: 5 })],
  ['custom nicotine', () => join(PATHS.meatspace, 'custom-nicotine-products.json'), () => addCustomProduct({ name: 'Example', nicotineMg: 1 })],
  ['activities', () => join(PATHS.meatspace, 'activities.json'), () => addActivity({ name: 'Example', hoursPerWeek: 1 })],
  ['life events', () => join(PATHS.meatspace, 'life-events.json'), () => addLifeEvent({ name: 'Example', date: '2026-01-02' })],
  ['Morse progress', () => join(PATHS.meatspace, 'post-morse-progress.json'), () => setKochLevel({ kochLevel: 3 })],
  ['POST sessions', () => join(PATHS.meatspace, 'post-sessions.json'), () => saveStoredPostSession({ id: 'example-run', date: '2026-01-02' })],
  ['POST training', () => join(PATHS.meatspace, 'post-training-log.json'), () => saveStoredTrainingRun({ id: 'example-run', localDay: '2026-01-02', attempts: [{ id: 'example-attempt', skill: 'memory' }] })],
  ['taste evidence', () => join(PATHS.digitalTwin, 'taste-observed.json'), () => aggregateTwinEvidence()],
  ['chronotype evidence', () => join(PATHS.digitalTwin, 'chronotype-observed.json'), () => aggregateTwinEvidence()],
];

beforeEach(async () => {
  fault.path = null;
  _clearObsidianLocationsCacheForTest();
  await rm(PATHS.data, { recursive: true, force: true });
  await mkdir(PATHS.data, { recursive: true });
});
afterAll(cleanupTempDataRoots);

async function seed(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

describe.each(cases)('%s persistence boundary', (_name, pathFor, mutate) => {
  it('preserves unreadable bytes, rejects read faults, then initializes only when absent', async () => {
    const path = pathFor();
    for (const bytes of ['{"retained":', '', 'not json']) {
      await seed(path, bytes);
      await expect(mutate()).rejects.toThrow(/Unreadable JSON file/);
      expect(await readFile(path, 'utf8')).toBe(bytes);
    }
    await seed(path, '{}');
    fault.path = path;
    await expect(mutate()).rejects.toThrow(/Unreadable JSON file/);
    fault.path = null;
    expect(await readFile(path, 'utf8')).toBe('{}');
    await rm(path);
    await mutate();
    expect(JSON.parse(await readFile(path, 'utf8'))).toBeTruthy();
  });
});

it('retains existing autobiography records while appending after a repair', async () => {
  const path = join(PATHS.digitalTwin, 'autobiography/stories.json');
  await seed(path, '{');
  await expect(saveStory({ promptId: 'example', content: 'New story' })).rejects.toThrow();
  const existing = { id: 'retained-story', content: 'Earlier story', customField: 'preserve' };
  await seed(path, JSON.stringify({ stories: [existing], usedPrompts: ['prior'], deletedStories: [{ id: 'deleted' }] }));
  await saveStory({ promptId: 'example', content: 'New story' });
  const saved = JSON.parse(await readFile(path, 'utf8'));
  expect(saved.stories[0]).toEqual(existing);
  expect(saved.stories).toHaveLength(2);
  expect(saved.deletedStories).toEqual([{ id: 'deleted' }]);
});

it('retains the user interpretation while rebuilding taste evidence', async () => {
  const path = join(PATHS.digitalTwin, 'taste-observed.json');
  await seed(path, JSON.stringify({ interpretation: { text: 'Retained interpretation' } }));
  await aggregateTwinEvidence();
  expect(JSON.parse(await readFile(path, 'utf8')).interpretation).toEqual({ text: 'Retained interpretation' });
});

it('does not cache a failed Obsidian map load and retries after repair', async () => {
  const path = join(PATHS.brain, 'journal-obsidian-locations.json');
  await seed(path, '{');
  await expect(listJournals()).rejects.toThrow(/Unreadable JSON file/);
  expect(await readFile(path, 'utf8')).toBe('{');
  await seed(path, '{}');
  await expect(listJournals()).resolves.toEqual({ records: [], total: 0 });
});

it('blocks Digital Twin merge and export on unreadable local records, then preserves repaired history', async () => {
  const path = join(PATHS.digitalTwin, 'autobiography/stories.json');
  const incoming = { autobiography: { stories: { stories: [{ id: 'incoming', content: 'New', createdAt: '2026-02-01' }] } } };
  await seed(path, '{');
  await expect(getDigitalTwinSnapshot()).rejects.toThrow(/Unreadable JSON file/);
  await expect(applyDigitalTwinRemote(incoming)).rejects.toThrow(/Unreadable JSON file/);
  expect(await readFile(path, 'utf8')).toBe('{');
  await seed(path, JSON.stringify({ stories: [{ id: 'retained', content: 'Earlier', createdAt: '2026-01-01' }] }));
  await applyDigitalTwinRemote(incoming);
  expect(JSON.parse(await readFile(path, 'utf8')).stories.map(story => story.id).sort()).toEqual(['incoming', 'retained']);
});

it('blocks a Digital Twin merge on an unreadable taste record and leaves the file as it is', async () => {
  const path = join(PATHS.digitalTwin, 'taste-profile.json');
  await seed(path, '{');
  await expect(applyDigitalTwinRemote({ taste: { sections: {}, updatedAt: '2026-02-01T00:00:00.000Z' } })).rejects.toThrow(/Unreadable JSON file/);
  expect(await readFile(path, 'utf8')).toBe('{');
});

it('checks the legacy goals mirror before changing the canonical birth date', async () => {
  const configPath = join(PATHS.meatspace, 'config.json');
  const goalsPath = join(PATHS.digitalTwin, 'goals.json');
  const config = JSON.stringify({ birthDate: '2000-01-01' });
  await seed(configPath, config);
  await seed(goalsPath, '{');
  await expect(updateBirthDate('2001-01-01')).rejects.toThrow(/Unreadable JSON file/);
  expect(await readFile(configPath, 'utf8')).toBe(config);
  expect(await readFile(goalsPath, 'utf8')).toBe('{');
});

it('preflights MortalLoom import destinations and preserves repaired records on retry', async () => {
  const source = join(PATHS.data, 'mortal-source.json');
  const goalsPath = join(PATHS.digitalTwin, 'goals.json');
  const dailyLogPath = join(PATHS.meatspace, 'daily-log.json');
  const goals = JSON.stringify({ goals: [{ id: 'retained-goal' }] });
  await seed(source, JSON.stringify({ goals: [{ id: 'incoming-goal' }], alcoholDrinks: [{ id: 'incoming-drink', date: '2026-01-02', name: 'Example', oz: 12, abv: 5 }] }));
  await seed(goalsPath, goals);
  await seed(dailyLogPath, '{');
  await expect(importToPortOS()).rejects.toThrow(/Unreadable JSON file/);
  expect(await readFile(goalsPath, 'utf8')).toBe(goals);
  expect(await readFile(dailyLogPath, 'utf8')).toBe('{');
  await seed(dailyLogPath, JSON.stringify({ entries: [{ date: '2026-01-01', alcohol: { drinks: [{ id: 'retained-drink', name: 'Example', oz: 12, abv: 5, count: 1 }], standardDrinks: 1 } }] }));
  await expect(importToPortOS()).resolves.toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(goalsPath, 'utf8')).goals.map(goal => goal.id)).toEqual(['retained-goal', 'incoming-goal']);
  expect(JSON.parse(await readFile(dailyLogPath, 'utf8')).entries.flatMap(entry => entry.alcohol.drinks.map(drink => drink.id))).toEqual(['retained-drink', 'incoming-drink']);
});

it('keeps goal edits while importing MortalLoom records and updating the birth-date mirror', async () => {
  const { mutateGoals } = await import('./identity/store.js');
  const source = join(PATHS.data, 'mortal-source.json');
  const goalsPath = join(PATHS.digitalTwin, 'goals.json');
  await seed(source, JSON.stringify({ goals: [{ id: 'incoming-goal' }] }));
  await seed(goalsPath, JSON.stringify({ goals: [{ id: 'retained-goal', progress: 0 }] }));
  await Promise.all([
    importToPortOS(),
    updateBirthDate('2000-01-01'),
    mutateGoals(doc => {
      doc.goals.find(goal => goal.id === 'retained-goal').progress = 60;
      return doc;
    })
  ]);
  expect(JSON.parse(await readFile(goalsPath, 'utf8'))).toMatchObject({
    birthDate: '2000-01-01', goals: [{ id: 'retained-goal', progress: 60 }, { id: 'incoming-goal' }]
  });
});

it('omits host directory paths when reporting malformed POST store files', async () => {
  await seed(join(PATHS.meatspace, 'post-sessions.json'), JSON.stringify({ sessions: 'not-an-array' }));
  await expect(saveStoredPostSession({ id: 'example-run', date: '2026-01-02' })).rejects.toThrow(
    /^POST sessions malformed: post-sessions\.json$/
  );
  await seed(join(PATHS.meatspace, 'post-training-log.json'), JSON.stringify({ entries: 'not-an-array' }));
  await expect(saveStoredTrainingRun({ id: 'example-run', localDay: '2026-01-02', attempts: [] })).rejects.toThrow(
    /^POST training log malformed: post-training-log\.json$/
  );
});

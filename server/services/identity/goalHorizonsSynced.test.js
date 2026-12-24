import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const sync = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-goal-horizons-'),
}));
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-goal-horizons-'),
}));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    settingsEvents: new EventEmitter(),
    getSettings: async () => ({
      mortalloom: { enabled: sync.enabled, path: join(lazyTempDataRoot('portos-goal-horizons-'), 'source.json') },
    }),
  };
});
vi.mock('../genome.js', () => ({ getGenomeSummary: async () => null, getSnpIndex: async () => null }));

// Mirroring goal edits into the store is not under test.
vi.mock('../mortalLoomStore.js', async (original) => ({ ...await original(), mlApplyGoalChanges: async () => false }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { getGoals, getGoalsTree, updateGoal } = await import('./goals.js');
const { getIdentityStatus } = await import('./status.js');
const { readLongevity } = await import('./longevity.js');

const goalsFile = () => join(PATHS.digitalTwin, 'goals.json');
async function seed(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}
const synced = (profile) => seed(join(PATHS.data, 'source.json'), typeof profile === 'string' ? profile : { profile });
const local = async (birthDate) => {
  await seed(goalsFile(), { birthDate, goals: [{ id: 'g1', title: 'Example', horizon: '5-year', status: 'active', urgency: 0.5 }] });
  await seed(join(PATHS.digitalTwin, 'longevity.json'), { longevityMarkers: {}, cardiovascularMarkers: {}, lifeExpectancy: { adjusted: 80 }, derivedAt: '2026-01-01T00:00:00.000Z' });
};
const ageFrom = (date) => Math.round((Date.now() - new Date(date).getTime()) / (365.25 * 86400000) * 10) / 10;

beforeEach(async () => {
  sync.enabled = false;
  await rm(PATHS.data, { recursive: true, force: true });
  await mkdir(PATHS.data, { recursive: true });
});
afterAll(cleanupTempDataRoots);

it('derives goal horizons from the synced birth date without rewriting the local mirror', async () => {
  await local('1970-03-01');
  await synced({ birthDate: '1990-03-01' });
  sync.enabled = true;
  for (const result of [await getGoals(), await getGoalsTree(), await readLongevity()]) {
    expect(result.timeHorizons.ageYears).toBe(ageFrom('1990-03-01'));
  }
  expect((await getGoals()).birthDate).toBe('1990-03-01');
  expect(JSON.parse(await readFile(goalsFile(), 'utf8')).birthDate).toBe('1970-03-01');
});

it('keeps the local birth date with sync off', async () => {
  await local('1970-03-01');
  await synced({ birthDate: '1990-03-01' });
  const goals = await getGoals();
  expect(goals.birthDate).toBe('1970-03-01');
  expect(goals.timeHorizons.ageYears).toBe(ageFrom('1970-03-01'));
});

it('reads a synced clear as unset and drops the horizons', async () => {
  await local('1970-03-01');
  await synced({ birthDate: null });
  sync.enabled = true;
  const goals = await getGoalsTree();
  expect(goals.birthDate).toBeNull();
  expect(goals.timeHorizons).toBeNull();
  expect(goals.flat[0].urgency).toBeNull();
  expect(goals).not.toHaveProperty('birthDateUnreadable');
  expect((await updateGoal('g1', { title: 'Renamed' })).urgency).toBeNull();
  expect((await getIdentityStatus()).sections.goals.hasBirthDate).toBe(false);
});

it('reports an unreadable synced store rather than unset, and serves a local date if there is one', async () => {
  await local(null);
  await synced('not json');
  sync.enabled = true;
  expect((await getGoals()).birthDateUnreadable).toBe(true);
  await local('1970-03-01');
  const goals = await getGoals();
  expect(goals.birthDate).toBe('1970-03-01');
  expect(goals).not.toHaveProperty('birthDateUnreadable');
});

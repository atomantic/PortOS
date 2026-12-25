import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import * as icloud from '../../lib/icloudFile.js';
import { request } from '../../lib/testHelper.js';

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
const { createGoal, getGoals, getGoalsTree, setBirthDate, updateGoal } = await import('./goals.js');
const { getIdentityStatus } = await import('./status.js');
const { getLongevity, readLongevity } = await import('./longevity.js');
const { getBirthDate, updateBirthDate } = await import('../meatspace/meatspace.js');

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

it('reports pending iCloud sync on the goals routes without serving the local mirror or logging a route fault', async () => {
  const { default: identity } = await import('../../routes/identity.js');
  const app = express();
  app.use('/api/digital-twin/identity', identity);
  await local(null);
  sync.enabled = true;
  const evicted = Object.assign(new Error('evicted'), { code: icloud.ICLOUD_NOT_MATERIALIZED });
  const read = vi.spyOn(icloud, 'readIfMaterialized').mockRejectedValue(evicted);
  const backoff = vi.spyOn(icloud, 'isMaterializationBackedOff').mockReturnValue(true);
  const errors = vi.spyOn(console, 'error');
  try {
    for (const route of ['goals', 'goals/tree']) {
      const { status, body } = await request(app).get(`/api/digital-twin/identity/${route}`);
      expect(status).toBe(409);
      expect(body).toMatchObject({ code: 'MORTALLOOM_NOT_CURRENT', error: expect.stringMatching(/wait for iCloud/i) });
      expect(body).not.toHaveProperty('goals');
    }
    expect(errors).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    backoff.mockRestore();
    errors.mockRestore();
  }
});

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

it('takes a birth date saved in MeatSpace before there is a goals file', async () => {
  await updateBirthDate('1970-03-01');
  expect((await getGoals()).birthDate).toBe('1970-03-01');
  expect((await getLongevity()).timeHorizons.ageYears).toBe(ageFrom('1970-03-01'));
  expect((await createGoal({ title: 'Example', horizon: '5-year' })).urgency).toEqual(expect.any(Number));
});

it('shows a birth date that an earlier version kept only in MeatSpace, below a synced one', async () => {
  await seed(join(PATHS.meatspace, 'config.json'), { birthDate: '1970-03-01' });
  expect((await getGoals()).birthDate).toBe('1970-03-01');
  expect((await getLongevity()).timeHorizons.ageYears).toBe(ageFrom('1970-03-01'));
  expect((await createGoal({ title: 'Example', horizon: '5-year' })).urgency).toEqual(expect.any(Number));
  await synced({ birthDate: '1990-03-01' });
  sync.enabled = true;
  expect((await getGoals()).birthDate).toBe('1990-03-01');
});

it('copies a birth date set on the Goals tab to MeatSpace', async () => {
  await setBirthDate('1980-03-01');
  expect((await getBirthDate()).birthDate).toBe('1980-03-01');
});

it('keeps an unreadable goals file when a birth date is saved in MeatSpace', async () => {
  await seed(goalsFile(), 'not json');
  await expect(updateBirthDate('1970-03-01')).rejects.toThrow();
  expect(await readFile(goalsFile(), 'utf8')).toBe('not json');
  expect((await getBirthDate()).birthDate).toBeNull();
});

it('counts longevity as known once the birth date is, as the card with the years left does', async () => {
  await local(null);
  expect((await getIdentityStatus()).sections.longevity.status).toBe('unavailable');
  await local('1970-03-01');
  expect((await getIdentityStatus()).sections.longevity).toMatchObject({ status: 'active', adjustedLifeExpectancy: 80 });
});

import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import express from '../lib/http/index.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const sync = vi.hoisted(() => ({ enabled: false }));
vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-meatspace-profile-'),
}));
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-meatspace-profile-'),
}));
vi.mock('../services/settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    settingsEvents: new EventEmitter(),
    getSettings: async () => ({
      mortalloom: { enabled: sync.enabled, path: join(lazyTempDataRoot('portos-meatspace-profile-'), 'source.json') },
    }),
  };
});
// The real commit compiles a native helper; the write itself is not under test.
vi.mock('../services/mortalLoomCommit.js', async (original) => ({
  ...await original(),
  commitMortalLoomRevision: async (path, _before, after) => (await import('node:fs/promises')).writeFile(path, after),
  recordMortalLoomCommit: async () => {},
}));
vi.mock('../services/genome.js', () => ({ getSnpIndex: async () => null }));

import { PATHS } from '../lib/fileUtils.js';
import { getBirthDateStrict } from '../services/meatspace/meatspace.js';
import { meatspaceEvents } from '../services/meatspace/meatspaceEvents.js';
import coreRoutes from './meatspaceCoreRoutes.js';
import calendarRoutes from './meatspaceCalendarRoutes.js';
import alcoholRoutes from './meatspaceAlcoholRoutes.js';

const app = express();
app.use(express.json());
app.use('/api/meatspace/alcohol', alcoholRoutes);
app.use('/api/meatspace', coreRoutes, calendarRoutes);
app.use(errorMiddleware);

const get = async (path) => {
  const res = await request(app).get(`/api/meatspace${path}`);
  expect(res.status).toBe(200);
  return res.body;
};

async function seed(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}
const local = (lifestyle = {}) => seed(join(PATHS.meatspace, 'config.json'), {
  birthDate: '1970-03-01', sex: 'female', lifestyle: { smokingStatus: 'never', sleepHoursPerNight: 8, ...lifestyle },
});
const NATIVE_LIFESTYLE = {
  smokingStatus: 'never', dietQuality: 'good', stressLevel: 'moderate',
  exerciseMinutesPerWeek: 150, sleepHoursPerNight: 8,
};
const NATIVE_ARRAYS = Object.fromEntries([
  'alcoholDrinks', 'alcoholPresets', 'nicotineEntries', 'nicotinePresets', 'bloodTests', 'eyeExams', 'epigeneticTests',
].map((key) => [key, []]));
const synced = (profile) => seed(join(PATHS.data, 'source.json'), typeof profile === 'string' ? profile : {
  ...NATIVE_ARRAYS,
  profile: { ...profile, lifestyle: { ...NATIVE_LIFESTYLE, ...profile.lifestyle } },
});

// Every surface that computes from the profile.
async function readAll() {
  const [config, birth, clock, overview, calendar] = await Promise.all(
    ['/config', '/birth-date', '/death-clock', '', '/calendar'].map(get),
  );
  return { config, birth, clock, overview, calendar };
}

beforeEach(async () => {
  sync.enabled = false;
  await rm(PATHS.data, { recursive: true, force: true });
  await mkdir(PATHS.data, { recursive: true });
});
afterAll(cleanupTempDataRoots);

it('computes every surface from the synced birth date and lifestyle when sync is on', async () => {
  await local();
  await synced({ birthDate: '1990-03-01', lifestyle: { smokingStatus: 'current', sleepHoursPerNight: 6 } });
  sync.enabled = true;
  const { config, birth, clock, overview, calendar } = await readAll();

  for (const date of [config.birthDate, birth.birthDate, clock.birthDate, overview.deathClock.birthDate, calendar.birthDate]) {
    expect(date).toBe('1990-03-01');
  }
  expect(overview.lev.ageAtLEV).toBe(2045 - 1990);
  expect(overview.lev.adjustedLifeExpectancy).toBe(clock.lifeExpectancy.total);
  // current smoker (-10) and 6 h sleep (+0) rather than the local never/8 h.
  expect(clock.lifeExpectancy.lifestyleAdjustment).toBeLessThan(0);
  expect(calendar.lifeExpectancy).toBe(clock.lifeExpectancy.total);
  const days = calendar.stats.remaining.days;
  expect(calendar.stats.remaining.sleepHours / days).toBeCloseTo(6, 1);
  expect(calendar.stats.remaining.awakeDays / days).toBeCloseTo(0.75, 2);
});

it('keeps local values with sync off, and the calendar follows the local sleep setting', async () => {
  await local({ sleepHoursPerNight: 6 });
  await synced({ birthDate: '1990-03-01', lifestyle: { sleepHoursPerNight: 9 } });
  const { config, birth, clock, calendar } = await readAll();

  for (const date of [config.birthDate, birth.birthDate, clock.birthDate, calendar.birthDate]) {
    expect(date).toBe('1970-03-01');
  }
  expect(calendar.stats.remaining.sleepHours / calendar.stats.remaining.days).toBeCloseTo(6, 1);
});

it.each([
  ['the synced profile omits the birth date', {}],
  ['the store is unreadable', 'not json'],
])('keeps the local birth date when %s', async (_name, profile) => {
  await local();
  await synced(profile);
  sync.enabled = true;
  const { birth, clock, calendar } = await readAll();
  expect([birth.birthDate, clock.birthDate, calendar.birthDate]).toEqual(['1970-03-01', '1970-03-01', '1970-03-01']);
});

it.each([
  ['cleared', null, 'not set'],
  ['unparseable', 'not-a-date', 'not a valid date'],
])('reports a %s synced birth date on every surface instead of using the local one', async (_name, birthDate, message) => {
  await local();
  await synced({ birthDate });
  sync.enabled = true;
  const { birth, clock, overview, calendar } = await readAll();
  expect(birth.birthDate).toBe(birthDate);
  expect(clock.error).toContain(message);
  expect(calendar.error).toContain(message);
  expect(overview.lev).toBeNull();
});

it('answers a config save and the alcohol thresholds with the synced sex, and re-announces the countdown once the store is patched', async () => {
  await local();
  await synced({ biologicalSex: 'male', birthDate: '1990-03-01' });
  sync.enabled = true;
  expect((await get('/alcohol')).thresholds.weeklyMax).toBe(14); // local says female
  // Each countdown announcement, with the birth date a reload at that moment would see.
  const seen = [];
  const listener = () => seen.push(get('/birth-date'));
  meatspaceEvents.on('death-clock:changed', listener);
  const saved = await request(app).put('/api/meatspace/birth-date').send({ birthDate: '1980-05-05' });
  meatspaceEvents.off('death-clock:changed', listener);
  expect(saved.status).toBe(200);
  expect((await Promise.all(seen)).at(-1).birthDate).toBe('1980-05-05');
  const res = await request(app).put('/api/meatspace/config').send({ lifestyle: { stressLevel: 'low' } });
  expect(res.body).toMatchObject({ sex: 'male', birthDate: '1980-05-05' });
});

it('does not report the birth date as unset when the synced store is unreadable and none is local', async () => {
  await synced('not json');
  sync.enabled = true;
  expect(await getBirthDateStrict()).toEqual({ birthDate: null, readable: false });
  await seed(join(PATHS.data, 'source.json'), { profile: 'corrupt' });
  expect(await getBirthDateStrict()).toEqual({ birthDate: null, readable: false });
  await local();
  expect(await getBirthDateStrict()).toEqual({ birthDate: '1970-03-01', readable: true });
});

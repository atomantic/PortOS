import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../server/lib/mockPathsDataRoot.js';

// The migration addresses `<rootDir>/data`; the services read the mocked data root. One directory serves both.
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'migration-531-' });
vi.mock('../../server/lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../server/lib/fileUtils.js')));

const { default: migration } = await import('./531-retire-layered-intelligence.js');
const { isKnownSettingsRoot } = await import('../../server/lib/settingsSlices.js');
const { appUpdateSchema } = await import('../../server/lib/appValidation.js');
const { getAppById, invalidateCache, updateApp, updateAppTaskTypeOverride } = await import('../../server/services/apps.js');
const { loadSchedule, updateTaskInterval } = await import('../../server/services/taskSchedule.js');

const rootDir = mkdtempSync(join(tmpdir(), 'migration-531-root-'));
const dataDir = join(rootDir, 'data');
const FILES = ['cos/task-schedule.json', 'apps.json', 'settings.json'];
const path = name => join(dataDir, name);
const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
const read = name => JSON.parse(readFileSync(path(name), 'utf8'));

beforeEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(join(dataDir, 'cos'), { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
  cleanup();
  rmSync(rootDir, { recursive: true, force: true });
});

const claim = { type: 'cron', cronExpression: '0 7 * * *', enabled: true };
function seed() {
  write('cos/task-schedule.json', {
    version: 2,
    tasks: { 'layered-intelligence': { type: 'on-demand', enabled: false }, 'claim-issue': claim },
    executions: { 'task:layered-intelligence': { count: 59 }, 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'one', taskType: 'layered-intelligence' }, { id: 'two', taskType: 'claim-issue' }],
  });
  write('apps.json', { apps: {
    one: {
      name: 'One', repoPath: '/example/one',
      layeredIntelligence: { enabled: false, rules: 'Example rule', lastRunReason: 'no-proposal' },
      taskTypeOverrides: { 'layered-intelligence': { enabled: false }, 'claim-issue': { enabled: true } },
    },
    two: { name: 'Two', repoPath: '/example/two' },
  } });
  write('settings.json', { theme: 'dark', layeredIntelligence: { trustShellSources: true } });
}

it('removes the task, the app config and the settings block, keeps everything else, and writes nothing twice', async () => {
  seed();
  mkdirSync(path('cos/li-outcomes'), { recursive: true });
  writeFileSync(path('cos/li-outcomes/index.json'), '{"type":"example"}');

  expect(await migration.up({ rootDir })).toEqual({ schedule: true, apps: true, settings: true });
  expect(read('cos/task-schedule.json')).toEqual({
    version: 2, tasks: { 'claim-issue': claim }, executions: { 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'two', taskType: 'claim-issue' }],
  });
  expect(read('apps.json')).toEqual({ apps: {
    one: { name: 'One', repoPath: '/example/one', taskTypeOverrides: { 'claim-issue': { enabled: true } } },
    two: { name: 'Two', repoPath: '/example/two' },
  } });
  expect(read('settings.json')).toEqual({ theme: 'dark' });
  expect(isKnownSettingsRoot('layeredIntelligence')).toBe(false);
  expect(readFileSync(path('cos/li-outcomes/index.json'), 'utf8')).toBe('{"type":"example"}');

  const written = FILES.map(name => statSync(path(name)).ino);
  expect(await migration.up({ rootDir })).toEqual({ schedule: false, apps: false, settings: false });
  expect(FILES.map(name => statSync(path(name)).ino)).toEqual(written);
});

it('leaves an app record and a schedule that the services load and save', async () => {
  seed();
  await migration.up({ rootDir });
  mkdirSync(join(tempRoot, 'cos'), { recursive: true });
  for (const name of FILES) renameSync(path(name), join(tempRoot, name));
  invalidateCache();

  expect(await getAppById('one')).not.toHaveProperty('layeredIntelligence');
  // A tab from before the update can still send the retired key; it is dropped, not refused.
  const patch = appUpdateSchema.parse({ name: 'Renamed', layeredIntelligence: { enabled: true } });
  expect(patch).toEqual({ name: 'Renamed' });
  await updateApp('one', patch);
  await updateAppTaskTypeOverride('one', 'claim-issue', { enabled: false });
  const saved = JSON.parse(readFileSync(join(tempRoot, 'apps.json'), 'utf8')).apps.one;
  expect(saved).toMatchObject({ name: 'Renamed', taskTypeOverrides: { 'claim-issue': { enabled: false } } });
  expect(JSON.stringify(saved)).not.toMatch(/layered/i);

  const schedule = await loadSchedule();
  expect(schedule.tasks['claim-issue']).toMatchObject(claim);
  expect(schedule.tasks).not.toHaveProperty('layered-intelligence');
  await updateTaskInterval('claim-issue', { enabled: false });
  const stored = JSON.parse(readFileSync(join(tempRoot, 'cos/task-schedule.json'), 'utf8'));
  expect(stored.tasks['claim-issue'].enabled).toBe(false);
  expect(stored.tasks).not.toHaveProperty('layered-intelligence');
});

it('leaves missing and damaged files alone', async () => {
  const nothing = { schedule: false, apps: false, settings: false };
  expect(await migration.up({ rootDir })).toEqual(nothing);
  for (const name of FILES) expect(existsSync(path(name))).toBe(false);
  for (const damaged of ['{"layeredIntelligence":{', '[]', '{"tasks":null,"apps":[]}']) {
    for (const name of FILES) writeFileSync(path(name), damaged);
    expect(await migration.up({ rootDir })).toEqual(nothing);
    for (const name of FILES) expect(readFileSync(path(name), 'utf8')).toBe(damaged);
  }
});

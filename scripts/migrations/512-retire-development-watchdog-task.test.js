import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './512-retire-development-watchdog-task.js';

let rootDir;
const path = name => join(rootDir, 'data', name);
const FILES = ['cos/task-schedule.json', 'apps.json', 'cos/state.json'];
const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
const read = name => JSON.parse(readFileSync(path(name), 'utf8'));

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'migration-512-'));
  mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
});
afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

it('removes the task and the unread scan results and keeps everything else', async () => {
  const claim = { type: 'cron', cronExpression: '0 7 * * *', enabled: true };
  write('cos/task-schedule.json', {
    version: 2,
    tasks: { 'development-watchdog': { type: 'on-demand', enabled: true }, 'claim-issue': claim },
    executions: { 'task:development-watchdog': { count: 1 }, 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'one', taskType: 'development-watchdog' }, { id: 'two', taskType: 'claim-issue' }],
  });
  write('apps.json', { apps: {
    one: { name: 'One', taskTypeOverrides: { 'development-watchdog': { enabled: false }, 'claim-issue': { enabled: true } } },
    two: { name: 'Two' },
  } });
  write('cos/state.json', {
    paused: true,
    developmentWatchdog: { policyKey: 'key', latest: { id: 'b' }, history: [{ id: 'a' }, { id: 'b' }] },
    persistentMindMaintenanceContext: { baseline: { observedAt: 'then', dispatched: 3, recoveryFollowUps: 2 } },
  });

  expect(await migration.up({ rootDir })).toEqual({ schedule: true, apps: true, state: true });
  expect(read('cos/task-schedule.json')).toEqual({
    version: 2, tasks: { 'claim-issue': claim }, executions: { 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'two', taskType: 'claim-issue' }],
  });
  expect(read('apps.json')).toEqual({ apps: { one: { name: 'One', taskTypeOverrides: { 'claim-issue': { enabled: true } } }, two: { name: 'Two' } } });
  expect(read('cos/state.json')).toEqual({
    paused: true, developmentWatchdog: { policyKey: 'key', latest: { id: 'b' } },
    persistentMindMaintenanceContext: { baseline: { observedAt: 'then', recoveryFollowUps: 2 } },
  });

  const written = FILES.map(name => statSync(path(name)).ino);
  expect(await migration.up({ rootDir })).toEqual({ schedule: false, apps: false, state: false });
  expect(FILES.map(name => statSync(path(name)).ino)).toEqual(written);
});

it('leaves missing and damaged files alone', async () => {
  const nothing = { schedule: false, apps: false, state: false };
  expect(await migration.up({ rootDir })).toEqual(nothing);
  for (const damaged of ['{"developmentWatchdog":{"history":[', '[]', '{"tasks":null,"apps":[],"developmentWatchdog":null}']) {
    for (const file of FILES) writeFileSync(path(file), damaged);
    expect(await migration.up({ rootDir })).toEqual(nothing);
    for (const file of FILES) expect(readFileSync(path(file), 'utf8')).toBe(damaged);
  }
});

import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './512-retire-development-watchdog-task.js';

let rootDir;
const path = name => join(rootDir, 'data', 'cos', name);
const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
const read = name => JSON.parse(readFileSync(path(name), 'utf8'));

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'migration-512-'));
  mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
});
afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

it('removes the task and the unread scan results and keeps everything else', async () => {
  const claim = { type: 'cron', cronExpression: '0 7 * * *', enabled: true };
  write('task-schedule.json', {
    version: 2,
    tasks: { 'development-watchdog': { type: 'on-demand', enabled: true }, 'claim-issue': claim },
    executions: { 'task:development-watchdog': { count: 1 }, 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'one', taskType: 'development-watchdog' }, { id: 'two', taskType: 'claim-issue' }],
  });
  write('state.json', {
    paused: true,
    developmentWatchdog: { policyKey: 'key', latest: { id: 'b' }, history: [{ id: 'a' }, { id: 'b' }] },
    persistentMindMaintenanceContext: { baseline: { observedAt: 'then', dispatched: 3, recoveryFollowUps: 2 } },
  });

  expect(await migration.up({ rootDir })).toEqual({ schedule: true, state: true });
  expect(read('task-schedule.json')).toEqual({
    version: 2, tasks: { 'claim-issue': claim }, executions: { 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'two', taskType: 'claim-issue' }],
  });
  expect(read('state.json')).toEqual({
    paused: true, developmentWatchdog: { policyKey: 'key', latest: { id: 'b' } },
    persistentMindMaintenanceContext: { baseline: { observedAt: 'then', recoveryFollowUps: 2 } },
  });

  const written = ['task-schedule.json', 'state.json'].map(name => statSync(path(name)).ino);
  expect(await migration.up({ rootDir })).toEqual({ schedule: false, state: false });
  expect(['task-schedule.json', 'state.json'].map(name => statSync(path(name)).ino)).toEqual(written);
});

it('does nothing on an install without these files', async () => {
  expect(await migration.up({ rootDir })).toEqual({ schedule: false, state: false });
});

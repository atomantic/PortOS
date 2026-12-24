import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './523-retire-pr-and-issue-watchers.js';

let rootDir;
const path = name => join(rootDir, 'data', name);
const FILES = ['cos/task-schedule.json', 'apps.json', 'notifications.json'];
const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
const read = name => JSON.parse(readFileSync(path(name), 'utf8'));

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'migration-523-'));
  mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
});
afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

it('removes both tasks and keeps the merge queue and pending approvals', async () => {
  const claim = { type: 'cron', cronExpression: '0 7 * * *', enabled: true };
  write('cos/task-schedule.json', {
    version: 2,
    tasks: { 'pr-watcher': { enabled: true }, 'issue-watcher': { enabled: false }, 'claim-issue': claim },
    executions: { 'task:pr-watcher': { count: 1 }, 'task:issue-watcher': { count: 3 }, 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'one', taskType: 'pr-watcher' }, { id: 'two', taskType: 'claim-issue' }, { id: 'three', taskType: 'issue-watcher' }],
  });
  const kept = {
    pendingMergePrs: [{ prNumber: 7, prUrl: 'https://github.com/o/r/pull/7', ticks: 4 }],
    issueWatcherState: { approvedPullRequests: [{ number: 8, headSha: 'a'.repeat(40), ticks: 2 }], cursor: '2026-01-01' },
  };
  write('apps.json', { apps: {
    one: {
      name: 'One', ...kept, prWatcherState: { lastSeenNumber: 6 },
      taskTypeOverrides: { 'pr-watcher': { enabled: false }, 'issue-watcher': { enabled: true }, 'claim-issue': { enabled: true } },
    },
    two: { name: 'Two', disabledTaskTypes: ['issue-watcher', 'claim-issue'] },
  } });
  write('notifications.json', { version: 1, notifications: [
    { id: 'a', metadata: { failureParkKey: 'pr-watcher:one' } },
    { id: 'b', metadata: { failureParkKey: 'issue-watcher' } },
    { id: 'c', metadata: { failureParkKey: 'claim-issue:one' } },
    { id: 'd', metadata: { appId: 'one', issueWatcherPrNumber: 8 } },
  ] });

  expect(await migration.up({ rootDir })).toEqual({ schedule: true, apps: true, notifications: true });
  expect(read('cos/task-schedule.json')).toEqual({
    version: 2, tasks: { 'claim-issue': claim }, executions: { 'task:claim-issue': { count: 2 } },
    onDemandRequests: [{ id: 'two', taskType: 'claim-issue' }],
  });
  expect(read('apps.json')).toEqual({ apps: {
    one: { name: 'One', ...kept, taskTypeOverrides: { 'claim-issue': { enabled: true } } },
    two: { name: 'Two', disabledTaskTypes: ['claim-issue'] },
  } });
  expect(read('notifications.json').notifications.map(note => note.id)).toEqual(['c', 'd']);

  const written = FILES.map(name => statSync(path(name)).ino);
  expect(await migration.up({ rootDir })).toEqual({ schedule: false, apps: false, notifications: false });
  expect(FILES.map(name => statSync(path(name)).ino)).toEqual(written);
});

it('leaves missing and damaged files alone', async () => {
  const nothing = { schedule: false, apps: false, notifications: false };
  expect(await migration.up({ rootDir })).toEqual(nothing);
  for (const damaged of ['{"tasks":{', '[]', '{"tasks":null,"apps":[],"notifications":null}']) {
    for (const file of FILES) writeFileSync(path(file), damaged);
    expect(await migration.up({ rootDir })).toEqual(nothing);
    for (const file of FILES) expect(readFileSync(path(file), 'utf8')).toBe(damaged);
  }
});

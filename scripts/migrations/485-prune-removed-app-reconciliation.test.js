import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import migration from './485-prune-removed-app-reconciliation.js';

let rootDir;
let schedulePath;
let registryPath;
const key = 'task:branch-reconcile';
const record = { count: 3, branchReconcileOutcome: { remaining: [{ branch: 'keep-this-branch' }] } };
const original = {
  tasks: { 'branch-reconcile': { enabled: true } },
  executions: {
    [key]: {
      count: 5, parkedUntil: '2026-12-05T12:00:00Z', branchReconcileOutcome: { status: 'incomplete' },
      perApp: { active: record, archived: record, removed: record },
    },
    'task:claim-issue': { perApp: { removed: record } },
  },
};
const readSchedule = () => readFile(schedulePath, 'utf8');

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'prune-removed-app-reconciliation-'));
  schedulePath = join(rootDir, 'data/cos/task-schedule.json');
  registryPath = join(rootDir, 'data/apps.json');
  await mkdir(join(rootDir, 'data/cos'), { recursive: true });
  await writeFile(schedulePath, JSON.stringify(original));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

it('removes only removed-app tracking and the old unscoped outcome, without touching checkouts', async () => {
  const checkout = join(rootDir, 'retained-worktree');
  await mkdir(checkout);
  await writeFile(join(checkout, 'uncommitted.txt'), 'work in progress');
  const schedule = JSON.parse(JSON.stringify(original));
  schedule.executions[key].perApp.removed.branchReconcileOutcome.remaining[0].path = checkout;
  await writeFile(schedulePath, JSON.stringify(schedule));
  await writeFile(registryPath, JSON.stringify({ apps: { active: {}, archived: { archived: true } } }));

  await migration.up({ rootDir });

  const { count, parkedUntil, perApp } = original.executions[key];
  expect(JSON.parse(await readSchedule())).toEqual({
    ...original,
    executions: { ...original.executions, [key]: { count, parkedUntil, perApp: { active: perApp.active, archived: perApp.archived } } },
  });
  expect(await readFile(join(checkout, 'uncommitted.txt'), 'utf8')).toBe('work in progress');

  const customFormatting = JSON.stringify(JSON.parse(await readSchedule()));
  await writeFile(schedulePath, customFormatting);
  await migration.up({ rootDir });
  expect(await readSchedule()).toBe(customFormatting);
});

it('leaves the schedule intact when no authoritative registry is available', async () => {
  await migration.up({ rootDir });
  expect(await readSchedule()).toBe(JSON.stringify(original));
  await writeFile(registryPath, '{"apps":[]}');
  await migration.up({ rootDir });
  expect(await readSchedule()).toBe(JSON.stringify(original));
  await writeFile(registryPath, '{"apps":');
  await migration.up({ rootDir });
  expect(await readSchedule()).toBe(JSON.stringify(original));
});

it('is a no-op for a fresh install without a schedule file', async () => {
  await rm(schedulePath);
  await expect(migration.up({ rootDir })).resolves.toBeUndefined();
  await expect(readSchedule()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('leaves an unreadable JSON schedule untouched instead of failing the upgrade', async () => {
  await writeFile(registryPath, JSON.stringify({ apps: { active: {} } }));
  await writeFile(schedulePath, '{"executions":');
  await migration.up({ rootDir });
  expect(await readSchedule()).toBe('{"executions":');
});

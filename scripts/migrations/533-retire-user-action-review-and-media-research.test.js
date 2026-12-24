import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './533-retire-user-action-review-and-media-research.js';

describe('migration 533: retire the user-action-review and media-render-research task types', () => {
  let rootDir;
  const schedulePath = () => join(rootDir, 'data', 'cos', 'task-schedule.json');
  const appsPath = () => join(rootDir, 'data', 'apps.json');
  const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-533-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('deletes the saved rows and app overrides of both retired types and nothing else', async () => {
    write(schedulePath(), {
      version: 2,
      tasks: {
        'user-action-review': { type: 'on-demand', enabled: true, taskMetadata: { fileIssues: false } },
        'media-render-research': { type: 'on-demand', enabled: true },
        'branch-reconcile': { type: 'perpetual', enabled: true, taskMetadata: { branchesPerAgent: 2 } },
        'repo-sync': { type: 'on-demand', enabled: false },
      },
      executions: { 'task:user-action-review': { count: 3 } },
    });
    write(appsPath(), {
      apps: {
        'app-a': {
          name: 'App A',
          taskTypeOverrides: {
            'user-action-review': { enabled: true },
            'media-render-research': { enabled: false },
            'repo-sync': { enabled: true },
          },
        },
        'app-b': { name: 'App B', taskTypeOverrides: { 'branch-reconcile': { enabled: false } } },
        'app-c': { name: 'App C' },
      },
    });

    expect(await migration.up({ rootDir })).toEqual({ removedRows: 2, removedOverrides: 2, updated: 4 });

    expect(read(schedulePath())).toEqual({
      version: 2,
      tasks: {
        'branch-reconcile': { type: 'perpetual', enabled: true, taskMetadata: { branchesPerAgent: 2 } },
        'repo-sync': { type: 'on-demand', enabled: false },
      },
      executions: { 'task:user-action-review': { count: 3 } },
    });
    expect(read(appsPath())).toEqual({
      apps: {
        'app-a': { name: 'App A', taskTypeOverrides: { 'repo-sync': { enabled: true } } },
        'app-b': { name: 'App B', taskTypeOverrides: { 'branch-reconcile': { enabled: false } } },
        'app-c': { name: 'App C' },
      },
    });
  });

  it('is a no-op on the second run and writes nothing', async () => {
    write(schedulePath(), { tasks: { 'media-render-research': { enabled: true } } });
    await migration.up({ rootDir });
    const afterFirst = readFileSync(schedulePath(), 'utf8');

    expect(await migration.up({ rootDir })).toEqual({ removedRows: 0, removedOverrides: 0, updated: 0 });
    expect(readFileSync(schedulePath(), 'utf8')).toBe(afterFirst);
  });

  it('leaves files without the retired keys untouched and tolerates missing files', async () => {
    const schedule = '{"tasks":{"repo-sync":{"enabled":true}}}';
    writeFileSync(schedulePath(), schedule);
    expect(await migration.up({ rootDir })).toEqual({ removedRows: 0, removedOverrides: 0, updated: 0 });
    expect(readFileSync(schedulePath(), 'utf8')).toBe(schedule);

    rmSync(schedulePath());
    expect(await migration.up({ rootDir })).toEqual({ removedRows: 0, removedOverrides: 0, updated: 0 });
  });

  it('leaves an unreadable schedule alone rather than replacing it', async () => {
    writeFileSync(schedulePath(), '{ not json');
    expect(await migration.up({ rootDir })).toEqual({ removedRows: 0, removedOverrides: 0, updated: 0 });
    expect(readFileSync(schedulePath(), 'utf8')).toBe('{ not json');
  });
});

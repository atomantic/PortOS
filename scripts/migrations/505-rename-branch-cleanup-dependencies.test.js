import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './505-rename-branch-cleanup-dependencies.js';

describe('migration 505 — branch-cleanup dependencies → branch-reconcile', () => {
  let rootDir;
  let schedulePath;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-505-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
    schedulePath = join(rootDir, 'data', 'cos', 'task-schedule.json');
  });

  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('renames and dedupes both lists, leaves other lists alone, and is safe to rerun', async () => {
    writeFileSync(schedulePath, JSON.stringify({ tasks: {
      'do-release': {
        runAfter: ['branch-cleanup', 'branch-reconcile'],
        suggestedAfter: ['repo-sync', 'branch-cleanup'],
      },
      'branch-reconcile': { runAfter: ['branch-cleanup', 'repo-sync'] },
      'repo-sync': { runAfter: ['security', 'security'] },
    } }));

    expect(await migration.up({ rootDir })).toEqual({ schedules: 1 });
    const { tasks } = JSON.parse(readFileSync(schedulePath, 'utf8'));
    expect(tasks['do-release']).toEqual({
      runAfter: ['branch-reconcile'],
      suggestedAfter: ['repo-sync', 'branch-reconcile'],
    });
    expect(tasks['branch-reconcile'].runAfter).toEqual(['repo-sync']);
    expect(tasks['repo-sync'].runAfter).toEqual(['security', 'security']);
    expect(await migration.up({ rootDir })).toEqual({ schedules: 0 });
  });

  it('does nothing without a saved schedule', async () => {
    expect(await migration.up({ rootDir })).toEqual({ schedules: 0 });
  });
});

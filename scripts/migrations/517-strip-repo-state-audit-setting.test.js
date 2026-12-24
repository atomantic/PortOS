import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './517-strip-repo-state-audit-setting.js';

describe('migration 517: strip the repository audit setting', () => {
  let rootDir;
  const path = () => join(rootDir, 'data', 'apps.json');
  const read = () => JSON.parse(readFileSync(path(), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-517-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('removes the setting from every app that stored it and keeps the rest of the registry', async () => {
    writeFileSync(path(), JSON.stringify({ version: 1, apps: {
      'app-off': { name: 'Off', verifyRepoStateOnCompletion: false, useAutoMerge: true },
      'app-on': { name: 'On', verifyRepoStateOnCompletion: true },
      'app-unset': { name: 'Unset' },
    } }));

    expect(await migration.up({ rootDir })).toEqual({ apps: 2 });
    expect(read()).toEqual({ version: 1, apps: {
      'app-off': { name: 'Off', useAutoMerge: true }, 'app-on': { name: 'On' }, 'app-unset': { name: 'Unset' },
    } });
  });

  it('writes nothing on a second run, and creates no registry on a fresh install', async () => {
    expect(await migration.up({ rootDir })).toEqual({ apps: 0 });
    expect(() => statSync(path())).toThrow();

    writeFileSync(path(), JSON.stringify({ apps: { 'app-on': { name: 'On', verifyRepoStateOnCompletion: true } } }));
    await migration.up({ rootDir });
    const before = statSync(path()).mtimeMs;
    expect(await migration.up({ rootDir })).toEqual({ apps: 0 });
    expect(statSync(path()).mtimeMs).toBe(before);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { persistentMindCapabilitiesSchema } from '../../server/lib/persistent/persistentMindCapabilities.js';
import migration from './522-retire-agent-skills.js';

describe('migration 522: retire the Agent Skills library permission', () => {
  let rootDir;
  const path = (relative) => join(rootDir, 'data', relative);
  const read = (relative) => JSON.parse(readFileSync(path(relative), 'utf8'));
  const write = (relative, value) => {
    mkdirSync(dirname(path(relative)), { recursive: true });
    writeFileSync(path(relative), typeof value === 'string' ? value : JSON.stringify(value));
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-522-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('strips the stored grant so the strict schema validates, keeping other choices and the skill files', async () => {
    const grants = { createTasks: true, readPortos: true, manageSkills: true };
    write('cos/config.json', { enabled: true, persistentMindCapabilities: grants });
    write('cos/state.json', { running: false, config: { persistentMindCapabilities: grants } });
    write('skills/deploy/SKILL.md', '# Deploy\n');
    expect(persistentMindCapabilitiesSchema.safeParse(grants).success).toBe(false);

    expect(await migration.up({ rootDir })).toEqual({ config: true, state: true });

    const kept = { createTasks: true, readPortos: true };
    expect(read('cos/config.json')).toEqual({ enabled: true, persistentMindCapabilities: kept });
    expect(read('cos/state.json')).toEqual({ running: false, config: { persistentMindCapabilities: kept } });
    expect(persistentMindCapabilitiesSchema.safeParse(read('cos/config.json').persistentMindCapabilities).success).toBe(true);
    expect(existsSync(path('skills/deploy/SKILL.md'))).toBe(true);
    expect(await migration.up({ rootDir })).toEqual({ config: false, state: false });
  });

  it('tolerates a fresh install and malformed files', async () => {
    expect(await migration.up({ rootDir })).toEqual({ config: false, state: false });
    write('cos/config.json', '{ not json');
    write('cos/state.json', 'null');
    expect(await migration.up({ rootDir })).toEqual({ config: false, state: false });
    expect(readFileSync(path('cos/config.json'), 'utf8')).toBe('{ not json');
  });
});

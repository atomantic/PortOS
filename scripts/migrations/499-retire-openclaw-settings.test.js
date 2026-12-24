import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { instanceFeatureSettingsSchema } from '../../server/lib/instanceSettingsValidation.js';
import { featurePrioritySettingsSchema } from '../../server/lib/featurePriorityValidation.js';
import migration from './499-retire-openclaw-settings.js';

describe('migration 499: retire OpenClaw settings', () => {
  let rootDir;
  const path = (...parts) => join(rootDir, 'data', ...parts);
  const settingsPath = () => path('settings.json');
  const readSettings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-499-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('strips the OpenClaw feature flag and priority pin so the strict slices validate again, keeping the rest', async () => {
    writeFileSync(settingsPath(), JSON.stringify({
      theme: 'dark',
      instanceFeatures: { openclaw: { enabled: true }, post: { enabled: false } },
      featurePriorities: { overrides: { openclaw: 'P1', cos: 'P0' } },
    }));
    const before = readSettings();
    expect(instanceFeatureSettingsSchema.safeParse(before.instanceFeatures).success).toBe(false);
    expect(featurePrioritySettingsSchema.safeParse(before.featurePriorities).success).toBe(false);

    expect(await migration.up({ rootDir })).toEqual({ settings: true });

    const after = readSettings();
    expect(after).toEqual({
      theme: 'dark',
      instanceFeatures: { post: { enabled: false } },
      featurePriorities: { overrides: { cos: 'P0' } },
    });
    expect(instanceFeatureSettingsSchema.safeParse(after.instanceFeatures).success).toBe(true);
    expect(featurePrioritySettingsSchema.safeParse(after.featurePriorities).success).toBe(true);
  });

  it('leaves the stored OpenClaw config for the user to delete', async () => {
    mkdirSync(path('openclaw'), { recursive: true });
    writeFileSync(path('openclaw', 'config.json'), '{"baseUrl":"https://runtime.example.com"}');
    writeFileSync(settingsPath(), JSON.stringify({ instanceFeatures: { openclaw: { enabled: true } } }));

    expect(await migration.up({ rootDir })).toEqual({ settings: true });
    expect(readFileSync(path('openclaw', 'config.json'), 'utf8')).toBe('{"baseUrl":"https://runtime.example.com"}');
  });

  it('writes nothing on an install that never used OpenClaw, and nothing on a second run', async () => {
    writeFileSync(settingsPath(), JSON.stringify({ theme: 'dark', instanceFeatures: { post: { enabled: true } } }));
    const mtime = statSync(settingsPath()).mtimeMs;

    expect(await migration.up({ rootDir })).toEqual({ settings: false });
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
    expect(statSync(settingsPath()).mtimeMs).toBe(mtime);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('tolerates a missing settings file', async () => {
    expect(await migration.up({ rootDir })).toEqual({ settings: false });
  });
});

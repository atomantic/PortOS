import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { instanceFeatureSettingsSchema } from '../../server/lib/instanceSettingsValidation.js';
import { featurePrioritySettingsSchema } from '../../server/lib/featurePriorityValidation.js';
import { isKnownSettingsRoot } from '../../server/lib/settingsSlices.js';
import migration from './487-retire-beeper-settings.js';

describe('migration 487: retire Beeper settings', () => {
  let rootDir;
  const path = (...parts) => join(rootDir, 'data', ...parts);
  const settingsPath = () => path('settings.json');
  const readSettings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-487-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('strips every Beeper settings key so the strict slices validate again, keeping the rest', async () => {
    writeFileSync(settingsPath(), JSON.stringify({
      theme: 'dark',
      beeper: { enabled: true, intervalMinutes: 5 },
      beeperSavedScopes: [{ name: 'Example scope' }],
      instanceFeatures: { beeper: { enabled: true }, post: { enabled: false } },
      featurePriorities: { overrides: { beeper: 'P1', tribe: 'P2' } },
    }));
    const before = readSettings();
    expect(instanceFeatureSettingsSchema.safeParse(before.instanceFeatures).success).toBe(false);
    expect(featurePrioritySettingsSchema.safeParse(before.featurePriorities).success).toBe(false);

    expect(await migration.up({ rootDir })).toEqual({ settings: true });

    const after = readSettings();
    expect(after).toEqual({
      theme: 'dark',
      instanceFeatures: { post: { enabled: false } },
      featurePriorities: { overrides: { tribe: 'P2' } },
    });
    expect(instanceFeatureSettingsSchema.safeParse(after.instanceFeatures).success).toBe(true);
    expect(featurePrioritySettingsSchema.safeParse(after.featurePriorities).success).toBe(true);
    expect(isKnownSettingsRoot('beeper')).toBe(false);
  });

  it('leaves the attachment mirror for the user to delete', async () => {
    mkdirSync(path('beeper', 'attachments', 'example-account'), { recursive: true });
    writeFileSync(path('beeper', 'attachments', 'example-account', 'photo.jpg'), 'example-bytes');

    expect(await migration.up({ rootDir })).toEqual({ settings: false });
    expect(readFileSync(path('beeper', 'attachments', 'example-account', 'photo.jpg'), 'utf8')).toBe('example-bytes');
  });

  it('writes nothing on an install that never used Beeper, and nothing on a second run', async () => {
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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { instanceFeatureSettingsSchema } from '../../server/lib/instanceSettingsValidation.js';
import { featurePrioritySettingsSchema } from '../../server/lib/featurePriorityValidation.js';
import migration from './482-fold-decision-classifier-feature.js';

describe('migration 482: fold the jev and laya-mlx features into decision-classifiers', () => {
  let rootDir;
  const path = () => join(rootDir, 'data', 'settings.json');
  const write = (value) => writeFileSync(path(), JSON.stringify(value));
  const settings = () => JSON.parse(readFileSync(path(), 'utf8'));
  const migrate = async (value) => {
    write(value);
    await migration.up({ rootDir });
    return settings();
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-482-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('carries an enabled jev feature forward and leaves a settings file the strict schema accepts', async () => {
    const before = { theme: 'dark', instanceFeatures: { post: { enabled: false }, jev: { enabled: true }, 'laya-mlx': { enabled: false } } };
    expect(instanceFeatureSettingsSchema.safeParse(before.instanceFeatures).success).toBe(false);

    const after = await migrate(before);
    expect(after).toEqual({ theme: 'dark', instanceFeatures: { post: { enabled: false }, 'decision-classifiers': { enabled: true } } });
    expect(instanceFeatureSettingsSchema.safeParse(after.instanceFeatures).success).toBe(true);
  });

  it('carries an explicit jev off forward too', async () => {
    expect((await migrate({ instanceFeatures: { jev: { enabled: false } } })).instanceFeatures).toEqual({ 'decision-classifiers': { enabled: false } });
  });

  it('never turns the feature on from a stored laya-mlx value', async () => {
    expect((await migrate({ instanceFeatures: { 'laya-mlx': { enabled: true } } })).instanceFeatures).toEqual({});
    expect((await migrate({ instanceFeatures: { jev: {}, 'laya-mlx': { enabled: true } } })).instanceFeatures).toEqual({});
  });

  it('keeps a boolean already stored on the merged feature', async () => {
    const after = await migrate({ instanceFeatures: { jev: { enabled: true }, 'decision-classifiers': { enabled: false } } });
    expect(after.instanceFeatures).toEqual({ 'decision-classifiers': { enabled: false } });
  });

  it('moves a priority pin from either old area to the merged area, preferring the higher priority', async () => {
    const pins = (overrides) => migrate({ featurePriorities: { overrides } }).then((after) => after.featurePriorities.overrides);
    expect(await pins({ cos: 'P0', jev: 'P2' })).toEqual({ cos: 'P0', 'decision-classifiers': 'P2' });
    expect(await pins({ 'laya-mlx': 'P3' })).toEqual({ 'decision-classifiers': 'P3' });
    expect(await pins({ jev: 'P2', 'laya-mlx': 'P1' })).toEqual({ 'decision-classifiers': 'P1' });
    expect(await pins({ jev: 'P0', 'decision-classifiers': 'P3' })).toEqual({ 'decision-classifiers': 'P3' });
    expect(await pins({ jev: 'not-a-tier' })).toEqual({});
    expect(featurePrioritySettingsSchema.safeParse(settings().featurePriorities).success).toBe(true);
  });

  it('is idempotent', async () => {
    const once = await migrate({ instanceFeatures: { jev: { enabled: true } }, featurePriorities: { overrides: { jev: 'P1' } } });
    await expect(migration.up({ rootDir })).resolves.toEqual({ features: false, pins: false });
    expect(settings()).toEqual(once);
  });

  it('writes nothing when no old key is stored', async () => {
    const text = JSON.stringify({ instanceFeatures: { post: { enabled: true } }, featurePriorities: { overrides: { cos: 'P0' } } });
    writeFileSync(path(), text);
    await expect(migration.up({ rootDir })).resolves.toEqual({ features: false, pins: false });
    expect(readFileSync(path(), 'utf8')).toBe(text);

    writeFileSync(path(), '{}');
    await migration.up({ rootDir });
    expect(readFileSync(path(), 'utf8')).toBe('{}');
  });

  it('is a no-op when settings.json is absent', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ features: false, pins: false });
    expect(existsSync(path())).toBe(false);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { instanceFeatureSettingsSchema } from '../../server/lib/instanceSettingsValidation.js';
import { featurePrioritySettingsSchema } from '../../server/lib/featurePriorityValidation.js';
import { appUpdateSchema } from '../../server/lib/appValidation.js';
import migration from './525-remove-gsd-feature.js';

describe('migration 525: strip the retired gsd feature', () => {
  let rootDir;
  const file = (name) => join(rootDir, 'data', name);
  const write = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  const read = (name) => JSON.parse(readFileSync(file(name), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-525-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('leaves settings and apps the strict schemas accept', async () => {
    const settings = {
      theme: 'dark',
      instanceFeatures: { post: { enabled: false }, gsd: { enabled: true } },
      featurePriorities: { overrides: { cos: 'P0', gsd: 'P3' } },
    };
    expect(instanceFeatureSettingsSchema.safeParse(settings.instanceFeatures).success).toBe(false);
    write('settings.json', settings);
    write('apps.json', { apps: { a: { name: 'A', featureOverrides: { jira: true, gsd: false } }, b: { name: 'B' } } });

    await migration.up({ rootDir });

    expect(read('settings.json')).toEqual({
      theme: 'dark', instanceFeatures: { post: { enabled: false } }, featurePriorities: { overrides: { cos: 'P0' } },
    });
    expect(instanceFeatureSettingsSchema.safeParse(read('settings.json').instanceFeatures).success).toBe(true);
    expect(featurePrioritySettingsSchema.safeParse(read('settings.json').featurePriorities).success).toBe(true);
    const { apps } = read('apps.json');
    expect(apps).toEqual({ a: { name: 'A', featureOverrides: { jira: true } }, b: { name: 'B' } });
    expect(appUpdateSchema.safeParse({ featureOverrides: apps.a.featureOverrides }).success).toBe(true);

    await expect(migration.up({ rootDir })).resolves.toEqual({ features: false, pins: false, apps: 0 });
  });

  it('writes nothing when no gsd key is stored, or the files are absent', async () => {
    await expect(migration.up({ rootDir })).resolves.toEqual({ features: false, pins: false, apps: 0 });
    expect(existsSync(file('settings.json'))).toBe(false);
    expect(existsSync(file('apps.json'))).toBe(false);

    const text = '{"instanceFeatures":{"post":{"enabled":true}}}';
    writeFileSync(file('settings.json'), text);
    await migration.up({ rootDir });
    expect(readFileSync(file('settings.json'), 'utf8')).toBe(text);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './524-retire-memory-transcript-scan.js';
import { cosConfigSchema } from '../../server/lib/cos/cosConfigValidation.js';
import { decisionClassifierSettingsSchema } from '../../server/lib/decisionEngineSettings.js';
import { isKnownSettingsRoot } from '../../server/lib/settingsSlices.js';

describe('migration 524: retire the memory transcript scan', () => {
  let rootDir;
  const file = (name) => join(rootDir, 'data', name);
  const write = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  const read = (name) => JSON.parse(readFileSync(file(name), 'utf-8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-524-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it('leaves stored documents that the current schemas accept', async () => {
    write('settings.json', {
      timezone: 'UTC',
      memoryClassifier: { providerId: 'ollama', model: 'example-model' },
      decisionClassifiers: { engine: 'auto', modes: { 'memory-worth-extracting': 'prefer', 'brain-destination': 'shadow' } },
    });
    write('cos/config.json', {
      domainAutonomy: { memory: 'off', cos: 'dry-run' },
      domainBudgets: { memory: { maxActionsPerDay: 3 }, cos: { maxActionsPerDay: 5 } },
    });
    write('notifications.json', { version: 1, notifications: [{ id: 'a', type: 'memory_approval' }, { id: 'b', type: 'task_approval' }] });

    await migration.up({ rootDir });

    const settings = read('settings.json');
    expect(Object.keys(settings).filter((key) => !isKnownSettingsRoot(key))).toEqual([]);
    expect(decisionClassifierSettingsSchema.parse(settings.decisionClassifiers)).toEqual({ engine: 'auto', modes: { 'brain-destination': 'shadow' } });
    expect(cosConfigSchema.parse(read('cos/config.json'))).toEqual({
      domainAutonomy: { cos: 'dry-run' },
      domainBudgets: { cos: { maxActionsPerDay: 5 } },
    });
    expect(read('notifications.json')).toEqual({ version: 1, notifications: [{ id: 'b', type: 'task_approval' }] });
  });

  it('writes nothing on an install that never stored any of them', async () => {
    write('settings.json', { timezone: 'UTC' });

    await expect(migration.up({ rootDir })).resolves.toEqual({ settings: false, cosConfig: false, notifications: 0 });
    expect(readFileSync(file('settings.json'), 'utf-8')).toBe(JSON.stringify({ timezone: 'UTC' }));
    expect(existsSync(file('notifications.json'))).toBe(false);
  });
});

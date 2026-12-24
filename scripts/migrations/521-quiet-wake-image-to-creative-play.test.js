import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizePersistentMindWakeSignals, persistentMindWakeSignalsSchema } from '../../server/lib/persistent/persistentMindWakeSignals.js';
import migration from './521-quiet-wake-image-to-creative-play.js';

describe('migration 521: the quiet-wake image becomes creative play', () => {
  let rootDir;
  const configPath = () => join(rootDir, 'data', 'cos', 'config.json');
  const write = (config) => writeFileSync(configPath(), JSON.stringify(config));
  const read = () => JSON.parse(readFileSync(configPath(), 'utf8'));
  const xSaved = { enabled: false, maxItems: 5 };
  const withImage = (quietWakeImage) => ({
    evaluationIntervalMs: 60000,
    persistentMindWakeSignals: { schemaVersion: 1, signals: { 'x-saved': xSaved }, mediaPolicy: { standalone: true, image: { local: 'allow' }, quietWakeImage } },
  });

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-521-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it.each([
    [true, { enabled: true, timesPerDay: 1 }],
    [false, { enabled: false, timesPerDay: 2 }],
  ])('turns quietWakeImage: %s into %o and keeps every other setting', async (quietWakeImage, creativePlay) => {
    write(withImage(quietWakeImage));
    expect(persistentMindWakeSignalsSchema.safeParse(read().persistentMindWakeSignals).success).toBe(false);

    expect(await migration.up({ rootDir })).toEqual({ updated: true });

    const { persistentMindWakeSignals: stored, ...rest } = read();
    expect(rest).toEqual({ evaluationIntervalMs: 60000 });
    expect(persistentMindWakeSignalsSchema.safeParse(stored).success).toBe(true);
    expect(normalizePersistentMindWakeSignals(stored)).toMatchObject({
      signals: { 'x-saved': xSaved, 'creative-play': creativePlay },
      mediaPolicy: { standalone: true, image: { local: 'allow' } },
    });
  });

  it('writes nothing the second time, so a number the user chose since stays', async () => {
    write(withImage(true));
    await migration.up({ rootDir });
    const changed = read();
    changed.persistentMindWakeSignals.signals['creative-play'] = { enabled: false, timesPerDay: 4 };
    write(changed);
    const before = statSync(configPath()).mtimeMs;

    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    expect(read()).toEqual(changed);
    expect(statSync(configPath()).mtimeMs).toBe(before);
  });

  it('leaves an install without the setting alone, and a missing or broken file', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    write({ persistentMindWakeSignals: { signals: { 'x-saved': xSaved } } });
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    expect(read()).toEqual({ persistentMindWakeSignals: { signals: { 'x-saved': xSaved } } });
    writeFileSync(configPath(), '{ not json');
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
  });
});

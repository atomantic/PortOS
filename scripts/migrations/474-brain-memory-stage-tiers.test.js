import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import migration from './474-brain-memory-stage-tiers.js';

const shipped = JSON.parse(await readFile(new URL('../../data.reference/prompts/stage-config.json', import.meta.url), 'utf8'));
const oldAssignment = { provider: 'lmstudio', model: 'lmstudio:gptoss-20b' };
const tiers = {
  'memory-evaluate': 'light',
  'brain-classifier': 'light',
  'brain-daily-digest': 'default',
  'brain-weekly-review': 'default',
};

// No longer shipped, but an older install still has them when this migration runs.
const RETIRED_STAGES = ['memory-evaluate', 'brain-daily-digest', 'brain-weekly-review'];

describe('Brain and Memory stage tier migration', () => {
  let rootDir;
  let path;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'portos-brain-memory-tiers-'));
    path = join(rootDir, 'data/prompts/stage-config.json');
    await mkdir(dirname(path), { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it('moves all four once-shipped assignments to their tiers, as the seed has them and preserves other settings', async () => {
    const settings = { timeout: 12345 };
    const installed = { stages: { 'custom-stage': oldAssignment }, custom: true };
    const expected = structuredClone(installed);

    for (const [id, model] of Object.entries(tiers)) {
      if (!RETIRED_STAGES.includes(id)) {
        expect(shipped.stages[id].provider).toBeUndefined();
        expect(shipped.stages[id].model).toBe(model);
      }
      installed.stages[id] = { ...settings, ...oldAssignment };
      expected.stages[id] = { ...settings, model };
    }
    await writeFile(path, JSON.stringify(installed));

    expect(await migration.up({ rootDir })).toEqual({ updated: 4 });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(expected);
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
  });

  it('leaves customized assignments and missing stages untouched', async () => {
    const installed = JSON.stringify({
      stages: {
        'memory-evaluate': { ...oldAssignment, provider: 'custom-provider' },
        'brain-classifier': { ...oldAssignment, model: 'custom-model' },
        'brain-daily-digest': { model: oldAssignment.model },
      },
    });
    await writeFile(path, installed);

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(await readFile(path, 'utf8')).toBe(installed);
  });

  it('leaves a fresh install for seeding', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

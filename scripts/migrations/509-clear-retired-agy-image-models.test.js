import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './509-clear-retired-agy-image-models.js';

const CATALOG = ['antigravity-configured-default', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-helium-low', 'gemini-4-hydrogen-low'];

let rootDir;
afterEach(async () => {
  if (rootDir) await rm(rootDir, { recursive: true, force: true });
  rootDir = null;
});

async function setup({ settings, models }) {
  rootDir = await mkdtemp(join(tmpdir(), 'portos-agy-image-models-'));
  await mkdir(join(rootDir, 'data'));
  if (settings) await writeFile(join(rootDir, 'data/settings.json'), JSON.stringify(settings));
  if (models) await writeFile(join(rootDir, 'data/providers.json'), JSON.stringify({ providers: { 'antigravity-cli': { id: 'antigravity-cli', models } } }));
}
const readSettings = async () => JSON.parse(await readFile(join(rootDir, 'data/settings.json'), 'utf-8'));

describe('509-clear-retired-agy-image-models', () => {
  it('clears retired Agy models in settings and Agy render pins, and keeps offered ones', async () => {
    await setup({
      models: CATALOG,
      settings: {
        imageGen: { agy: { enabled: true, model: 'gemini-3.1-pro-high' } },
        renderDefaults: {
          a: { imageMode: 'agy', imageModel: 'gemini-3.8-flash-low' },
          b: { imageMode: 'agy', imageModel: 'gemini-4-hydrogen-low' },
          c: { imageMode: 'codex', imageModel: 'gpt-6-luna' },
        },
      },
    });
    const result = await migration.up({ rootDir });
    expect(result.settings).toBe(true);
    const settings = await readSettings();
    expect(settings.imageGen.agy).toEqual({ enabled: true });
    expect(settings.renderDefaults.a).toEqual({ imageMode: 'agy', imageModel: null });
    expect(settings.renderDefaults.b.imageModel).toBe('gemini-4-hydrogen-low');
    expect(settings.renderDefaults.c.imageModel).toBe('gpt-6-luna');
    expect((await migration.up({ rootDir })).settings).toBe(false);
  });

  it('clears the dropped flash family even when a stale catalog still lists it', async () => {
    await setup({ models: [...CATALOG, 'gemini-3.8-flash-low'], settings: { imageGen: { agy: { model: 'gemini-3.8-flash-low' } } } });
    await migration.up({ rootDir });
    expect((await readSettings()).imageGen.agy).toEqual({});
  });

  it('without a catalog, keeps models outside the dropped families', async () => {
    await setup({ settings: { imageGen: { agy: { model: 'gemini-4-hydrogen-low' } } } });
    expect((await migration.up({ rootDir })).settings).toBe(false);
    expect((await readSettings()).imageGen.agy.model).toBe('gemini-4-hydrogen-low');
  });

  it('skips an install with no settings file', async () => {
    await setup({});
    expect(await migration.up({ rootDir })).toEqual({ settings: false, cleared: [] });
  });
});

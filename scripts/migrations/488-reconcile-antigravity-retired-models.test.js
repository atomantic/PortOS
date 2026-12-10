import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './488-reconcile-antigravity-retired-models.js';

const SENTINEL = 'antigravity-configured-default';
const CURRENT_CATALOG = [
  'gemini-4-argon-medium',
  'gemini-3.8-flash-medium',
  SENTINEL,
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'claude-opus-5-5-high',
];

let rootDir;
afterEach(async () => {
  if (rootDir) await rm(rootDir, { recursive: true, force: true });
});

describe('488-reconcile-antigravity-retired-models', () => {
  it('replaces retired Antigravity pins and upgrades remaining sentinels while preserving valid custom pins', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'portos-agy-retired-'));
    await mkdir(join(rootDir, 'data'));
    const path = join(rootDir, 'data/providers.json');

    const providers = {
      'antigravity-cli': {
        id: 'antigravity-cli',
        models: [...CURRENT_CATALOG],
        defaultModel: 'gemini-3.1-pro-high',
        lightModel: 'gemini-3.8-flash-medium',
        mediumModel: SENTINEL,
        heavyModel: SENTINEL,
      },
      'antigravity-tui': {
        id: 'antigravity-tui',
        models: [...CURRENT_CATALOG],
        defaultModel: 'gemini-4-neon',
        lightModel: 'gemini-3.6-flash-low',
        mediumModel: 'claude-opus-5-5-high',
        heavyModel: 'gemini-3.1-pro-low',
        ultraModel: 'gemini-4-neon-high',
      },
      codex: {
        id: 'codex',
        models: ['gpt-5.6-terra'],
        defaultModel: 'gpt-5.6-terra',
      },
    };
    await writeFile(path, JSON.stringify({ activeProvider: 'antigravity-cli', providers }));

    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, reason: 'updated', updated: 2 });
    const updated = JSON.parse(await readFile(path, 'utf8'));

    expect(updated.providers['antigravity-cli']).toMatchObject({
      models: CURRENT_CATALOG,
      defaultModel: 'gemini-4-neon-medium',
      lightModel: 'gemini-3.8-flash-medium',
      mediumModel: 'gemini-4-neon-medium',
      heavyModel: 'gemini-4-neon-high',
      ultraModel: 'gemini-4-neon-xhigh',
    });
    expect(updated.providers['antigravity-tui']).toMatchObject({
      models: CURRENT_CATALOG,
      // Base-id pin still offered by gemini-4-neon-* is preserved.
      defaultModel: 'gemini-4-neon',
      lightModel: 'gemini-3.8-flash-medium',
      mediumModel: 'claude-opus-5-5-high',
      heavyModel: 'gemini-4-neon-high',
      ultraModel: 'gemini-4-neon-high',
    });
    expect(updated.providers.codex).toEqual(providers.codex);

    // Second run is an idempotent no-op.
    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, reason: 'already-current', updated: 0 });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(updated);
  });

  it('falls back to a listed model when a retired pin is dropped from a catalog without Neon', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'portos-agy-retired-'));
    await mkdir(join(rootDir, 'data'));
    const path = join(rootDir, 'data/providers.json');

    await writeFile(path, JSON.stringify({
      activeProvider: 'antigravity-cli',
      providers: {
        'antigravity-cli': {
          id: 'antigravity-cli',
          models: [SENTINEL, 'gemini-4-argon-medium', 'gemini-3.8-flash-medium'],
          defaultModel: 'gemini-3.1-pro-high',
          mediumModel: SENTINEL,
        },
      },
    }));

    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, reason: 'updated', updated: 1 });
    const updated = JSON.parse(await readFile(path, 'utf8'));
    expect(updated.providers['antigravity-cli']).toMatchObject({
      defaultModel: 'gemini-4-argon-medium',
      mediumModel: SENTINEL,
    });
  });

  it('handles missing, corrupt, bad-shape, and empty-catalog provider files safely', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'portos-agy-retired-'));
    expect(await migration.up({ rootDir })).toMatchObject({ ok: false, reason: 'no-file', updated: 0 });

    await mkdir(join(rootDir, 'data'));
    const path = join(rootDir, 'data/providers.json');
    await writeFile(path, '{bad json');
    expect(await migration.up({ rootDir })).toMatchObject({ ok: false, reason: 'unreadable', updated: 0 });
    expect(await readFile(path, 'utf8')).toBe('{bad json');

    await writeFile(path, JSON.stringify({ activeProvider: null }));
    expect(await migration.up({ rootDir })).toMatchObject({ ok: false, reason: 'bad-shape', updated: 0 });

    await writeFile(path, JSON.stringify({
      activeProvider: 'antigravity-cli',
      providers: { 'antigravity-cli': { id: 'antigravity-cli', models: [], defaultModel: 'gemini-3.1-pro-high' } },
    }));
    expect(await migration.up({ rootDir })).toMatchObject({ ok: true, reason: 'already-current', updated: 0 });
  });
});

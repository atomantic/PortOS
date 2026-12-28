/**
 * Behavioral cover for the Data Manager's per-item purge (issue #3327).
 *
 * Every case here runs against a throwaway temp root — `PATHS.data` is
 * redirected before `dataManager.js` captures it, so nothing in this file can
 * reach the install's real `data/` directory, which holds the only copy of the
 * media these categories hold.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'datamanager-purge-test-'));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy(actual, { dataRoot: TEST_DATA_ROOT });
});

vi.mock('../lib/db.js', () => ({ query: vi.fn() }));
vi.mock('./mkserveRuntimeManager.js', () => ({ getMkserveRuntimeStatus: async () => ({ supported: false }) }));
vi.mock('./splashRuntimeStatus.js', () => ({ getSplashRuntimeStatus: async () => ({ installed: true, supported: true, state: 'running' }) }));
const { query } = await import('../lib/db.js');

const { purgeCategory, getCategoryDetail } = await import('./dataManager.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

const dataPath = (...parts) => join(TEST_DATA_ROOT, ...parts);

beforeEach(() => {
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  // `images` is item-scoped: a flat directory of assets plus one scratch dir.
  mkdirSync(dataPath('images', '.scratch'), { recursive: true });
  writeFileSync(dataPath('images', 'render-0001.png'), 'png');
  writeFileSync(dataPath('images', 'render-0002.png'), 'png');
  writeFileSync(dataPath('images', '.scratch', 'work.tmp'), 'tmp');
  // `screenshots` stays category-scoped (and deletable: messages/review are not).
  mkdirSync(dataPath('screenshots', 'account'), { recursive: true });
  writeFileSync(dataPath('screenshots', 'index.json'), '{}');
  mkdirSync(dataPath('local-llm', 'assessments'), { recursive: true });
  mkdirSync(dataPath('local-llm', 'capability-tests'), { recursive: true });
  writeFileSync(dataPath('local-llm', 'assessments', 'model.json'), '{}');
  writeFileSync(dataPath('local-llm', 'capability-tests', 'model.json'), '{}');
  writeFileSync(dataPath('local-llm', 'jev-shadow.json'), '{"agreements":3}');
  writeFileSync(dataPath('local-llm', 'abuse-guard-shadow.json'), '{"sources":{}}');
});

describe('purgeCategory — item-scoped categories (#3327)', () => {
  it('removes exactly the named file and leaves the rest of the category', async () => {
    const result = await purgeCategory('images', { subPath: 'render-0001.png' });
    expect(result).toEqual({ category: 'images', subPath: 'render-0001.png' });
    expect(existsSync(dataPath('images', 'render-0001.png'))).toBe(false);
    expect(existsSync(dataPath('images', 'render-0002.png'))).toBe(true);
  });

  it('refuses a directory entry — those hold other features working state', async () => {
    await expect(purgeCategory('images', { subPath: '.scratch' })).rejects.toThrow(/only removes files/);
    expect(existsSync(dataPath('images', '.scratch', 'work.tmp'))).toBe(true);
  });

  it('404s a subPath that does not exist instead of silently reporting success', async () => {
    await expect(purgeCategory('images', { subPath: 'never-existed.png' })).rejects.toThrow(/Item not found/);
  });

  it('refuses a nested subPath, so only listed entries are reachable', async () => {
    await expect(purgeCategory('images', { subPath: '.scratch/work.tmp' })).rejects.toThrow(/single entry/);
    expect(existsSync(dataPath('images', '.scratch', 'work.tmp'))).toBe(true);
  });

  it('cannot follow an intermediate symlink out of the category', async () => {
    mkdirSync(dataPath('elsewhere'), { recursive: true });
    writeFileSync(dataPath('elsewhere', 'keepsake.png'), 'png');
    symlinkSync(dataPath('elsewhere'), dataPath('images', 'link'));

    // The lexical resolve/relative containment check alone would pass this —
    // it never touches the filesystem, so it cannot see the symlink hop.
    await expect(purgeCategory('images', { subPath: 'link/keepsake.png' })).rejects.toThrow(/single entry/);
    expect(existsSync(dataPath('elsewhere', 'keepsake.png'))).toBe(true);
  });

  it('unlinks a symlinked entry itself without touching what it points at', async () => {
    mkdirSync(dataPath('elsewhere'), { recursive: true });
    writeFileSync(dataPath('elsewhere', 'keepsake.png'), 'png');
    symlinkSync(dataPath('elsewhere', 'keepsake.png'), dataPath('images', 'alias.png'));

    await purgeCategory('images', { subPath: 'alias.png' });
    expect(existsSync(dataPath('images', 'alias.png'))).toBe(false);
    expect(existsSync(dataPath('elsewhere', 'keepsake.png'))).toBe(true);
  });

  it('still refuses the whole-category form even though the directory exists', async () => {
    await expect(purgeCategory('images')).rejects.toThrow(/only supports per-item purge/);
    expect(existsSync(dataPath('images', 'render-0001.png'))).toBe(true);
  });
});

describe('Data Manager rebuildable cache policy', () => {
  beforeEach(() => {
    for (const dir of ['runtimes/splash', 'mkserve', 'codex-usage-inventory', 'unknown']) {
      mkdirSync(dataPath('cache', dir), { recursive: true });
      writeFileSync(dataPath('cache', dir, 'keep.bin'), 'fixture');
    }
    writeFileSync(dataPath('cache', 'accelerando.html'), 'book');
    writeFileSync(dataPath('cache', 'runtime-update-review.json'), '{}');
    mkdirSync(dataPath('codex-sources'));
    writeFileSync(dataPath('codex-sources', 'session.jsonl'), 'source');
  });

  it('shows runtime state separately from the rebuildable scan cache', async () => {
    const detail = await getCategoryDetail('cache');
    expect(detail).toMatchObject({ mixed: true, purgeScope: 'items' });
    const entries = Object.fromEntries(detail.items.map(item => [item.name, item]));
    expect(entries.runtimes).toMatchObject({
      canPurge: false,
      sourceHref: '/models/llms-runtimes',
      description: expect.stringContaining('Splash: running'),
    });
    expect(entries.mkserve.canPurge).toBe(false);
    expect(entries['codex-usage-inventory']).toMatchObject({ canPurge: true, description: expect.stringContaining('session logs') });
    expect(entries.unknown.canPurge).toBe(false);
  });

  it('blocks old bulk requests and direct removal of runtime, unknown, or state entries', async () => {
    await expect(purgeCategory('cache')).rejects.toMatchObject({ code: 'CATEGORY_ITEM_PURGE_ONLY' });
    for (const entry of ['runtimes', 'mkserve', 'unknown', 'runtime-update-review.json']) {
      await expect(purgeCategory('cache', { subPath: entry })).rejects.toMatchObject({ code: 'CATEGORY_ITEM_PROTECTED' });
      expect(existsSync(dataPath('cache', entry))).toBe(true);
    }
    await expect(purgeCategory('cache', { subPath: 'runtimes/splash' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(existsSync(dataPath('cache', 'runtimes', 'splash', 'keep.bin'))).toBe(true);
  });

  it('clears a single rebuildable entry without removing Codex session logs or runtime data', async () => {
    await expect(purgeCategory('cache', { subPath: 'codex-usage-inventory' }))
      .resolves.toEqual({ category: 'cache', subPath: 'codex-usage-inventory' });
    expect(existsSync(dataPath('cache', 'codex-usage-inventory'))).toBe(false);
    expect(existsSync(dataPath('cache', 'runtimes', 'splash', 'keep.bin'))).toBe(true);
    expect(existsSync(dataPath('codex-sources', 'session.jsonl'))).toBe(true);
    expect(existsSync(dataPath('cache', 'accelerando.html'))).toBe(true);
  });

  it('refuses a redirected allowed entry or directory using an allowed filename', async () => {
    rmSync(dataPath('cache', 'codex-usage-inventory'), { recursive: true });
    symlinkSync(dataPath('codex-sources'), dataPath('cache', 'codex-usage-inventory'), 'junction');
    await expect(purgeCategory('cache', { subPath: 'codex-usage-inventory' })).rejects.toMatchObject({ code: 'CATEGORY_ITEM_PROTECTED' });
    expect(existsSync(dataPath('codex-sources', 'session.jsonl'))).toBe(true);
    rmSync(dataPath('cache', 'accelerando.html'));
    mkdirSync(dataPath('cache', 'accelerando.html'));
    await expect(purgeCategory('cache', { subPath: 'accelerando.html' })).rejects.toMatchObject({ code: 'CATEGORY_ITEM_PROTECTED' });
  });
});

describe('purgeCategory — category-scoped categories keep their behavior', () => {
  it('refuses to purge video thumbnails, which hold cover art and posters nothing rebuilds', async () => {
    mkdirSync(dataPath('video-thumbnails'), { recursive: true });
    writeFileSync(dataPath('video-thumbnails', 'cover-track.jpg'), 'jpg');
    await expect(purgeCategory('video-thumbnails')).rejects.toMatchObject({ status: 403, code: 'CATEGORY_NOT_PURGEABLE' });
    await expect(purgeCategory('video-thumbnails', { subPath: 'cover-track.jpg' })).rejects.toMatchObject({ status: 403, code: 'CATEGORY_NOT_PURGEABLE' });
    expect(existsSync(dataPath('video-thumbnails', 'cover-track.jpg'))).toBe(true);
  });

  it('purges local model assessments and keeps jev decision history and the abuse guard agreement counts', async () => {
    await purgeCategory('local-llm');
    expect(existsSync(dataPath('local-llm', 'assessments'))).toBe(false);
    expect(existsSync(dataPath('local-llm', 'capability-tests'))).toBe(false);
    expect(existsSync(dataPath('local-llm', 'jev-shadow.json'))).toBe(true);
    expect(existsSync(dataPath('local-llm', 'abuse-guard-shadow.json'))).toBe(true);
  });

  it('refuses an item purge of jev decision history', async () => {
    await expect(purgeCategory('local-llm', { subPath: 'jev-shadow.json' }))
      .rejects.toMatchObject({ status: 409, code: 'CATEGORY_ITEM_PROTECTED' });
    expect(existsSync(dataPath('local-llm', 'jev-shadow.json'))).toBe(true);
    await expect(purgeCategory('local-llm', { subPath: 'JEV-SHADOW.JSON' }))
      .rejects.toMatchObject({ status: 409, code: 'CATEGORY_ITEM_PROTECTED' });
    expect(existsSync(dataPath('local-llm', 'jev-shadow.json'))).toBe(true);
    await expect(purgeCategory('local-llm', { subPath: 'abuse-guard-shadow.json' }))
      .rejects.toMatchObject({ status: 409, code: 'CATEGORY_ITEM_PROTECTED' });
    expect(existsSync(dataPath('local-llm', 'abuse-guard-shadow.json'))).toBe(true);
  });

  it('empties the directory when no subPath is given', async () => {
    const result = await purgeCategory('screenshots');
    expect(result).toEqual({ category: 'screenshots', subPath: null });
    expect(existsSync(dataPath('screenshots', 'index.json'))).toBe(false);
    expect(existsSync(dataPath('screenshots', 'account'))).toBe(false);
    expect(existsSync(dataPath('screenshots'))).toBe(true);
  });

  it('preserves Mind files during bulk purge and refuses explicit deletion of their reserved entries', async () => {
    const owned = ['mind-claimed-photo.png', 'mind-unindexed-photo.png', '.mind-pending-unindexed'];
    for (const name of owned) writeFileSync(dataPath('screenshots', name), 'owned');
    await purgeCategory('screenshots');
    expect(existsSync(dataPath('screenshots', 'index.json'))).toBe(false);
    for (const name of owned) {
      expect(existsSync(dataPath('screenshots', name))).toBe(true);
      await expect(purgeCategory('screenshots', { subPath: name }))
        .rejects.toMatchObject({ status: 409, code: 'SCREENSHOT_OWNED_BY_MIND' });
      await expect(purgeCategory('screenshots', { subPath: name.toUpperCase() }))
        .rejects.toMatchObject({ status: 409, code: 'SCREENSHOT_OWNED_BY_MIND' });
      expect(existsSync(dataPath('screenshots', name))).toBe(true);
    }
  });

  it('removes a named subdirectory recursively', async () => {
    writeFileSync(dataPath('screenshots', 'account', 'inbox.json'), '{}');
    await purgeCategory('screenshots', { subPath: 'account' });
    expect(existsSync(dataPath('screenshots', 'account'))).toBe(false);
    expect(existsSync(dataPath('screenshots', 'index.json'))).toBe(true);
  });

  // A caller that meant to name an entry and produced an empty string must not
  // land in the branch that empties the whole directory.
  it('400s an empty subPath instead of widening it into a whole-category wipe', async () => {
    await expect(purgeCategory('screenshots', { subPath: '' })).rejects.toThrow(/single entry/);
    expect(existsSync(dataPath('screenshots', 'index.json'))).toBe(true);
  });

  it('still refuses a nested subPath', async () => {
    await expect(purgeCategory('screenshots', { subPath: '../images/render-0001.png' })).rejects.toThrow(/single entry/);
    expect(existsSync(dataPath('images', 'render-0001.png'))).toBe(true);
  });
});


describe('training-run source details', () => {
  it('resolves stored run names while retaining orphan folders', async () => {
    for (const id of ['example-run', 'interrupted-run', 'orphan-run']) {
      mkdirSync(dataPath('training-runs', id), { recursive: true });
      writeFileSync(dataPath('training-runs', id, 'checkpoint.bin'), 'checkpoint');
    }
    query.mockResolvedValue({ rows: [{ data: {
      id: 'example-run', name: 'Example portrait study', datasetId: 'example-dataset',
      baseModelId: 'example-model', status: 'completed',
    } }, { data: {
      id: 'interrupted-run', baseModelId: 'example-model', status: 'running',
    } }] });
    const detail = await getCategoryDetail('training-runs');
    expect(detail.items.find(item => item.name === 'example-run')).toMatchObject({
      label: 'Example portrait study',
      description: 'example-model · completed',
    });
    expect(detail.items.find(item => item.name === 'example-run')).not.toHaveProperty('sourceHref');
    expect(detail.items.find(item => item.name === 'interrupted-run')).toMatchObject({
      description: 'example-model · last recorded as running',
    });
    expect(detail.items.find(item => item.name === 'orphan-run')).toMatchObject({ sourceUnavailable: 'Run record no longer available' });
    await expect(purgeCategory('training-runs', { subPath: 'example-run' })).rejects.toMatchObject({ status: 403, code: 'CATEGORY_NOT_PURGEABLE' });
    expect(existsSync(dataPath('training-runs', 'example-run'))).toBe(true);
    expect(existsSync(dataPath('training-runs', 'orphan-run', 'checkpoint.bin'))).toBe(true);
  });

  it('keeps storage details usable when source lookup fails', async () => {
    mkdirSync(dataPath('training-runs', 'example-run'), { recursive: true });
    query.mockRejectedValue(new Error('database unavailable'));
    const detail = await getCategoryDetail('training-runs');
    expect(detail.items[0]).toMatchObject({ name: 'example-run', sourceUnavailable: 'Source lookup unavailable' });
    expect(detail.items[0].sourceHref).toBeUndefined();
  });
});

// data/backup/ is shared with the backup service's own state (state.json) and
// the staging directory an in-flight archive writes into. A category-wide purge
// must take the archives and nothing else (#11864).
describe('purgeCategory — backup keeps the service state (#11864)', () => {
  it('removes only archive files and leaves state.json and staging intact', async () => {
    const archiveA = 'images-2026-10-01T10-00-00.tar.gz';
    const archiveB = 'images-2026-10-02T10-00-00-0123abcd-1234-1234-1234-123456789abc.tar.gz';
    mkdirSync(dataPath('backup', '.archive-inflight'), { recursive: true });
    writeFileSync(dataPath('backup', '.archive-inflight', 'partial.tar.gz'), 'partial');
    writeFileSync(dataPath('backup', 'state.json'), '{"lastRun":"2026-10-01"}');
    writeFileSync(dataPath('backup', archiveA), 'a');
    writeFileSync(dataPath('backup', archiveB), 'b');

    const result = await purgeCategory('backup');
    expect(result).toEqual({ category: 'backup', subPath: null });
    expect(existsSync(dataPath('backup', archiveA))).toBe(false);
    expect(existsSync(dataPath('backup', archiveB))).toBe(false);
    expect(existsSync(dataPath('backup', 'state.json'))).toBe(true);
    expect(existsSync(dataPath('backup', '.archive-inflight', 'partial.tar.gz'))).toBe(true);
  });
});

describe('purgeCategory — model-tests keeps coding trial scores (#27474)', () => {
  it('refuses a single-item purge that names the coding trial results file', async () => {
    mkdirSync(dataPath('model-tests'), { recursive: true });
    writeFileSync(dataPath('model-tests', 'coding-trials.json'), '[]');
    await expect(purgeCategory('model-tests', { subPath: 'coding-trials.json' }))
      .rejects.toMatchObject({ status: 409, code: 'CATEGORY_ITEM_PROTECTED' });
    expect(existsSync(dataPath('model-tests', 'coding-trials.json'))).toBe(true);
  });
});

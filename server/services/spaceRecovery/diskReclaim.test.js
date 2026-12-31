import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;
const GB = 1024 ** 3;

const host = vi.hoisted(() => ({ freeBlocks: 100, sizes: {} }));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal()),
  statfs: vi.fn(async () => ({ blocks: 1000, bsize: GB, bfree: host.freeBlocks, bavail: host.freeBlocks })),
}));
vi.mock('../../lib/volumeCapacity.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readMacAvailableCapacity: vi.fn(async (paths) => paths.map(() => null)),
}));
vi.mock('../../lib/downloadPreflight.js', async (importOriginal) => ({
  ...(await importOriginal()),
  collectPartialFiles: vi.fn(async () => []),
}));
vi.mock('../../lib/fileCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  dirSize: vi.fn(async (path) => host.sizes[path] ?? 0),
}));
vi.mock('./hostCacheCleanup.js', () => ({
  listHostCaches: vi.fn(async () => []),
  clearHostCache: vi.fn(async (id) => ({ id, label: 'uv package cache', status: 'cleared', reason: null })),
}));
vi.mock('./simulatorStorage.js', () => ({
  isSimulatorStorageId: (id) => id.startsWith('simulators:'),
  listSimulatorStorage: vi.fn(async () => []),
  clearSimulatorStorage: vi.fn(async (id) => ({ id, label: 'Simulators', status: 'cleared', reason: null })),
}));
vi.mock('../dataManager.js', () => ({
  getDataOverview: vi.fn(async () => ({ categories: [] })),
  getCategoryDetail: vi.fn(async () => null),
  purgeCategory: vi.fn(async () => ({})),
}));
vi.mock('../orphanedPartialGc.js', () => ({
  collectPartialSweepDirs: vi.fn(async () => []),
  sweepOrphanedDownloadPartials: vi.fn(async () => ({ deleted: 0 })),
}));

const { listHostCaches, clearHostCache } = await import('./hostCacheCleanup.js');
const { listSimulatorStorage, clearSimulatorStorage } = await import('./simulatorStorage.js');
const { getDataOverview, getCategoryDetail, purgeCategory } = await import('../dataManager.js');
const { collectPartialSweepDirs, sweepOrphanedDownloadPartials } = await import('../orphanedPartialGc.js');
const { readMacAvailableCapacity } = await import('../../lib/volumeCapacity.js');
const { collectPartialFiles } = await import('../../lib/downloadPreflight.js');
const { dirSize } = await import('../../lib/fileCore.js');
const { statfs, mkdtemp, writeFile, utimes, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { PATHS } = await import('../../lib/fileUtils.js');
const { join } = await import('node:path');
const { listDiskReclaim, freeDiskReclaimCategory, RECLAIMABLE_DATA_CATEGORIES } = await import('./diskReclaim.js');
const { CATEGORIES } = await import('../dataManagerCategories.js');

const category = (key, size, extra = {}) => ({
  key, label: key, description: `${key} description`, size, busy: false, busyReason: null,
  deletable: true, purgeScope: 'category', ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  host.freeBlocks = 100;
  host.sizes = {};
  listHostCaches.mockResolvedValue([]);
  listSimulatorStorage.mockResolvedValue([]);
  getDataOverview.mockResolvedValue({ categories: [] });
  getCategoryDetail.mockResolvedValue(null);
  collectPartialSweepDirs.mockResolvedValue([]);
});

describe('listDiskReclaim', () => {
  it('only offers whole-category purges of regenerable PortOS data', () => {
    for (const key of RECLAIMABLE_DATA_CATEGORIES) {
      expect(CATEGORIES[key]?.deletable, key).toBe(true);
      expect(CATEGORIES[key]?.purgeScope, key).toBe('category');
    }
    for (const key of ['backup', 'db-dumps', 'repos', 'runs', 'screenshots', 'images', 'videos', 'browser-downloads', 'browser-profile', 'conflict-journal', 'supercollider', 'code-animation-exports']) {
      expect(RECLAIMABLE_DATA_CATEGORIES).not.toContain(key);
    }
  });

  it('never offers the conflict journal or staging a live job may hold', async () => {
    getDataOverview.mockResolvedValue({ categories: [
      category('conflict-journal', 20 * MB), category('supercollider', 20 * MB), category('code-animation-exports', 20 * MB),
      category('video-thumbnails', 20 * MB),
    ] });
    expect((await listDiskReclaim()).categories).toEqual([]);
    for (const key of ['conflict-journal', 'supercollider', 'code-animation-exports', 'video-thumbnails']) {
      await expect(freeDiskReclaimCategory(`data:${key}`)).rejects.toMatchObject({ status: 409 });
    }
    expect(purgeCategory).not.toHaveBeenCalled();
  });

  it('lists host caches, safe data categories and purgeable cache entries, largest first', async () => {
    listHostCaches.mockResolvedValue([{ id: 'cache:uv', label: 'uv package cache', reason: 'uv downloads again.', estimatedBytes: 300 * MB, busy: false }]);
    getDataOverview.mockResolvedValue({ categories: [
      category('image-thumbnails', 50 * MB),
      category('backup', 900 * MB),
      category('images', 800 * MB, { purgeScope: 'items' }),
      category('jira-reports', 100),
      category('runs', 700 * MB),
    ] });
    getCategoryDetail.mockResolvedValue({ busy: false, items: [
      { name: 'lane-health', label: 'Audit lane health', description: 'Rebuilt.', size: 20 * MB, canPurge: true },
      { name: 'runtimes', label: 'Runtimes', description: 'Models.', size: 5 * GB, canPurge: false },
    ] });
    listSimulatorStorage.mockResolvedValue([{ id: 'simulators:runtime:x', label: 'iOS runtime', reason: 'Unused.', estimatedBytes: 6 * GB }]);

    const catalog = await listDiskReclaim();
    expect(catalog.categories.map((entry) => entry.id)).toEqual([
      'simulators:runtime:x', 'cache:uv', 'data:image-thumbnails', 'data-cache:lane-health',
    ]);
    expect(catalog.categories.find((entry) => entry.id === 'simulators:runtime:x').group).toBe('review');
    expect(catalog.safeBytes).toBe(370 * MB);
    expect(catalog.unavailable).toEqual([]);
    expect(catalog.unavailableSources).toEqual([]);
  });

  it('reports macOS-managed purgeable space as an explanation, not an action', async () => {
    readMacAvailableCapacity.mockResolvedValueOnce([140 * GB]);
    const catalog = await listDiskReclaim();
    expect(catalog.volume.macosManagedBytes).toBe(40 * GB);
    expect(catalog.explanations.find((note) => note.id === 'macos-purgeable').estimatedBytes).toBe(40 * GB);
    expect(catalog.categories.some((entry) => entry.id === 'macos-purgeable')).toBe(false);
  });

  it('names a source it could not read instead of showing it as empty', async () => {
    getDataOverview.mockRejectedValue(new Error('scan failed'));
    const catalog = await listDiskReclaim();
    expect(catalog.unavailable).toEqual(['portos-data']);
    expect(catalog.unavailableSources).toEqual([{ id: 'portos-data', label: 'PortOS data' }]);
  });

  it('returns plain-English unavailableSources labels for every scan source alongside unavailable', async () => {
    listHostCaches.mockRejectedValue(new Error('caches failed'));
    getDataOverview.mockRejectedValue(new Error('data failed'));
    getCategoryDetail.mockRejectedValue(new Error('cache failed'));
    collectPartialSweepDirs.mockRejectedValue(new Error('partials failed'));
    listSimulatorStorage.mockRejectedValue(new Error('simulators failed'));

    const catalog = await listDiskReclaim();
    expect(catalog.unavailable).toEqual([
      'caches', 'portos-data', 'portos-cache', 'partial-downloads', 'simulators',
    ]);
    expect(catalog.unavailableSources).toEqual([
      { id: 'caches', label: 'Host caches' },
      { id: 'portos-data', label: 'PortOS data' },
      { id: 'portos-cache', label: 'PortOS cache' },
      { id: 'partial-downloads', label: 'Partial downloads' },
      { id: 'simulators', label: 'Simulators' },
    ]);
  });
});

describe('freeDiskReclaimCategory', () => {
  it('purges a listed data category and reports the bytes it freed', async () => {
    getDataOverview.mockResolvedValue({ categories: [category('image-thumbnails', 50 * MB)] });
    const path = join(PATHS.data, 'image-thumbnails');
    host.sizes[path] = 50 * MB;
    purgeCategory.mockImplementation(async () => { host.sizes[path] = 2 * MB; return {}; });
    const { result } = await freeDiskReclaimCategory('data:image-thumbnails');
    expect(purgeCategory).toHaveBeenCalledExactlyOnceWith('image-thumbnails');
    expect(result).toMatchObject({ status: 'cleared', freedBytes: 48 * MB });
  });

  it('purges one cache entry by name', async () => {
    getCategoryDetail.mockResolvedValue({ busy: false, items: [{ name: 'lane-health', size: 20 * MB, canPurge: true }] });
    await freeDiskReclaimCategory('data-cache:lane-health');
    expect(purgeCategory).toHaveBeenCalledExactlyOnceWith('cache', { subPath: 'lane-health' });
  });

  it('refuses an id that is not in the current list', async () => {
    await expect(freeDiskReclaimCategory('data:backup')).rejects.toMatchObject({ status: 409, code: 'RECLAIM_NOT_LISTED' });
    expect(purgeCategory).not.toHaveBeenCalled();
  });

  it('leaves a busy category alone', async () => {
    getDataOverview.mockResolvedValue({ categories: [category('image-clean-tmp', 30 * MB, { busy: true, busyReason: 'A render is running.' })] });
    const { result } = await freeDiskReclaimCategory('data:image-clean-tmp');
    expect(result).toMatchObject({ status: 'skipped', reason: 'A render is running.' });
    expect(purgeCategory).not.toHaveBeenCalled();
  });

  it('reports a refused purge as skipped with its reason', async () => {
    const { ServerError } = await import('../../lib/errorHandler.js');
    getDataOverview.mockResolvedValue({ categories: [category('update-detached', 30 * MB)] });
    purgeCategory.mockRejectedValue(new ServerError('An update is running', { status: 409, code: 'CATEGORY_BUSY' }));
    const { result } = await freeDiskReclaimCategory('data:update-detached');
    expect(result).toMatchObject({ status: 'skipped', reason: 'An update is running' });
  });

  it('clears a host cache through the guarded cache cleanup', async () => {
    listHostCaches.mockResolvedValue([{ id: 'cache:uv', label: 'uv package cache', reason: 'x', estimatedBytes: 300 * MB, busy: false }]);
    const { result } = await freeDiskReclaimCategory('cache:uv');
    expect(clearHostCache).toHaveBeenCalledExactlyOnceWith('cache:uv');
    expect(result.status).toBe('cleared');
  });

  const sources = () => ({
    caches: listHostCaches, data: getDataOverview, dataCache: getCategoryDetail,
    partials: collectPartialSweepDirs, simulators: listSimulatorStorage,
  });
  const scanned = () => Object.entries(sources()).filter(([, read]) => read.mock.calls.length).map(([name]) => name);

  let dir;
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it.each([
    'data:backup', 'data:', 'data-cache:../x', 'data-cache:..', 'data-cache:a/b', 'data-cache:',
    'cache:nope', 'partials:other', 'simulators:', 'simulators:other:x', 'nope',
  ])('refuses %s without scanning or measuring anything', async (id) => {
    await expect(freeDiskReclaimCategory(id)).rejects.toMatchObject({ status: 409, code: 'RECLAIM_NOT_LISTED' });
    expect(scanned()).toEqual([]);
    expect(dirSize).not.toHaveBeenCalled();
    expect(statfs).not.toHaveBeenCalled();
  });

  // Each id is what the full list emits. Only its own source is read before the clear.
  it.each([
    ['caches', 'cache:uv', () => listHostCaches.mockResolvedValue([{ id: 'cache:uv', label: 'uv', reason: 'x', estimatedBytes: 300 * MB }])],
    ['data', 'data:image-thumbnails', () => getDataOverview.mockResolvedValue({ categories: [category('image-thumbnails', 50 * MB)] })],
    ['dataCache', 'data-cache:lane-health', () => getCategoryDetail.mockResolvedValue({ items: [{ name: 'lane-health', size: 20 * MB, canPurge: true }] })],
    ['partials', 'partials:orphaned', async () => {
      dir = await mkdtemp(join(tmpdir(), 'reclaim-partials-'));
      const file = join(dir, 'model.partial');
      await writeFile(file, Buffer.alloc(2 * MB));
      await utimes(file, new Date(0), new Date(0));
      collectPartialSweepDirs.mockResolvedValue([dir]);
      collectPartialFiles.mockResolvedValue([file]);
    }],
    ['simulators', 'simulators:runtime:x', () => listSimulatorStorage.mockResolvedValue([{ id: 'simulators:runtime:x', label: 'iOS', reason: 'x', estimatedBytes: GB }])],
    ['simulators', 'simulators:shutdown:0123456789abcdef', () => listSimulatorStorage.mockResolvedValue([{ id: 'simulators:shutdown:0123456789abcdef', label: 'sims', reason: 'x', estimatedBytes: null }])],
  ])('looks up only the %s source to clear %s', async (owner, id, offer) => {
    await offer();
    let beforeClear;
    const clear = { caches: clearHostCache, data: purgeCategory, dataCache: purgeCategory, partials: sweepOrphanedDownloadPartials, simulators: clearSimulatorStorage }[owner];
    clear.mockImplementationOnce(async () => { beforeClear = scanned(); return {}; });
    await freeDiskReclaimCategory(id);
    expect(beforeClear).toEqual([owner]);
    // The one full scan is the catalog returned after the clear.
    expect(getDataOverview).toHaveBeenCalledTimes(owner === 'data' ? 2 : 1);
  });

  it('takes a host cache size from the lookup instead of measuring it twice', async () => {
    listHostCaches.mockResolvedValue([{ id: 'cache:uv', label: 'uv', reason: 'x', estimatedBytes: 300 * MB }]);
    dirSize.mockResolvedValueOnce(MB);
    const { result } = await freeDiskReclaimCategory('cache:uv');
    expect(result.freedBytes).toBe(299 * MB);
    expect(dirSize).toHaveBeenCalledTimes(1);
  });

  it('refuses an id whose owning source cannot be read', async () => {
    getDataOverview.mockRejectedValue(new Error('scan failed'));
    await expect(freeDiskReclaimCategory('data:image-thumbnails')).rejects.toMatchObject({ status: 409 });
    expect(purgeCategory).not.toHaveBeenCalled();
  });

  it('shares one pass between concurrent scans', async () => {
    const [first, second] = await Promise.all([listDiskReclaim(), listDiskReclaim()]);
    expect(second).toBe(first);
    for (const read of Object.values(sources())) expect(read).toHaveBeenCalledTimes(1);
  });

  it('returns and serves a post-clear scan, never one still running from before the clear', async () => {
    const cache = (estimatedBytes) => ({ id: 'cache:uv', label: 'uv', reason: 'x', estimatedBytes });
    let release;
    let cleared = false;
    const held = new Promise((resolve) => { release = resolve; });
    listHostCaches.mockImplementation(async ({ id }) => {
      if (id) return [cache(300 * MB)];
      if (cleared) return [];
      await held;
      return [cache(300 * MB)];
    });
    const stale = listDiskReclaim();
    let late;
    clearHostCache.mockImplementationOnce(async () => { cleared = true; host.freeBlocks = 200; return { status: 'cleared' }; });
    dirSize.mockImplementationOnce(async () => { late = listDiskReclaim(); return 0; });

    const { catalog } = await freeDiskReclaimCategory('cache:uv');
    expect(catalog.categories).toEqual([]);
    expect(catalog.volume.freeBytes).toBe(200 * GB);
    expect((await late).categories).toEqual([]);
    release();
    expect((await stale).categories).toHaveLength(1);
  });
});

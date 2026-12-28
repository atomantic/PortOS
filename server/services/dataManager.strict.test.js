import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { dashboardEvents } from '../lib/dashboardEvents.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), statErrorPath: null, countErrorPath: null, virtualCount: 0, slowCountPath: null }));
const testDataRoot = mkdtempSync(join(tmpdir(), 'datamanager-strict-test-'));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readdir: vi.fn(async (path, ...args) => {
      if (path === mocks.countErrorPath) throw Object.assign(new Error('enumeration denied'), { code: 'EACCES' });
      if (path === mocks.slowCountPath) vi.setSystemTime(Date.now() + 30_001);
      if (mocks.virtualCount && String(path).endsWith('cache')) {
        const file = { name: 'example.json', isDirectory: () => false, isFile: () => true };
        return Array(mocks.virtualCount).fill(file);
      }
      return actual.readdir(path, ...args);
    }),
    stat: vi.fn((path, ...args) => {
      if (path === mocks.statErrorPath) {
        return Promise.reject(Object.assign(new Error('stat access denied'), { code: 'EACCES' }));
      }
      return actual.stat(path, ...args);
    }),
  };
});
vi.mock('../lib/childProcess.js', () => ({ execFile: mocks.execFile }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy(actual, { dataRoot: testDataRoot });
});
vi.mock('./dataManagerBusy.js', () => ({
  federatedMediaInboxBusy: vi.fn(async () => ({ busy: false })),
  imageCleanTmpBusy: vi.fn(async () => ({ busy: false })),
  supercolliderBusy: vi.fn(() => ({ busy: false })),
  trainingRunsBusy: vi.fn(async () => ({ busy: false })),
  updateDetachedBusy: vi.fn(async () => ({ busy: false })),
}));

const { getCategoryDetail, getDataOverview, deleteBackup, invalidateOverviewScan, purgeCategory } = await import('./dataManager.js');

afterAll(() => vi.useRealTimers());
afterAll(() => rmSync(testDataRoot, { recursive: true, force: true }));

beforeEach(() => {
  invalidateOverviewScan();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  Object.assign(mocks, { statErrorPath: null, countErrorPath: null, virtualCount: 0, slowCountPath: null });
  rmSync(testDataRoot, { recursive: true, force: true });
  mkdirSync(join(testDataRoot, 'cache'), { recursive: true });
  mkdirSync(join(testDataRoot, 'runs'), { recursive: true });
  mocks.execFile.mockReset().mockImplementation((_command, args, _options, callback) => {
    const target = args.at(-1);
    if (target === join(testDataRoot, 'runs')) {
      callback(new Error('permission denied'));
      return;
    }
    callback(null, {
      stdout: `1\t${target}\n`,
      stderr: '',
    });
  });
});

async function freshOverview() {
  const controller = new AbortController();
  const completed = once(dashboardEvents, 'data:overview:changed', { signal: controller.signal }).catch(() => null);
  try {
    const overview = await getDataOverview();
    if (!overview.refreshing) return overview;
    await completed;
    return getDataOverview();
  } finally {
    controller.abort();
  }
}

describe('dataManager strict overview', () => {
  it('keeps the default endpoint forgiving when a category scan fails', async () => {
    const [overview, other] = await Promise.all([getDataOverview(), getDataOverview()]);
    expect(overview).toMatchObject({ refreshing: false, measuredAt: other.measuredAt });
    expect(mocks.execFile.mock.calls).toHaveLength(2);

    expect(overview.categories.find((category) => category.key === 'runs')).toMatchObject({
      size: 0,
      fileCount: 0,
    });
    // The Data Manager's disk panel reads the volume capacity off the overview.
    expect(overview.disk.total).toBeGreaterThan(0);
    expect(overview.disk.free).toBeGreaterThanOrEqual(0);
    expect(overview.disk.free).toBeLessThanOrEqual(overview.disk.total);
  });

  it('rejects the same failed category scan for fail-closed report callers', async () => {
    await expect(getDataOverview({ strict: true })).rejects.toThrow('permission denied');
  });

  it('preserves access failures during strict existence checks as unknown', async () => {
    mocks.statErrorPath = join(testDataRoot, 'runs');

    await expect(getDataOverview({ strict: true })).rejects.toThrow('stat access denied');
  });
});

// Regression: an enumeration error is unknown even when size succeeds; a large
// listing never needs to fit in execFile's stdout buffer.
it('counts a large batched listing and never invokes find', async () => {
  mocks.virtualCount = 600000;
  const overview = await freshOverview();
  expect(overview.categories.find(c => c.key === 'cache')).toMatchObject({ size: 1024, fileCount: 600000 });
  expect(mocks.execFile.mock.calls.every(([command]) => command === 'du')).toBe(true);
});
it('keeps byte totals with unavailable counts, and rejects enumeration errors in strict mode', async () => {
  mocks.countErrorPath = join(testDataRoot, 'cache');
  mocks.execFile.mockImplementation((command, args, options, callback) => callback(null, { stdout: '1\tdata\n', stderr: '' }));
  const overview = await freshOverview();
  expect(overview.categories.find(c => c.key === 'cache')).toMatchObject({ size: 1024, fileCount: null });
  expect(overview).toMatchObject({ totalFileCount: 0, totalFileCountPartial: true });
  await expect(getDataOverview({ strict: true })).rejects.toThrow('enumeration denied');
});

describe('dataManager overview scan sharing (#12994)', () => {
  const duTargets = () => mocks.execFile.mock.calls.filter(([command]) => command === 'du').map(([, args]) => args[args.length - 1]);

  it('sums categories and top-level files without re-walking the data root', async () => {
    writeFileSync(join(testDataRoot, 'settings.json'), '{}');
    mocks.execFile.mockImplementation((command, args, _options, callback) => callback(null, { stdout: `4\t${args[args.length - 1]}\n`, stderr: '' }));

    const overview = await freshOverview();

    expect(duTargets().sort()).toEqual([join(testDataRoot, 'cache'), join(testDataRoot, 'runs')]);
    expect(overview.totalFileCount).toBe(1);
    expect(overview.totalSize).toBeGreaterThanOrEqual(2 * 4 * 1024);
  });

  it('coalesces concurrent calls into one scan and drops it after a backup deletion', async () => {
    mocks.execFile.mockImplementation((command, args, _options, callback) => callback(null, { stdout: `1\t${args[args.length - 1]}\n`, stderr: '' }));
    mkdirSync(join(testDataRoot, 'backup'), { recursive: true });
    const archive = 'cache-2026-01-01T00-00-00.tar.gz';
    writeFileSync(join(testDataRoot, 'backup', archive), 'x');

    await freshOverview();
    await getDataOverview();
    expect(duTargets()).toHaveLength(3);

    const before = await getDataOverview();
    await deleteBackup(archive);
    const settled = once(dashboardEvents, 'data:overview:changed');
    expect(await getDataOverview()).toMatchObject({ measuredAt: before.measuredAt, refreshing: true, totalFileCount: 1 });
    await settled;
    expect(await getDataOverview()).toMatchObject({ refreshing: false, totalFileCount: 0 });
    expect(duTargets()).toHaveLength(6);
  });

  it('does not cache a rejected strict scan', async () => {
    await expect(getDataOverview({ strict: true })).rejects.toThrow('permission denied');
    mocks.execFile.mockImplementation((command, args, _options, callback) => callback(null, { stdout: `1\t${args[args.length - 1]}\n`, stderr: '' }));
    await expect(getDataOverview({ strict: true })).resolves.toMatchObject({ dataDir: 'data' });
  });
});

it('reports an unreadable data root as an unknown count rather than an empty tree', async () => {
  rmSync(testDataRoot, { recursive: true, force: true });
  const overview = await freshOverview();
  expect(overview.categories).toEqual([]);
  expect(overview.totalFileCount).toBeNull();
});

describe('overview scan cache lifecycle', () => {
  it('returns the completed measurement within ten minutes and shares a background refresh after expiry', async () => {
    const old = await freshOverview();
    const completed = mocks.execFile.mock.calls.length;
    vi.setSystemTime(new Date(old.measuredAt).getTime() + 599_999);
    expect(await getDataOverview()).toMatchObject({ measuredAt: old.measuredAt, refreshing: false });
    expect(mocks.execFile.mock.calls).toHaveLength(completed);

    const release = [];
    mocks.execFile.mockImplementation((_command, args, _options, callback) => {
      release.push(() => callback(null, { stdout: `2\t${args.at(-1)}\n`, stderr: '' }));
    });
    writeFileSync(join(testDataRoot, 'example.json'), '{}');
    vi.setSystemTime(Date.now() + 1);
    const settled = once(dashboardEvents, 'data:overview:changed');
    const readers = await Promise.all([getDataOverview(), getDataOverview(), getDataOverview({ refresh: true })]);
    readers.forEach(overview => expect(overview).toMatchObject({
      measuredAt: old.measuredAt, totalFileCount: old.totalFileCount, refreshing: true,
    }));
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release.forEach(finish => finish());
    await settled;
    const updated = await getDataOverview();
    expect(updated).toMatchObject({ refreshing: false, totalFileCount: 1 });
    expect(updated.measuredAt).not.toBe(old.measuredAt);
    expect(mocks.execFile.mock.calls).toHaveLength(completed + 2);
  });

  it('refreshes after purge without publishing the in-flight pre-purge scan', async () => {
    const screenshots = join(testDataRoot, 'screenshots');
    mkdirSync(screenshots);
    writeFileSync(join(screenshots, 'example.txt'), 'fixture');
    await freshOverview();
    const release = [];
    let hold = true;
    mocks.execFile.mockImplementation((_command, args, _options, callback) => {
      const finish = () => callback(null, { stdout: `1\t${args.at(-1)}\n`, stderr: '' });
      if (hold) release.push(finish);
      else finish();
    });
    expect(await getDataOverview({ refresh: true })).toMatchObject({ refreshing: true, totalFileCount: 1 });
    await vi.waitFor(() => expect(release).toHaveLength(3));

    await purgeCategory('screenshots');
    const settled = once(dashboardEvents, 'data:overview:changed');
    expect(await getDataOverview()).toMatchObject({ refreshing: true, totalFileCount: 1 });
    hold = false;
    release.forEach(finish => finish());
    await settled;
    expect(await getDataOverview()).toMatchObject({ refreshing: false, totalFileCount: 0 });
  });

  it('marks a category that exceeds the count deadline as unknown and sums the remaining files', async () => {
    mocks.slowCountPath = join(testDataRoot, 'cache');
    rmSync(join(testDataRoot, 'runs'), { recursive: true });
    writeFileSync(join(testDataRoot, 'first.txt'), 'fixture');
    writeFileSync(join(testDataRoot, 'second.txt'), 'fixture');
    const overview = await freshOverview();
    expect(overview.categories.find(category => category.key === 'cache').fileCount).toBeNull();
    expect(overview).toMatchObject({ totalFileCount: 2, totalFileCountPartial: true });
  });
});

describe('dataManager strict category detail', () => {
  it('builds the measurement from one scan per directory and allocated bytes for regular files', async () => {
    const category = join(testDataRoot, 'cache');
    const first = join(category, 'first');
    const second = join(category, 'second');
    const file = join(category, 'top.json');
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(first, 'nested.json'), '{}');
    writeFileSync(file, 'top');
    const topFile = statSync(file);
    const topFileAllocation = typeof topFile.blocks === 'number' ? topFile.blocks * 512 : topFile.size;
    readdir.mockClear();

    const detail = await getCategoryDetail('cache', { measure: true });

    expect(mocks.execFile.mock.calls.map(([command, args]) => [command, ...args]).sort()).toEqual([
      ['du', '-sk', first],
      ['du', '-sk', second],
    ]);
    expect(readdir.mock.calls.map(([path]) => path).sort()).toEqual([category, first, second]);
    expect(detail.totalSize).toBe(2 * 1024 + topFile.size);
    expect(detail.measurement).toMatchObject({ size: 2 * 1024 + topFileAllocation, fileCount: 2 });
    expect(detail.measurement.disk.total).toBeGreaterThan(0);
  });

  it('keeps default directory entries readable and rejects incomplete measured counts', async () => {
    mocks.countErrorPath = join(testDataRoot, 'cache', 'nested');
    mkdirSync(mocks.countErrorPath);

    const detail = await getCategoryDetail('cache');
    expect(detail.items).toMatchObject([{ name: 'nested', size: 1024, fileCount: null }]);
    await expect(getCategoryDetail('cache', { measure: true })).rejects.toThrow('enumeration denied');
  });

  it('rejects a regular file stat failure for measured details', async () => {
    mocks.statErrorPath = join(testDataRoot, 'cache', 'top.json');
    writeFileSync(mocks.statErrorPath, '{}');

    await expect(getCategoryDetail('cache', { measure: true })).rejects.toThrow('stat access denied');
  });
});

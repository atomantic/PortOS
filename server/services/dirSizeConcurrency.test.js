import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const testDataRoot = createTempDataRoot('dirsize-concurrency-data-');
const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  onReaddir: null,
}));

vi.mock('../lib/childProcess.js', () => ({ execFile: mocks.execFile }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readdir: async (path, ...args) => {
      const entries = await actual.readdir(path, ...args);
      mocks.onReaddir?.(path);
      return entries;
    },
  };
});

async function waitForRealTickCondition(predicate, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error('Timed out waiting for async condition under fake timers');
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy(actual, { dataRoot: testDataRoot });
});

const { dirSize, DIR_SIZE_CONCURRENCY } = await import('../lib/fileCore.js');
const { getDirSizeAndCount, getCategoryDetail } = await import('./dataManager.js');
const { listModelStore } = await import('./modelStoreStorage.js');
const { listStoredModels: listLmStudio } = await import('./lmStudio/diskModels.js');

const ENV_KEYS = ['LM_STUDIO_MODELS_DIR', 'MTPLX_HOME', 'HY3DGEN_MODELS', 'HF_XET_CACHE'];

describe('shared directory-sizing semaphore across scanners', () => {
  let root;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dirsize-concurrency-'));
    mocks.execFile.mockReset();
    mocks.onReaddir = null;
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await rm(testDataRoot, { recursive: true, force: true });
  });

  it('caps peak active subprocesses at 4 across concurrent dirSize, getDirSizeAndCount, and model store scanners', async () => {
    const lmDir = join(root, 'lm');
    const mtplxDir = join(root, 'mtplx');
    const hyDir = join(root, 'hy3dgen');
    const xetDir = join(root, 'xet');
    const looseDir = join(root, 'loose');
    const dataCategoryDir = join(testDataRoot, 'cache');

    process.env.LM_STUDIO_MODELS_DIR = lmDir;
    process.env.MTPLX_HOME = mtplxDir;
    process.env.HY3DGEN_MODELS = hyDir;
    process.env.HF_XET_CACHE = xetDir;

    const makeSubdirs = (parent, count, prefix) => Promise.all(
      Array.from({ length: count }, (_, i) => mkdir(join(parent, `${prefix}-${i}`), { recursive: true })),
    );

    await Promise.all([
      makeSubdirs(join(lmDir, 'pub-a'), 8, 'lm'),
      makeSubdirs(join(mtplxDir, 'models'), 8, 'mt'),
      makeSubdirs(hyDir, 8, 'hy'),
      Promise.all(Array.from({ length: 8 }, (_, i) => mkdir(join(xetDir, `hub-${i}`, 'chunk_cache'), { recursive: true }))),
      makeSubdirs(looseDir, 8, 'loose'),
      makeSubdirs(dataCategoryDir, 8, 'cat'),
    ]);

    let active = 0;
    let peak = 0;
    const pending = [];

    mocks.execFile.mockImplementation((command, args, _options, callback) => {
      active += 1;
      peak = Math.max(peak, active);
      const target = args.at(-1);
      pending.push(() => {
        active -= 1;
        if (command === 'powershell') {
          callback(null, { stdout: '2048\r\n', stderr: '' });
        } else {
          callback(null, { stdout: `2\t${target}\n`, stderr: '' });
        }
      });
    });

    const looseDirs = Array.from({ length: 8 }, (_, i) => join(looseDir, `loose-${i}`));
    const scanAll = Promise.all([
      listLmStudio(),
      listModelStore('mtplx'),
      listModelStore('hy3dgen'),
      listModelStore('hf-xet-cache'),
      getCategoryDetail('cache'),
      ...looseDirs.slice(0, 4).map((d) => dirSize(d, { strict: true })),
      ...looseDirs.slice(4).map((d) => getDirSizeAndCount(d, { strict: true })),
    ]);

    // Drain queued subprocesses in small batches until the entire fan-out settles.
    let done = false;
    scanAll.finally(() => { done = true; });
    while (!done) {
      if (pending.length > 0) {
        expect(active).toBeLessThanOrEqual(DIR_SIZE_CONCURRENCY);
        pending.shift()();
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    const [lmModels, mtplx, hy3dgen, xet, detail] = await scanAll;
    expect(lmModels).toHaveLength(8);
    expect(mtplx.items).toHaveLength(8);
    expect(hy3dgen.items).toHaveLength(8);
    expect(xet.items).toHaveLength(1);
    expect(xet.items[0].size).toBe(8 * 2048);
    expect(detail.items).toHaveLength(8);
    expect(peak).toBe(DIR_SIZE_CONCURRENCY);
    expect(active).toBe(0);
  });

  it('routes getDirSizeAndCount through dirSize with 30s timeout without blocking countFiles', async () => {
    const targetDir = join(root, 'counted');
    await mkdir(targetDir, { recursive: true });
    await Promise.all([
      writeFile(join(targetDir, 'a.txt'), 'a'),
      writeFile(join(targetDir, 'b.txt'), 'b'),
    ]);

    // Saturate all 4 semaphore permits before starting getDirSizeAndCount.
    const blockers = Array.from({ length: DIR_SIZE_CONCURRENCY }, (_, i) => join(root, `block-${i}`));
    await Promise.all(blockers.map((d) => mkdir(d, { recursive: true })));

    const releaseBlockers = [];
    let targetTimeout = null;
    mocks.execFile.mockImplementation((command, args, options, callback) => {
      const target = args.at(-1);
      if (blockers.includes(target) || (options?.env?.DIRSIZE_TARGET && blockers.includes(options.env.DIRSIZE_TARGET))) {
        releaseBlockers.push(() => callback(null, { stdout: command === 'powershell' ? '1024\r\n' : `1\t${target}\n`, stderr: '' }));
        return;
      }
      targetTimeout = options?.timeout ?? null;
      callback(null, { stdout: command === 'powershell' ? '4096\r\n' : `4\t${target}\n`, stderr: '' });
    });

    const blockerPromises = blockers.map((d) => dirSize(d, { strict: true }));
    await vi.waitFor(() => expect(releaseBlockers).toHaveLength(DIR_SIZE_CONCURRENCY));

    let countWalkStarted = false;
    mocks.onReaddir = (path) => {
      if (path === targetDir) countWalkStarted = true;
    };

    const scanPromise = getDirSizeAndCount(targetDir, { strict: true });

    // countFiles must start while all 4 dirSize permits are still held.
    await vi.waitFor(() => expect(countWalkStarted).toBe(true));

    releaseBlockers.forEach((release) => release());
    await Promise.all(blockerPromises);

    const result = await scanPromise;
    expect(result).toEqual({ size: 4096, fileCount: 2 });
    expect(targetTimeout).toBeGreaterThan(0);
    expect(targetTimeout).toBeLessThanOrEqual(30_000);
  });

  it('expires getDirSizeAndCount after 30s on a saturated semaphore queue without ever starting expired subprocesses', async () => {
    const strictDir = join(root, 'expired-strict');
    const lenientDir = join(root, 'expired-lenient');
    const freshDir = join(root, 'fresh-after-expiry');
    const blockers = Array.from({ length: DIR_SIZE_CONCURRENCY }, (_, i) => join(root, `sat-block-${i}`));

    await Promise.all([
      mkdir(strictDir, { recursive: true }),
      mkdir(lenientDir, { recursive: true }),
      mkdir(freshDir, { recursive: true }),
      ...blockers.map((d) => mkdir(d, { recursive: true })),
    ]);
    await Promise.all([
      writeFile(join(strictDir, 'a.txt'), 'a'),
      writeFile(join(strictDir, 'b.txt'), 'b'),
      writeFile(join(lenientDir, 'x.txt'), 'x'),
      writeFile(join(lenientDir, 'y.txt'), 'y'),
      writeFile(join(freshDir, 'z.txt'), 'z'),
    ]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const releaseBlockers = [];
      const startedTargets = [];
      const allBlockersActive = Promise.withResolvers();
      mocks.execFile.mockImplementation((command, args, options, callback) => {
        const target = command === 'powershell' ? options?.env?.DIRSIZE_TARGET : args.at(-1);
        startedTargets.push(target);
        if (blockers.includes(target)) {
          releaseBlockers.push(() => callback(null, { stdout: command === 'powershell' ? '1024\r\n' : `1\t${target}\n`, stderr: '' }));
          if (releaseBlockers.length === DIR_SIZE_CONCURRENCY) allBlockersActive.resolve();
          return;
        }
        callback(null, { stdout: command === 'powershell' ? '4096\r\n' : `4\t${target}\n`, stderr: '' });
      });

      // Hold all 4 permits with 60s dirSize scans.
      const blockerPromises = blockers.map((d) => dirSize(d, { strict: true, timeoutMs: 60_000 }));
      await allBlockersActive.promise;

      const strictCountWalked = Promise.withResolvers();
      const lenientCountWalked = Promise.withResolvers();
      mocks.onReaddir = (path) => {
        if (path === strictDir) strictCountWalked.resolve();
        if (path === lenientDir) lenientCountWalked.resolve();
      };

      let strictSettled = false;
      const strictScan = getDirSizeAndCount(strictDir, { strict: true }).catch((err) => {
        strictSettled = true;
        return { rejected: err };
      });
      let lenientSettled = false;
      const lenientScan = getDirSizeAndCount(lenientDir, { strict: false }).then((val) => {
        lenientSettled = true;
        return val;
      });

      // Wait for both countFiles walks to finish and clear their abort timers,
      // then wait until both dirSize calls have finished stat() and enqueued
      // their semaphore waiter timers before advancing fake time.
      await Promise.all([strictCountWalked.promise, lenientCountWalked.promise]);
      await new Promise((resolve) => setImmediate(resolve));
      await waitForRealTickCondition(() => vi.getTimerCount() === 2);
      expect(strictSettled).toBe(false);
      expect(lenientSettled).toBe(false);

      // Advance 30,001ms: both measurements must settle immediately without waiting for blockers.
      await vi.advanceTimersByTimeAsync(30_001);
      expect(strictSettled).toBe(true);
      expect(lenientSettled).toBe(true);

      const strictOutcome = await strictScan;
      expect(strictOutcome.rejected).toBeInstanceOf(DOMException);
      expect(strictOutcome.rejected.name).toBe('TimeoutError');
      expect(await lenientScan).toEqual({ size: 0, fileCount: 2 });

      // Release all blockers: expired subprocesses must never be started.
      releaseBlockers.forEach((release) => release());
      await Promise.all(blockerPromises);
      await Promise.resolve();
      expect(startedTargets).not.toContain(strictDir);
      expect(startedTargets).not.toContain(lenientDir);

      // Permits are still balanced: a fresh scan succeeds cleanly.
      await expect(getDirSizeAndCount(freshDir, { strict: true })).resolves.toEqual({ size: 4096, fileCount: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes remaining category budget to subprocess when getDirSizeAndCount acquires a permit after waiting', async () => {
    const targetDir = join(root, 'partial-wait');
    const blockers = Array.from({ length: DIR_SIZE_CONCURRENCY }, (_, i) => join(root, `pw-block-${i}`));
    await Promise.all([
      mkdir(targetDir, { recursive: true }),
      ...blockers.map((d) => mkdir(d, { recursive: true })),
    ]);
    await writeFile(join(targetDir, 'only.txt'), 'ok');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const releaseBlockers = [];
      const allBlockersActive = Promise.withResolvers();
      let observedTimeout = null;
      mocks.execFile.mockImplementation((command, args, options, callback) => {
        const target = command === 'powershell' ? options?.env?.DIRSIZE_TARGET : args.at(-1);
        if (blockers.includes(target)) {
          releaseBlockers.push(() => callback(null, { stdout: command === 'powershell' ? '1024\r\n' : `1\t${target}\n`, stderr: '' }));
          if (releaseBlockers.length === DIR_SIZE_CONCURRENCY) allBlockersActive.resolve();
          return;
        }
        observedTimeout = options?.timeout ?? null;
        callback(null, { stdout: command === 'powershell' ? '8192\r\n' : `8\t${target}\n`, stderr: '' });
      });

      const blockerPromises = blockers.map((d) => dirSize(d, { strict: true, timeoutMs: 60_000 }));
      await allBlockersActive.promise;

      const countWalkStarted = Promise.withResolvers();
      mocks.onReaddir = (path) => {
        if (path === targetDir) countWalkStarted.resolve();
      };

      const scanPromise = getDirSizeAndCount(targetDir, { strict: true });
      await countWalkStarted.promise;
      await new Promise((resolve) => setImmediate(resolve));
      await waitForRealTickCondition(() => vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(10_000);

      releaseBlockers[0]();
      await expect(scanPromise).resolves.toEqual({ size: 8192, fileCount: 1 });
      expect(observedTimeout).toBe(20_000);

      releaseBlockers.slice(1).forEach((release) => release());
      await Promise.all(blockerPromises);
    } finally {
      vi.useRealTimers();
    }
  });
});

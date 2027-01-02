import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { pinPlatform } from './testHelper.js';
import * as fsPromises from 'node:fs/promises';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock('./childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  execFile: execFileMock,
}));
// Every wrapped fs/promises function delegates to the real implementation by default;
// individual tests override with `mockRejectedValueOnce` etc. (see fileUtils.testFixtures.js).
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    mkdir: vi.fn((...args) => actual.mkdir(...args)),
    open: vi.fn((...args) => actual.open(...args)),
    readFile: vi.fn((...args) => actual.readFile(...args)),
    rename: vi.fn((...args) => actual.rename(...args)),
    writeFile: vi.fn((...args) => actual.writeFile(...args)),
    chmod: vi.fn((...args) => actual.chmod(...args)),
    readdir: vi.fn((...args) => actual.readdir(...args)),
    stat: vi.fn((...args) => actual.stat(...args)),
  };
});

import { watchForFile, ensureDir, pathExists, atomicWrite, formatDuration, listDirectoryByExtension, dirSize, sha256File, setAtomicWriteDurabilityForTests } from './fileCore.js';
import { restoreFsMocks, realFsPromises, loadRealFsPromises } from './fileUtils.testFixtures.js';

beforeAll(loadRealFsPromises);
// Workers default to non-durable writes (#16864); the atomicWrite sync-ordering tests below assert the production path.
setAtomicWriteDurabilityForTests(true);

describe('fileUtils', () => {
  describe('pathExists', () => {
    const tmpRoot = join(tmpdir(), `fileutils-pathexists-${process.pid}-${Date.now()}`);

    beforeEach(() => mkdir(tmpRoot, { recursive: true }));
    afterEach(() => rm(tmpRoot, { recursive: true, force: true }));

    it('resolves true for an existing file', async () => {
      const f = join(tmpRoot, 'present.txt');
      await writeFile(f, 'hi');
      expect(await pathExists(f)).toBe(true);
    });

    it('resolves true for an existing directory', async () => {
      expect(await pathExists(tmpRoot)).toBe(true);
    });

    it('resolves false for a missing path without throwing', async () => {
      expect(await pathExists(join(tmpRoot, 'nope.txt'))).toBe(false);
    });
  });

  describe('formatDuration', () => {
    it('should return "0m" for zero or falsy values', () => {
      expect(formatDuration(0)).toBe('0m');
      expect(formatDuration(null)).toBe('0m');
      expect(formatDuration(undefined)).toBe('0m');
    });

    it('should format minutes correctly', () => {
      expect(formatDuration(60000)).toBe('1m');
      expect(formatDuration(300000)).toBe('5m');
      expect(formatDuration(59 * 60000)).toBe('59m');
    });

    it('should format hours and minutes correctly', () => {
      expect(formatDuration(60 * 60000)).toBe('1h 0m');
      expect(formatDuration(90 * 60000)).toBe('1h 30m');
      expect(formatDuration(150 * 60000)).toBe('2h 30m');
    });

    it('should format days and hours correctly', () => {
      expect(formatDuration(24 * 60 * 60000)).toBe('1d 0h');
      expect(formatDuration(25 * 60 * 60000)).toBe('1d 1h');
      expect(formatDuration(48 * 60 * 60000)).toBe('2d 0h');
      expect(formatDuration(50 * 60 * 60000)).toBe('2d 2h');
    });
  });

  describe('listDirectoryByExtension', () => {
    const tmpRoot = join(tmpdir(), `portos-listdir-test-${process.pid}-${Date.now()}`);

    beforeEach(async () => {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      await mkdir(tmpRoot, { recursive: true });
    });

    afterEach(async () => {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    });

    it('returns [] when the directory does not exist', async () => {
      const res = await listDirectoryByExtension(join(tmpRoot, 'missing'), {
        extensions: ['.png'],
        mapEntry: (n) => ({ filename: n }),
      });
      expect(res).toEqual([]);
    });

    it('filters by extension (case-insensitive) and maps survivors', async () => {
      await writeFile(join(tmpRoot, 'a.png'), 'a');
      await writeFile(join(tmpRoot, 'b.PNG'), 'b');
      await writeFile(join(tmpRoot, 'c.jpg'), 'c');
      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.png'],
        mapEntry: (name, _full, s) => ({ name, sizeBytes: s.size }),
      });
      const names = res.map((r) => r.name).sort();
      expect(names).toEqual(['a.png', 'b.PNG']);
    });

    it('drops directories when requireRegularFile is true (default)', async () => {
      await writeFile(join(tmpRoot, 'real.safetensors'), 'data');
      await mkdir(join(tmpRoot, 'fake.safetensors'));
      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.safetensors'],
        mapEntry: (name) => ({ name }),
      });
      expect(res).toEqual([{ name: 'real.safetensors' }]);
    });

    it('keeps directories when requireRegularFile is false (gallery legacy)', async () => {
      await writeFile(join(tmpRoot, 'real.png'), 'data');
      await mkdir(join(tmpRoot, 'fake.png'));
      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.png'],
        requireRegularFile: false,
        mapEntry: (name) => ({ name }),
      });
      const names = res.map((r) => r.name).sort();
      expect(names).toEqual(['fake.png', 'real.png']);
    });

    it('drops entries whose mapEntry returns null', async () => {
      await writeFile(join(tmpRoot, 'a.json'), 'a');
      await writeFile(join(tmpRoot, 'b.json'), 'b');
      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.json'],
        mapEntry: (name) => (name === 'a.json' ? null : { name }),
      });
      expect(res).toEqual([{ name: 'b.json' }]);
    });

    it('throws if extensions is missing or empty', async () => {
      await expect(
        listDirectoryByExtension(tmpRoot, { mapEntry: (n) => n }),
      ).rejects.toThrow(/extensions allowlist/);
      await expect(
        listDirectoryByExtension(tmpRoot, { extensions: [], mapEntry: (n) => n }),
      ).rejects.toThrow(/extensions allowlist/);
    });

    it('throws if mapEntry is not a function', async () => {
      await expect(
        listDirectoryByExtension(tmpRoot, { extensions: ['.png'] }),
      ).rejects.toThrow(/mapEntry must be a function/);
    });

    it('caps in-flight mapEntry callbacks at the configured concurrency while preserving order', async () => {
      const files = Array.from({ length: 18 }, (_, i) => `item-${String(i).padStart(2, '0')}.png`);
      await Promise.all(files.map((name) => writeFile(join(tmpRoot, name), name)));
      const expectedOrder = (await realFsPromises.readdir(tmpRoot)).filter((name) => name.endsWith('.png'));

      const limit = 4;
      let active = 0;
      let maxActive = 0;

      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.png'],
        concurrency: limit,
        mapEntry: async (name) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          const idx = expectedOrder.indexOf(name);
          // Reverse-stagger delays so earlier entries finish after later ones;
          // output order must still match readdir order.
          await new Promise((resolve) => setTimeout(resolve, (expectedOrder.length - idx) % 7 + 1));
          active -= 1;
          return name;
        },
      });

      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(limit);
      expect(res).toEqual(expectedOrder);
    });

    it('defaults concurrency to 32 when scanning more than 32 entries', async () => {
      const files = Array.from({ length: 50 }, (_, i) => `img-${String(i).padStart(2, '0')}.png`);
      await Promise.all(files.map((name) => writeFile(join(tmpRoot, name), name)));
      const expectedOrder = (await realFsPromises.readdir(tmpRoot)).filter((name) => name.endsWith('.png'));

      let active = 0;
      let maxActive = 0;

      const res = await listDirectoryByExtension(tmpRoot, {
        extensions: ['.png'],
        mapEntry: async (name) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return name;
        },
      });

      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(32);
      expect(res).toEqual(expectedOrder);
    });
  });

  describe('dirSize strict scans', () => {
    let restorePlatform = null;

    afterEach(() => restoreFsMocks());

    afterEach(() => {
      if (restorePlatform) restorePlatform();
      restorePlatform = null;
    });

    it('rejects an unreadable path instead of reporting a real zero', async () => {
      const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      fsPromises.stat.mockRejectedValue(error);

      await expect(dirSize('/example/unreadable', { strict: true })).rejects.toBe(error);
    });

    it('treats a confirmed missing path as an empty directory', async () => {
      fsPromises.stat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      await expect(dirSize('/example/missing', { strict: true })).resolves.toBe(0);
    });

    it('treats empty PowerShell output as a zero byte Windows directory', async () => {
      restorePlatform = pinPlatform('win32');
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });
      execFileMock.mockImplementation((_command, _args, _options, callback) => {
        callback(null, { stdout: '', stderr: '' });
      });

      await expect(dirSize('/example/empty', { strict: true })).resolves.toBe(0);
      expect(execFileMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.objectContaining({
        timeout: 60_000,
        env: expect.objectContaining({ DIRSIZE_TARGET: '/example/empty' }),
      }), expect.any(Function));
      execFileMock.mockReset();
    });

    it('passes custom timeoutMs to du and defaults to 60000ms', async () => {
      restorePlatform = pinPlatform('linux');
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        callback(null, { stdout: `2\t${args[1]}\n`, stderr: '' });
      });

      await expect(dirSize('/example/default-timeout', { strict: true })).resolves.toBe(2048);
      expect(execFileMock).toHaveBeenLastCalledWith('du', ['-sk', '/example/default-timeout'], expect.objectContaining({
        timeout: 60_000,
      }), expect.any(Function));

      await expect(dirSize('/example/custom-timeout', { strict: true, timeoutMs: 30_000 })).resolves.toBe(2048);
      expect(execFileMock).toHaveBeenLastCalledWith('du', ['-sk', '/example/custom-timeout'], expect.objectContaining({
        timeout: 30_000,
      }), expect.any(Function));
      execFileMock.mockReset();
    });

    it('caps 24 concurrent dirSize calls at 4 simultaneous du subprocesses and releases permits on failure', async () => {
      restorePlatform = pinPlatform('linux');
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });

      let active = 0;
      let peak = 0;
      const pending = [];
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        active += 1;
        peak = Math.max(peak, active);
        const target = args[1];
        pending.push(() => {
          active -= 1;
          if (target.endsWith('/dir-2') || target.endsWith('/dir-7')) {
            callback(new Error(`du failed for ${target}`));
            return;
          }
          callback(null, { stdout: `3\t${target}\n`, stderr: '' });
        });
      });

      const paths = Array.from({ length: 24 }, (_, i) => `/example/dir-${i}`);
      const scans = paths.map((p) => dirSize(p, { strict: true }));

      let completed = 0;
      while (completed < paths.length) {
        await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
        expect(active).toBeLessThanOrEqual(4);
        const next = pending.shift();
        next();
        completed += 1;
      }

      const settled = await Promise.allSettled(scans);
      expect(peak).toBe(4);
      expect(active).toBe(0);
      expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(2);
      expect(settled.filter((r) => r.status === 'fulfilled').every((r) => r.value === 3072)).toBe(true);
      execFileMock.mockReset();
    });

    it('caps concurrent Windows PowerShell dirSize subprocesses at 4', async () => {
      restorePlatform = pinPlatform('win32');
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });

      let active = 0;
      let peak = 0;
      const pending = [];
      execFileMock.mockImplementation((_command, _args, _options, callback) => {
        active += 1;
        peak = Math.max(peak, active);
        pending.push(() => {
          active -= 1;
          callback(null, { stdout: '4096\r\n', stderr: '' });
        });
      });

      const paths = Array.from({ length: 12 }, (_, i) => `C:\\models\\dir-${i}`);
      const scans = paths.map((p) => dirSize(p, { strict: true, timeoutMs: 15_000 }));

      let completed = 0;
      while (completed < paths.length) {
        await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
        expect(active).toBeLessThanOrEqual(4);
        pending.shift()();
        completed += 1;
      }

      const results = await Promise.all(scans);
      expect(peak).toBe(4);
      expect(results).toEqual(Array(12).fill(4096));
      expect(execFileMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.objectContaining({
        timeout: 15_000,
      }), expect.any(Function));
      execFileMock.mockReset();
    });

    it('expires queued dirSize waiters at timeoutMs without starting subprocesses and preserves strict vs non-strict behavior', async () => {
      restorePlatform = pinPlatform('linux');
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });
      const lenientDir = mkdtempSync(join(tmpdir(), 'portos-dirsize-lenient-'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const blockerReleases = [];
        const startedPaths = [];
        execFileMock.mockImplementation((_command, args, _options, callback) => {
          const target = args[1];
          startedPaths.push(target);
          if (target.startsWith('/example/blocker-')) {
            blockerReleases.push(() => callback(null, { stdout: `1\t${target}\n`, stderr: '' }));
            return;
          }
          callback(null, { stdout: `5\t${target}\n`, stderr: '' });
        });

        // Saturate all 4 permits with 60s scans.
        const blockers = Array.from({ length: 4 }, (_, i) => dirSize(`/example/blocker-${i}`, { strict: true, timeoutMs: 60_000 }));
        await vi.waitFor(() => expect(blockerReleases).toHaveLength(4));

        // Queue one strict and one non-strict 30s scan behind the saturated semaphore.
        let strictSettled = false;
        const strictScan = dirSize('/example/expired-strict', { strict: true, timeoutMs: 30_000 }).catch((err) => {
          strictSettled = true;
          return { rejected: err };
        });
        let lenientSettled = false;
        const lenientScan = dirSize(lenientDir, { strict: false, timeoutMs: 30_000 }).then((val) => {
          lenientSettled = true;
          return val;
        });

        // Advance past 30s: both queued scans must settle immediately without waiting for blockers.
        await vi.advanceTimersByTimeAsync(30_001);
        expect(strictSettled).toBe(true);
        expect(lenientSettled).toBe(true);
        const strictOutcome = await strictScan;
        expect(strictOutcome.rejected).toBeInstanceOf(DOMException);
        expect(strictOutcome.rejected.name).toBe('TimeoutError');
        expect(await lenientScan).toBe(0);

        // Release all blockers: expired scans must never spawn a subprocess.
        blockerReleases.forEach((release) => release());
        await Promise.all(blockers);
        await Promise.resolve();
        expect(startedPaths).not.toContain('/example/expired-strict');
        expect(startedPaths).not.toContain(lenientDir);

        // All 4 permits are still intact and usable for new work.
        await expect(dirSize('/example/fresh-after-expiry', { strict: true, timeoutMs: 10_000 })).resolves.toBe(5120);
      } finally {
        vi.useRealTimers();
        rmSync(lenientDir, { recursive: true, force: true });
        execFileMock.mockReset();
      }
    });

    it('passes remaining timeout budget into du and PowerShell after waiting in the semaphore queue', async () => {
      fsPromises.stat.mockResolvedValue({ isDirectory: () => true });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        for (const platform of ['linux', 'win32']) {
          restorePlatform?.();
          restorePlatform = pinPlatform(platform);
          execFileMock.mockReset();

          const blockerReleases = [];
          let targetTimeout = null;
          execFileMock.mockImplementation((command, args, options, callback) => {
            const target = command === 'powershell' ? options?.env?.DIRSIZE_TARGET : args[1];
            if (target.includes('blocker-')) {
              blockerReleases.push(() => callback(null, { stdout: command === 'powershell' ? '1024\r\n' : `1\t${target}\n`, stderr: '' }));
              return;
            }
            targetTimeout = options?.timeout ?? null;
            callback(null, { stdout: command === 'powershell' ? '2048\r\n' : `2\t${target}\n`, stderr: '' });
          });

          const blockers = Array.from({ length: 4 }, (_, i) => dirSize(`/example/${platform}-blocker-${i}`, { strict: true, timeoutMs: 60_000 }));
          await vi.waitFor(() => expect(blockerReleases).toHaveLength(4));

          const queued = dirSize(`/example/${platform}-queued`, { strict: true, timeoutMs: 30_000 });
          await vi.advanceTimersByTimeAsync(12_000);

          blockerReleases[0]();
          await expect(queued).resolves.toBe(2048);
          expect(targetTimeout).toBe(18_000);

          blockerReleases.slice(1).forEach((release) => release());
          await Promise.all(blockers);
        }
      } finally {
        vi.useRealTimers();
        execFileMock.mockReset();
      }
    });
  });

  describe('sha256File', () => {
    let dir;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'portos-sha256-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('hashes a small file in one shot and matches createHash digest', async () => {
      const p = join(dir, 'small.bin');
      writeFileSync(p, 'hello world');
      const expected = createHash('sha256').update('hello world').digest('hex');
      expect(await sha256File(p)).toBe(expected);
    });

    it('hashes a large file via streaming (>= 512KB)', async () => {
      const p = join(dir, 'big.bin');
      const buf = Buffer.alloc(600 * 1024, 0x42);
      writeFileSync(p, buf);
      const expected = createHash('sha256').update(buf).digest('hex');
      expect(await sha256File(p)).toBe(expected);
    });

    it('returns identical digests for identical content under different paths', async () => {
      const a = join(dir, 'a.bin'); const b = join(dir, 'b.bin');
      writeFileSync(a, 'same-content');
      writeFileSync(b, 'same-content');
      expect(await sha256File(a)).toBe(await sha256File(b));
    });

    it('returns different digests for different content', async () => {
      const a = join(dir, 'a.bin'); const b = join(dir, 'b.bin');
      writeFileSync(a, 'one');
      writeFileSync(b, 'two');
      expect(await sha256File(a)).not.toBe(await sha256File(b));
    });
  });

  describe('ensureDir', () => {
    let tmpRoot;

    beforeEach(() => {
      tmpRoot = mkdtempSync(join(tmpdir(), 'fileutils-ensuredir-'));
    });

    afterEach(() => {
      fsPromises.mkdir.mockClear();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('creates a missing nested directory', async () => {
      const target = join(tmpRoot, 'a', 'b', 'c');
      await ensureDir(target);
      expect(existsSync(target)).toBe(true);
    });

    it('is idempotent — succeeds when the directory already exists', async () => {
      const target = join(tmpRoot, 'exists');
      await ensureDir(target);
      await expect(ensureDir(target)).resolves.toBeUndefined();
    });

    it('swallows a spurious Windows mkdir error when the dir already exists (regression)', async () => {
      const target = join(tmpRoot, 'preexisting');
      mkdirSync(target);
      // Simulate the Windows UNKNOWN/EPERM that fs.mkdir can throw even on an
      // existing directory (antivirus locks, OneDrive sync, mapped drives).
      const spurious = Object.assign(new Error('UNKNOWN: unknown error, mkdir'), { code: 'UNKNOWN' });
      fsPromises.mkdir.mockRejectedValueOnce(spurious);
      await expect(ensureDir(target)).resolves.toBeUndefined();
    });

    it('still rejects when mkdir fails and the path is not a directory afterward', async () => {
      const target = join(tmpRoot, 'never-created');
      const realFailure = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      fsPromises.mkdir.mockRejectedValueOnce(realFailure);
      await expect(ensureDir(target)).rejects.toThrow(/EACCES/);
    });
  });

  describe('atomicWrite', () => {
    let tmpRoot;

    beforeEach(() => {
      tmpRoot = mkdtempSync(join(tmpdir(), 'fileutils-atomicwrite-'));
    });

    afterEach(() => {
      restoreFsMocks();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('serializes a plain object with 2-space indentation', async () => {
      const target = join(tmpRoot, 'obj.json');
      await atomicWrite(target, { b: 2, a: 1 });
      expect(await readFile(target, 'utf8')).toBe('{\n  "b": 2,\n  "a": 1\n}');
    });

    it('writes a string payload verbatim (preserving a trailing newline)', async () => {
      const target = join(tmpRoot, 'raw.json');
      await atomicWrite(target, '{"x":1}\n');
      expect(await readFile(target, 'utf8')).toBe('{"x":1}\n');
    });

    it('creates a missing file and preserves binary bytes', async () => {
      const target = join(tmpRoot, 'new.bin');
      const bytes = Buffer.from([0, 128, 255]);

      await atomicWrite(target, bytes);

      expect(await readFile(target)).toEqual(bytes);
      expect(readdirSync(tmpRoot)).toEqual(['new.bin']);
    });

    // Crash durability (#12025): the bytes reach the disk before the rename
    // publishes them, and the directory entry reaches the disk after. The
    // ordering is observed through the fs seam because a real power loss
    // cannot be staged in a unit test.
    it('fsyncs the temp file before the rename and the parent directory after it', async () => {
      const target = join(tmpRoot, 'durable.json');
      const calls = [];
      fsPromises.writeFile.mockImplementationOnce(async (path, data, options) => {
        calls.push(['writeFile', options?.flush]);
        return realFsPromises.writeFile(path, data, options);
      });
      fsPromises.rename.mockImplementationOnce(async (...args) => {
        calls.push(['rename']);
        return realFsPromises.rename(...args);
      });
      fsPromises.open.mockImplementationOnce(async (path, flags) => {
        const handle = await realFsPromises.open(path, flags);
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { calls.push(['dirSync', path]); return sync(); };
        return handle;
      });

      await atomicWrite(target, { durable: true });

      // Windows cannot open a directory for fsync, so syncDirectory skips it there.
      const expectedCalls = [['writeFile', true], ['rename'], ...(process.platform === 'win32' ? [] : [['dirSync', tmpRoot]])];
      expect(calls).toEqual(expectedCalls);
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ durable: true });
    });

    it.skipIf(process.platform === 'win32')('keeps a published write when the directory cannot be fsynced, warning once per directory', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const target = join(tmpRoot, 'netfs.json');
        const failure = Object.assign(new Error('synthetic directory fsync failure'), { code: 'EINVAL' });
        fsPromises.open.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);

        await atomicWrite(target, { v: 1 });
        await atomicWrite(target, { v: 2 });

        expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ v: 2 });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('EINVAL');
      } finally {
        warn.mockRestore();
      }
    });

    it('removes a partially written temp file after ENOSPC and allows a later retry', async () => {
      const target = join(tmpRoot, 'state.json');
      writeFileSync(target, 'original');
      const failure = Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
      fsPromises.writeFile.mockImplementationOnce(async (path, _data, options) => {
        await realFsPromises.writeFile(path, 'partial', options);
        throw failure;
      });

      await expect(atomicWrite(target, 'replacement')).rejects.toBe(failure);
      expect(readFileSync(target, 'utf8')).toBe('original');
      expect(readdirSync(tmpRoot)).toEqual(['state.json']);

      await atomicWrite(target, 'replacement');
      expect(readFileSync(target, 'utf8')).toBe('replacement');
      expect(readdirSync(tmpRoot)).toEqual(['state.json']);
    });

    it('preserves the destination when its permissions cannot be read', async () => {
      const target = join(tmpRoot, 'private.json');
      writeFileSync(target, 'original', { mode: 0o600 });
      const originalMode = (await realFsPromises.stat(target)).mode;
      const failure = Object.assign(new Error('synthetic stat failure'), { code: 'EIO' });
      fsPromises.stat.mockRejectedValueOnce(failure);

      await expect(atomicWrite(target, 'replacement')).rejects.toBe(failure);
      expect(readFileSync(target, 'utf8')).toBe('original');
      expect((await realFsPromises.stat(target)).mode).toBe(originalMode);
      expect(readdirSync(tmpRoot)).toEqual(['private.json']);
    });

    it.skipIf(process.platform === 'win32')('uses the requested mode when creating a temporary replacement', async () => {
      const target = join(tmpRoot, 'private.json');
      writeFileSync(target, 'original');
      await realFsPromises.chmod(target, 0o644);
      fsPromises.writeFile.mockImplementationOnce(async (path, data, options) => {
        expect(options.mode).toBe(0o600);
        await realFsPromises.writeFile(path, data, options);
        expect((await realFsPromises.stat(path)).mode & 0o077).toBe(0);
      });
      await atomicWrite(target, 'replacement', { mode: 0o600 });
      expect((await realFsPromises.stat(target)).mode & 0o777).toBe(0o600);
    });

    it('preserves the destination and removes the temp file when restoring its mode fails', async () => {
      const target = join(tmpRoot, 'private.json');
      writeFileSync(target, 'original', { mode: 0o600 });
      const failure = Object.assign(new Error('synthetic chmod failure'), { code: 'EACCES' });
      fsPromises.chmod.mockRejectedValueOnce(failure);

      await expect(atomicWrite(target, 'replacement')).rejects.toBe(failure);
      expect(readFileSync(target, 'utf8')).toBe('original');
      expect(readdirSync(tmpRoot)).toEqual(['private.json']);
    });

    it.skipIf(process.platform === 'win32')(
      'preserves the destination file\'s restrictive mode on rewrite (regression: #1837)',
      async () => {
        const target = join(tmpRoot, 'secret.json');
        // Seed a hand-restricted secret file (e.g. an OAuth tokens.json the user
        // chmod 600'd). The temp-write + rename must NOT widen it to the umask
        // default — a plain writeFile(existing) kept the inode's mode, and
        // atomicWrite mirrors that.
        writeFileSync(target, '{"token":"old"}', { mode: 0o600 });
        const { chmodSync } = await import('node:fs');
        chmodSync(target, 0o600); // ensure 600 regardless of umask at creation
        await atomicWrite(target, { token: 'new' });
        const { statSync } = await import('node:fs');
        expect(statSync(target).mode & 0o777).toBe(0o600);
        expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ token: 'new' });
      }
    );

    it.skipIf(process.platform === 'win32')(
      'creates the temp file with the destination\'s mode so a secret is never briefly world-readable',
      async () => {
        const target = join(tmpRoot, 'secret.json');
        writeFileSync(target, '{"token":"old"}', { mode: 0o600 });
        await realFsPromises.chmod(target, 0o600); // independent of the creation umask
        let modeAtCreation = null;
        let tempPath = null;
        // The final chmod would mask a missing creation mode, so observe the
        // temp file straight after its first write, before chmod/rename run.
        fsPromises.writeFile.mockImplementationOnce(async (path, data, options) => {
          await realFsPromises.writeFile(path, data, options);
          tempPath = path;
          modeAtCreation = (await realFsPromises.stat(path)).mode & 0o777;
        });

        await atomicWrite(target, { token: 'new' });

        expect(tempPath).not.toBe(target);
        expect(modeAtCreation).toBe(0o600);
        expect((await realFsPromises.stat(target)).mode & 0o777).toBe(0o600);
      }
    );

    it('creates a new file at the default mode when the destination does not exist', async () => {
      const target = join(tmpRoot, 'fresh.json');
      await atomicWrite(target, { created: true });
      expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ created: true });
    });

    it.skipIf(process.platform === 'win32')(
      'replaces a symlink target with a regular file rather than following it (design decision: #1893)',
      async () => {
        // Decision pinned by this test: temp+rename REPLACES the link, standard
        // atomic-write semantics — it does NOT follow the symlink to update the
        // backing file. Following would reintroduce the non-atomic in-place
        // truncate atomicWrite exists to avoid. See the JSDoc + issue #1893.
        const { symlinkSync, lstatSync } = await import('node:fs');
        const backing = join(tmpRoot, 'backing.json');
        const link = join(tmpRoot, 'link.json');
        writeFileSync(backing, '{"orig":true}');
        symlinkSync(backing, link);

        await atomicWrite(link, { replaced: true });

        // The link path is now a regular file holding the new content...
        expect(lstatSync(link).isSymbolicLink()).toBe(false);
        expect(JSON.parse(await readFile(link, 'utf8'))).toEqual({ replaced: true });
        // ...and the original backing file is untouched (link was not followed).
        expect(JSON.parse(await readFile(backing, 'utf8'))).toEqual({ orig: true });
      }
    );
  });
});

describe('watchForFile', () => {
  // Node 24's Windows libuv watcher can abort the worker in src/win/fs-event.c
  // after a watched temp directory is removed, even after FSWatcher emits
  // `close`. Linux covers the native integration; agentTuiSpawning tests cover
  // the close-event and process-exit races with a platform-neutral watcher.
  it.skipIf(process.platform === 'win32')('detects a newly written file with the event watcher and fallback poll', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-file-test-'));
    const target = join(dir, 'done.sentinel');
    const detected = new Promise((resolve) => watchForFile(target, resolve, { settleMs: 0, pollMs: 10 }));
    await new Promise((resolve) => setImmediate(resolve));
    await writeFile(target, 'done');
    await expect(detected).resolves.toBeUndefined();
    // FSWatcher emits `close` before libuv's Windows endgame has fully released
    // the directory handle. Let that native cleanup finish before removing the
    // watched temp directory, or Node can abort in src/win/fs-event.c.
    await new Promise((resolve) => setImmediate(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
});

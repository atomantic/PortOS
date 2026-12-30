/**
 * Unit tests for deleteBackup filename validation (issue #1822).
 *
 * Backup archives are named like `agents-2026-06-30T12-34-56.tar.gz`, so the
 * raw filename legitimately contains dots. The validation must accept that
 * shape while rejecting traversal/wildcard names — the old dot-stripping
 * double-pass never validated the real dotted filename, leaving only the
 * startsWith(backupDir) guard against traversal.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { execFile as realExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const { execFile, rmGuarded, statOverride } = vi.hoisted(() => ({
  execFile: vi.fn(),
  rmGuarded: vi.fn().mockResolvedValue(undefined),
  statOverride: { current: null },
}));
const testDataRoot = createTempDataRoot('datamanager-detail-test-');

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    stat: (...args) => (statOverride.current ? statOverride.current(actual.stat, ...args) : actual.stat(...args)),
  };
});

vi.mock('../lib/childProcess.js', () => ({ execFile }));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy(actual, { dataRoot: testDataRoot, overrides: { rmGuarded } });
});

const { archiveCategory, deleteBackup, getBackups, getCategoryDetail, purgeCategory } = await import('./dataManager.js');
const realExecFileAsync = promisify(realExecFile);

describe('deleteBackup filename validation (#1822)', () => {
  beforeEach(() => {
    rmGuarded.mockClear();
  });

  it('accepts a real dotted backup archive name', async () => {
    const result = await deleteBackup('agents-2026-06-30T12-34-56.tar.gz');
    expect(result).toEqual({ deleted: 'agents-2026-06-30T12-34-56.tar.gz' });
    expect(rmGuarded).toHaveBeenCalledTimes(1);
  });

  it('rejects ".." traversal without touching the filesystem', async () => {
    await expect(deleteBackup('../secrets.json')).rejects.toThrow('Invalid filename');
    await expect(deleteBackup('a/../../etc/passwd')).rejects.toThrow('Invalid filename');
    expect(rmGuarded).not.toHaveBeenCalled();
  });

  it('rejects the bare "." and ".." entries (which resolve to the backup dir / its parent)', async () => {
    await expect(deleteBackup('.')).rejects.toThrow('Invalid filename');
    await expect(deleteBackup('..')).rejects.toThrow('Invalid filename');
    expect(rmGuarded).not.toHaveBeenCalled();
  });

  it('rejects path separators and other unsafe characters', async () => {
    await expect(deleteBackup('sub/dir.tar.gz')).rejects.toThrow('Invalid filename');
    await expect(deleteBackup('name with spaces.tar.gz')).rejects.toThrow('Invalid filename');
    await expect(deleteBackup('weird$name.tar.gz')).rejects.toThrow('Invalid filename');
    expect(rmGuarded).not.toHaveBeenCalled();
  });
});

afterAll(() => rm(testDataRoot, { recursive: true, force: true }));

it('bounds directory scans while building the detail listing', async () => {
  const categoryKey = 'sample';
  const names = Array.from({ length: 21 }, (_, index) => `entry-${index}`);
  await Promise.all(names.map(name => mkdir(join(testDataRoot, categoryKey, name), { recursive: true })));

  let running = 0;
  let peak = 0;
  execFile.mockImplementation((_command, args, _options, callback) => {
    running++;
    peak = Math.max(peak, running);
    setImmediate(() => {
      running--;
      callback(null, { stdout: `1\t${args[1]}\n`, stderr: '' });
    });
  });

  const detail = await getCategoryDetail(categoryKey);

  expect(detail.items.map(({ name }) => name).sort()).toEqual(names.sort());
  expect(execFile).toHaveBeenCalledTimes(names.length);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
});

describe('archiveCategory settings OAuth exclusions (#22044)', () => {
  beforeEach(() => {
    execFile.mockReset();
    rmGuarded.mockClear();
  });

  it('excludes Runway Creative and Suno MCP OAuth files and temp siblings from settings archives', async () => {
    const settingsDir = join(testDataRoot, 'settings');
    await mkdir(settingsDir, { recursive: true });
    await Promise.all([
      writeFile(join(settingsDir, 'preferences.json'), '{"theme":"dark"}\n'),
      writeFile(join(settingsDir, 'runway-creative.oauth.enc'), 'secret-runway'),
      writeFile(join(settingsDir, 'runway-creative.oauth.enc.1234.tmp'), 'secret-runway-tmp'),
      writeFile(join(settingsDir, 'suno-mcp.oauth.enc'), 'secret-suno'),
      writeFile(join(settingsDir, 'suno-mcp.oauth.enc.5678.tmp'), 'secret-suno-tmp'),
    ]);

    execFile.mockImplementation((command, args, options, callback) => {
      realExecFile(command, args, options, callback);
    });

    const result = await archiveCategory('settings');

    expect(execFile).toHaveBeenCalledWith(
      'tar',
      expect.arrayContaining([
        '--exclude=settings/runway-creative.oauth.enc*',
        '--exclude=settings/suno-mcp.oauth.enc*',
      ]),
      expect.any(Object),
      expect.any(Function),
    );

    const archiveName = result.archivePath.split('/').pop();
    const { stdout } = await realExecFileAsync('tar', ['-tzf', join(testDataRoot, 'backup', archiveName)]);
    const entries = stdout.trim().split('\n');
    expect(entries).toContain('settings/preferences.json');
    expect(entries.some(e => e.includes('runway-creative.oauth.enc'))).toBe(false);
    expect(entries.some(e => e.includes('suno-mcp.oauth.enc'))).toBe(false);
  });
});

describe('archiveCategory archive permissions (#23355)', () => {
  beforeEach(() => {
    execFile.mockReset();
    rmGuarded.mockClear();
  });

  it('writes category archives with 0o600 permissions and tightens backup dir to 0o700 on POSIX', async () => {
    if (process.platform === 'win32') return;

    const categoryDir = join(testDataRoot, 'privacy');
    const backupDir = join(testDataRoot, 'backup');
    await mkdir(categoryDir, { recursive: true });
    await mkdir(backupDir, { recursive: true });
    await chmod(backupDir, 0o755);
    await writeFile(join(categoryDir, 'vault.json'), '{"secret":true}\n', { mode: 0o600 });

    execFile.mockImplementation((command, args, options, callback) => {
      realExecFile(command, args, options, callback);
    });

    const result = await archiveCategory('privacy');
    const archiveName = result.archivePath.split('/').pop();
    const archiveStat = await stat(join(backupDir, archiveName));
    const backupDirStat = await stat(backupDir);

    expect(archiveStat.mode & 0o777).toBe(0o600);
    expect(backupDirStat.mode & 0o777).toBe(0o700);
  });
});

describe('purgeCategory bounded concurrency and async directory check', () => {
  beforeEach(() => {
    rmGuarded.mockReset();
    rmGuarded.mockResolvedValue(undefined);
    statOverride.current = null;
  });

  it('deletes all matching entries while capping peak concurrent rmGuarded calls at 8', async () => {
    const categoryKey = 'image-thumbnails';
    const categoryDir = join(testDataRoot, categoryKey);
    const names = Array.from({ length: 21 }, (_, index) => `thumb-${index}.webp`);
    await mkdir(categoryDir, { recursive: true });
    await Promise.all(names.map(name => writeFile(join(categoryDir, name), 'img')));

    let running = 0;
    let peak = 0;
    const removedPaths = [];
    rmGuarded.mockImplementation(async (targetPath) => {
      running++;
      peak = Math.max(peak, running);
      removedPaths.push(targetPath);
      await new Promise(resolve => setImmediate(resolve));
      running--;
    });

    const result = await purgeCategory(categoryKey);

    expect(result).toEqual({ category: categoryKey, subPath: null });
    expect(rmGuarded).toHaveBeenCalledTimes(names.length);
    expect(removedPaths.map(p => p.split('/').pop()).sort()).toEqual(names.sort());
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('returns 404 NOT_FOUND when the category directory does not exist', async () => {
    const categoryKey = 'composition-proofs';
    await rm(join(testDataRoot, categoryKey), { recursive: true, force: true });

    await expect(purgeCategory(categoryKey)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(rmGuarded).not.toHaveBeenCalled();
  });

  it('re-throws non-ENOENT errors from stat when checking category directory', async () => {
    const categoryKey = 'composition-proofs';
    const permissionErr = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    statOverride.current = () => Promise.reject(permissionErr);

    try {
      await expect(purgeCategory(categoryKey)).rejects.toBe(permissionErr);
    } finally {
      statOverride.current = null;
    }
    expect(rmGuarded).not.toHaveBeenCalled();
  });
});

describe('getBackups bounded stat concurrency and missing directory handling', () => {
  beforeEach(() => {
    statOverride.current = null;
  });

  it('returns [] when the backup directory does not exist', async () => {
    await rm(join(testDataRoot, 'backup'), { recursive: true, force: true });

    const backups = await getBackups();
    expect(backups).toEqual([]);
  });

  it('bounds concurrent stat calls at 8 while preserving shape and descending created sort', async () => {
    const backupDir = join(testDataRoot, 'backup');
    await rm(backupDir, { recursive: true, force: true });
    await mkdir(backupDir, { recursive: true });

    const names = Array.from({ length: 21 }, (_, index) => {
      const sec = String(index).padStart(2, '0');
      return `agents-2026-06-30T12-00-${sec}.tar.gz`;
    });
    await Promise.all([
      ...names.map((name, index) => writeFile(join(backupDir, name), 'x'.repeat(index + 1))),
      writeFile(join(backupDir, 'state.json'), '{}'),
    ]);

    let running = 0;
    let peak = 0;
    let statCalls = 0;
    statOverride.current = async (realStat, targetPath, ...rest) => {
      running++;
      peak = Math.max(peak, running);
      statCalls++;
      await new Promise(resolve => setImmediate(resolve));
      try {
        const info = await realStat(targetPath, ...rest);
        const match = targetPath.match(/12-00-(\d{2})\.tar\.gz$/);
        const sec = match ? Number(match[1]) : 0;
        const ts = new Date(Date.UTC(2026, 5, 30, 12, 0, sec));
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
          birthtime: ts,
          mtime: ts,
        });
      } finally {
        running--;
      }
    };

    try {
      const backups = await getBackups();

      expect(backups).toHaveLength(names.length);
      expect(statCalls).toBe(names.length);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(8);
      expect(backups[0]).toEqual({
        name: 'agents-2026-06-30T12-00-20.tar.gz',
        size: 21,
        created: '2026-06-30T12:00:20.000Z',
      });
      expect(backups.at(-1)).toEqual({
        name: 'agents-2026-06-30T12-00-00.tar.gz',
        size: 1,
        created: '2026-06-30T12:00:00.000Z',
      });
    } finally {
      statOverride.current = null;
    }
  });
});

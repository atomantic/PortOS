import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dirSize } from '../../lib/fileCore.js';
import { resolveHostCaches } from '../../lib/hostCaches.js';
import { clearHostCache, listHostCaches } from './hostCacheCleanup.js';

vi.mock('../../lib/fileCore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, dirSize: vi.fn(actual.dirSize) };
});

const idle = async () => ['/sbin/launchd'];
let root;
let home;
let uvCache;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  root = mkdtempSync(join(tmpdir(), 'space-recovery-'));
  home = join(root, 'home');
  uvCache = resolveHostCaches({ home }).find((cache) => cache.id === 'cache:uv').path;
  mkdirSync(join(uvCache, 'archive'), { recursive: true });
  writeFileSync(join(uvCache, 'archive', 'wheel'), 'x'.repeat(4096));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('clearing an allowlisted cache', () => {
  it('empties the cache, keeps its folder and leaves its neighbours', async () => {
    const neighbour = join(dirname(uvCache), 'huggingface');
    mkdirSync(neighbour);
    writeFileSync(join(neighbour, 'weights'), 'keep');
    expect(await clearHostCache('cache:uv', { home, listCommands: idle })).toMatchObject({ status: 'cleared' });
    expect(readdirSync(uvCache)).toEqual([]);
    expect(readFileSync(join(neighbour, 'weights'), 'utf8')).toBe('keep');
  });

  it('never follows a link out of the cache', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'record'), 'keep');
    symlinkSync(outside, join(uvCache, 'linked'), 'junction');
    await clearHostCache('cache:uv', { home, listCommands: idle });
    expect(existsSync(join(uvCache, 'linked'))).toBe(false);
    expect(readFileSync(join(outside, 'record'), 'utf8')).toBe('keep');
  });

  it.each([
    ['the cache folder', 'outside home'], ['a parent folder', 'outside home'],
    ['the cache folder', 'inside home'], ['a parent folder', 'inside home'],
  ])('leaves a cache alone when %s links to a folder %s', async (which, where) => {
    const outside = where === 'inside home' ? join(home, 'Projects', 'backup') : join(root, 'outside');
    const linked = which === 'the cache folder' ? uvCache : dirname(uvCache);
    const target = which === 'the cache folder' ? outside : join(outside, 'uv');
    rmSync(linked, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'record'), 'keep');
    symlinkSync(outside, linked, 'junction');
    expect(await clearHostCache('cache:uv', { home, listCommands: idle })).toMatchObject({ status: 'skipped' });
    expect(readFileSync(join(target, 'record'), 'utf8')).toBe('keep');
    expect(await listHostCaches({ home, listCommands: idle, minBytes: 1 })).toEqual([]);
  });

  it.each([['its tool is running', async () => ['uv sync']], ['the process list is unreadable', async () => null]])('skips a cache when %s', async (_when, listCommands) => {
    expect(await clearHostCache('cache:uv', { home, listCommands })).toMatchObject({ status: 'skipped' });
    expect(existsSync(join(uvCache, 'archive', 'wheel'))).toBe(true);
  });

  it('refuses an id that is not on the allowlist', async () => {
    expect(await clearHostCache('cache:../../Documents', { home, listCommands: idle })).toMatchObject({ status: 'skipped' });
  });
});

describe('listing caches', () => {
  it('lists existing caches with their size and use, without small or missing ones', async () => {
    expect(await listHostCaches({ home, listCommands: idle })).toEqual([]);
    const [row, ...rest] = await listHostCaches({ home, listCommands: async () => ['uvx tool'], minBytes: 1 });
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ id: 'cache:uv', busy: true, action: { type: 'space-recovery', id: 'cache:uv' } });
    expect(row.estimatedBytes).toBeGreaterThan(0);
  });

  it('measures only the cache asked for', async () => {
    for (const cache of resolveHostCaches({ home })) mkdirSync(cache.path, { recursive: true });
    dirSize.mockClear();
    const rows = await listHostCaches({ home, listCommands: idle, minBytes: 1, id: 'cache:uv' });
    expect(rows.map((row) => row.id)).toEqual(['cache:uv']);
    expect(dirSize).toHaveBeenCalledExactlyOnceWith(uvCache, { strict: true });
  });

  it('measures at most three folders at once', async () => {
    const caches = resolveHostCaches({ home });
    for (const cache of caches) mkdirSync(cache.path, { recursive: true });
    let running = 0;
    let peak = 0;
    const measure = dirSize.getMockImplementation();
    dirSize.mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return 4096;
    });
    const rows = await listHostCaches({ home, listCommands: idle, minBytes: 1 });
    dirSize.mockImplementation(measure);
    expect(rows).toHaveLength(caches.length);
    expect(peak).toBe(3);
  });
});

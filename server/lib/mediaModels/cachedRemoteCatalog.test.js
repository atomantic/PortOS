import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCachedRemoteCatalog } from './cachedRemoteCatalog.js';

const TTL = 1000;
const RETRY = 500;
const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function setup(fetchLive = vi.fn(async () => ({ items: ['a'] }))) {
  const root = await mkdtemp(join(tmpdir(), 'cached-remote-catalog-'));
  directories.push(root);
  const cachePath = join(root, 'nested', 'catalog.json');
  let time = 10_000;
  const make = () => createCachedRemoteCatalog({
    label: 'test catalog',
    source: 'https://example.test/catalog',
    cachePath,
    version: 'v1',
    ttl: TTL,
    retry: RETRY,
    now: () => time,
    readDisk: (disk) => (Array.isArray(disk.items) ? { fetchedAt: disk.fetchedAt, items: disk.items } : null),
    fetchLive,
    project: (cached) => ({ items: cached?.items || [] }),
  });
  const catalog = make();
  return { catalog, make, cachePath, fetchLive, advance: (ms) => { time += ms; } };
}

describe('createCachedRemoteCatalog', () => {
  it('serves a fresh cache without refetching, including after a restart', async () => {
    const { catalog, make, fetchLive, advance } = await setup();
    expect(await catalog.get()).toMatchObject({ items: ['a'], bundled: false, stale: false, error: null });
    advance(TTL - 1);
    await catalog.get();
    await make().get();
    expect(fetchLive).toHaveBeenCalledTimes(1);
  });

  it('refetches once the TTL expires', async () => {
    const { catalog, fetchLive, advance } = await setup();
    await catalog.get();
    advance(TTL);
    expect(catalog.current().stale).toBe(true);
    await catalog.get();
    expect(fetchLive).toHaveBeenCalledTimes(2);
    expect(catalog.current().stale).toBe(false);
  });

  it('coalesces concurrent loads into one fetch', async () => {
    const { catalog, fetchLive } = await setup();
    const [a, b, c] = await Promise.all([catalog.get(), catalog.get(), catalog.get()]);
    expect(fetchLive).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('coalesces overlapping forced refreshes and runs a forced call after a pending unforced one', async () => {
    const { catalog, fetchLive } = await setup();
    await catalog.get();
    const plain = catalog.get();
    const forced = catalog.get({ refresh: true });
    const forcedAgain = catalog.get({ refresh: true });
    await plain;
    await forced;
    await forcedAgain;
    expect(fetchLive).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good data on a failed refresh and backs off before retrying', async () => {
    const { catalog, fetchLive, advance } = await setup();
    await catalog.get();
    fetchLive.mockRejectedValue(new Error('offline'));
    advance(TTL);
    const failed = await catalog.get();
    expect(failed).toMatchObject({ items: ['a'], stale: true, bundled: false, error: 'test catalog refresh unavailable: offline' });
    await catalog.get();
    expect(fetchLive).toHaveBeenCalledTimes(2);
    advance(RETRY);
    fetchLive.mockResolvedValue({ items: ['b'] });
    expect(await catalog.get()).toMatchObject({ items: ['b'], error: null, stale: false });
  });

  it('falls back to the bundled projection when there is no usable disk cache and the fetch fails', async () => {
    const { catalog, fetchLive } = await setup(vi.fn(async () => { throw new Error('down'); }));
    expect(await catalog.get()).toMatchObject({ items: [], bundled: true, stale: true, fetchedAt: null });
    expect(fetchLive).toHaveBeenCalledTimes(1);
  });

  it('writes the cache atomically: a readable file with the version and no leftover temp files', async () => {
    const { catalog, cachePath } = await setup();
    await catalog.get();
    const disk = JSON.parse(await readFile(cachePath, 'utf8'));
    expect(disk).toMatchObject({ version: 'v1', items: ['a'] });
    expect(await readdir(join(cachePath, '..'))).toEqual(['catalog.json']);
  });

  it('ignores a disk file with a different version', async () => {
    const { catalog, cachePath, fetchLive } = await setup();
    await catalog.get();
    await writeFile(cachePath, JSON.stringify({ version: 'old', fetchedAt: 10_000, items: ['stale'] }));
    const fresh = createCachedRemoteCatalog({
      label: 'test catalog', source: 'x', cachePath, version: 'v2', ttl: TTL, retry: RETRY,
      now: () => 10_000, readDisk: (d) => d, fetchLive, project: (c) => ({ items: c?.items || [] }),
    });
    expect(await fresh.get()).toMatchObject({ bundled: false, items: ['a'] });
  });
});

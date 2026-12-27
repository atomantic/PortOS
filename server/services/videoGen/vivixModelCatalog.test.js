import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { _createVivixModelCatalog, assertVivixCatalogModel, getVivixModelCatalog, parseVivixBalances, parseVivixModels } from './vivixModelCatalog.js';

// The catalog reads its cache path from here; a mock of `fileUtils.js` would leave it on the real install.
vi.mock('../../lib/paths.js', async (load) => {
  const root = lazyTempDataRoot('portos-vivix-catalog-');
  return makePathsProxy(await load(), { dataRoot: root, extraOverrides: { installRoot: root } });
});
vi.mock('../../lib/fetchWithTimeout.js', () => ({ fetchWithTimeout: vi.fn() }));
vi.mock('../settings.js', () => ({ getSettings: async () => ({ videoGen: { vivix: { apiKey: 'example-key' } } }) }));

describe('parseVivixModels', () => {
  it('enables every W1.2 speed from the bare family, A1 and live sessions only by name, and lists the rest as unsupported', () => {
    const out = parseVivixModels({ models: [{ name: 'vivix-w1.2' }, { name: 'vivix-a1-stream' }, { name: 'vivix-w1-stream' }, { name: 'vivix-w1.2', tag: 'preview' }] });
    expect(out.available).toEqual(['vivix-w1.2', 'vivix-w1.2-auto', 'vivix-w1.2-fast', 'vivix-w1.2-ultrafast', 'vivix-a1-stream']);
    expect(out.unsupported).toEqual([{ id: 'vivix-w1-stream', reason: expect.stringMatching(/Streaming World/) }]);
    expect(parseVivixModels({ models: [{ name: 'vivix-a1' }] }).available).toEqual(['vivix-a1']);
    expect(() => parseVivixModels({})).toThrow(/Malformed/);
  });
});

describe('parseVivixBalances', () => {
  it('reads both ledgers and marks a missing one unknown', () => {
    expect(parseVivixBalances({ balances: [{ scope: 'A', available: 1200 }] })).toEqual([{ scope: 'A', available: 1200 }, { scope: 'W', available: null }]);
  });
});

describe('_createVivixModelCatalog', () => {
  let dir;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'vivix-catalog-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const make = (key, fetchData) => _createVivixModelCatalog({ resolveKey: async () => key.current, fetchData, cachePath: join(dir, 'catalog.json') });
  const answers = (path) => (path === '/v1/models'
    ? { models: [{ name: 'vivix-a1' }] } : { balances: [{ scope: 'A', available: 1200 }, { scope: 'W', available: 0 }] });

  it('reads models and balances once, then refetches when the key changes', async () => {
    const key = { current: 'k1' };
    const fetchData = vi.fn(async (_key, path) => answers(path));
    const catalog = make(key, fetchData);
    const first = await catalog.get();
    expect(first.available).toEqual(['vivix-a1']);
    expect(first.balances).toEqual([{ scope: 'A', available: 1200 }, { scope: 'W', available: 0 }]);
    expect(first.keyConfigured).toBe(true);
    expect(typeof first.credentialId).toBe('string');
    expect(first.credentialId).toHaveLength(16);
    expect(first.credentialId).not.toContain('k1');
    expect(first.keyHash).toBeUndefined();
    const same = await catalog.get();
    expect(same.credentialId).toBe(first.credentialId);
    expect(fetchData).toHaveBeenCalledTimes(2);
    key.current = 'k2';
    const rotated = await catalog.get();
    expect(fetchData).toHaveBeenCalledTimes(4);
    expect(fetchData.mock.calls.at(-1)[0]).toBe('k2');
    expect(rotated.keyConfigured).toBe(true);
    expect(typeof rotated.credentialId).toBe('string');
    expect(rotated.credentialId).not.toBe(first.credentialId);
    expect(rotated.credentialId).not.toContain('k2');
  });

  it('bypasses retry backoff immediately when a key is configured after an unconfigured read, and clears credentialId when removed', async () => {
    const key = { current: '' };
    const fetchData = vi.fn(async (_key, path) => answers(path));
    const catalog = make(key, fetchData);

    const missing = await catalog.get();
    expect(missing.keyConfigured).toBe(false);
    expect(missing.credentialId).toBeNull();
    expect(missing.bundled).toBe(true);
    expect(fetchData).not.toHaveBeenCalled();

    key.current = 'k-saved';
    const configured = await catalog.get();
    expect(configured.keyConfigured).toBe(true);
    expect(typeof configured.credentialId).toBe('string');
    expect(configured.credentialId).not.toContain('k-saved');
    expect(configured.bundled).toBe(false);
    expect(configured.error).toBeNull();
    expect(fetchData).toHaveBeenCalledTimes(2);

    key.current = '';
    const cleared = await catalog.get();
    expect(cleared.keyConfigured).toBe(false);
    expect(cleared.credentialId).toBeNull();
    expect(cleared.bundled).toBe(true);
  });

  it('shows a list read under another key as bundled on the submit check', async () => {
    const key = { current: 'k1' };
    const catalog = make(key, async (_key, path) => answers(path));
    await catalog.get();
    key.current = 'k2';
    const view = await catalog.cached();
    expect(view.bundled).toBe(true);
    expect(view.available).toContain('vivix-w1.2');
  });
});

describe('assertVivixCatalogModel', () => {
  afterAll(cleanupTempDataRoots);

  it('refuses a model the live list no longer enables, and allows any offered model until a list is read', async () => {
    await expect(assertVivixCatalogModel('vivix-w1.2')).resolves.toBeUndefined();
    fetchWithTimeout.mockImplementation(async (url) => Response.json({
      code: 0, data: url.endsWith('/v1/models') ? { models: [{ name: 'vivix-a1' }] } : { balances: [] },
    }));
    await getVivixModelCatalog({ refresh: true });
    await expect(assertVivixCatalogModel('vivix-a1')).resolves.toBeUndefined();
    await expect(assertVivixCatalogModel('vivix-w1.2')).rejects.toMatchObject({ status: 400, code: 'VIVIX_MODEL_UNAVAILABLE' });
  });
});

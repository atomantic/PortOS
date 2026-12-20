import { afterEach, describe, expect, it, vi } from 'vitest';
import { listCatalogIngredientsMedia } from './apiCatalog.js';

const response = (rows) => ({ ok: true, status: 200, json: async () => rows });

afterEach(() => vi.unstubAllGlobals());

describe('catalog ingredient media reads', () => {
  it('chunks normalized IDs into requests of at most 50 and preserves missing records', async () => {
    const ids = Array.from({ length: 56 }, (_, i) => `cat-${String(i).padStart(2, '0')}`);
    const mockFetch = vi.fn(async url => {
      const batch = new URL(url, 'http://example.test').searchParams.get('ids').split(',');
      return response(Object.fromEntries(batch.map(id => [id, id === ids[0] ? [] : [{ mediaKey: id }]])));
    });
    vi.stubGlobal('fetch', mockFetch);
    const result = await listCatalogIngredientsMedia([...ids, ids[0], ''], { silent: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls.map(([url]) => new URL(url, 'http://example.test').searchParams.get('ids').split(','))).toEqual([ids.slice(0, 50), ids.slice(50)]);
    expect(Object.keys(result)).toEqual(ids);
    expect(result[ids[0]]).toEqual([]);
    expect(result[ids[55]]).toEqual([{ mediaKey: ids[55] }]);
  });

  it('keeps successful chunks and retries a failed chunk', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `cat-${String(i).padStart(2, '0')}`);
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(response(Object.fromEntries(ids.slice(0, 50).map(id => [id, []]))))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response({ [ids[50]]: [] }));
    vi.stubGlobal('fetch', mockFetch);
    const result = await listCatalogIngredientsMedia(ids, { silent: true });
    expect(result[ids[0]]).toEqual([]);
    expect(result[ids[50]]).toBeNull();
    await expect(listCatalogIngredientsMedia([ids[50]], { silent: true })).resolves.toEqual({ [ids[50]]: [] });
  });

  it('shares concurrent identical ID sets and refetches after settlement', async () => {
    let finish;
    const mockFetch = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', mockFetch);
    const first = listCatalogIngredientsMedia(['cat-b', 'cat-a'], { silent: true });
    const second = listCatalogIngredientsMedia(['cat-a', 'cat-b', 'cat-a'], { silent: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    finish(response({ 'cat-a': [], 'cat-b': [] }));
    await expect(first).resolves.toEqual({ 'cat-a': [], 'cat-b': [] });
    await expect(second).resolves.toEqual({ 'cat-a': [], 'cat-b': [] });
    mockFetch.mockResolvedValue(response({ 'cat-a': [{ mediaKey: 'new.png' }], 'cat-b': [] }));
    await expect(listCatalogIngredientsMedia(['cat-a', 'cat-b'], { silent: true })).resolves.toEqual({ 'cat-a': [{ mediaKey: 'new.png' }], 'cat-b': [] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

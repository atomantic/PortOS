// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./apiCore.js', () => ({
  request: vi.fn(),
}));

let request;
let updateGenomeMarkerNotes;
let addCustomDrink;
let updateCustomDrink;
let addCustomNicotineProduct;
let updateCustomNicotineProduct;

beforeEach(async () => {
  vi.resetModules();
  ({ request } = await import('./apiCore.js'));
  ({
    updateGenomeMarkerNotes,
    addCustomDrink,
    updateCustomDrink,
    addCustomNicotineProduct,
    updateCustomNicotineProduct,
  } = await import('./apiMeatspace.js'));
  request.mockReset();
  request.mockResolvedValue({});
});

// GenomeTab/NicotineTab/AlcoholTab all own their own failure toast (an inline
// `.catch` toast, or an `if (!result) toast.error(...)` after a swallowing
// catch). Without a way to suppress request()'s default toast, each failure
// reports twice — these wrappers must forward a trailing `options` (issue #2669).
describe('apiMeatspace double-toast wrappers forward options', () => {
  it('updateGenomeMarkerNotes forwards silent and keeps the PUT body', async () => {
    await updateGenomeMarkerNotes('m1', 'note text', { silent: true });
    const [path, options] = request.mock.calls[0];
    expect(path).toBe('/meatspace/genome/markers/m1/notes');
    expect(options.silent).toBe(true);
    expect(options.method).toBe('PUT');
    expect(JSON.parse(options.body)).toEqual({ notes: 'note text' });
  });

  it('addCustomDrink forwards silent and keeps the POST body', async () => {
    await addCustomDrink({ name: 'Lager', oz: 12, abv: 5 }, { silent: true });
    const [path, options] = request.mock.calls[0];
    expect(path).toBe('/meatspace/alcohol/custom-drinks');
    expect(options.silent).toBe(true);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ name: 'Lager', oz: 12, abv: 5 });
  });

  it('updateCustomDrink forwards silent and keeps the PUT body + indexed path', async () => {
    await updateCustomDrink(2, { name: 'IPA', oz: 16, abv: 7 }, { silent: true });
    const [path, options] = request.mock.calls[0];
    expect(path).toBe('/meatspace/alcohol/custom-drinks/2');
    expect(options.silent).toBe(true);
    expect(options.method).toBe('PUT');
    expect(JSON.parse(options.body)).toEqual({ name: 'IPA', oz: 16, abv: 7 });
  });

  it('addCustomNicotineProduct forwards silent and keeps the POST body', async () => {
    await addCustomNicotineProduct({ name: 'Pouch', mgPerUnit: 6 }, { silent: true });
    const [path, options] = request.mock.calls[0];
    expect(path).toBe('/meatspace/nicotine/custom-products');
    expect(options.silent).toBe(true);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ name: 'Pouch', mgPerUnit: 6 });
  });

  it('updateCustomNicotineProduct forwards silent and keeps the PUT body + indexed path', async () => {
    await updateCustomNicotineProduct(3, { name: 'Gum', mgPerUnit: 4 }, { silent: true });
    const [path, options] = request.mock.calls[0];
    expect(path).toBe('/meatspace/nicotine/custom-products/3');
    expect(options.silent).toBe(true);
    expect(options.method).toBe('PUT');
    expect(JSON.parse(options.body)).toEqual({ name: 'Gum', mgPerUnit: 4 });
  });

  it('stays callable without options (back-compat) and then toasts by default', async () => {
    await addCustomDrink({ name: 'Stout', oz: 12, abv: 6 });
    const [, options] = request.mock.calls[0];
    expect(options.silent).toBeUndefined();
    expect(options.method).toBe('POST');
  });
});
// @vitest-environment node


it('returns the unified server recommendations without overwriting with dailyRecommendations', async () => {
  const { getPostRecommendations } = await import('./apiMeatspace.js');
  const unified = [
    { id: 'stalled:doubling-chain', kind: 'stalled-progression' },
    { id: 'benchmark:foundation', kind: 'benchmark-due' },
  ];
  const daily = [{ id: 'daily:n-back', kind: 'daily-mix' }];
  request.mockResolvedValue({ recommendations: unified, dailyRecommendations: daily, benchmark: { due: true } });
  const result = await getPostRecommendations(5);
  expect(result.recommendations).toEqual(unified);
  expect(result.benchmark).toEqual({ due: true });
});


describe('POST completion cache invalidation', () => {
  it.each([
    ['submitPostSession', (api) => api.submitPostSession({ id: 's1' })],
    ['submitTrainingEntry', (api) => api.submitTrainingEntry({ module: 'morse' })],
    ['submitTrainingRun', (api) => api.submitTrainingRun({ id: 'r1', attempts: [] })],
    ['submitMemoryPractice', (api) => api.submitMemoryPractice('item-1', { score: 100 })],
  ])('%s marks POST completed today on success and not on failure', async (_name, invoke) => {
    const api = await import('./apiMeatspace.js');
    const { __resetRenderPracticeOfferCache, readCachedPostStatus } = await import('../lib/postCompletionCache.js');
    __resetRenderPracticeOfferCache();

    request.mockRejectedValueOnce(new Error('offline'));
    await expect(invoke(api)).rejects.toThrow('offline');
    expect(readCachedPostStatus()).toBeNull();

    request.mockResolvedValueOnce({ ok: true });
    await invoke(api);
    expect(readCachedPostStatus()).toBe(true);
  });

  it.each([
    ['submitPostSession (requested lapsed)', (api) => api.submitPostSession({ id: 's1', status: 'lapsed' }), { id: 's1', status: 'lapsed' }],
    ['submitPostSession (requested lapsed, minimal response)', (api) => api.submitPostSession({ id: 's1', status: 'lapsed' }), { id: 's1' }],
    ['submitPostSession (server authoritative lapsed)', (api) => api.submitPostSession({ id: 's1' }), { id: 's1', status: 'lapsed' }],
    ['submitTrainingRun (requested lapsed)', (api) => api.submitTrainingRun({ id: 'r1', status: 'lapsed', attempts: [] }), { id: 'r1', status: 'lapsed', attempts: [] }],
    ['submitTrainingRun (requested lapsed, minimal response)', (api) => api.submitTrainingRun({ id: 'r1', status: 'lapsed', attempts: [] }), { id: 'r1', attempts: [] }],
    ['submitTrainingRun (server authoritative lapsed)', (api) => api.submitTrainingRun({ id: 'r1', attempts: [] }), { id: 'r1', status: 'lapsed', attempts: [] }],
  ])('%s does not mark POST completed today', async (_label, invoke, response) => {
    const api = await import('./apiMeatspace.js');
    const { __resetRenderPracticeOfferCache, readCachedPostStatus } = await import('../lib/postCompletionCache.js');
    __resetRenderPracticeOfferCache();

    request.mockResolvedValueOnce(response);
    await invoke(api);
    expect(readCachedPostStatus()).toBeNull();
  });

  it.each([
    ['submitPostSession (completed)', (api) => api.submitPostSession({ id: 's2', status: 'completed' }), { id: 's2', status: 'completed', score: 85 }],
    ['submitTrainingRun (completed)', (api) => api.submitTrainingRun({ id: 'r2', status: 'completed', attempts: [] }), { id: 'r2', status: 'completed', attempts: [] }],
  ])('%s still marks POST completed today', async (_label, invoke, response) => {
    const api = await import('./apiMeatspace.js');
    const { __resetRenderPracticeOfferCache, readCachedPostStatus } = await import('../lib/postCompletionCache.js');
    __resetRenderPracticeOfferCache();

    request.mockResolvedValueOnce(response);
    await invoke(api);
    expect(readCachedPostStatus()).toBe(true);
  });
});

describe('substance event identity', () => {
  it.each([
    ['alcohol', 'updateAlcoholDrink', 'removeAlcoholDrink'],
    ['nicotine', 'updateNicotineEntry', 'removeNicotineEntry'],
  ])('preserves %s IDs in updates and encoded delete queries', async (kind, updateName, removeName) => {
    const api = await import('./apiMeatspace.js');
    await api[updateName]('2024-06-01', 1, { id: 'event-id' });
    expect(JSON.parse(request.mock.lastCall[1].body)).toEqual({ id: 'event-id' });
    await api[removeName]('2024-06-01', 1, 'event/id');
    expect(request.mock.lastCall[0]).toBe(`/meatspace/${kind}/log/2024-06-01/1?id=event%2Fid`);
    await api[removeName]('2024-06-01', 1);
    expect(request.mock.lastCall[0]).toBe(`/meatspace/${kind}/log/2024-06-01/1`);
  });
});

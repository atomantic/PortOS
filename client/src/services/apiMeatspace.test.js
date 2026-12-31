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


describe('getPostMathProgress', () => {
  it('calls /meatspace/post/math-progress and forwards options', async () => {
    const { getPostMathProgress } = await import('./apiMeatspace.js');
    const payload = { multiplication: { level: 1, sampleUnit: 'questions' } };
    request.mockResolvedValueOnce(payload);

    const result = await getPostMathProgress({ silent: true });
    expect(result).toEqual(payload);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/meatspace/post/math-progress', { silent: true });
  });

  it('falls back to legacy multiplication, powers, and adaptive-preview routes on 404 and normalizes rung IDs and sampleUnit', async () => {
    const { getPostMathProgress } = await import('./apiMeatspace.js');
    const notFound = Object.assign(new Error('HTTP 404'), { status: 404 });
    request
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce({ level: 1, label: '1×2-digit', levels: [{ level: 0, label: '1×1-digit' }, { level: 1, label: '1×2-digit' }] })
      .mockResolvedValueOnce({ level: 0, label: 'Powers of 2', levels: [{ level: 0, label: 'Powers of 2' }] })
      .mockResolvedValueOnce({
        enabled: false,
        drills: {
          'doubling-chain': {
            ladder: true,
            type: 'doubling-chain',
            level: 1,
            label: '6 steps',
            levels: [{ level: 0, label: '4 steps', mastered: true }, { level: 1, label: '6 steps', samples: 2, accuracy: 0.9, mastered: false }],
          },
          'serial-subtraction': {
            ladder: true,
            type: 'serial-subtraction',
            level: 0,
            label: '5 steps',
            levels: [{ level: 0, label: '5 steps', samples: 1, accuracy: 0.85, mastered: false }],
          },
          estimation: {
            applied: false,
            field: 'tolerancePct',
            from: 20,
            to: 20,
            reason: 'insufficient-samples',
          },
          'applied-numeracy': {
            ladder: true,
            type: 'applied-numeracy',
            level: 1,
            difficulty: 2,
            label: 'Level 2',
            levels: [
              { level: 1, samples: 3, accuracy: 0.9, completion: 1, mastered: true },
              { level: 2, samples: 2, accuracy: 0.85, completion: 1, mastered: false },
              { level: 3, samples: 0, accuracy: 0, completion: 0, mastered: false },
            ],
          },
        },
      });

    const result = await getPostMathProgress({ silent: true });
    expect(result).toEqual({
      multiplication: {
        level: 1,
        label: '1×2-digit',
        levels: [{ level: 0, label: '1×1-digit' }, { level: 1, label: '1×2-digit' }],
        sampleUnit: 'questions',
      },
      powers: {
        level: 0,
        label: 'Powers of 2',
        levels: [{ level: 0, label: 'Powers of 2' }],
        sampleUnit: 'questions',
      },
      'doubling-chain': {
        type: 'doubling-chain',
        level: 1,
        label: '6 steps',
        levels: [{ level: 0, label: '4 steps', mastered: true }, { level: 1, label: '6 steps', samples: 2, accuracy: 0.9, mastered: false }],
        sampleUnit: 'runs',
      },
      'serial-subtraction': {
        type: 'serial-subtraction',
        level: 0,
        label: '5 steps',
        levels: [{ level: 0, label: '5 steps', samples: 1, accuracy: 0.85, mastered: false }],
        sampleUnit: 'runs',
      },
      'applied-numeracy': {
        type: 'applied-numeracy',
        level: 1,
        difficulty: 2,
        label: 'Level 2',
        levels: [
          { level: 0, difficulty: 1, label: 'Level 1', samples: 3, accuracy: 0.9, completion: 1, mastered: true },
          { level: 1, difficulty: 2, label: 'Level 2', samples: 2, accuracy: 0.85, completion: 1, mastered: false },
          { level: 2, difficulty: 3, label: 'Level 3', samples: 0, accuracy: 0, completion: 0, mastered: false },
        ],
        sampleUnit: 'runs',
      },
    });
    expect(result.estimation).toBeUndefined();
    expect(request).toHaveBeenNthCalledWith(1, '/meatspace/post/math-progress', { silent: true });
    expect(request).toHaveBeenNthCalledWith(2, '/meatspace/post/multiplication-progress', { silent: true });
    expect(request).toHaveBeenNthCalledWith(3, '/meatspace/post/powers-progress', { silent: true });
    expect(request).toHaveBeenNthCalledWith(4, '/meatspace/post/adaptive-preview', { silent: true });
  });

  it('degrades to partial multiplication and powers progress when adaptive-preview fails during 404 fallback', async () => {
    const { getPostMathProgress } = await import('./apiMeatspace.js');
    const notFound = Object.assign(new Error('HTTP 404'), { status: 404 });
    request
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce({ level: 0, label: '1×1-digit', levels: [{ level: 0, label: '1×1-digit' }] })
      .mockResolvedValueOnce({ level: 0, label: 'Powers of 2', levels: [{ level: 0, label: 'Powers of 2' }] })
      .mockRejectedValueOnce(new Error('Adaptive preview unavailable'));

    const result = await getPostMathProgress({ silent: true });
    expect(result).toEqual({
      multiplication: { level: 0, label: '1×1-digit', levels: [{ level: 0, label: '1×1-digit' }], sampleUnit: 'questions' },
      powers: { level: 0, label: 'Powers of 2', levels: [{ level: 0, label: 'Powers of 2' }], sampleUnit: 'questions' },
    });
  });

  it('rethrows non-404 errors without calling legacy routes', async () => {
    const { getPostMathProgress } = await import('./apiMeatspace.js');
    const serverErr = Object.assign(new Error('HTTP 500'), { status: 500 });
    request.mockRejectedValueOnce(serverErr);

    await expect(getPostMathProgress({ silent: true })).rejects.toThrow('HTTP 500');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rethrows when both /math-progress (404) and legacy fallback fail', async () => {
    const { getPostMathProgress } = await import('./apiMeatspace.js');
    const notFound = Object.assign(new Error('HTTP 404'), { status: 404 });
    request
      .mockRejectedValueOnce(notFound)
      .mockRejectedValueOnce(new Error('Legacy multiplication failed'))
      .mockResolvedValueOnce({ level: 0, levels: [] })
      .mockResolvedValueOnce({ drills: {} });

    await expect(getPostMathProgress({ silent: true })).rejects.toThrow('Legacy multiplication failed');
    expect(request).toHaveBeenCalledTimes(4);
  });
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
    ['submitPostSession (server activityEvidence false)', (api) => api.submitPostSession({ id: 's3' }), { id: 's3', activityEvidence: false }],
    ['submitTrainingRun (server activityEvidence false)', (api) => api.submitTrainingRun({ id: 'r3', attempts: [] }), { id: 'r3', activityEvidence: false, attempts: [] }],
    ['submitTrainingEntry (server activityEvidence false)', (api) => api.submitTrainingEntry({ module: 'memory' }), { id: 'e3', activityEvidence: false }],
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

describe('getPostSessions summary option', () => {
  it('appends summary=true to query params without forwarding summary in request options', async () => {
    const { getPostSessions } = await import('./apiMeatspace.js');

    await getPostSessions('2026-07-01', '2026-07-31', { silent: true, summary: true });
    expect(request).toHaveBeenLastCalledWith(
      '/meatspace/post/sessions?from=2026-07-01&to=2026-07-31&summary=true',
      { silent: true },
    );

    await getPostSessions(undefined, undefined, { silent: true, summary: true });
    expect(request).toHaveBeenLastCalledWith(
      '/meatspace/post/sessions?summary=true',
      { silent: true },
    );

    await getPostSessions('2026-07-01', undefined, { silent: true });
    expect(request).toHaveBeenLastCalledWith(
      '/meatspace/post/sessions?from=2026-07-01',
      { silent: true },
    );
  });
});

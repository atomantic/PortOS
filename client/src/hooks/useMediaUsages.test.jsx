import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const reconcile = vi.hoisted(() => ({ fn: null }));
vi.mock('./useSocketEvent', () => ({
  subscribeSocketReconcile: (fn) => { reconcile.fn = fn; return () => { reconcile.fn = null; }; },
}));
const lookupMediaUsages = vi.hoisted(() => vi.fn());
vi.mock('../services/apiMedia.js', () => ({ lookupMediaUsages }));

import { useMediaUsages, retainMediaUsageKey, refreshMediaUsages } from './useMediaUsages.js';

const usage = (id) => [{ source: 'storyboard', label: 'Storyboard', id, title: id, role: '', href: `/${id}` }];
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

describe('useMediaUsages', () => {
  beforeEach(() => {
    lookupMediaUsages.mockReset();
    lookupMediaUsages.mockImplementation(async (keys) => ({
      items: Object.fromEntries(keys.filter((k) => k.startsWith('image:used')).map((k) => [k, usage(k)])),
    }));
  });
  afterEach(() => cleanup());

  it('looks up only the requested keys and merges later pages without dropping earlier ones', async () => {
    const { result, rerender } = renderHook(({ keys }) => useMediaUsages(keys), { initialProps: { keys: ['image:used1.png', 'image:free.png'] } });
    await settle();
    expect(lookupMediaUsages).toHaveBeenCalledTimes(1);
    expect(lookupMediaUsages.mock.calls[0][0]).toEqual(['image:used1.png', 'image:free.png']);
    expect(Object.keys(result.current)).toEqual(['image:used1.png']);

    rerender({ keys: ['image:used1.png', 'image:free.png', 'image:used2.png'] });
    await settle();
    // Only the new key is requested; the first page's entry survives.
    expect(lookupMediaUsages).toHaveBeenCalledTimes(2);
    expect(lookupMediaUsages.mock.calls[1][0]).toEqual(['image:used2.png']);
    expect(Object.keys(result.current).sort()).toEqual(['image:used1.png', 'image:used2.png']);
  });

  it('registers and releases card keys through one coalesced lookup', async () => {
    const { result } = renderHook(() => useMediaUsages());
    const release3 = retainMediaUsageKey('image:used3.png');
    const release4 = retainMediaUsageKey('image:used4.png');
    await settle();
    expect(lookupMediaUsages).toHaveBeenCalledTimes(1);
    expect(lookupMediaUsages.mock.calls[0][0]).toEqual(['image:used3.png', 'image:used4.png']);
    expect(result.current['image:used3.png']).toBeTruthy();
    expect(result.current['image:used4.png']).toBeTruthy();

    release3();
    act(() => reconcile.fn());
    await settle();
    expect(lookupMediaUsages.mock.calls[1][0]).toEqual(['image:used4.png']);
    expect(result.current['image:used3.png']).toBeUndefined();
    release4();
  });

  it('re-fetches the active keys on reconnect and refresh, dropping entries that stopped being used', async () => {
    const { result } = renderHook(() => useMediaUsages(['image:used5.png']));
    await settle();
    expect(result.current['image:used5.png']).toBeTruthy();

    lookupMediaUsages.mockResolvedValueOnce({ items: {} });
    act(() => reconcile.fn());
    await settle();
    expect(lookupMediaUsages).toHaveBeenCalledTimes(2);
    expect(lookupMediaUsages.mock.calls[1][0]).toEqual(['image:used5.png']);
    expect(result.current['image:used5.png']).toBeUndefined();

    act(() => { refreshMediaUsages(); });
    await settle();
    expect(lookupMediaUsages).toHaveBeenCalledTimes(3);
  });

  it('splits more than 500 keys into server-sized lookups', async () => {
    const keys = Array.from({ length: 1001 }, (_, i) => `image:bulk${i}.png`);
    renderHook(() => useMediaUsages(keys));
    await settle();
    expect(lookupMediaUsages.mock.calls.map(([batch]) => batch.length)).toEqual([500, 500, 1]);
  });

  it('keeps a failed key retryable', async () => {
    lookupMediaUsages.mockRejectedValueOnce(new Error('offline'));
    renderHook(() => useMediaUsages(['image:used6.png']));
    await settle();
    act(() => reconcile.fn());
    await settle();
    expect(lookupMediaUsages).toHaveBeenCalledTimes(2);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup, waitFor } from '@testing-library/react';
import { useEffect } from 'react';

// Mock the socket module so the test can drive the 'media:annotation:updated'
// handler that the hook subscribes to.
const handlers = new Map();
vi.mock('../services/socket', () => ({
  default: {
    emit: vi.fn(),
    on: (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
    },
    off: (event, fn) => {
      const listeners = handlers.get(event);
      listeners?.delete(fn);
      if (listeners?.size === 0) handlers.delete(event);
    },
  },
}));

// Mock the API so the initial fetch resolves to a known map.
const listMediaAnnotations = vi.fn();
const setMediaAnnotation = vi.fn();
const setMediaAnnotationsBulk = vi.fn();
vi.mock('../services/apiImageVideo.js', () => ({
  listMediaAnnotations: (...args) => listMediaAnnotations(...args),
  setMediaAnnotation: (...args) => setMediaAnnotation(...args),
  setMediaAnnotationsBulk: (...args) => setMediaAnnotationsBulk(...args),
}));
const { lookupMediaHolders, lookupMediaUsages } = vi.hoisted(() => ({
  lookupMediaHolders: vi.fn(),
  lookupMediaUsages: vi.fn(),
}));
vi.mock('../services/apiMedia.js', () => ({ lookupMediaHolders, lookupMediaUsages }));

vi.mock('../components/ui/Toast');

import { useMediaAnnotations } from './useMediaAnnotations.js';
import { refreshMediaHolders } from './useMediaHolders.js';

const dispatch = (event, payload) => act(() => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
});
const emit = (payload) => dispatch('media:annotation:updated', payload);
const emitBulk = (payload) => dispatch('media:annotations:bulk-updated', payload);

// Mount the hook, wait until it has subscribed to the socket, then flush the
// mount fetch's setAnnotations commit so the initial enrichAll({}) can't land
// mid-test and swap the annotations object reference under React 19.
async function mountHook() {
  const { result } = renderHook(() => useMediaAnnotations());
  await waitFor(() => expect(handlers.has('media:annotation:updated')).toBe(true));
  await act(async () => {});
  return result;
}

function holderItems(keys) {
  return {
    self: 'inst-self',
    items: Object.fromEntries(keys.map((key) => {
      const filename = `${key.slice('video:'.length)}.mp4`;
      return [`video:${filename}`, { kind: 'video', filename, cardKeys: [key], primaryInstanceId: 'inst-peer', holders: [
        { instanceId: 'inst-peer', name: 'Peer', self: false, primary: true, releasePending: false },
      ] }];
    })),
  };
}

describe('useMediaAnnotations — visible card lookups', () => {
  beforeEach(() => {
    listMediaAnnotations.mockResolvedValue({ annotations: {} });
    lookupMediaHolders.mockReset().mockImplementation(async (keys) => holderItems(keys));
    lookupMediaUsages.mockReset().mockResolvedValue({ items: {} });
  });
  afterEach(cleanup);

  function useRegisteredCards(keys) {
    const { getCardProps } = useMediaAnnotations();
    const { retainLookups } = getCardProps(keys[0]);
    useEffect(() => {
      const releases = keys.map(retainLookups);
      return () => releases.forEach((release) => release());
    }, [keys, retainLookups]);
    return getCardProps;
  }

  it('batches only registered cards through both lookups and never fetches on mount alone', async () => {
    await mountHook();
    expect(lookupMediaHolders).not.toHaveBeenCalled();
    expect(lookupMediaUsages).not.toHaveBeenCalled();

    const keys = Array.from({ length: 1001 }, (_, i) => `video:bulk-${i}`);
    renderHook(() => useRegisteredCards(keys));
    await waitFor(() => expect(lookupMediaHolders.mock.calls.flatMap(([batch]) => batch)).toEqual(keys));
    expect(lookupMediaHolders.mock.calls.map(([batch]) => batch.length)).toEqual([500, 500, 1]);
    expect(lookupMediaUsages.mock.calls.map(([batch]) => batch.length)).toEqual([500, 500, 1]);
  });

  it('refreshes only current cards and preserves equivalent entries until a holder changes', async () => {
    const gone = 'video:filtered-away';
    const kept = 'video:still-rendered';
    const { result, rerender } = renderHook(({ keys }) => useRegisteredCards(keys), { initialProps: { keys: [gone, kept] } });
    await waitFor(() => expect(result.current(kept).hosts?.primaryInstanceId).toBe('inst-peer'));
    const entry = result.current(kept).hosts;

    rerender({ keys: [kept] });
    dispatch('media:holders:changed');
    await waitFor(() => expect(lookupMediaHolders).toHaveBeenLastCalledWith([kept], { silent: true }));
    expect(result.current(kept).hosts).toBe(entry);
    expect(result.current(gone).hosts).toBeNull();

    lookupMediaHolders.mockResolvedValueOnce({ self: 'inst-self', items: {} });
    act(() => refreshMediaHolders());
    await waitFor(() => expect(result.current(kept).hosts).toBeNull());
    expect(lookupMediaHolders).toHaveBeenLastCalledWith([kept], { silent: true });
    expect(lookupMediaHolders).toHaveBeenCalledTimes(3);
  });

  it('reconciles after a reconnect during a lookup while still displaying the first response', async () => {
    const key = 'video:pending';
    let resolveFirst;
    let resolveNext;
    lookupMediaHolders
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
    const keys = [key];
    const { result } = renderHook(() => useRegisteredCards(keys));
    await waitFor(() => expect(resolveFirst).toEqual(expect.any(Function)));

    dispatch('connect');
    await act(async () => resolveFirst(holderItems(keys)));
    expect(result.current(key).hosts?.primaryInstanceId).toBe('inst-peer');
    await waitFor(() => expect(resolveNext).toEqual(expect.any(Function)));
    expect(lookupMediaHolders.mock.calls.map(([batch]) => batch)).toEqual([keys, keys]);

    await act(async () => resolveNext({ self: 'inst-self', items: {} }));
    expect(result.current(key).hosts).toBeNull();
  });
});

describe('useMediaAnnotations — socket bail-out guard', () => {
  beforeEach(() => {
    handlers.clear();
    listMediaAnnotations.mockResolvedValue({ annotations: {} });
    setMediaAnnotation.mockReset();
    setMediaAnnotationsBulk.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('applies a new entry from the socket broadcast', async () => {
    const result = await mountHook();

    emit({ key: 'a.png', entry: { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' } } });

    expect(result.current.annotations['a.png']?.starred).toBe(true);
  });

  it('returns the same annotations reference when an identical entry is rebroadcast', async () => {
    const result = await mountHook();

    const entry = { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' } };
    emit({ key: 'a.png', entry });
    const first = result.current.annotations;

    // Re-broadcast the same entry (the originator re-receives its own write).
    emit({ key: 'a.png', entry: { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' } } });

    expect(result.current.annotations).toBe(first);
  });

  it('still re-renders when a field changes (e.g. a newer updatedAt)', async () => {
    const result = await mountHook();

    emit({ key: 'a.png', entry: { own: { starred: false, note: 'first', updatedAt: '2026-01-01T00:00:00Z' } } });
    const first = result.current.annotations;

    emit({ key: 'a.png', entry: { own: { starred: false, note: 'second', updatedAt: '2026-01-02T00:00:00Z' } } });

    expect(result.current.annotations).not.toBe(first);
    expect(result.current.annotations['a.png']?.note).toBe('second');
  });

  it('returns the same reference when deleting a key that was never present', async () => {
    const result = await mountHook();

    const before = result.current.annotations;
    emit({ key: 'missing.png', entry: null });

    expect(result.current.annotations).toBe(before);
  });

  it('removes an existing key when the broadcast clears it', async () => {
    const result = await mountHook();

    emit({ key: 'a.png', entry: { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' } } });
    expect(result.current.annotations['a.png']).toBeTruthy();

    emit({ key: 'a.png', entry: null });
    expect('a.png' in result.current.annotations).toBe(false);
  });

  it('applies media:annotations:bulk-updated in one pass and preserves reference when unchanged', async () => {
    const result = await mountHook();

    const entries = {
      'image:a.png': { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' }, others: [] },
      'image:b.png': { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' }, others: [] },
    };
    emitBulk({ entries });
    expect(result.current.annotations['image:a.png']?.starred).toBe(true);
    expect(result.current.annotations['image:b.png']?.note).toBe('hi');

    const snapshot = result.current.annotations;
    emitBulk({ entries });
    expect(result.current.annotations).toBe(snapshot);

    emitBulk({ entries: { 'image:a.png': { own: null, others: [] } } });
    expect('image:a.png' in result.current.annotations).toBe(false);
    expect(result.current.annotations['image:b.png']?.note).toBe('hi');
  });

  it('updateAnnotationsBulk sends 1 request for 50 keys and updates optimistically', async () => {
    const keys = Array.from({ length: 50 }, (_, i) => `image:item-${i}.png`);
    setMediaAnnotationsBulk.mockResolvedValue({
      entries: Object.fromEntries(keys.map((k) => [k, { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' }, others: [] }])),
    });
    const result = await mountHook();

    let res;
    await act(async () => {
      res = await result.current.updateAnnotationsBulk(keys, { starred: true }, { silent: true });
    });

    expect(setMediaAnnotationsBulk).toHaveBeenCalledTimes(1);
    expect(setMediaAnnotationsBulk).toHaveBeenCalledWith(keys, { starred: true }, { silent: true });
    expect(setMediaAnnotation).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: true, updatedCount: 50, failedCount: 0 });
    expect(result.current.annotations['image:item-0.png']?.starred).toBe(true);
    expect(result.current.annotations['image:item-49.png']?.starred).toBe(true);
  });

  it('updateAnnotationsBulk chunks >1000 keys and reverts only failed chunks', async () => {
    const keys = Array.from({ length: 1050 }, (_, i) => `image:chunk-${i}.png`);
    setMediaAnnotationsBulk
      .mockResolvedValueOnce({ entries: {} })
      .mockRejectedValueOnce(new Error('chunk 2 failed'));
    const result = await mountHook();

    let res;
    await act(async () => {
      res = await result.current.updateAnnotationsBulk(keys, { starred: true }, { silent: true });
    });

    expect(setMediaAnnotationsBulk).toHaveBeenCalledTimes(2);
    expect(setMediaAnnotationsBulk.mock.calls[0][0]).toHaveLength(1000);
    expect(setMediaAnnotationsBulk.mock.calls[1][0]).toHaveLength(50);
    expect(res).toMatchObject({ ok: false, updatedCount: 1000, failedCount: 50 });
    // First chunk stays optimistically starred; second chunk reverted.
    expect(result.current.annotations['image:chunk-0.png']?.starred).toBe(true);
    expect(result.current.annotations['image:chunk-1000.png']).toBeUndefined();
  });
});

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

import { useAnnotationMap, useMediaAnnotations } from './useMediaAnnotations.js';
import { refreshMediaHolders } from './useMediaHolders.js';
import { CREATIVE_ANNOTATION_KINDS, MEDIA_ANNOTATION_KINDS } from '../../../server/lib/mediaItemKey.js';

const dispatch = (event, payload) => act(() => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
});
const emit = (payload) => dispatch('media:annotation:updated', payload);
const emitBulk = (payload) => dispatch('media:annotations:bulk-updated', payload);

// Mount the hook, wait until it has subscribed to the socket, then flush the
// mount fetch's setAnnotations commit so the initial enrichAll({}) can't land
// mid-test and swap the annotations object reference under React 19.
async function mountHook(options) {
  const { result } = renderHook(() => useMediaAnnotations(options));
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

    emit({ key: 'image:a.png', entry: { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' } } });

    expect(result.current.annotations['image:a.png']?.starred).toBe(true);
  });

  it('returns the same annotations reference when an identical entry is rebroadcast', async () => {
    const result = await mountHook();

    const entry = { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' } };
    emit({ key: 'image:a.png', entry });
    const first = result.current.annotations;

    // Re-broadcast the same entry (the originator re-receives its own write).
    emit({ key: 'image:a.png', entry: { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' } } });

    expect(result.current.annotations).toBe(first);
  });

  it('still re-renders when a field changes (e.g. a newer updatedAt)', async () => {
    const result = await mountHook();

    emit({ key: 'image:a.png', entry: { own: { starred: false, note: 'first', updatedAt: '2026-01-01T00:00:00Z' } } });
    const first = result.current.annotations;

    emit({ key: 'image:a.png', entry: { own: { starred: false, note: 'second', updatedAt: '2026-01-02T00:00:00Z' } } });

    expect(result.current.annotations).not.toBe(first);
    expect(result.current.annotations['image:a.png']?.updatedAt).toBe('2026-01-02T00:00:00Z');
    expect(result.current.annotations['image:a.png']?.hasNote).toBe(true);
    expect(result.current.annotations['image:a.png']).not.toHaveProperty('note');
  });

  it('returns the same reference when deleting a key that was never present', async () => {
    const result = await mountHook();

    const before = result.current.annotations;
    emit({ key: 'image:missing.png', entry: null });

    expect(result.current.annotations).toBe(before);
  });

  it('removes an existing key when the broadcast clears it', async () => {
    const result = await mountHook();

    emit({ key: 'image:a.png', entry: { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' } } });
    expect(result.current.annotations['image:a.png']).toBeTruthy();

    emit({ key: 'image:a.png', entry: null });
    expect('image:a.png' in result.current.annotations).toBe(false);
  });

  it('applies media:annotations:bulk-updated in one pass and preserves reference when unchanged', async () => {
    const result = await mountHook();

    const entries = {
      'image:a.png': { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' }, others: [] },
      'image:b.png': { own: { starred: true, note: 'hi', updatedAt: '2026-01-01T00:00:00Z' }, others: [] },
    };
    emitBulk({ entries });
    expect(result.current.annotations['image:a.png']?.starred).toBe(true);
    expect(result.current.annotations['image:b.png']?.hasNote).toBe(true);

    const snapshot = result.current.annotations;
    emitBulk({ entries });
    expect(result.current.annotations).toBe(snapshot);

    emitBulk({ entries: { 'image:a.png': { own: null, others: [] } } });
    expect('image:a.png' in result.current.annotations).toBe(false);
    expect(result.current.annotations['image:b.png']?.hasNote).toBe(true);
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

  it('requests MEDIA_ANNOTATION_KINDS with summary=true by default and accepts narrower kinds', async () => {
    listMediaAnnotations.mockClear();
    await mountHook();
    expect(listMediaAnnotations).toHaveBeenCalledWith({ kinds: MEDIA_ANNOTATION_KINDS, summary: true });

    listMediaAnnotations.mockClear();
    await mountHook({ kinds: ['image'] });
    expect(listMediaAnnotations).toHaveBeenCalledWith({ kinds: ['image'], summary: true });
  });

  it('ignores socket events for all 8 CREATIVE_ANNOTATION_KINDS without cloning the map', async () => {
    const result = await mountHook();
    const before = result.current.annotations;
    const beforeRev = result.current.filterRevision;

    for (const kind of Object.values(CREATIVE_ANNOTATION_KINDS)) {
      emit({ key: `${kind}:item-1`, entry: { own: { starred: true, rating: 'good', note: 'creative', updatedAt: '2026-01-01T00:00:00Z' }, others: [] } });
    }
    emitBulk({
      entries: Object.fromEntries(
        Object.values(CREATIVE_ANNOTATION_KINDS).map((kind) => [`${kind}:bulk-1`, { own: { starred: true, updatedAt: '2026-01-01T00:00:00Z' }, others: [] }]),
      ),
    });

    expect(result.current.annotations).toBe(before);
    expect(result.current.filterRevision).toBe(beforeRev);
  });

  it('increments filterRevision only when an in-scope entry changes starred or rating', async () => {
    setMediaAnnotation.mockResolvedValue({ entry: { own: { starred: true, note: '', updatedAt: '2026-01-01T00:00:00Z' }, others: [] } });
    const result = await mountHook({ kinds: ['image'] });
    expect(result.current.filterRevision).toBe(0);

    // Note-only broadcast does not increment filterRevision.
    emit({ key: 'image:a.png', entry: { own: { starred: false, note: 'hello', updatedAt: '2026-01-01T00:00:00Z' }, others: [] } });
    expect(result.current.filterRevision).toBe(0);
    expect(result.current.getCardProps('image:a.png').hasNote).toBe(true);

    // Out-of-scope video broadcast does not increment filterRevision.
    emit({ key: 'video:v1', entry: { own: { starred: true, rating: 'good', note: '', updatedAt: '2026-01-01T00:00:00Z' }, others: [] } });
    expect(result.current.filterRevision).toBe(0);

    // Star change increments filterRevision once; identical rebroadcast does not.
    emit({ key: 'image:a.png', entry: { own: { starred: true, note: 'hello', updatedAt: '2026-01-02T00:00:00Z' }, others: [] } });
    expect(result.current.filterRevision).toBe(1);
    emit({ key: 'image:a.png', entry: { own: { starred: true, note: 'hello', updatedAt: '2026-01-02T00:00:00Z' }, others: [] } });
    expect(result.current.filterRevision).toBe(1);

    // Rating change increments filterRevision.
    emit({ key: 'image:a.png', entry: { own: { starred: true, rating: 'good', note: 'hello', updatedAt: '2026-01-03T00:00:00Z' }, others: [] } });
    expect(result.current.filterRevision).toBe(2);

    // toggleStar works in summary mode (unstar -> optimistic flip + filterRevision bump).
    await act(async () => {
      result.current.toggleStar({ key: 'image:a.png' });
    });
    expect(setMediaAnnotation).toHaveBeenCalledWith('image:a.png', { starred: false }, { silent: true });
    expect(result.current.annotations['image:a.png']?.starred).toBe(false);
    expect(result.current.filterRevision).toBe(3);

    // Failed rating save rolls back and increments filterRevision again so filtered lists reconcile.
    setMediaAnnotation.mockRejectedValueOnce(new Error('network error'));
    await act(async () => {
      await result.current.updateAnnotation('image:a.png', { rating: 'bad' }, { silent: true });
    });
    expect(result.current.annotations['image:a.png']?.rating).toBe('good');
    expect(result.current.filterRevision).toBe(5);
  });

  it('keeps full note and others shape in useAnnotationMap when summary is not requested', async () => {
    listMediaAnnotations.mockResolvedValueOnce({
      annotations: {
        'sprite:s1': { own: { starred: false, rating: 'good', note: 'full note', updatedAt: '2026-01-01T00:00:00Z' }, others: [] },
      },
    });
    const { result } = renderHook(() => useAnnotationMap({ kinds: ['sprite'] }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(listMediaAnnotations).toHaveBeenLastCalledWith({ kinds: ['sprite'] });
    expect(result.current.annotations['sprite:s1']?.note).toBe('full note');
    expect(result.current.annotations['sprite:s1']?.own?.note).toBe('full note');
  });

  it('advances filterRevision on committed initial, reconnect, and visibility reads when filter fields change (including deletions) but not for note-only reads', async () => {
    let visibility = 'visible';
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const triggerVisibilityReturn = () => {
      visibility = 'hidden';
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      visibility = 'visible';
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    };

    try {
      listMediaAnnotations.mockResolvedValueOnce({
        annotations: {
          'image:reconnect.png': { starred: true, rating: 'good', hasNote: false, updatedAt: '2026-01-01T00:00:00Z' },
        },
      });
      const result = await mountHook({ kinds: ['image'] });

      await waitFor(() => expect(result.current.annotations['image:reconnect.png']?.rating).toBe('good'));
      expect(result.current.annotations['image:reconnect.png']?.starred).toBe(true);
      const revAfterInitial = result.current.filterRevision;
      expect(revAfterInitial).toBeGreaterThan(0);

      // Reconnect read changes rating/star -> filterRevision advances.
      listMediaAnnotations.mockResolvedValueOnce({
        annotations: {
          'image:reconnect.png': { starred: false, rating: 'bad', hasNote: false, updatedAt: '2026-01-02T00:00:00Z' },
        },
      });
      // First connect marks initial connect in socketInitialConnect if unseen; second triggers reconnect.
      dispatch('connect');
      dispatch('connect');
      await waitFor(() => expect(result.current.annotations['image:reconnect.png']?.rating).toBe('bad'));
      expect(result.current.annotations['image:reconnect.png']?.starred).toBe(false);
      expect(result.current.filterRevision).toBe(revAfterInitial + 1);

      // Visibility return with note-only change -> annotations update, filterRevision stays flat.
      listMediaAnnotations.mockResolvedValueOnce({
        annotations: {
          'image:reconnect.png': { starred: false, rating: 'bad', hasNote: true, updatedAt: '2026-01-03T00:00:00Z' },
        },
      });
      triggerVisibilityReturn();
      await waitFor(() => expect(result.current.annotations['image:reconnect.png']?.hasNote).toBe(true));
      expect(result.current.filterRevision).toBe(revAfterInitial + 1);

      // Visibility return with deletion of a rated entry -> filterRevision advances.
      listMediaAnnotations.mockResolvedValueOnce({ annotations: {} });
      triggerVisibilityReturn();
      await waitFor(() => expect(result.current.annotations['image:reconnect.png']).toBeUndefined());
      expect(result.current.filterRevision).toBe(revAfterInitial + 2);
    } finally {
      visibilitySpy.mockRestore();
    }
  });
});

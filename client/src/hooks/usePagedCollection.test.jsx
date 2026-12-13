import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { usePagedCollection } from './usePagedCollection';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const row = id => ({ id });

describe('usePagedCollection confirmed removal', () => {
  it('retains keyset pagination and reconciles the count without double subtraction', async () => {
    const survivor = row('survivor');
    const fetchPage = vi.fn().mockResolvedValueOnce({ items: [row('cursor-row'), survivor], total: 3, nextCursor: 'cursor-row' })
      .mockResolvedValueOnce({ items: [survivor], total: 2, nextCursor: 'survivor' })
      .mockResolvedValueOnce({ items: [survivor], total: 2, nextCursor: 'survivor' })
      .mockResolvedValueOnce({ items: [row('older')], total: 2, nextCursor: null });
    const { result } = renderHook(() => usePagedCollection(fetchPage));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => result.current.removeItem('cursor-row'));
    await act(async () => result.current.removeItem('cursor-row'));
    expect(result.current.items).toEqual([survivor]);
    expect(result.current.items[0]).toBe(survivor);
    expect(result.current.total).toBe(2);
    expect(result.current.nextCursor).toBe('cursor-row');
    expect(result.current.loading).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    await act(async () => result.current.loadMore());
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor-row' }));
    expect(result.current.items.map(item => item.id)).toEqual(['survivor', 'older']);
    expect(result.current.hasMore).toBe(false);
  });

  it('rejects pre-delete refreshes and preserves queued socket arrivals and older pages', async () => {
    const stale = deferred();
    const fresh = deferred();
    const last = deferred();
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('removed'), row('survivor'), row('older')], total: 4, nextCursor: 'older' })
      .mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise).mockReturnValueOnce(last.promise);
    const { result } = renderHook(() => usePagedCollection(fetchPage));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => { void result.current.refreshFirst(); });
    const staleSignal = fetchPage.mock.calls[1][0].signal;
    act(() => { void result.current.refreshFirst(); }); // a completion arrives during the read
    act(() => { void result.current.removeItem('removed'); });
    expect(staleSignal.aborted).toBe(true);
    expect(result.current.items.map(item => item.id)).toEqual(['survivor', 'older']);
    expect(result.current.total).toBe(4);
    await act(async () => fresh.resolve({ items: [row('new'), row('survivor')], total: 4, nextCursor: 'survivor' }));
    expect(fetchPage).toHaveBeenCalledTimes(4); // queued completion is still serviced
    await act(async () => stale.resolve({ items: [row('removed')], total: 99, nextCursor: null }));
    expect(result.current.items.map(item => item.id)).toEqual(['new', 'survivor', 'older']);
    expect(result.current.total).toBe(4);
    await act(async () => last.resolve({ items: [row('newest'), row('new'), row('survivor')], total: 5, nextCursor: 'survivor' }));
    expect(result.current.items.map(item => item.id)).toEqual(['newest', 'new', 'survivor', 'older']);
    expect(result.current.nextCursor).toBe('older');
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('replays an interrupted next page at its cursor and keeps retry state usable on failure', async () => {
    const stale = deferred();
    const replacement = deferred();
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('removed'), row('survivor')], total: 3, nextCursor: 'boundary' })
      .mockReturnValueOnce(stale.promise).mockReturnValueOnce(replacement.promise)
      .mockResolvedValueOnce({ items: [row('older')], total: 2, nextCursor: null });
    const { result } = renderHook(() => usePagedCollection(fetchPage));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    act(() => { void result.current.loadMore(); });
    act(() => { void result.current.removeItem('removed'); });
    expect(fetchPage.mock.calls.slice(1).map(([request]) => request.cursor)).toEqual(['boundary', 'boundary']);
    await act(async () => replacement.reject(new Error('Page unavailable')));
    await act(async () => stale.resolve({ items: [row('removed')], total: 3, nextCursor: null }));
    expect(result.current.items.map(item => item.id)).toEqual(['survivor']);
    expect(result.current.loading).toBe(false);
    expect(result.current.error.message).toBe('Page unavailable');
    await act(async () => result.current.loadMore());
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'boundary' }));
    expect(result.current.items.map(item => item.id)).toEqual(['survivor', 'older']);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });
});


it('reconciles a delayed mutation against the current filter even with no pending read', async () => {
  const firstQuery = vi.fn().mockResolvedValue({ items: [row('removed')], total: 1, nextCursor: null });
  const secondQuery = vi.fn().mockResolvedValue({ items: [row('kept')], total: 1, nextCursor: null });
  const { result, rerender } = renderHook(({ query }) => usePagedCollection(query), { initialProps: { query: firstQuery } });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  const finishOldDelete = result.current.removeItem;
  rerender({ query: secondQuery });
  await waitFor(() => expect(result.current.items.map(item => item.id)).toEqual(['kept']));
  await act(async () => finishOldDelete('removed'));
  expect(firstQuery).toHaveBeenCalledTimes(1);
  expect(secondQuery).toHaveBeenCalledTimes(2);
  expect(result.current.items.map(item => item.id)).toEqual(['kept']);
  expect(result.current.total).toBe(1);
});


it('protects local edits and deletions during cursor reads, preserves refreshes and retries failed reconciliation', async () => {
  const stale = deferred();
  const replay = deferred();
  const refreshed = deferred();
  const saved = { id: 'edited', content: 'Saved body' };
  const fetchPage = vi.fn()
    .mockResolvedValueOnce({ items: [row('edited'), row('removed'), row('older')], nextCursor: 'boundary' })
    .mockReturnValueOnce(stale.promise).mockReturnValueOnce(replay.promise)
    .mockReturnValueOnce(refreshed.promise)
    .mockResolvedValueOnce({ items: [saved, row('newest')], nextCursor: 'edited' });
  const { result } = renderHook(() => usePagedCollection(fetchPage));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => { void result.current.loadMore(); });
  const signal = fetchPage.mock.calls[1][0].signal;
  act(() => { void result.current.refreshFirst(); });
  act(() => { void result.current.setItems(items => items.filter(item => item.id !== 'removed')
    .map(item => item.id === saved.id ? saved : item)); });
  expect(signal.aborted).toBe(true);
  expect(fetchPage.mock.calls.slice(1).map(([request]) => request.cursor)).toEqual(['boundary', 'boundary']);
  await act(async () => replay.resolve({ items: [row('oldest')], nextCursor: null }));
  expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null }));
  await act(async () => stale.resolve({ items: [row('edited'), row('removed')], nextCursor: 'wrong' }));
  expect(result.current.items).toEqual([saved, row('older'), row('oldest')]);
  await act(async () => refreshed.reject(new Error('Refresh unavailable')));
  // Idle local changes keep the failed refresh available for an explicit retry.
  act(() => { result.current.setItems([...result.current.items]); });
  expect(fetchPage).toHaveBeenCalledTimes(4);
  expect(result.current.error.message).toBe('Refresh unavailable');
  await act(async () => result.current.loadMore());
  expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null }));
  expect(result.current.items).toEqual([saved, row('newest'), row('older'), row('oldest')]);
  expect(result.current.error).toBeNull();
  expect(result.current.hasMore).toBe(false);
});

it('disposes mutation replay and queued refreshes when filters change or the collection unmounts', async () => {
  const stale = deferred();
  const replay = deferred();
  const filtered = deferred();
  const firstQuery = vi.fn().mockResolvedValueOnce({ items: [row('edited')], nextCursor: null })
    .mockReturnValueOnce(stale.promise).mockReturnValueOnce(replay.promise);
  const secondQuery = vi.fn().mockReturnValueOnce(filtered.promise);
  const { result, rerender, unmount } = renderHook(({ query }) => usePagedCollection(query), { initialProps: { query: firstQuery } });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => { void result.current.refreshFirst(); });
  act(() => { void result.current.refreshFirst(); });
  act(() => { void result.current.setItems([row('saved')]); });
  rerender({ query: secondQuery });
  expect(firstQuery.mock.calls[2][0].signal.aborted).toBe(true);
  await act(async () => {
    stale.resolve({ items: [row('stale')], nextCursor: null });
    replay.resolve({ items: [row('saved')], nextCursor: null });
  });
  expect(result.current.items).toEqual([]);
  act(() => { void result.current.refreshFirst(); });
  unmount();
  expect(secondQuery.mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => filtered.resolve({ items: [row('filtered')], nextCursor: null }));
  expect(firstQuery).toHaveBeenCalledTimes(3);
  expect(secondQuery).toHaveBeenCalledTimes(1);
});

it('restarts an offset cursor after membership changes during an in-flight page', async () => {
  const stale = deferred();
  const replay = deferred();
  const fresh = deferred();
  const fetchPage = vi.fn()
    .mockResolvedValueOnce({ items: [row('removed'), row('kept')], nextCursor: '2' })
    .mockReturnValueOnce(stale.promise).mockReturnValueOnce(replay.promise).mockReturnValueOnce(fresh.promise)
    .mockResolvedValueOnce({ items: [row('last')], nextCursor: null });
  const { result } = renderHook(() => usePagedCollection(fetchPage));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => { void result.current.loadMore(); });
  act(() => { void result.current.setItems(items => items.filter(item => item.id !== 'removed')); void result.current.reconcileFirst(); });
  await act(async () => replay.resolve({ items: [row('later')], nextCursor: '3' }));
  await act(async () => fresh.resolve({ items: [row('kept'), row('later')], nextCursor: '2' }));
  await act(async () => stale.resolve({ items: [row('removed')], nextCursor: null }));
  expect(result.current.nextCursor).toBe('2');
  await act(async () => result.current.loadMore());
  expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: '2' }));
  expect(result.current.items.map(item => item.id)).toContain('last');
});


it('retains the offset reset when a membership reconciliation is retried', async () => {
  const fetchPage = vi.fn()
    .mockResolvedValueOnce({ items: [row('kept')], nextCursor: 'old-offset' })
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ items: [row('kept')], nextCursor: 'new-offset' });
  const { result } = renderHook(() => usePagedCollection(fetchPage));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  await act(async () => result.current.reconcileFirst());
  expect(result.current.error.message).toBe('Unavailable');
  await act(async () => result.current.loadMore());
  expect(result.current.nextCursor).toBe('new-offset');
});

describe('usePagedCollection mergeFirst', () => {
  it('adds new first-page rows and keeps loaded older pages even when refreshFirst replaces', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('c'), row('b')], nextCursor: 'b' })
      .mockResolvedValueOnce({ items: [row('a')], nextCursor: null })
      .mockResolvedValueOnce({ items: [row('d'), row('c')], nextCursor: 'c' });
    const { result } = renderHook(() => usePagedCollection(fetchPage, { replaceOnRefresh: true }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => result.current.loadMore());
    expect(result.current.items.map(item => item.id)).toEqual(['c', 'b', 'a']);

    await act(async () => result.current.mergeFirst());
    expect(result.current.items.map(item => item.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(result.current.hasMore).toBe(false);
  });
});

describe('usePagedCollection syncFirst', () => {
  // Display order is descending by id, like a newest-first list.
  const compare = (a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const loadTwoPages = async (fresh) => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('e'), row('d')], nextCursor: 'd' })
      .mockResolvedValueOnce({ items: [row('c'), row('b')], nextCursor: null })
      .mockResolvedValueOnce(fresh);
    const hook = renderHook(() => usePagedCollection(fetchPage, { compare }));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    await act(async () => hook.result.current.loadMore());
    await act(async () => hook.result.current.syncFirst());
    return hook.result;
  };

  it('drops a first-page row that left, keeps rows on later loaded pages and the cursor', async () => {
    const result = await loadTwoPages({ items: [row('f'), row('d')], nextCursor: 'd' });
    expect(result.current.items.map(item => item.id)).toEqual(['f', 'd', 'c', 'b']);
  });

  it('drops every missing loaded row when the fresh page is the whole collection', async () => {
    const result = await loadTwoPages({ items: [row('d')], nextCursor: null });
    expect(result.current.items.map(item => item.id)).toEqual(['d']);
    expect(result.current.hasMore).toBe(false);
  });

  it('mergeFirst still keeps a row the fresh page no longer lists', async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('b'), row('a')], nextCursor: null })
      .mockResolvedValueOnce({ items: [row('b')], nextCursor: null });
    const { result } = renderHook(() => usePagedCollection(fetchPage, { compare }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => result.current.mergeFirst());
    expect(result.current.items.map(item => item.id)).toEqual(['b', 'a']);
  });
});

describe('usePagedCollection rejected cursor', () => {
  it('retries from the first page, keeping loaded rows, when the next-page cursor no longer decodes', async () => {
    const stale = Object.assign(new Error('Invalid cursor'), { code: 'INVALID_CURSOR', status: 400 });
    const fetchPage = vi.fn()
      .mockResolvedValueOnce({ items: [row('c'), row('b')], nextCursor: 'old-token' })
      .mockRejectedValueOnce(stale)
      .mockResolvedValueOnce({ items: [row('c'), row('b')], nextCursor: 'fresh-token' })
      .mockResolvedValueOnce({ items: [row('a')], nextCursor: null });
    const { result } = renderHook(() => usePagedCollection(fetchPage));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => result.current.loadMore());
    expect(result.current.error).toBe(stale);

    await act(async () => result.current.loadMore());
    expect(fetchPage).toHaveBeenNthCalledWith(3, expect.objectContaining({ cursor: null }));
    expect(result.current.error).toBeNull();
    await act(async () => result.current.loadMore());
    expect(fetchPage).toHaveBeenNthCalledWith(4, expect.objectContaining({ cursor: 'fresh-token' }));
    expect(result.current.items.map(item => item.id)).toEqual(['c', 'b', 'a']);
  });
});

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useCursorSearch from './useCursorSearch';

describe('useCursorSearch', () => {
  it('starts with the null sentinel for items and idle pagination state', () => {
    const { result } = renderHook(() => useCursorSearch({ getKey: (item) => item.id }));

    expect(result.current.items).toBeNull();
    expect(result.current.cursor).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('fetches an initial page, stores cursor, and invokes onSuccess', async () => {
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useCursorSearch({ getKey: (item) => item.id }));

    await act(async () => {
      await result.current.fetchPage(
        async () => ({ items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'cursor-2' }),
        { append: false, onSuccess },
      );
    });

    expect(result.current.items).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(result.current.cursor).toBe('cursor-2');
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('deduplicates appended pages using getKey', async () => {
    const { result } = renderHook(() => useCursorSearch({ getKey: (item) => `${item.repo}:${item.file}` }));

    await act(async () => {
      await result.current.fetchPage(
        async () => ({
          items: [
            { repo: 'org/a', file: 'v1.safetensors' },
            { repo: 'org/b', file: 'v1.safetensors' },
          ],
          nextCursor: 'p2',
        }),
        { append: false },
      );
    });

    await act(async () => {
      await result.current.fetchPage(
        async () => ({
          items: [
            { repo: 'org/b', file: 'v1.safetensors' },
            { repo: 'org/c', file: 'v1.safetensors' },
          ],
          nextCursor: null,
        }),
        { append: true },
      );
    });

    expect(result.current.items).toEqual([
      { repo: 'org/a', file: 'v1.safetensors' },
      { repo: 'org/b', file: 'v1.safetensors' },
      { repo: 'org/c', file: 'v1.safetensors' },
    ]);
    expect(result.current.cursor).toBeNull();
  });

  it('ignores stale responses that resolve or reject after a newer request starts', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const onSuccessFirst = vi.fn();
    const onSuccessSecond = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() => useCursorSearch({
      getKey: (item) => item.id,
      onError,
    }));

    act(() => {
      result.current.fetchPage(() => first.promise, { onSuccess: onSuccessFirst });
    });
    expect(result.current.loading).toBe(true);

    act(() => {
      result.current.fetchPage(() => second.promise, { onSuccess: onSuccessSecond });
    });

    // Older slower request resolves while newer request is still in flight
    await act(async () => {
      first.resolve({ items: [{ id: 'stale' }], nextCursor: 'stale-cursor' });
      await Promise.resolve();
    });

    expect(result.current.items).toBeNull();
    expect(result.current.cursor).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(onSuccessFirst).not.toHaveBeenCalled();

    // Newer request completes
    await act(async () => {
      second.resolve({ items: [{ id: 'fresh' }], nextCursor: 'fresh-cursor' });
      await Promise.resolve();
    });

    expect(result.current.items).toEqual([{ id: 'fresh' }]);
    expect(result.current.cursor).toBe('fresh-cursor');
    expect(result.current.loading).toBe(false);
    expect(onSuccessSecond).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores a stale rejection when superseded by a newer request', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const onError = vi.fn();
    const { result } = renderHook(() => useCursorSearch({
      getKey: (item) => item.id,
      onError,
    }));

    act(() => {
      result.current.fetchPage(() => first.promise);
    });
    act(() => {
      result.current.fetchPage(() => second.promise);
    });

    await act(async () => {
      first.reject(new Error('stale failure'));
      await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ items: [{ id: 'ok' }], nextCursor: null });
      await Promise.resolve();
    });

    expect(result.current.items).toEqual([{ id: 'ok' }]);
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('cancels an in-flight request on reset and restores the null sentinel', async () => {
    const pending = Promise.withResolvers();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() => useCursorSearch({
      getKey: (item) => item.id,
      onError,
    }));

    await act(async () => {
      await result.current.fetchPage(async () => ({ items: [{ id: '1' }], nextCursor: 'c2' }));
    });
    expect(result.current.items).toEqual([{ id: '1' }]);

    act(() => {
      result.current.fetchPage(() => pending.promise, { append: true, onSuccess });
    });
    expect(result.current.loading).toBe(true);

    act(() => {
      result.current.reset();
    });

    expect(result.current.items).toBeNull();
    expect(result.current.cursor).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);

    await act(async () => {
      pending.resolve({ items: [{ id: 'canceled' }], nextCursor: 'c3' });
      await Promise.resolve();
    });

    expect(result.current.items).toBeNull();
    expect(result.current.cursor).toBeNull();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('records error state, applies defaultError fallback, and invokes onError', async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useCursorSearch({
      getKey: (item) => item.id,
      defaultError: 'Civitai search failed',
      onError,
    }));

    await act(async () => {
      await result.current.fetchPage(async () => {
        throw new Error('upstream 503');
      });
    });

    expect(result.current.error).toBe('upstream 503');
    expect(result.current.loading).toBe(false);
    expect(onError).toHaveBeenCalledWith('upstream 503', expect.any(Error));

    await act(async () => {
      await result.current.fetchPage(async () => {
        throw new Error('');
      });
    });

    expect(result.current.error).toBe('Civitai search failed');
    expect(onError).toHaveBeenLastCalledWith('Civitai search failed', expect.any(Error));
  });
});

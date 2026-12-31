import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import useCatalogFetch from './useCatalogFetch';

describe('useCatalogFetch', () => {
  it('loads data on mount and recovers from failure via retry without double-fetching', async () => {
    let resolveRetry;
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error(''))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));

    const { result } = renderHook(() => useCatalogFetch(fetcher, { fallbackError: 'Custom fallback' }));

    await waitFor(() => expect(result.current.error).toBe('Custom fallback'));
    expect(result.current.data).toBeNull();
    expect(result.current.retrying).toBe(false);

    act(() => {
      result.current.retry();
      result.current.retry();
    });
    expect(result.current.retrying).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { resolveRetry({ items: [1, 2] }); });
    expect(result.current.data).toEqual({ items: [1, 2] });
    expect(result.current.error).toBe('');
    expect(result.current.retrying).toBe(false);
  });

  it('cancels stale requests and resets state when enabled toggles in default mode', async () => {
    let resolveFirst;
    let resolveSecond;
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const { result, rerender } = renderHook(
      ({ enabled }) => useCatalogFetch(fetcher, { enabled }),
      { initialProps: { enabled: false } },
    );

    expect(fetcher).not.toHaveBeenCalled();

    rerender({ enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { resolveSecond('fresh'); });
    expect(result.current.data).toBe('fresh');

    await act(async () => { resolveFirst('stale'); });
    expect(result.current.data).toBe('fresh');
  });

  it('retains an in-flight request across enabled toggles when retainInFlight is true', async () => {
    let resolveFirst;
    const fetcher = vi.fn(() => new Promise((resolve) => { resolveFirst = resolve; }));

    const { result, rerender } = renderHook(
      ({ enabled }) => useCatalogFetch(fetcher, { enabled, retainInFlight: true }),
      { initialProps: { enabled: true } },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => { resolveFirst({ ok: true }); });
    expect(result.current.data).toEqual({ ok: true });
    expect(result.current.error).toBe('');
  });

  it('keeps off-tab failures silent and refetches cleanly on re-enable when retainInFlight is true', async () => {
    let rejectFirst;
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ recovered: true });

    const { result, rerender } = renderHook(
      ({ enabled }) => useCatalogFetch(fetcher, { enabled, retainInFlight: true, fallbackError: 'Load failed' }),
      { initialProps: { enabled: true } },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    await act(async () => { rejectFirst(new Error('Off-tab error')); });
    expect(result.current.error).toBe('');

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.data).toEqual({ recovered: true }));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('ignores late settlements after unmount in both modes', async () => {
    let resolveDefault;
    let resolveRetained;
    const defaultFetcher = vi.fn(() => new Promise((resolve) => { resolveDefault = resolve; }));
    const retainedFetcher = vi.fn(() => new Promise((resolve) => { resolveRetained = resolve; }));

    const first = renderHook(() => useCatalogFetch(defaultFetcher));
    const second = renderHook(() => useCatalogFetch(retainedFetcher, { retainInFlight: true }));

    first.unmount();
    second.unmount();

    await act(async () => {
      resolveDefault('late-default');
      resolveRetained('late-retained');
    });
    expect(first.result.current.data).toBeNull();
    expect(second.result.current.data).toBeNull();
  });
});

import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import useLoomPreflight from './useLoomPreflight.js';

describe('useLoomPreflight', () => {
  it('stays idle when disabled and does not invoke run', () => {
    const run = vi.fn();
    const { result } = renderHook(() => useLoomPreflight({
      enabled: false,
      identity: 'loom-1',
      run,
    }));

    expect(result.current.status).toBe('idle');
    expect(result.current.preflight).toBeNull();
    expect(result.current.error).toBe('');
    expect(run).not.toHaveBeenCalled();
  });

  it('transitions from checking to ready with the resolved payload', async () => {
    const pending = Promise.withResolvers();
    const run = vi.fn(() => pending.promise);
    const { result } = renderHook(() => useLoomPreflight({
      enabled: true,
      identity: 'loom-1',
      run,
    }));

    expect(result.current.status).toBe('checking');
    expect(result.current.preflight).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve({ ready: true }));
    expect(result.current.status).toBe('ready');
    expect(result.current.preflight).toEqual({ ready: true });
    expect(result.current.error).toBe('');
  });

  it('transitions to failed on rejection and recovers on retry', async () => {
    const firstError = new Error('Gateway unavailable');
    const second = Promise.withResolvers();
    const onError = vi.fn();
    const run = vi.fn()
      .mockRejectedValueOnce(firstError)
      .mockReturnValueOnce(second.promise);

    const { result } = renderHook(() => useLoomPreflight({
      enabled: true,
      identity: 'loom-1',
      run,
      onError,
    }));

    await waitFor(() => expect(result.current.status).toBe('failed'));
    expect(result.current.preflight).toBeNull();
    expect(result.current.error).toBe('Gateway unavailable');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(firstError);

    act(() => result.current.retry());
    expect(result.current.status).toBe('checking');
    expect(result.current.error).toBe('');
    expect(run).toHaveBeenCalledTimes(2);

    await act(async () => second.resolve({ ready: true }));
    expect(result.current.status).toBe('ready');
    expect(result.current.preflight).toEqual({ ready: true });
    expect(result.current.error).toBe('');
  });

  it('drops late resolutions and rejections from superseded identities', async () => {
    const staleResolve = Promise.withResolvers();
    const staleReject = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const onError = vi.fn();
    const run = vi.fn()
      .mockReturnValueOnce(staleResolve.promise)
      .mockReturnValueOnce(staleReject.promise)
      .mockReturnValueOnce(latest.promise);

    const { result, rerender } = renderHook(
      ({ identity }) => useLoomPreflight({ enabled: true, identity, run, onError }),
      { initialProps: { identity: 'id-1' } },
    );

    rerender({ identity: 'id-2' });
    rerender({ identity: 'id-3' });
    expect(result.current.status).toBe('checking');

    await act(async () => latest.resolve({ ready: true, version: 3 }));
    expect(result.current.status).toBe('ready');
    expect(result.current.preflight).toEqual({ ready: true, version: 3 });

    await act(async () => staleResolve.resolve({ ready: false, version: 1 }));
    await act(async () => staleReject.reject(new Error('Stale failure')));

    expect(result.current.status).toBe('ready');
    expect(result.current.preflight).toEqual({ ready: true, version: 3 });
    expect(result.current.error).toBe('');
    expect(onError).not.toHaveBeenCalled();
  });

  it('clears stale data when disabled and re-checks cleanly when re-enabled', async () => {
    const next = Promise.withResolvers();
    const run = vi.fn()
      .mockResolvedValueOnce({ ready: true, pass: 1 })
      .mockReturnValueOnce(next.promise);

    const { result, rerender } = renderHook(
      ({ enabled }) => useLoomPreflight({ enabled, identity: 'loom-1', run }),
      { initialProps: { enabled: true } },
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.preflight).toEqual({ ready: true, pass: 1 });

    rerender({ enabled: false });
    expect(result.current.status).toBe('idle');
    expect(result.current.preflight).toBeNull();

    rerender({ enabled: true });
    expect(result.current.status).toBe('checking');
    expect(result.current.preflight).toBeNull();

    await act(async () => next.resolve({ ready: true, pass: 2 }));
    expect(result.current.status).toBe('ready');
    expect(result.current.preflight).toEqual({ ready: true, pass: 2 });
  });
});

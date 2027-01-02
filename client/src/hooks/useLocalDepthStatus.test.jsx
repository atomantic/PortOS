import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const socketState = vi.hoisted(() => ({
  handlers: new Map(),
  reconciles: [],
}));

vi.mock('../services/apiCatalog', () => ({
  getCatalogLocalDepthStatus: vi.fn(),
}));

vi.mock('./useSocketEvent', () => ({
  useSocketEvent: vi.fn((event, handler, options = {}) => {
    if (options.enabled === false) return;
    socketState.handlers.set(event, handler);
    if (typeof options.reconcile === 'function') {
      socketState.reconciles.push(options.reconcile);
    }
  }),
}));

import { getCatalogLocalDepthStatus } from '../services/apiCatalog';
import { useLocalDepthStatus } from './useLocalDepthStatus';

beforeEach(() => {
  vi.clearAllMocks();
  socketState.handlers.clear();
  socketState.reconciles.length = 0;
  getCatalogLocalDepthStatus.mockResolvedValue({ runs: [] });
});

describe('useLocalDepthStatus', () => {
  it('hydrates active and recent runs on mount and updates live on socket events', async () => {
    getCatalogLocalDepthStatus.mockResolvedValueOnce({
      runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
    });
    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));

    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));
    expect(getCatalogLocalDepthStatus).toHaveBeenCalledWith('ing-1', expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }));

    // Ignores events for other ingredients.
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.({
        ingredientId: 'ing-other',
        mediaKey: 'front.png',
        status: 'failed',
        error: 'wrong record',
      });
    });
    expect(result.current.isRunning('front.png')).toBe(true);

    // Applies completion and notifies consumer.
    const completed = {
      ingredientId: 'ing-1',
      mediaKey: 'front.png',
      status: 'completed',
      filename: 'depth-1.png',
      check: { ok: true, reasons: [] },
    };
    act(() => {
      socketState.handlers.get('catalog:local-depth')?.(completed);
    });
    expect(result.current.isRunning('front.png')).toBe(false);
    expect(result.current.getRun('front.png')).toEqual(completed);
    expect(onCompleted).toHaveBeenCalledWith(completed);
  });

  it('reconciles missed completions and failures on reconnect or visibility return', async () => {
    getCatalogLocalDepthStatus
      .mockResolvedValueOnce({
        runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 100 }],
      })
      .mockResolvedValueOnce({
        runs: [{
          ingredientId: 'ing-1',
          mediaKey: 'front.png',
          status: 'completed',
          filename: 'depth-2.png',
          check: { ok: false, reasons: ['Too flat.'] },
          endedAt: 200,
        }],
      });

    const onCompleted = vi.fn();
    const { result } = renderHook(() => useLocalDepthStatus('ing-1', { onCompleted }));
    await waitFor(() => expect(result.current.isRunning('front.png')).toBe(true));

    await act(async () => {
      await socketState.reconciles.at(-1)?.();
    });
    expect(result.current.getRun('front.png')).toMatchObject({
      status: 'completed',
      filename: 'depth-2.png',
      check: { ok: false, reasons: ['Too flat.'] },
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
  });

  it('discards stale responses when ingredientId changes', async () => {
    let resolveFirst;
    getCatalogLocalDepthStatus
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({
        runs: [{ ingredientId: 'ing-2', mediaKey: 'side.png', status: 'failed', error: 'missing file' }],
      });

    const { result, rerender } = renderHook(({ id }) => useLocalDepthStatus(id), {
      initialProps: { id: 'ing-1' },
    });

    rerender({ id: 'ing-2' });
    await waitFor(() => expect(result.current.getRun('side.png')?.status).toBe('failed'));

    await act(async () => {
      resolveFirst({ runs: [{ ingredientId: 'ing-1', mediaKey: 'front.png', status: 'running', startedAt: 1 }] });
    });
    expect(result.current.getRun('front.png')).toBeNull();
    expect(result.current.getRun('side.png')?.status).toBe('failed');
  });
});

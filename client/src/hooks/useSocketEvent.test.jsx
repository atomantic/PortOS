import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import socket from '../services/socket';
import { useSocketEvent } from './useSocketEvent';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

function visibility(state) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => vi.restoreAllMocks());

describe('useSocketEvent', () => {
  it('delivers payloads to the latest handler and stops listeners on disable', async () => {
    const initial = vi.fn();
    const current = vi.fn();
    const reconcile = vi.fn();
    const { rerender } = renderHook(({ handler, enabled }) => {
      useSocketEvent('data:changed', handler, { enabled, reconcile });
    }, { initialProps: { handler: initial, enabled: true } });

    rerender({ handler: current, enabled: true });
    socket.emit('data:changed', { id: 'one' });
    expect(current).toHaveBeenCalledExactlyOnceWith({ id: 'one' });
    expect(initial).not.toHaveBeenCalled();

    rerender({ handler: current, enabled: false });
    await act(async () => {
      socket.emit('connect');
      socket.emit('data:changed', { id: 'two' });
    });
    expect(current).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('reconciles once on visible reconnect or tab show', async () => {
    visibility('visible');
    const reconcile = vi.fn();
    renderHook(() => useSocketEvent('data:changed', vi.fn(), { reconcile }));

    // Page's first handshake: mount-time HTTP fetches already cover it.
    socket.isInitialConnect = true;
    await act(async () => { socket.emit('connect'); });
    expect(reconcile).not.toHaveBeenCalled();
    socket.isInitialConnect = false;
    await act(async () => { socket.emit('connect'); });
    expect(reconcile).toHaveBeenCalledTimes(1);
    await act(async () => {
      visibility('hidden');
      socket.emit('connect');
    });
    expect(reconcile).toHaveBeenCalledTimes(1);
    await act(async () => {
      visibility('visible');
      visibility('visible');
      socket.emit('connect');
    });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});

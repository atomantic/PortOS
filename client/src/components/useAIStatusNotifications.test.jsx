import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// Capture ai:status handlers registered on the socket so tests can drive events.
const handlers = new Set();
vi.mock('../services/socket', () => ({
  default: {
    on: (evt, fn) => { if (evt === 'ai:status') handlers.add(fn); },
    off: (evt, fn) => { if (evt === 'ai:status') handlers.delete(fn); },
  },
}));

// Record every toast call so we can assert count + message + id.
const toastCalls = [];
const toastFn = Object.assign(
  (...args) => { toastCalls.push({ type: 'default', args }); },
  {
    error: (message, opts) => { toastCalls.push({ type: 'error', message, opts }); },
    success: (message, opts) => { toastCalls.push({ type: 'success', message, opts }); },
    loading: (message, opts) => { toastCalls.push({ type: 'loading', message, opts }); },
  }
);
vi.mock('./ui/Toast', () => ({ default: toastFn }));

const { useAIStatusNotifications } = await import('./useAIStatusNotifications.js');

function emit(event) {
  for (const fn of handlers) fn(event);
}

const errorCalls = () => toastCalls.filter(c => c.type === 'error');

beforeEach(() => {
  vi.useFakeTimers();
  handlers.clear();
  toastCalls.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useAIStatusNotifications', () => {
  it('opens zero toasts for silent ops across all five phases including slow calls', () => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      emit({ id: 'bg-1', phase: 'start', silent: true, message: 'Calling Example Provider…' });
      vi.advanceTimersByTime(10000);
      emit({ id: 'bg-1', phase: 'model:loading', silent: true, message: 'Loading model…' });
      emit({ id: 'bg-1', phase: 'model:loaded', silent: true, message: 'Model loaded' });
      emit({ id: 'bg-1', phase: 'complete', silent: true, message: 'Calling Example Provider done' });

      emit({ id: 'bg-2', phase: 'start', silent: true, message: 'Calling Example Provider…' });
      emit({ id: 'bg-2', phase: 'error', silent: true, message: 'HTTP 500 boom' });
    });

    expect(toastCalls).toEqual([]);
  });

  it('opens zero toasts for localOnly ops even when silent is false', () => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      emit({ id: 'loom-1', phase: 'start', silent: false, localOnly: true, message: 'Weaving episode…' });
      emit({ id: 'loom-1', phase: 'model:loading', silent: false, localOnly: true, message: 'Loading model…' });
      emit({ id: 'loom-1', phase: 'model:loaded', silent: false, localOnly: true, message: 'Model loaded' });
      emit({ id: 'loom-1', phase: 'complete', silent: false, localOnly: true, message: 'Done' });
      emit({ id: 'loom-2', phase: 'error', silent: false, localOnly: true, message: 'Failed' });
    });

    expect(toastCalls).toEqual([]);
  });

  it('renders loading, model-load, and completion in one updating toast for foreground ops', () => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      emit({ id: 'fg-1', phase: 'start', silent: false, message: 'Generating taste summary' });
      emit({ id: 'fg-1', phase: 'model:loading', silent: false, message: 'Loading model…' });
      emit({ id: 'fg-1', phase: 'model:loaded', silent: false, message: 'Model ready' });
      emit({ id: 'fg-1', phase: 'complete', silent: false, message: 'Generating taste summary done (1.2s)' });
    });

    expect(toastCalls).toEqual([
      { type: 'loading', message: 'Generating taste summary', opts: { id: 'fg-1', icon: '🤖' } },
      { type: 'loading', message: 'Loading model…', opts: { id: 'fg-1', icon: '📦' } },
      { type: 'loading', message: 'Model ready', opts: { id: 'fg-1', icon: '✅' } },
      { type: 'success', message: 'Generating taste summary done (1.2s)', opts: { id: 'fg-1', duration: 2500 } },
    ]);
  });

  it('toasts each foreground failure by itself with its own reason', () => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      for (const [id, message] of [['op-a', 'HTTP 500 boom'], ['op-b', 'timeout']]) {
        emit({ id, phase: 'start', silent: false, providerId: 'prov-1', providerName: 'Example Provider', message: 'Crafting question' });
        emit({ id, phase: 'error', silent: false, providerId: 'prov-1', providerName: 'Example Provider', message });
      }
    });

    expect(errorCalls().map(({ message, opts }) => [opts.id, message, opts.duration])).toEqual([
      ['op-a', 'HTTP 500 boom', 6000], ['op-b', 'timeout', 6000],
    ]);
  });

  it('ignores an orphaned complete event for a foreground op that never opened a toast', () => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      emit({ id: 'fg-orphan', phase: 'complete', silent: false, message: 'Done' });
    });

    expect(toastCalls).toEqual([]);
  });
});

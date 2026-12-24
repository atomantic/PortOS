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

describe('useAIStatusNotifications — errors', () => {
  it.each([false, true])('toasts each failure of one provider by itself with its own reason (silent: %s)', (silent) => {
    renderHook(() => useAIStatusNotifications());

    act(() => {
      for (const [id, message] of [['op-a', 'HTTP 500 boom'], ['op-b', 'timeout']]) {
        emit({ id, phase: 'start', silent, providerId: 'prov-1', providerName: 'Example Provider' });
        emit({ id, phase: 'error', silent, providerId: 'prov-1', providerName: 'Example Provider', message });
      }
    });

    expect(errorCalls().map(({ message, opts }) => [opts.id, message, opts.duration])).toEqual([
      ['op-a', 'HTTP 500 boom', 6000], ['op-b', 'timeout', 6000],
    ]);
  });
});

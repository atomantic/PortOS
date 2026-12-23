import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const handlers = new Map();
const emitted = [];
vi.mock('../services/socket', () => ({
  default: {
    connected: true,
    on: (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
    },
    off: (event, fn) => { handlers.get(event)?.delete(fn); },
    emit: (event, payload) => { emitted.push([event, payload]); },
  },
}));

const toast = vi.hoisted(() => {
  const fn = vi.fn();
  fn.error = vi.fn();
  fn.success = vi.fn();
  return fn;
});
vi.mock('./ui/Toast', () => ({ default: toast }));

const { useErrorNotifications } = await import('./useErrorNotifications.js');
const { isDatabaseUnavailable, resetDatabaseStatus } = await import('../services/databaseStatus.js');

const fire = (event, payload) => act(() => {
  for (const fn of [...(handlers.get(event) || [])]) fn(payload);
});

beforeEach(() => {
  handlers.clear();
  emitted.length = 0;
  toast.mockClear();
  toast.error.mockClear();
  toast.success.mockClear();
  resetDatabaseStatus();
});
afterEach(cleanup);

describe('useErrorNotifications reconnect (#8110)', () => {
  it('re-emits errors:subscribe on every socket reconnect', () => {
    renderHook(() => useErrorNotifications());
    expect(emitted.filter(([e]) => e === 'errors:subscribe')).toHaveLength(1);

    fire('connect');
    fire('connect');
    // Mounted while already connected (socket.connected: true), so both
    // 'connect' events are genuine reconnects.
    expect(emitted.filter(([e]) => e === 'errors:subscribe')).toHaveLength(3);
  });

  it('keeps surfacing server errors as toasts after a reconnect', () => {
    renderHook(() => useErrorNotifications());
    fire('connect');

    fire('error:notified', { code: 'SOMETHING_FAILED', message: 'Something failed', severity: 'error' });
    expect(toast.error).toHaveBeenCalledWith('Something failed', expect.any(Object));
  });

  it('leaves title-logo errors to the initiating Pipeline action', () => {
    renderHook(() => useErrorNotifications());
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fire('error:notified', {
        code: 'INTERNAL_ERROR',
        message: 'Invalid JSON in AI response',
        severity: 'error',
        context: { source: 'pipeline-title-logo-request' },
      });
      expect(toast.error).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Invalid JSON in AI response'));
    } finally {
      log.mockRestore();
    }
  });

  it('routes DATABASE_UNAVAILABLE socket events to shared database status without showing a toast', () => {
    renderHook(() => useErrorNotifications());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      fire('error:notified', {
        code: 'DATABASE_UNAVAILABLE',
        message: 'PostgreSQL is not reachable',
        severity: 'error',
      });
      expect(isDatabaseUnavailable()).toBe(true);
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('DATABASE_UNAVAILABLE'));
    } finally {
      warn.mockRestore();
    }
  });

  it('unsubscribes on unmount', () => {
    const { unmount } = renderHook(() => useErrorNotifications());
    unmount();
    expect(emitted.some(([e]) => e === 'errors:unsubscribe')).toBe(true);
  });
});

import {
  describe, it, expect, vi, beforeEach, afterEach,
} from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

// Mock the socket singleton so the test can drive the 'connect' handlers the
// hook registers and observe the subscribe/unsubscribe emits.
const handlers = new Map();
const emitted = [];
const socketState = { connected: false, isInitialConnect: false };
vi.mock('../services/socket', () => ({
  default: {
    get connected() { return socketState.connected; },
    get isInitialConnect() { return socketState.isInitialConnect; },
    on: (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
    },
    off: (event, fn) => { handlers.get(event)?.delete(fn); },
    emit: (event, payload) => { emitted.push([event, payload]); },
  },
}));

const { useSocketSubscription } = await import('./useSocketSubscription.js');

const fire = (event, payload) => act(() => {
  for (const fn of [...(handlers.get(event) || [])]) fn(payload);
});

beforeEach(() => {
  handlers.clear();
  emitted.length = 0;
  socketState.connected = false;
  socketState.isInitialConnect = false;
});
afterEach(cleanup);

describe('useSocketSubscription', () => {
  it('subscribes once at mount and RE-SUBSCRIBES on every reconnect', () => {
    // The server rebuilds an empty per-socket subscriber Set on reconnect
    // (server/services/socket.js registerSubscriber), so a one-shot emit at
    // mount goes permanently dead the first time it fires (#8110).
    renderHook(() => useSocketSubscription('notifications'));
    expect(emitted.filter(([e]) => e === 'notifications:subscribe')).toHaveLength(1);

    fire('connect');
    fire('connect');
    expect(emitted.filter(([e]) => e === 'notifications:subscribe')).toHaveLength(3);
  });

  it('skips onResubscribe on the page\'s first connect but still subscribes', () => {
    // The initial handshake races the mount-time HTTP fetches, so refetching
    // on it only doubles every cold-load GET (#24339). The room subscribe
    // must still be emitted; a later reconnect refetches once.
    const onResubscribe = vi.fn();
    renderHook(() => useSocketSubscription('loops', { onResubscribe }));

    socketState.isInitialConnect = true;
    fire('connect');
    expect(onResubscribe).not.toHaveBeenCalled();
    expect(emitted.filter(([e]) => e === 'loops:subscribe')).toHaveLength(2);

    socketState.isInitialConnect = false;
    fire('connect');
    expect(onResubscribe).toHaveBeenCalledTimes(1);
  });

  it('calls onResubscribe on every reconnect when mounted while already connected', () => {
    socketState.connected = true;
    const onResubscribe = vi.fn();
    renderHook(() => useSocketSubscription('errors', { onResubscribe }));

    fire('connect');
    fire('connect');
    expect(onResubscribe).toHaveBeenCalledTimes(2);
  });

  it('always calls the CURRENT onResubscribe, not the one from first render', () => {
    const first = vi.fn();
    const second = vi.fn();
    socketState.connected = true;
    const { rerender } = renderHook(
      ({ onResubscribe }) => useSocketSubscription('errors', { onResubscribe }),
      { initialProps: { onResubscribe: first } }
    );
    rerender({ onResubscribe: second });

    fire('connect');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes only when the LAST consumer of a namespace unmounts', () => {
    const a = renderHook(() => useSocketSubscription('instances'));
    const b = renderHook(() => useSocketSubscription('instances'));

    // One subscribe for the namespace, not two.
    expect(emitted.filter(([e]) => e === 'instances:subscribe')).toHaveLength(1);

    a.unmount();
    expect(emitted.some(([e]) => e === 'instances:unsubscribe')).toBe(false);

    b.unmount();
    expect(emitted.filter(([e]) => e === 'instances:unsubscribe')).toHaveLength(1);
  });

  it('resubscribing after the last consumer unmounts starts a fresh subscription', () => {
    const first = renderHook(() => useSocketSubscription('cos'));
    first.unmount();
    expect(emitted.filter(([e]) => e === 'cos:subscribe')).toHaveLength(1);
    expect(emitted.filter(([e]) => e === 'cos:unsubscribe')).toHaveLength(1);

    renderHook(() => useSocketSubscription('cos'));
    expect(emitted.filter(([e]) => e === 'cos:subscribe')).toHaveLength(2);
  });

  it('emits a payload consumer\'s mode at mount, on every reconnect, and its release at unmount', () => {
    // ChiefOfStaff: the cos room is already held by Layout's toast hooks, so
    // the refcount alone would never tell the server about the page's
    // task-list mode — the mode is per server-side socket and outlives the
    // page, so it must be released explicitly when the page goes away.
    const cosSubscribes = () => emitted.filter(([e]) => e === 'cos:subscribe').map(([, p]) => p);
    const layout = renderHook(() => useSocketSubscription('cos'));
    const page = renderHook(() => useSocketSubscription('cos', {
      payload: { taskLists: 'invalidate' }, releasePayload: { taskLists: 'full' },
    }));
    expect(cosSubscribes()).toEqual([undefined, { taskLists: 'invalidate' }]);

    fire('connect');
    // Bare resubscribe first, then the mode on top of it.
    expect(cosSubscribes().slice(2)).toEqual([undefined, { taskLists: 'invalidate' }]);

    page.unmount();
    expect(cosSubscribes().at(-1)).toEqual({ taskLists: 'full' });
    expect(emitted.some(([e]) => e === 'cos:unsubscribe')).toBe(false);

    fire('connect');
    expect(cosSubscribes().at(-1)).toBeUndefined();
    layout.unmount();
    expect(emitted.filter(([e]) => e === 'cos:unsubscribe')).toHaveLength(1);
  });

  it('releases a payload consumer\'s mode before the final unsubscribe', () => {
    const { unmount } = renderHook(() => useSocketSubscription('cos', {
      payload: { taskLists: 'invalidate' }, releasePayload: { taskLists: 'full' },
    }));
    unmount();
    expect(emitted.slice(-2)).toEqual([['cos:subscribe', { taskLists: 'full' }], ['cos:unsubscribe', undefined]]);
  });

  it('drops its connect listener once the last consumer unmounts', () => {
    const { unmount } = renderHook(() => useSocketSubscription('agents'));
    expect(handlers.get('connect')?.size ?? 0).toBe(1);
    unmount();
    expect(handlers.get('connect')?.size ?? 0).toBe(0);
  });
});

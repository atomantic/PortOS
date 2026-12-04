import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createSubscriberRegistry, registerDefaultSubscribers } from './subscribers.js';

function makeEmitterSocket(id = 'sock-1', { connected = true, isPeer = false } = {}) {
  const emitter = new EventEmitter();
  const emitted = [];
  return Object.assign(emitter, {
    id,
    connected,
    isPeer,
    emitted,
    trigger(event, ...args) {
      EventEmitter.prototype.emit.call(this, event, ...args);
    },
    emit(event, ...args) {
      emitted.push([event, ...args]);
    },
  });
}

describe('createSubscriberRegistry', () => {
  it('tracks external and dynamic sets and cleans every set automatically on disconnect', () => {
    const sharedCommandSet = new Set();
    const registry = createSubscriberRegistry({ command: sharedCommandSet });
    const socket = makeEmitterSocket('s1');

    registry.add('command', socket);
    registry.add('cos', socket);
    registry.add('beeper', socket);

    expect(sharedCommandSet.has(socket)).toBe(true);
    expect(registry.size('cos')).toBe(1);
    expect(registry.size('beeper')).toBe(1);
    // Only one disconnect listener is attached per socket regardless of set count.
    expect(socket.listenerCount('disconnect')).toBe(1);

    socket.trigger('disconnect');

    expect(sharedCommandSet.has(socket)).toBe(false);
    expect(registry.size('command')).toBe(0);
    expect(registry.size('cos')).toBe(0);
    expect(registry.size('beeper')).toBe(0);
  });

  it('broadcasts to connected sockets and lazily prunes disconnected ones', () => {
    const registry = createSubscriberRegistry();
    const alive = makeEmitterSocket('alive', { connected: true });
    const stale = makeEmitterSocket('stale', { connected: false });

    registry.add('loops', alive);
    registry.add('loops', stale);

    registry.broadcast('loops', 'loop:updated', { id: 'loop-1' });

    expect(alive.emitted).toEqual([['loop:updated', { id: 'loop-1' }]]);
    expect(stale.emitted).toEqual([]);
    expect(registry.size('loops')).toBe(1);
    expect(registry.size('unknown')).toBe(0);
  });

  it('supports per-socket broadcastEach while pruning disconnected sockets', () => {
    const registry = createSubscriberRegistry();
    const compact = makeEmitterSocket('compact', { connected: true });
    compact.cosTaskLists = 'invalidate';
    const full = makeEmitterSocket('full', { connected: true });
    const stale = makeEmitterSocket('stale', { connected: false });

    registry.add('cos', compact);
    registry.add('cos', full);
    registry.add('cos', stale);

    const visited = [];
    registry.broadcastEach('cos', (socket) => {
      visited.push(socket.id);
      socket.emit('cos:tasks:changed', socket.cosTaskLists === 'invalidate' ? { invalidated: true } : { full: true });
    });

    expect(visited).toEqual(['compact', 'full']);
    expect(compact.emitted).toEqual([['cos:tasks:changed', { invalidated: true }]]);
    expect(full.emitted).toEqual([['cos:tasks:changed', { full: true }]]);
    expect(registry.size('cos')).toBe(2);
  });
});

describe('registerDefaultSubscribers', () => {
  it('routes peer and operator cos subscriptions separately and cleans up on disconnect', () => {
    const registry = createSubscriberRegistry();
    const operator = makeEmitterSocket('operator', { isPeer: false });
    const peer = makeEmitterSocket('peer', { isPeer: true });
    const isPeerSocket = (s) => s.isPeer;

    registerDefaultSubscribers(operator, registry, isPeerSocket);
    registerDefaultSubscribers(peer, registry, isPeerSocket);

    operator.trigger('cos:subscribe', { taskLists: 'invalidate' });
    operator.trigger('beeper:subscribe');
    peer.trigger('cos:subscribe', { taskLists: 'invalid-value' });

    expect(operator.cosTaskLists).toBe('invalidate');
    expect(peer.cosTaskLists).toBeUndefined();
    expect(registry.size('cos')).toBe(1);
    expect(registry.size('peerCos')).toBe(1);
    expect(registry.size('beeper')).toBe(1);
    expect(operator.emitted).toEqual([['cos:subscribed'], ['beeper:subscribed']]);
    expect(peer.emitted).toEqual([['cos:subscribed']]);

    operator.trigger('beeper:unsubscribe');
    expect(registry.size('beeper')).toBe(0);
    expect(operator.emitted.at(-1)).toEqual(['beeper:unsubscribed']);

    // Disconnecting removes both operator and peer from their respective sets automatically.
    operator.trigger('disconnect');
    peer.trigger('disconnect');
    expect(registry.size('cos')).toBe(0);
    expect(registry.size('peerCos')).toBe(0);
  });

  it('does not attach duplicate disconnect listeners when trackDisconnect runs before subscribe', () => {
    const registry = createSubscriberRegistry();
    const onSpy = vi.fn();
    const listeners = new Map();
    const socket = {
      id: 'single-handler-socket',
      connected: true,
      on(event, fn) {
        onSpy(event);
        listeners.set(event, fn);
      },
      emit: vi.fn(),
    };

    registerDefaultSubscribers(socket, registry, () => false);
    const disconnectCallsBefore = onSpy.mock.calls.filter(([e]) => e === 'disconnect').length;
    expect(disconnectCallsBefore).toBe(1);

    listeners.get('cos:subscribe')?.();
    listeners.get('errors:subscribe')?.();
    const disconnectCallsAfter = onSpy.mock.calls.filter(([e]) => e === 'disconnect').length;
    expect(disconnectCallsAfter).toBe(1);
  });
});

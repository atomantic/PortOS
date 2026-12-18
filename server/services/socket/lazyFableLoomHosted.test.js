import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => ({ authenticate: vi.fn(), onConnection: vi.fn(), factory: vi.fn(), fail: false }));
vi.mock('../../sockets/fableLoomHosted.js', () => {
  if (loaded.fail) throw new Error('boom');
  return {
    createFableLoomHostedHandlers: (...args) => {
      loaded.factory(...args);
      return { authenticate: loaded.authenticate, onConnection: loaded.onConnection };
    },
  };
});

const { registerLazyFableLoomHostedNamespace } = await import('./lazyFableLoomHosted.js');

function fakeNamespace() {
  const ns = new EventEmitter();
  ns.middleware = [];
  ns.use = (fn) => ns.middleware.push(fn);
  return ns;
}

describe('registerLazyFableLoomHostedNamespace', () => {
  beforeEach(() => {
    loaded.authenticate.mockReset().mockImplementation((_socket, next) => next());
    loaded.onConnection.mockReset();
    loaded.factory.mockReset();
  });

  it('mounts the namespace without loading the handlers', () => {
    const ns = fakeNamespace();
    const io = { of: vi.fn(() => ns) };
    expect(registerLazyFableLoomHostedNamespace(io)).toBe(ns);
    expect(io.of).toHaveBeenCalledWith('/fableloom-hosted');
    expect(loaded.factory).not.toHaveBeenCalled();
  });

  it('runs the real handshake gate for the first guest, then hands the socket to the connection handler', async () => {
    const ns = fakeNamespace();
    const io = { of: () => ns };
    registerLazyFableLoomHostedNamespace(io);
    const socket = { id: 'guest-1' };
    const next = vi.fn();
    ns.middleware[0](socket, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalledWith());
    expect(loaded.authenticate).toHaveBeenCalledExactlyOnceWith(socket, next);
    expect(loaded.factory).toHaveBeenCalledExactlyOnceWith(io, ns);
    ns.emit('connection', socket);
    expect(loaded.onConnection).toHaveBeenCalledExactlyOnceWith(socket);
  });

  it('refuses a handshake the gate refuses and loads the handlers once', async () => {
    const ns = fakeNamespace();
    registerLazyFableLoomHostedNamespace({ of: () => ns });
    loaded.authenticate.mockImplementation((_socket, next) => next(new Error('HOSTED_SESSION_UNAUTHORIZED')));
    const nexts = [vi.fn(), vi.fn()];
    ns.middleware[0]({}, nexts[0]);
    ns.middleware[0]({}, nexts[1]);
    await vi.waitFor(() => expect(nexts[1]).toHaveBeenCalled());
    expect(nexts[0].mock.calls[0][0].message).toBe('HOSTED_SESSION_UNAUTHORIZED');
    expect(loaded.factory).toHaveBeenCalledTimes(1);
  });

  it('ignores an io without namespaces', () => {
    expect(registerLazyFableLoomHostedNamespace(null)).toBeNull();
  });
});

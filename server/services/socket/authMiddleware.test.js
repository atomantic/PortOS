import { afterEach, describe, expect, it, vi } from 'vitest';
import { PEER_INSTANCE_HEADER } from '../../lib/peer/peerHttpClient.js';
import { authEvents } from '../auth.js';
import {
  isPeerSocket,
  PEER_RELAY_ALLOWED_EVENTS,
  registerAuthRevocationHandler,
} from './authMiddleware.js';

describe('isPeerSocket', () => {
  const peerHeaderKey = PEER_INSTANCE_HEADER.toLowerCase();

  it('classifies peer and basic auth methods as peer sockets', () => {
    expect(isPeerSocket({ data: { portosAuthMethod: 'peer' }, handshake: { headers: {} } })).toBe(true);
    expect(isPeerSocket({ data: { portosAuthMethod: 'basic' }, handshake: { headers: {} } })).toBe(true);
  });

  it('classifies password-free peer-identified sockets as peer, but never operator sessions', () => {
    expect(isPeerSocket({
      data: {},
      handshake: { headers: { [peerHeaderKey]: 'peer-example' } },
    })).toBe(true);

    expect(isPeerSocket({
      data: { portosAuthMethod: 'session' },
      handshake: { headers: { [peerHeaderKey]: 'peer-example' } },
    })).toBe(false);

    expect(isPeerSocket({ data: {}, handshake: { headers: {} } })).toBe(false);
  });
});

describe('PEER_RELAY_ALLOWED_EVENTS', () => {
  it('restricts peer relays strictly to cos and peer:sync subscribe/unsubscribe events', () => {
    expect([...PEER_RELAY_ALLOWED_EVENTS].sort()).toEqual([
      'cos:subscribe',
      'cos:unsubscribe',
      'peer:sync:subscribe',
      'peer:sync:unsubscribe',
    ]);
  });
});

describe('registerAuthRevocationHandler', () => {
  afterEach(() => {
    authEvents.removeAllListeners('sessions:revoked-all');
    authEvents.removeAllListeners('sessions:revoked');
  });

  it('disconnects all sockets on sessions:revoked-all', () => {
    const disconnectSockets = vi.fn();
    registerAuthRevocationHandler({ disconnectSockets, sockets: { sockets: new Map() } });

    authEvents.emit('sessions:revoked-all');
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('disconnects only matching sessions and continues when one disconnect throws', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kept = { data: { portosSessionId: 'keep-1' }, disconnect: vi.fn() };
    const failing = {
      data: { portosSessionId: 'rev-1' },
      disconnect: vi.fn(() => { throw new Error('socket closed'); }),
    };
    const revoked = { data: { portosSessionId: 'rev-2' }, disconnect: vi.fn() };

    registerAuthRevocationHandler({
      disconnectSockets: vi.fn(),
      sockets: { sockets: new Map([['a', kept], ['b', failing], ['c', revoked]]) },
    });

    authEvents.emit('sessions:revoked', ['rev-1', 'rev-2']);

    expect(kept.disconnect).not.toHaveBeenCalled();
    expect(failing.disconnect).toHaveBeenCalledWith(true);
    expect(revoked.disconnect).toHaveBeenCalledWith(true);
    expect(errSpy).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});

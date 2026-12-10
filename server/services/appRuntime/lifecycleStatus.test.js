import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('node:net', () => ({ connect }));

import { readAppLifecycleStatus } from './lifecycleStatus.js';

const app = { lifecycle: { statusPort: 9000 } };
function simulateLoopback(errors) {
  const sockets = [];
  connect.mockImplementation(({ host }) => {
    const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() });
    sockets.push(socket);
    queueMicrotask(() => socket.emit('error', Object.assign(new Error(errors[host]), { code: errors[host] })));
    return socket;
  });
  return sockets;
}

describe('local app status', () => {
  beforeEach(() => { connect.mockReset(); });

  it('can conclude stopped from IPv4 when IPv6 loopback is disabled', async () => {
    const sockets = simulateLoopback({ '127.0.0.1': 'ECONNREFUSED', '::1': 'ENETUNREACH' });
    expect(await readAppLifecycleStatus(app)).toBe('stopped');
    expect(connect.mock.calls).toEqual([[{ host: '127.0.0.1', port: 9000 }], [{ host: '::1', port: 9000 }]]);
    for (const socket of sockets) {
      expect(socket.setTimeout).toHaveBeenCalledWith(500, expect.any(Function));
      expect(socket.destroy).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ['127.0.0.1', 'ENETUNREACH'], ['::1', 'EACCES'], ['::1', 'ETIMEDOUT'],
  ])('keeps uncertain probes on %s (%s) unknown', async (host, error) => {
    simulateLoopback({ '127.0.0.1': 'ECONNREFUSED', '::1': 'ECONNREFUSED', [host]: error });
    expect(await readAppLifecycleStatus(app)).toBe('unknown');
  });
});

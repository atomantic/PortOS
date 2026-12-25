import { describe, it, expect } from 'vitest';
import net from 'node:net';
import { isPortReachable } from './connectivity.js';

// Spin up a real loopback TCP server so the "connects" path is exercised
// deterministically without relying on external hosts.
function listenOnEphemeralPort() {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.end());
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

describe('isPortReachable', () => {
  it('resolves true only while something is actually listening on the port', async () => {
    const { server, port } = await listenOnEphemeralPort();
    await expect(isPortReachable({ port })).resolves.toBe(true);
    await new Promise((resolve) => server.close(resolve));
    await expect(isPortReachable({ port })).resolves.toBe(false);
  });

  it('never rejects, and refuses an out-of-range port without dialing', async () => {
    await expect(isPortReachable({ port: 0 })).resolves.toBe(false);
    await expect(isPortReachable({ port: 70_000 })).resolves.toBe(false);
    await expect(isPortReachable()).resolves.toBe(false);
  });
});

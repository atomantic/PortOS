// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { io } from '../../../server/lib/realtime/client.js';
import { startRealtimeServer } from '../../test/fixtures/realtimeServer.js';

function maskClientFrame(opcode, payload = Buffer.alloc(0)) {
  const data = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const mask = randomBytes(4);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function readServerFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  if (buf.length < offset + len) return null;
  return {
    opcode,
    payload: buf.subarray(offset, offset + len),
    rest: buf.subarray(offset + len),
  };
}

describe('realtimeServer native RFC 6455 test fixture', () => {
  it('imports zero third-party packages', () => {
    const fixturePath = fileURLToPath(new URL('../../test/fixtures/realtimeServer.js', import.meta.url));
    const source = readFileSync(fixturePath, 'utf8');
    const specifiers = [...source.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier.startsWith('node:') || specifier.startsWith('.')).toBe(true);
    }
  });

  it('handles 7-bit and 16-bit payloads over native WebSocket and cleans up sessions on disconnect', async () => {
    const largeToken = 't'.repeat(260);
    const largePayload = 'p'.repeat(300);
    const server = await startRealtimeServer((auth, emit) => {
      emit('echo', { token: auth.token, body: largePayload });
    });
    const socket = io(`${server.url}/test-nsp`, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token: largeToken },
    });
    try {
      const received = await new Promise((resolve, reject) => {
        socket.once('echo', resolve);
        socket.once('connect_error', reject);
      });
      expect(received).toEqual({ token: largeToken, body: largePayload });
      expect([...server.sessions.values()]).toEqual([{ token: largeToken }]);

      const disconnected = new Promise((resolve) => socket.once('disconnect', resolve));
      socket.disconnect();
      await disconnected;

      await vi.waitFor(() => expect(server.sessions.size).toBe(0));
    } finally {
      socket.disconnect();
      await server.close();
    }
  });

  it('answers masked ping frames with pong and echoes close frames', async () => {
    const server = await startRealtimeServer(() => {});
    const { port } = new URL(server.url);
    const raw = createConnection({ host: '127.0.0.1', port: Number(port) });
    try {
      let buf = Buffer.alloc(0);
      const frames = [];
      let upgraded = false;

      const waitFor = (predicate) => new Promise((resolve, reject) => {
        if (predicate()) { resolve(); return; }
        const onData = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (!upgraded) {
            const sep = buf.indexOf('\r\n\r\n');
            if (sep === -1) return;
            expect(buf.subarray(0, sep).toString('utf8')).toContain('101 Switching Protocols');
            buf = buf.subarray(sep + 4);
            upgraded = true;
          }
          let frame;
          while ((frame = readServerFrame(buf))) {
            frames.push({ opcode: frame.opcode, payload: Buffer.from(frame.payload) });
            buf = frame.rest;
          }
          if (predicate()) {
            raw.off('data', onData);
            raw.off('error', onError);
            resolve();
          }
        };
        const onError = (err) => {
          raw.off('data', onData);
          reject(err);
        };
        raw.on('data', onData);
        raw.once('error', onError);
      });

      const key = randomBytes(16).toString('base64');
      raw.write(
        'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n'
        + `Host: 127.0.0.1:${port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n',
      );

      // Server sends Engine.IO open text frame immediately after 101 upgrade.
      await waitFor(() => frames.length >= 1);
      expect(frames[0].opcode).toBe(0x1);
      expect(frames[0].payload.toString('utf8')).toMatch(/^0\{/);

      // Masked ping -> unmasked pong echoing payload.
      raw.write(maskClientFrame(0x9, 'heartbeat'));
      await waitFor(() => frames.some((f) => f.opcode === 0xA));
      const pong = frames.find((f) => f.opcode === 0xA);
      expect(pong.payload.toString('utf8')).toBe('heartbeat');

      // Masked close -> server echoes close status code and ends socket.
      const closeBody = Buffer.alloc(2);
      closeBody.writeUInt16BE(1000, 0);
      const closed = new Promise((resolve) => raw.once('end', resolve));
      raw.write(maskClientFrame(0x8, closeBody));
      await waitFor(() => frames.some((f) => f.opcode === 0x8));
      const closeFrame = frames.find((f) => f.opcode === 0x8);
      expect(closeFrame.payload.readUInt16BE(0)).toBe(1000);
      await closed;
    } finally {
      raw.destroy();
      await server.close();
    }
  });
});

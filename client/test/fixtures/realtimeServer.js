import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  createSocketDecoder, decodeEnginePacket, encodeEnginePacket, encodeSocketPacket, PacketType,
} from '../../../server/lib/realtime/protocol.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function writeFrame(socket, opcode, payload) {
  if (!socket.destroyed && socket.writable) socket.write(encodeFrame(opcode, payload));
}

// Minimal RFC 6455 loopback helper so client tests import zero third-party WebSocket deps.
function attachFrameReader(socket, head, onMessage, onClose) {
  let buf = Buffer.alloc(0);
  let fragments = [];

  const drain = (chunk) => {
    if (!chunk.length) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      const end = offset + maskLen + len;
      if (buf.length < end) break;
      const payload = Buffer.allocUnsafe(len);
      if (masked) {
        for (let i = 0; i < len; i++) payload[i] = buf[offset + 4 + i] ^ buf[offset + (i & 3)];
      } else {
        buf.copy(payload, 0, offset, offset + len);
      }
      buf = buf.length === end ? Buffer.alloc(0) : buf.subarray(end);
      if (opcode === 0x8) {
        writeFrame(socket, 0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
        socket.end();
        onClose();
        return;
      }
      if (opcode === 0x9) {
        writeFrame(socket, 0xA, payload);
      } else if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) fragments = [];
        if (fin) {
          const full = fragments.length ? Buffer.concat([...fragments, payload]) : payload;
          fragments = [];
          onMessage(full.toString('utf8'));
        } else {
          fragments.push(payload);
        }
      }
    }
  };

  socket.on('data', drain);
  socket.on('close', onClose);
  if (head?.length) drain(head);
}

export async function startRealtimeServer(onConnect) {
  const server = createServer((_req, res) => res.writeHead(426).end());
  const sockets = new Set();
  const sessions = new Map();
  let nextId = 0;

  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.destroy();
      return;
    }
    const id = String(++nextId);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      sessions.delete(id);
    };
    socket.setNoDelay(true);
    socket.on('error', () => {
      socket.destroy();
      cleanup();
    });

    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    const decoder = createSocketDecoder();
    const sendText = (text) => writeFrame(socket, 0x1, text);
    const send = (packet) => {
      for (const data of encodeSocketPacket(packet)) sendText(encodeEnginePacket({ type: 'message', data }));
    };
    sendText(encodeEnginePacket({
      type: 'open',
      data: JSON.stringify({ sid: id, upgrades: [], pingInterval: 60_000, pingTimeout: 10_000, maxPayload: 1_000_000 }),
    }));
    attachFrameReader(
      socket,
      head,
      (text) => {
        const enginePacket = decodeEnginePacket(text);
        if (enginePacket.type !== 'message') return;
        const packet = decoder.add(enginePacket.data);
        if (packet?.type === PacketType.DISCONNECT) sessions.delete(id);
        if (packet?.type !== PacketType.CONNECT) return;
        const { nsp, data: auth } = packet;
        sessions.set(id, auth);
        send({ type: PacketType.CONNECT, nsp, data: { sid: id } });
        onConnect(auth, (event, payload) => send({ type: PacketType.EVENT, nsp, data: [event, payload] }));
      },
      cleanup,
    );
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    sessions,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

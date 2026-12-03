import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import {
  createSocketDecoder, decodeEnginePacket, encodeEnginePacket, encodeSocketPacket, PacketType,
} from '../../../server/lib/realtime/protocol.js';

// The client CI job only installs client dependencies, including Happy DOM's ws.
export async function startRealtimeServer(onConnect) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let nextId = 0;
  const sessions = new Map();
  server.on('connection', (ws) => {
    const id = String(++nextId);
    const decoder = createSocketDecoder();
    const send = (packet) => {
      for (const data of encodeSocketPacket(packet)) ws.send(encodeEnginePacket({ type: 'message', data }));
    };
    ws.send(encodeEnginePacket({
      type: 'open',
      data: JSON.stringify({ sid: id, upgrades: [], pingInterval: 60_000, pingTimeout: 10_000, maxPayload: 1_000_000 }),
    }));
    ws.on('message', (frame) => {
      const enginePacket = decodeEnginePacket(frame.toString());
      if (enginePacket.type !== 'message') return;
      const packet = decoder.add(enginePacket.data);
      if (packet?.type === PacketType.DISCONNECT) sessions.delete(id);
      if (packet?.type !== PacketType.CONNECT) return;
      const { nsp, data: auth } = packet;
      sessions.set(id, auth);
      send({ type: PacketType.CONNECT, nsp, data: { sid: id } });
      onConnect(auth, (event, payload) => send({ type: PacketType.EVENT, nsp, data: [event, payload] }));
    });
    ws.on('close', () => sessions.delete(id));
  });
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    sessions,
    close: () => {
      for (const ws of server.clients) ws.terminate();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

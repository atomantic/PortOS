import { createServer } from 'node:http';
import { Server } from '../../../server/lib/realtime/server.js';

// The client runner can start a real server through this Node-only test fixture.
export async function startRealtimeServer() {
  const http = createServer();
  const server = new Server(http);
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${http.address().port}` };
}

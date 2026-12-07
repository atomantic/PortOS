import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createWorldConnection } from './eidoverseWorldConnection.js';

const sid = 'c'.repeat(64);

describe('owner-session world connection', () => {
  let server, upgrade, joined;
  beforeEach(async () => {
    upgrade = null;
    joined = new Promise((resolve) => {
      server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      server.on('connection', (socket, req) => {
        upgrade = req.headers;
        socket.once('message', (raw) => resolve(JSON.parse(raw.toString())));
      });
    });
    await new Promise((resolve) => server.once('listening', resolve));
    vi.stubEnv('EIDOVERSE_WS_URL', `ws://127.0.0.1:${server.address().port}/ws`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });

  it('presents the sign-in cookie as a native client and joins without an agent token', async () => {
    const connection = createWorldConnection({ world: 'garden', id: 'Ada', avatar: 'robot', v4: true, ownerSession: sid });
    const join = await joined;
    expect(upgrade.cookie).toBe(`ew_sess=${sid}`);
    expect(upgrade.origin).toBeUndefined();
    expect(join).toMatchObject({ type: 'join', world: 'garden', replica: true, hello: expect.any(Object) });
    expect(join).not.toHaveProperty('agentToken');
    expect(JSON.stringify(join)).not.toContain(sid);
    await connection.close();
  });

  it('refuses to send the sign-in to a non-loopback endpoint', () => {
    vi.stubEnv('EIDOVERSE_WS_URL', 'wss://192.0.2.10/ws');
    expect(() => createWorldConnection({ world: 'garden', id: 'Ada', v4: true, ownerSession: sid }))
      .toThrow(expect.objectContaining({ code: 'EIDOVERSE_OWNER_SESSION_TRANSPORT' }));
    expect(upgrade).toBeNull();
  });
});

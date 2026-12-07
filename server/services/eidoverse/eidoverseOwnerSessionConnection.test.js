import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

const managed = vi.hoisted(() => ({ port: 0 }));
vi.mock('./eidoverse.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, get EIDOVERSE_PORT() { return managed.port; } };
});

const { createWorldConnection, trackPresence } = await import('./eidoverseWorldConnection.js');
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
    managed.port = server.address().port;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });

  it('presents the sign-in cookie to the managed runtime as a native client, without an agent token', async () => {
    const connection = createWorldConnection({ world: 'garden', id: 'Ada', avatar: 'robot', v4: true, ownerSession: sid, spectate: true });
    const join = await joined;
    expect(upgrade.cookie).toBe(`ew_sess=${sid}`);
    expect(upgrade.origin).toBeUndefined();
    expect(join).toMatchObject({ type: 'join', world: 'garden', replica: true, spectate: true, hello: expect.any(Object) });
    expect(join).not.toHaveProperty('agentToken');
    expect(JSON.stringify(join)).not.toContain(sid);
    await connection.close();
  });

  it.each(['wss://192.0.2.10/ws', `ws://localhost:${1}/ws`])('never sends the sign-in to a configured custom endpoint (%s)', (url) => {
    vi.stubEnv('EIDOVERSE_WS_URL', url);
    expect(() => createWorldConnection({ world: 'garden', id: 'Ada', v4: true, ownerSession: sid }))
      .toThrow(expect.objectContaining({ code: 'EIDOVERSE_OWNER_SESSION_TRANSPORT' }));
    expect(upgrade).toBeNull();
  });
});

describe('presence tracking by actor', () => {
  it('follows the snapshot, arrivals and departures', () => {
    const present = new Map();
    trackPresence(present, { type: 'snapshot', present: [{ id: 'Ada', actorId: 'u-ada' }, { id: 'Guest' }] });
    expect([...present.values()]).toEqual(['u-ada']);
    trackPresence(present, { type: 'arrive', id: 'Bo', actorId: 'u-bo' });
    trackPresence(present, { type: 'leave', id: 'Ada' });
    expect([...present.values()]).toEqual(['u-bo']);
  });
});

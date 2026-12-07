import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

const managed = vi.hoisted(() => ({ port: 0 }));
vi.mock('./eidoverse.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, get EIDOVERSE_PORT() { return managed.port; } };
});

const { createWorldConnection, grantHumanOwner, trackPresence } = await import('./eidoverseWorldConnection.js');
describe('name-account world connection', () => {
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

  it('joins as the named account with no agent credential or cookie', async () => {
    vi.stubEnv('PORTOS_EIDOVERSE_AGENT_TOKEN', `portos-resident-1.${'a'.repeat(64)}`);
    const connection = createWorldConnection({ world: 'garden', id: 'Ada', avatar: 'robot', v4: true, asName: true, spectate: true });
    const join = await joined;
    expect(upgrade.cookie).toBeUndefined();
    expect(join).toMatchObject({ type: 'join', world: 'garden', id: 'Ada', account: 'Ada', replica: true, spectate: true, hello: expect.any(Object) });
    expect(join).not.toHaveProperty('agentToken');
    await connection.close();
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

describe('granting the configured human Owner from the resident presence', () => {
  const config = { world: 'garden', cos: { id: 'Vesper' }, human: { name: 'Ada', avatar: 'robot' } };
  const presence = (roles = {}) => ({
    getReplica: () => ({ actor: 'u-resident', entities: {}, roles }),
    request: vi.fn(async () => ({ ok: true })),
  });
  const probeAs = (snapshot) => {
    const probe = { waitForSnapshot: vi.fn(async () => snapshot), close: vi.fn(async () => {}) };
    return { probe, connect: vi.fn(() => probe) };
  };
  const named = { actor: 'u-ada', yourRights: { role: 'builder' } };

  it('looks up the human as a spectator and grants that actor Owner', async () => {
    const connection = presence();
    const { probe, connect } = probeAs(named);
    expect(await grantHumanOwner(connection, config, { connect, component: () => null })).toBe('granted');
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ world: 'garden', id: 'Ada', v4: true, asName: true, spectate: true }));
    expect(probe.close).toHaveBeenCalled();
    expect(connection.request).toHaveBeenCalledWith('set', { id: '@world', component: 'roles:u-ada', value: { role: 'owner' } }, expect.anything());
  });

  it('keeps a role note but drops an expiry when promoting', async () => {
    const connection = presence();
    const { connect } = probeAs(named);
    await grantHumanOwner(connection, config, { connect, component: () => ({ role: 'builder', note: 'kept', until: 1 }) });
    expect(connection.request.mock.calls[0][1].value).toEqual({ role: 'owner', note: 'kept' });
  });

  it('leaves an existing Owner alone', async () => {
    const connection = presence();
    const { connect } = probeAs(named);
    expect(await grantHumanOwner(connection, config, { connect, component: () => ({ role: 'owner' }) })).toBe('already');
    expect(connection.request).not.toHaveBeenCalled();
  });

  it.each([
    ['a guest (TRUST_NAMES off)', { actor: 'u-guest', yourRights: { role: 'member', guest: true } }],
    ['no rights in the snapshot', { actor: 'u-ada' }],
    ['the resident itself', { actor: 'u-resident', yourRights: { role: 'owner' } }],
  ])('never grants %s', async (_label, snapshot) => {
    const connection = presence();
    const { connect } = probeAs(snapshot);
    expect(await grantHumanOwner(connection, config, { connect, component: () => null })).toBe('skipped');
    expect(connection.request).not.toHaveBeenCalled();
  });

  it('skips quietly when the replica refuses the probe (a guest answer)', async () => {
    const connection = presence();
    const probe = {
      waitForSnapshot: vi.fn(async () => { throw Object.assign(new Error('unverified view'), { code: 'EIDOVERSE_WORLD_REPLICA_INCOMPLETE' }); }),
      close: vi.fn(async () => {}),
    };
    expect(await grantHumanOwner(connection, config, { connect: () => probe, component: () => null })).toBe('skipped');
    expect(probe.close).toHaveBeenCalled();
    expect(connection.request).not.toHaveBeenCalled();
  });

  it('skips a human who shares the resident name', async () => {
    const connection = presence();
    const { connect } = probeAs(named);
    expect(await grantHumanOwner(connection, { ...config, human: { name: 'Vesper' } }, { connect })).toBe('skipped');
    expect(connect).not.toHaveBeenCalled();
  });
});

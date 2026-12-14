import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import express from '../lib/http/index.js';
import { chmod, mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { createManagedVisitorBroker, managedVisitorContract } from '../services/managedVisitorBroker.js';
import { request } from '../lib/testHelper.js';
import { createTailcatIngressServer } from '../services/tailcatIngress.js';
import { Server } from '../lib/realtime/server.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';

registerLateBoundService('managedVisitors', () => import('../services/managedVisitors.js'));

const shared = vi.hoisted(() => ({ enabled: false, broker: null }));
vi.mock('../services/auth.js', () => ({ isAuthEnabled: async () => shared.enabled, extractToken: req => req.headers.authorization?.slice(7),
  verifySession: async token => token === 'owner-session',
  verifyRequestSession: async req => (req.headers.authorization?.slice(7) === 'owner-session' ? 'owner-session' : null),
  verifyPassword: async () => false }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({}), settingsEvents: new EventEmitter() }));
vi.mock('../services/managedVisitors.js', async () => {
  const actual = await vi.importActual('../services/managedVisitors.js');
  return { ...actual, getManagedVisitorBroker: () => shared.broker,
    authenticateManagedVisitorRequest: req => actual.authenticateManagedVisitorRequest(req, shared.broker) };
});
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { createManagedVisitorRoutes } from './managedVisitors.js';
import { createManagedVisitorAdminRoutes } from './managedVisitorAdmin.js';
let directory, app, clock, host, credentials, count, delayed;
const appId = 'managed-app', individualId = 'individual-a', individualSessionId = 'runtime-a', worldId = 'quiet-garden';
const admission = { individualId, individualSessionId, worldId, body: 'fly-v1', ttlMs: 30000 };
const credentialInput = { individualIds: [individualId], worldIds: [worldId], ttlMs: 60000 };
const scope = visit => ({ individualId, individualSessionId, worldId, epoch: visit.epoch });
const authHeader = () => `Bearer ${credentials.credential}`;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'portos-managed-visitor-')); clock = Date.now(); shared.enabled = false; delayed = null; count = 0;
  host = {
    capabilities: vi.fn(async () => ({ managedVisitors: managedVisitorContract })),
    admit: vi.fn(async body => {
      if (delayed) await delayed;
      return { version: 1, appId: body.appId, individualId: body.individualId, individualSessionId: body.individualSessionId,
        worldId: body.worldId, epoch: 'host-epoch', sessionId: `host-${count++}`, expiresAt: clock + body.ttlMs, status: 'paused', pose: { x: 0, z: 0, yaw: 0 } };
    }),
    observe: vi.fn(async (id, body) => ({ version: 1, ...body, sessionId: id, frameId: 0, capturedAtMs: clock,
      camera: 'controller', sensorySource: 'engineered-gentle-patch-spatial-proxy-v1', width: 8, height: 4, rgb: Array(96).fill(0), pose: { x: 0, z: 0, yaw: 0 } })),
    action: vi.fn(async (id, { sequence, action, ...body }) => ({ version: 1, ...body, sessionId: id, sequence, expiresAt: clock + admission.ttlMs,
      status: { start: 'running', pause: 'paused', rest: 'resting', move: 'running', leave: 'left' }[action.type], pose: { x: 0, z: 0, yaw: 0 } })),
    leave: vi.fn(async (sessionId, body) => ({ version: 1, sessionId, ...body, status: 'left' })),
  };
  shared.broker = createManagedVisitorBroker({ path: join(directory, 'credentials.json'), getApp: async id => id === appId ? { id } : null, host, now: () => clock });
  app = express(); app.use(express.json()); app.use(authGate); app.use(hostControlRouteGate);
  app.use('/api/managed-visitors/v1', createManagedVisitorRoutes(() => shared.broker));
  app.use('/api/managed-visitor-admin', createManagedVisitorAdminRoutes(() => shared.broker));
  app.get('/api/private', (_req, res) => res.json({ private: true }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.code || 'error' }));
  const response = await request(app).post(`/api/managed-visitor-admin/${appId}/credential`).send(credentialInput);
  expect(response.status).toBe(200); credentials = response.body;
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
it.skipIf(process.platform === 'win32')('keeps new and rotated credential stores owner-only', async () => {
  const file = join(directory, 'credentials.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);

  await chmod(file, 0o644);
  const response = await request(app).post(`/api/managed-visitor-admin/${appId}/credential`).send(credentialInput);
  expect(response.status).toBe(200);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it('requires separate app credentials with optional password off/on and grants no owner or protected ordinary API authority', async () => {
  for (const enabled of [false, true]) {
    shared.enabled = enabled;
    expect((await request(app).get('/api/managed-visitors/v1/capabilities')).status).toBe(401);
    expect((await request(app).get('/api/managed-visitors/v1/capabilities').set('Authorization', 'Bearer owner-session')).status).toBe(401);
    expect((await request(app).get('/api/managed-visitors/v1/capabilities').set('Authorization', authHeader())).body.available).toBe(true);
    expect((await request(app).get('/api/managed-visitor-admin').set('Authorization', authHeader())).status).toBe(403);
  }
  expect((await request(app).get('/api/private').set('Authorization', authHeader())).status).toBe(401);
  expect((await request(app).get('/api/private').set('Authorization', 'Bearer owner-session')).status).toBe(200);
  expect(await readFile(join(directory, 'credentials.json'), 'utf8')).not.toContain(credentials.credential);
  expect(JSON.stringify(await shared.broker.listCredentials())).not.toMatch(/digest|mv1_/);
});
it('denies unsupported hosts and out-of-scope/private admission fields before any world mutation', async () => {
  host.capabilities.mockResolvedValue({ guestEntry: 1 });
  expect((await request(app).post('/api/managed-visitors/v1/admissions').set('Authorization', authHeader()).send(admission)).status).toBe(409);
  expect(host.admit).not.toHaveBeenCalled(); host.capabilities.mockResolvedValue({ managedVisitors: managedVisitorContract });
  for (const body of [{ ...admission, worldId: 'other-world' }, { ...admission, individualId: 'other-person' }, { ...admission, neuralState: [1] }]) {
    expect((await request(app).post('/api/managed-visitors/v1/admissions').set('Authorization', authHeader()).send(body)).status).toBeGreaterThanOrEqual(400);
  }
  expect(host.admit).not.toHaveBeenCalled();
});
it('starts paused and enforces observed scope, action sequence, epoch and expiration', async () => {
  const result = await request(app).post('/api/managed-visitors/v1/admissions').set('Authorization', authHeader()).send(admission);
  expect(result.status).toBe(200); const visit = result.body; expect(visit.status).toBe('paused'); expect(visit.sessionId).not.toBe('host-0');
  const path = `/api/managed-visitors/v1/sessions/${visit.sessionId}`;
  const observed = await request(app).post(`${path}/observations`).set('Authorization', authHeader()).send(scope(visit));
  expect(observed.body.rgb).toHaveLength(96); expect(observed.body.sessionId).toBe(visit.sessionId);
  const command = { ...scope(visit), sequence: 0, action: { type: 'start' } };
  expect((await request(app).post(`${path}/actions`).set('Authorization', authHeader()).send(command)).body.status).toBe('running');
  expect((await request(app).post(`${path}/actions`).set('Authorization', authHeader()).send(command)).status).toBe(409);
  expect((await request(app).post(`${path}/actions`).set('Authorization', authHeader()).send({ ...command, sequence: 1, epoch: 'other' })).status).toBe(403);
  expect(host.action).toHaveBeenCalledTimes(1); clock += 30001;
  expect((await request(app).post(`${path}/observations`).set('Authorization', authHeader()).send(scope(visit))).status).toBe(403);
});
it('owner revocation through the admin route closes the visit and invalidates the credential', async () => {
  const visitor = '/api/managed-visitors/v1';
  const admitted = await request(app).post(`${visitor}/admissions`).set('Authorization', authHeader()).send(admission);
  expect(admitted.status).toBe(200);

  shared.enabled = true;
  const revoked = await request(app).delete(`/api/managed-visitor-admin/${appId}/credential`)
    .set('Authorization', 'Bearer owner-session');
  expect(revoked.status).toBe(200);
  expect(revoked.body).toEqual({ revoked: true });
  expect(host.leave).toHaveBeenCalledExactlyOnceWith('host-0', expect.objectContaining({ appId, individualId }));

  const capabilities = await request(app).get(`${visitor}/capabilities`).set('Authorization', authHeader());
  expect(capabilities.status).toBe(401);
});

it('rotation closes visits and rejects late admission authority issued for a revoked credential', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  await shared.broker.provision(appId, credentialInput);
  await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/revoked/); expect(host.leave).toHaveBeenCalledTimes(1);
  credentials = await shared.broker.provision(appId, credentialInput);
  const newAuth = await shared.broker.authenticate(credentials.credential); let release;
  delayed = new Promise(resolve => { release = resolve; }); const pending = shared.broker.admit(newAuth, admission);
  await vi.waitFor(() => expect(host.admit).toHaveBeenCalledTimes(2));
  await shared.broker.revoke(appId); release();
  await expect(pending).rejects.toThrow(/changed/); expect(host.leave).toHaveBeenCalledTimes(2);
});
it('denies cross-origin provisioning and nonloopback broker callers even without password auth', async () => {
  expect((await request(app).post(`/api/managed-visitor-admin/${appId}/credential`).set('Origin', 'https://unrelated.invalid').send(credentialInput)).status).toBe(403);
  const { authenticateManagedVisitorRequest } = await vi.importActual('../services/managedVisitors.js');
  await expect(authenticateManagedVisitorRequest({ socket: { remoteAddress: '192.0.2.1' }, headers: { authorization: authHeader() } }, shared.broker)).rejects.toThrow(/local/);
  // A remote browser relayed by the Vite dev proxy arrives on a loopback socket.
  const proxied = { socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: authHeader(), [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.1' } };
  await expect(authenticateManagedVisitorRequest(proxied, shared.broker)).rejects.toThrow(/local/);
  const localProxied = { socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: authHeader(), [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '::1' } };
  expect((await authenticateManagedVisitorRequest(localProxied, shared.broker)).appId).toBe(appId);
});
it('refuses Tailcat-proxied remote callers and DNS-rebound Hosts but keeps local callers working, password off and on', async () => {
  const { server } = createTailcatIngressServer(app);
  const io = new Server(server);
  const ingress = server.listeners('request')[0];
  const path = '/api/managed-visitors/v1/capabilities';
  const previous = shared.enabled;
  try {
    for (const enabled of [false, true]) {
      shared.enabled = enabled;
      // A remote caller forging every locality signal still arrives marked by the ingress.
      const remote = await request(ingress).get(path).set('Authorization', authHeader()).set('X-Forwarded-For', '127.0.0.1')
        .set('X-PortOS-Local', 'true').set(DEV_PROXY_CLIENT_ADDRESS_HEADER, '::1');
      expect(remote.status).toBe(403);
      expect((await request(app).get(path).set('Authorization', authHeader()).set('Origin', 'https://unrelated.invalid')).status).toBe(403);
      expect((await request(app).get(path).set('Authorization', authHeader())).status).toBe(200);
      expect((await request(app).get(path).set('Authorization', authHeader()).set(DEV_PROXY_CLIENT_ADDRESS_HEADER, '::1')).status).toBe(200);
    }
  } finally {
    shared.enabled = previous;
    io.close();
  }
});
it('refuses a DNS-rebound Host on a loopback socket even without an Origin header', async () => {
  const { authenticateManagedVisitorRequest } = await vi.importActual('../services/managedVisitors.js');
  const headers = { authorization: authHeader(), 'sec-fetch-site': 'same-origin' };
  const local = { socket: { remoteAddress: '127.0.0.1' }, headers: { ...headers, host: 'localhost:5555' } };
  expect((await authenticateManagedVisitorRequest(local, shared.broker)).appId).toBe(appId);
  const rebound = { socket: { remoteAddress: '127.0.0.1' }, headers: { ...headers, host: 'rebind.example.invalid' } };
  await expect(authenticateManagedVisitorRequest(rebound, shared.broker)).rejects.toThrow(/local/);
});
it('revokes malformed/private host outputs instead of forwarding or retrying uncertain operations', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  host.observe.mockImplementationOnce(async (id, body) => ({ version: 1, ...body, sessionId: id, neuralState: ['private'] }));
  await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/revoked/); expect(host.leave).toHaveBeenCalled();
  await expect(shared.broker.action(auth, visit.sessionId, { ...scope(visit), sequence: 0, action: { type: 'start' } })).rejects.toThrow(/scope/);
  expect(host.action).not.toHaveBeenCalled();
});

it('rejects duplicate host observation frames and invalidates the visitor rather than delivering a replay', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  await shared.broker.observe(auth, visit.sessionId, scope(visit));
  await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/revoked/);
  expect(host.leave).toHaveBeenCalledTimes(1);
});

it('rejects malformed negotiation shapes and cleans up malformed admission acknowledgements with original scope only', async () => {
  const auth = await shared.broker.authenticate(credentials.credential);
  for (const invalid of [{ ...managedVisitorContract, bodies: 'fly-v1' }, { ...managedVisitorContract, actions: 'start pause rest move leave' },
    { ...managedVisitorContract, bodies: {} }]) {
    host.capabilities.mockResolvedValue({ managedVisitors: invalid });
    expect((await shared.broker.capabilities(auth)).available).toBe(false);
    await expect(shared.broker.admit(auth, admission)).rejects.toThrow(/capability/);
  }
  expect(host.admit).not.toHaveBeenCalled(); host.capabilities.mockResolvedValue({ managedVisitors: managedVisitorContract });
  const normal = host.admit.getMockImplementation();
  host.admit.mockImplementationOnce(async body => ({ ...await normal(body), privateHistory: ['not forwarded'], individualId: 'other-person' }));
  await expect(shared.broker.admit(auth, admission)).rejects.toThrow(/invalid/);
  expect(host.leave).toHaveBeenCalledWith('host-0', { appId, individualId, individualSessionId, worldId, epoch: 'host-epoch' });
});

it('a backward broker clock revokes active authority even if wall time later recovers', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  clock -= 1; await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/clock/);
  clock += 1; await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/scope/);
  expect(host.leave).toHaveBeenCalledTimes(1);
});
it('revocation during a pending action discards its late response and admission latency cannot extend the broker deadline', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  let release; const normal = host.action.getMockImplementation();
  host.action.mockImplementationOnce(async (...args) => { await new Promise(resolve => { release = resolve; }); return normal(...args); });
  const action = shared.broker.action(auth, visit.sessionId, { ...scope(visit), sequence: 0, action: { type: 'start' } });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await shared.broker.revoke(appId); release(); await expect(action).rejects.toThrow(/revoked/);
  expect(host.leave).toHaveBeenCalled();
  credentials = await shared.broker.provision(appId, credentialInput);
  const current = await shared.broker.authenticate(credentials.credential), admitNormally = host.admit.getMockImplementation();
  host.admit.mockImplementationOnce(async body => { clock += 1001; return admitNormally(body); });
  await expect(shared.broker.admit(current, { ...admission, ttlMs: 1000 })).rejects.toThrow(/expired/);
});

it('unsequenced scoped leave revokes pending actions and retries unconfirmed cleanup without falsely returning home', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  host.leave.mockRejectedValueOnce(new Error('offline'));
  await expect(shared.broker.leave(auth, visit.sessionId, scope(visit))).rejects.toThrow(/unconfirmed/);
  await expect(shared.broker.observe(auth, visit.sessionId, scope(visit))).rejects.toThrow(/scope/);
  expect((await shared.broker.leave(auth, visit.sessionId, scope(visit))).status).toBe('left');
  expect((await shared.broker.leave(auth, visit.sessionId, scope(visit))).status).toBe('left');
});
it('leaves through the action channel and still answers the follow-up cleanup call idempotently', async () => {
  // An app may end a visit in-band (`action: { type: 'leave' }`) and then make
  // the documented cleanup call. The host already acknowledged `status: 'left'`
  // for this scope, so the receipt is earned — without it the follow-up 409s
  // inside the boot quarantine window and the app holds embodiment ownership
  // paused for the full lease deadline over a session that left cleanly.
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  const left = await shared.broker.action(auth, visit.sessionId, { ...scope(visit), sequence: 0, action: { type: 'leave' } });
  expect(left.status).toBe('left');
  expect((await shared.broker.leave(auth, visit.sessionId, scope(visit))).status).toBe('left');
  // The receipt is scope-checked like any other, not a blanket pass.
  await expect(shared.broker.leave(auth, visit.sessionId, { ...scope(visit), individualId: 'outside' })).rejects.toThrow(/scope/);
});
it('cancels an unknown pending admission by original scope, waits for its acknowledgment and cleans it before confirming', async () => {
  const auth = await shared.broker.authenticate(credentials.credential); let release;
  delayed = new Promise(resolve => { release = resolve; });
  const pending = shared.broker.admit(auth, admission);
  await vi.waitFor(() => expect(host.admit).toHaveBeenCalledTimes(1));
  const original = { individualId, individualSessionId, worldId };
  expect(await shared.broker.cancelAdmission(auth, original)).toMatchObject({ confirmed: false, pending: true, expiresAt: null });
  release(); await expect(pending).rejects.toThrow(/changed/);
  expect(host.leave).toHaveBeenCalledTimes(1);
  expect(await shared.broker.cancelAdmission(auth, original)).toMatchObject({ confirmed: true, pending: false });
});

it('an unknown host admission outcome respects sent and possible pre-boot lease deadlines', async () => {
  credentials = await shared.broker.provision(appId, { ...credentialInput, ttlMs: 600000 });
  const bootBound = clock + 300000;
  const auth = await shared.broker.authenticate(credentials.credential);
  host.admit.mockRejectedValueOnce(new Error('timeout without acknowledgment'));
  await expect(shared.broker.admit(auth, admission)).rejects.toThrow(/timeout/);
  const original = { individualId, individualSessionId, worldId };
  expect(host.admit.mock.calls[0][1]).toEqual({ deadlineMs: clock + admission.ttlMs });
  expect(await shared.broker.cancelAdmission(auth, original)).toMatchObject({ confirmed: false, pending: false, expiresAt: bootBound });
  await expect(shared.broker.admit(auth, admission)).rejects.toThrow(/already/);
  clock += admission.ttlMs;
  expect((await shared.broker.cancelAdmission(auth, original)).confirmed).toBe(false);
  clock = bootBound;
  expect(await shared.broker.cancelAdmission(auth, original)).toMatchObject({ confirmed: true, pending: false });
});

it('an unconfirmed leave revokes a pending action even while retaining its cleanup receipt', async () => {
  const auth = await shared.broker.authenticate(credentials.credential), visit = await shared.broker.admit(auth, admission);
  let release; const normal = host.action.getMockImplementation();
  host.action.mockImplementationOnce(async (...args) => { await new Promise(resolve => { release = resolve; }); return normal(...args); });
  const pending = shared.broker.action(auth, visit.sessionId, { ...scope(visit), sequence: 0, action: { type: 'start' } });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  host.leave.mockRejectedValue(new Error('unconfirmed'));
  await expect(shared.broker.leave(auth, visit.sessionId, scope(visit))).rejects.toThrow(/unconfirmed/);
  release(); await expect(pending).rejects.toThrow(/revoked/);
});
it('an invalid host expiry cannot extend quarantine beyond trusted admission and boot bounds', async () => {
  credentials = await shared.broker.provision(appId, { ...credentialInput, ttlMs: 600000 });
  const bootBound = clock + 300000;
  const auth = await shared.broker.authenticate(credentials.credential), normal = host.admit.getMockImplementation();
  host.admit.mockImplementationOnce(async body => ({ ...await normal(body), expiresAt: clock + 999999 }));
  host.leave.mockRejectedValue(new Error('offline'));
  await expect(shared.broker.admit(auth, admission)).rejects.toThrow(/expired/);
  const original = { individualId, individualSessionId, worldId };
  expect((await shared.broker.cancelAdmission(auth, original)).expiresAt).toBe(bootBound);
  clock = bootBound;
  expect((await shared.broker.cancelAdmission(auth, original)).confirmed).toBe(true);
});

// Restart deliberately reuses persisted credentials and the still-live host, not session maps.
it('does not confirm unknown cleanup after restart before the maximum pre-boot lease expires', async () => {
  credentials = await shared.broker.provision(appId, { ...credentialInput, ttlMs: 600000 });
  const auth = await shared.broker.authenticate(credentials.credential);
  const visit = await shared.broker.admit(auth, { ...admission, ttlMs: 300000 });
  const rebooted = createManagedVisitorBroker({ path: join(directory, 'credentials.json'), getApp: async id => ({ id }), host, now: () => clock });
  const original = { individualId, individualSessionId, worldId };
  await expect(rebooted.leave(auth, visit.sessionId, scope(visit))).rejects.toThrow(/restart.*unconfirmed/);
  expect(host.leave).not.toHaveBeenCalled();
  expect(await rebooted.cancelAdmission(auth, original)).toMatchObject({ confirmed: false, pending: false, expiresAt: clock + 300000 });
  await expect(rebooted.leave(auth, visit.sessionId, { ...scope(visit), individualId: 'outside' })).rejects.toThrow(/scope/);
  clock += 299999;
  expect((await rebooted.cancelAdmission(auth, original)).confirmed).toBe(false);
  clock += 1;
  expect((await rebooted.leave(auth, visit.sessionId, scope(visit))).status).toBe('left');
  expect((await rebooted.cancelAdmission(auth, original)).confirmed).toBe(true);
  clock -= 1;
  await expect(rebooted.cancelAdmission(auth, original)).rejects.toThrow(/clock/);
});

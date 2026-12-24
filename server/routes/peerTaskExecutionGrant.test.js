/**
 * From the peer-facing route to the CoS dequeue (#25249): a paired peer may turn on
 * the record mirror here, and only an operator may let its tasks run here. Real
 * authGate, instances routes and registry, task sweep, task store and dequeue over a
 * temp data root; the peer is a loopback HTTP server and `task:ready` is the sink.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';

const tempRoot = await vi.hoisted(async () => (await import('../lib/mockPathsDataRoot.js')).createTempDataRoot('portos-peer-task-grant-'));
vi.unmock('../services/instances.js');
// The record mirror is not under test, and its backfill lists every local record from
// PostgreSQL. Leaving peerSync.js out keeps that adapter unregistered.
vi.mock('../services/sharing/peerSync.js', () => ({ getFullSyncCoverageForPeer: vi.fn() }));
vi.mock('../lib/paths.js', async (importOriginal) => {
  const { makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return { ...makePathsProxy(await importOriginal(), { dataRoot: tempRoot }), dataPath: (...segments) => join(tempRoot, ...segments) };
});

import { remoteRequestHandler } from '../lib/requestOrigin.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } from '../lib/peer/peerHttpClient.js';
import { PLATFORM_SCHEMA_VERSIONS } from '../lib/schemaVersions/platform.js';
import instancesRoutes from './instances.js';
import { authGate } from '../services/authGate.js';
import { clearPassword, createSession, isAuthEnabled, setPassword } from '../services/auth.js';
import { resolveAgentApiEnv } from '../services/agent/agentApiAuth.js';
import { getPeers, stopPolling } from '../services/instances.js';
import { syncCosTasksWithAllPeers } from '../services/sharing/peerCosSync.js';
import { cosEvents } from '../services/cos/cosEvents.js';
import { setDaemonRunning } from '../services/cos/cosState.js';
import { dequeueNextTask } from '../services/cos/cosDequeue.js';
import { addTask, getTaskById, getUserTasks } from '../services/cos/cosTaskStore.js';
import { __resetCosTaskRepository } from '../services/cos/cosTaskRepository.js';
import { clearTaskWorkingSetCache } from '../services/cos/cosTaskWorkingSet.js';

const PEER = '11111111-1111-4111-8111-111111111111';
const SELF = '22222222-2222-4222-8222-222222222222';
const SECRET = 'synthetic-pair-secret-32-characters-long';
const PASSWORD = 'example-password';

let peerServer;
let peerTasks = [];
let peerInbox = [];
const ready = [];

const wireTask = (id, overrides = {}) => ({
  id, taskType: 'user', status: 'pending', priority: 'MEDIUM', description: `Peer wrote ${id}`, metadata: {}, ...overrides,
});

const app = express();
app.use(express.json());
app.use(authGate);
app.use('/api/instances', instancesRoutes);
app.use(errorMiddleware);
const remoteApp = remoteRequestHandler(app);

const writeRegistry = (fields = {}) => writeFileSync(join(tempRoot, 'instances.json'), JSON.stringify({
  self: { instanceId: SELF, name: 'Example Self' },
  peers: [{
    id: 'peer-a', instanceId: PEER, name: 'Example Peer', address: '127.0.0.1', port: peerServer.address().port,
    enabled: true, status: 'online', syncSecret: SECRET, peerAuthAccepted: true, directions: ['outbound', 'inbound'],
    fullSync: false, syncEnabled: true, syncCategories: { goals: true }, ...fields,
  }],
}));

const peerCallback = (body) => request(remoteApp).post('/api/instances/peers/sync-categories')
  .set(PEER_INSTANCE_HEADER, PEER).set(PEER_AUTH_HEADER, derivePeerAuthToken(SECRET, PEER))
  .send({ instanceId: PEER, syncCategories: {}, ...body });
const operatorPut = (body, token, handler = remoteApp) => {
  const req = request(handler).put('/api/instances/peers/peer-a');
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};
const peerRecord = async () => (await getPeers())[0];
const taskIds = async () => (await getUserTasks()).tasks.map((task) => task.id);
const sweepAndDequeue = async () => {
  ready.length = 0;
  await syncCosTasksWithAllPeers();
  await dequeueNextTask();
  return ready.map((task) => task.id);
};

beforeAll(async () => {
  peerServer = await startLoopbackServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      peerInbox.push({ url: req.url, body });
      const listHash = createHash('sha256').update(JSON.stringify(peerTasks)).digest('hex');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/api/peer-sync/cos-tasks'
        ? { schemaVersion: PLATFORM_SCHEMA_VERSIONS.cosTasks, listHash, tasks: peerTasks } : {}));
    });
  });
  mkdirSync(join(tempRoot, 'cos'), { recursive: true });
  writeFileSync(join(tempRoot, 'cos', 'config.json'), JSON.stringify({ idleReviewEnabled: false }));
  cosEvents.on('task:ready', (task) => ready.push(task));
  setDaemonRunning(true);
});

beforeEach(async () => {
  if (await isAuthEnabled()) await clearPassword({ currentPassword: PASSWORD });
  __resetCosTaskRepository();
  clearTaskWorkingSetCache();
  // A new id per test: the sweep remembers the last list it merged from a peer.
  peerTasks = [wireTask(`task-${Math.random().toString(36).slice(2)}`)];
  peerInbox = [];
  writeRegistry();
});

afterAll(async () => {
  setDaemonRunning(false);
  stopPolling();
  await closeLoopbackServer(peerServer);
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('peer task execution grant', () => {
  it('mirrors records for a peer that turns on full mirror, but imports and runs none of its tasks', async () => {
    const anonymous = await request(remoteApp).post('/api/instances/peers/sync-categories')
      .send({ instanceId: PEER, syncCategories: {}, fullSync: true });
    expect(anonymous.status).toBe(403);

    const res = await peerCallback({ fullSync: true, runsPeerTasks: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ applied: true });
    expect(await peerRecord()).toMatchObject({ fullSync: true, runsPeerTasks: false });

    expect(await sweepAndDequeue()).toEqual([]);
    expect(peerInbox.map((r) => r.url)).toContain('/api/peer-sync/cos-tasks');
    expect(await taskIds()).toEqual([]);

    const direct = await request(remoteApp).put('/api/instances/peers/peer-a')
      .set(PEER_INSTANCE_HEADER, PEER).set(PEER_AUTH_HEADER, derivePeerAuthToken(SECRET, PEER))
      .send({ runsPeerTasks: true });
    expect(direct.status).toBe(403);
    expect((await peerRecord()).runsPeerTasks).toBe(false);
  });

  it('still honors the peer\'s claim and completion on a task held here, and ignores its edits', async () => {
    await peerCallback({ fullSync: true });
    await addTask({ id: 'task-shared', description: 'Local wording', priority: 'LOW' }, 'user');
    const edited = { description: 'Peer wording', priority: 'HIGH', approvalRequired: true, autoApproved: false };
    const later = (ms) => new Date(Date.now() + ms).toISOString();
    peerTasks = [wireTask('task-shared', { ...edited, status: 'in_progress', metadata: {
      claimedBy: PEER, claimedAt: later(0), leaseExpiresAt: later(1_800_000), lastSpawnedAt: later(0), totalSpawnCount: 1,
      updatedAt: later(60_000), context: 'Peer context',
    } })];

    expect(await sweepAndDequeue()).toEqual([]);
    const claimed = await getTaskById('task-shared');
    expect(claimed).toMatchObject({
      status: 'pending', description: 'Local wording', priority: 'LOW', approvalRequired: false, autoApproved: true,
      metadata: { claimedBy: PEER, totalSpawnCount: 1 },
    });
    expect(claimed.metadata).not.toHaveProperty('context');

    peerTasks = [wireTask('task-shared', { ...edited, status: 'completed', metadata: { updatedAt: later(60_000) } })];
    expect(await sweepAndDequeue()).toEqual([]);
    expect(await getTaskById('task-shared')).toMatchObject({ status: 'completed', description: 'Local wording' });
  });

  it.each([
    ['an operator session', async () => (await createSession()).token],
    ['a delegated agent session', async () => (await resolveAgentApiEnv()).PORTOS_API_TOKEN],
  ])('runs the peer\'s tasks once %s turns on full mirror', async (_label, mint) => {
    await setPassword({ newPassword: PASSWORD });
    expect((await operatorPut({ fullSync: true })).status).toBe(401);
    const res = await operatorPut({ fullSync: true }, await mint());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fullSync: true, runsPeerTasks: true });
    expect(await sweepAndDequeue()).toEqual([peerTasks[0].id]);
  });

  it('runs the peer\'s tasks once a local caller on a password-free install turns on full mirror', async () => {
    expect((await operatorPut({ fullSync: true })).status).toBe(403);
    expect((await operatorPut({ fullSync: true }, null, app)).status).toBe(200);
    expect(await sweepAndDequeue()).toEqual([peerTasks[0].id]);
  });

  it('imports the backlog a claims-only sweep left behind as soon as the operator allows it', async () => {
    await peerCallback({ fullSync: true });
    expect(await sweepAndDequeue()).toEqual([]);
    expect((await operatorPut({ runsPeerTasks: true }, null, app)).body.runsPeerTasks).toBe(true);
    expect(await sweepAndDequeue()).toEqual([peerTasks[0].id]);
  });

  it.each([
    ['the operator', () => operatorPut({ fullSync: false }, null, app)],
    ['the peer', () => peerCallback({ fullSync: false })],
  ])('clears the grant when %s turns full mirror off, and the peer cannot restore it', async (_label, turnOff) => {
    writeRegistry({ fullSync: true, runsPeerTasks: true });
    expect((await turnOff()).status).toBe(200);
    expect(await peerRecord()).toMatchObject({ fullSync: false, runsPeerTasks: false });
    // Nothing to grant without full mirror, so it cannot be stored ahead of the peer's callback.
    expect((await operatorPut({ runsPeerTasks: true }, null, app)).body.runsPeerTasks).toBe(false);

    await peerCallback({ fullSync: true });
    expect(await peerRecord()).toMatchObject({ fullSync: true, runsPeerTasks: false });
  });

  it('never sends the grant to a peer, and an announcement cannot change it', async () => {
    await operatorPut({ fullSync: true }, null, app);
    await vi.waitFor(() => expect(peerInbox.some((r) => r.url === '/api/instances/peers/sync-categories')).toBe(true));
    expect(JSON.stringify(peerInbox)).not.toContain('runsPeerTasks');

    // Only an unpaired peer's announcement is answered with its record.
    writeRegistry({ syncSecret: null, fullSync: true, runsPeerTasks: false });
    const res = await request(app).post('/api/instances/peers/announce')
      .send({ port: peerServer.address().port, instanceId: PEER, runsPeerTasks: true });
    expect(res.status).toBe(200);
    expect(res.body.peer).toMatchObject({ id: 'peer-a', fullSync: true });
    expect(res.body.peer).not.toHaveProperty('runsPeerTasks');
    // The announcement wakes a probe, which refuses the loopback address; let it finish
    // its registry write so it cannot land after teardown.
    await vi.waitFor(async () => expect((await peerRecord()).consecutiveFailures).toBe(1));
    expect((await peerRecord()).runsPeerTasks).toBe(false);
  });
});

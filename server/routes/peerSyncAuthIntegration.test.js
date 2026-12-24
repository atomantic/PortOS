import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-peer-sync-auth-' });

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  // `dataPath` resolves eagerly (instances.json), so re-root it alongside PATHS.
  return { ...makeProxy(actual), dataPath: (...segments) => join(tempRoot, ...segments) };
});

vi.mock('../../lib/portosAuthCore.js', async () => {
  const actual = await vi.importActual('../../lib/portosAuthCore.js');
  const testParams = { N: 1024, r: 8, p: 1, maxmem: 8 * 1024 * 1024 };
  const hashPassword = (password, salt) =>
    actual.__hashPasswordWithParamsForTests(password, salt, testParams);
  return {
    ...actual,
    hashPassword,
    verifyPasswordAgainst: async (auth, password) => {
      if (!auth?.enabled || !auth.passwordHash || !auth.salt || typeof password !== 'string' || password.length === 0) return false;
      return actual.constantEqual(await hashPassword(password, auth.salt), auth.passwordHash);
    },
  };
});

vi.mock('../services/sharing/peerSync.js', () => ({
  listPeerSubscriptions: vi.fn(),
  subscribePeer: vi.fn(),
  unsubscribePeer: vi.fn(),
  applyIncomingPush: vi.fn(),
  forcePushRecord: vi.fn(),
  getRecordPayloadForPeer: vi.fn(),
  pullRecordFromPeer: vi.fn(),
  buildMediaLibraryManifest: vi.fn(),
  buildCosHistoryManifest: vi.fn(),
  buildCosTasksPayload: vi.fn(),
  ERR_NOT_FOUND: 'PEER_SYNC_SUBSCRIPTION_NOT_FOUND',
  ERR_VALIDATION: 'PEER_SYNC_SUBSCRIPTION_VALIDATION',
  ERR_SCHEMA_VERSION_AHEAD: 'PEER_SYNC_SCHEMA_VERSION_AHEAD',
  PEER_SUBSCRIBABLE_KINDS: Object.freeze(['universe', 'series', 'mediaCollection']),
}));

vi.mock('../services/appQualityFederation.js', () => ({ exportPortosQuality: vi.fn() }));

// Peers come from the temp instances.json that authGate's pair-token check also reads, so the two
// sides agree. The wake probe is stubbed: a verified peer must not trigger outbound network calls.
vi.mock('../services/instances.js', async (importOriginal) => {
  const { mockNoPeers } = await import('../lib/mockPathsDataRoot.js');
  const { loadData } = await import('../services/instanceIdentity.js');
  return mockNoPeers(await importOriginal(), {
    getPeers: async () => (await loadData()).peers,
    wakePeerProbe: () => {},
  });
});

// Obviously-fake registry: one paired peer (holds a pair secret) and one unpaired legacy peer.
const PAIRED_INSTANCE = 'paired-peer-instance-id';
const UNPAIRED_INSTANCE = 'unpaired-peer-instance-id';
const PAIR_SECRET = 's'.repeat(64);
const federatingPeer = (id, instanceId, extra = {}) => ({
  id, instanceId, name: `Example ${id}`, address: '192.0.2.10', port: 5555,
  enabled: true, syncEnabled: true, directions: ['outbound', 'inbound'], ...extra,
});

const resetSettings = () => {
  writeFileSync(join(tempRoot, 'settings.json'), '{}\n');
  writeFileSync(join(tempRoot, 'auth-sessions.json'), '{"tokens":[]}\n');
  writeFileSync(join(tempRoot, 'instances.json'), `${JSON.stringify({
    self: { instanceId: 'self-instance-id', name: 'Example Self' },
    peers: [
      federatingPeer('paired-peer', PAIRED_INSTANCE, { syncSecret: PAIR_SECRET }),
      federatingPeer('unpaired-peer', UNPAIRED_INSTANCE),
    ],
  })}\n`);
};

// Pay the route graph's cold transform+import at FILE SCOPE, before any test is
// registered (#7951). `beforeEach` calls `vi.resetModules()` so each test builds
// a fresh app, but only the FIRST load in the worker transforms the graph; the
// re-imports after it are sub-second. Left inside the test, that first load is
// charged against the 10s `testTimeout` and the file failed with "Test timed out
// in 10000ms" under a full-suite run while asserting nothing slow. Module
// collection is not budgeted, so warming it here leaves the tests paying only
// the cheap re-import. These instances are intentionally discarded by the
// `vi.resetModules()` in `beforeEach` — they exist for the transform cache
// alone. Guarded by `lib/importScoping.test.js`.
await import('./peerSync.js');
await import('../services/auth.js');
await import('./apps/crud.js');

const buildApp = async () => {
  const { authGate } = await import('../services/authGate.js');
  const peerSyncRoutes = (await import('./peerSync.js')).default;
  const appCrudRoutes = (await import('./apps/crud.js')).default;
  const { errorMiddleware } = await import('../lib/errorHandler.js');
  const app = express();
  app.use(express.json());
  app.use(authGate);
  app.use('/api/peer-sync', peerSyncRoutes);
  app.use('/api/apps', appCrudRoutes);
  app.use(errorMiddleware);
  return app;
};

beforeEach(() => {
  vi.resetModules();
  resetSettings();
});

afterAll(() => cleanup());

describe('peer-sync routes through authGate', () => {
  it('returns 401 before handling an unauthenticated push when instance auth is enabled', async () => {
    const auth = await import('../services/auth.js');
    await auth.setPassword({ newPassword: 'correct-horse' });
    const svc = await import('../services/sharing/peerSync.js');
    const app = await buildApp();

    const res = await request(app)
      .post('/api/peer-sync/push')
      .send({
        kind: 'universe',
        record: { id: 'u1' },
        assetManifest: [],
        sourceInstanceId: 'peer-a',
      });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_REQUIRED');
    expect(svc.applyIncomingPush).not.toHaveBeenCalled();
  });

  // Password-free install (#23999): the instance id header is self-asserted, so a paired
  // peer's id only counts alongside its verified pair credential.
  describe('paired peer identity on a password-free install', () => {
    const pairAuth = async () => {
      const { derivePeerAuthToken } = await import('../lib/peer/peerHttpClient.js');
      return derivePeerAuthToken(PAIR_SECRET, PAIRED_INSTANCE);
    };
    const silenceRefusalLogs = () => vi.spyOn(console, 'log').mockImplementation(() => {});

    it('refuses a spoofed paired instance id on peer pulls and quality federation', async () => {
      const svc = await import('../services/sharing/peerSync.js');
      const { exportPortosQuality } = await import('../services/appQualityFederation.js');
      silenceRefusalLogs();
      const app = await buildApp();

      for (const path of ['/api/peer-sync/cos-tasks', '/api/peer-sync/library-manifest', '/api/apps/quality-federation']) {
        const res = await request(app).get(path).set('X-PortOS-Instance-Id', PAIRED_INSTANCE);
        expect(res.status, path).toBe(403);
        expect(res.body.code, path).toBe('PEER_PULL_FORBIDDEN');
        expect(res.body.context?.reason, path).toBe('pair-auth-required');
        // A forged pair token is no better than none.
        const forged = await request(app).get(path).set('X-PortOS-Instance-Id', PAIRED_INSTANCE).set('X-PortOS-Peer-Auth', 'f'.repeat(64));
        expect(forged.status, path).toBe(403);
      }
      expect(svc.buildCosTasksPayload).not.toHaveBeenCalled();
      expect(svc.buildMediaLibraryManifest).not.toHaveBeenCalled();
      expect(exportPortosQuality).not.toHaveBeenCalled();
    });

    it('serves the paired peer that presents its pair credential', async () => {
      const svc = await import('../services/sharing/peerSync.js');
      const { exportPortosQuality } = await import('../services/appQualityFederation.js');
      svc.buildCosTasksPayload.mockResolvedValue({ schemaVersion: 1, listHash: 'h', tasks: [] });
      exportPortosQuality.mockResolvedValue({ schemaVersion: 1, measurements: [] });
      const app = await buildApp();
      const token = await pairAuth();

      const tasks = await request(app).get('/api/peer-sync/cos-tasks').set('X-PortOS-Instance-Id', PAIRED_INSTANCE).set('X-PortOS-Peer-Auth', token);
      expect(tasks.status).toBe(200);
      expect(tasks.body.listHash).toBe('h');
      const quality = await request(app).get('/api/apps/quality-federation?days=30').set('X-PortOS-Instance-Id', PAIRED_INSTANCE).set('X-PortOS-Peer-Auth', token);
      expect(quality.status).toBe(200);
      expect(exportPortosQuality).toHaveBeenCalledWith(PAIRED_INSTANCE, 30, {}, undefined, undefined, undefined);
    });

    it('keeps unpaired password-free federation working by instance id', async () => {
      const svc = await import('../services/sharing/peerSync.js');
      const { exportPortosQuality } = await import('../services/appQualityFederation.js');
      svc.buildCosTasksPayload.mockResolvedValue({ schemaVersion: 1, listHash: 'u', tasks: [] });
      exportPortosQuality.mockResolvedValue({ schemaVersion: 1, measurements: [] });
      const app = await buildApp();

      const tasks = await request(app).get('/api/peer-sync/cos-tasks').set('X-PortOS-Instance-Id', UNPAIRED_INSTANCE);
      expect(tasks.status).toBe(200);
      const quality = await request(app).get('/api/apps/quality-federation').set('X-PortOS-Instance-Id', UNPAIRED_INSTANCE);
      expect(quality.status).toBe(200);
      expect(exportPortosQuality).toHaveBeenCalledWith(UNPAIRED_INSTANCE, 90, {}, undefined, undefined, undefined);
    });
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { remoteRequestHandler } from '../lib/requestOrigin.js';
import { verifySession } from '../services/auth.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
vi.mock('../services/auth.js', () => {
  const verifySession = vi.fn().mockResolvedValue(true);
  return {
    extractToken: req => req.headers.authorization,
    verifySession,
    verifyRequestSession: async req => ((await verifySession(req.headers.authorization)) ? 'mock-session' : null),
    isAuthEnabled: vi.fn().mockResolvedValue(false),
  };
});
import { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } from '../lib/peer/peerHttpClient.js';
import { ANNOUNCE_PER_IP_LIMIT, __resetAnnounceRateLimitForTests } from '../lib/peer/announceRateLimit.js';
import { loadData, withData } from '../services/instanceIdentity.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Heavy service deps are mocked so route validation stays cheap and does not
// reach the live instance store.
vi.mock('../services/syncOrchestrator.js', () => ({
  getSyncStatus: vi.fn(),
  syncWithPeer: vi.fn(),
}));
vi.mock('../services/instances.js', async (importOriginal) => ({
  DEFAULT_SYNC_CATEGORIES: (await importOriginal()).DEFAULT_SYNC_CATEGORIES,
  applyReciprocalSync: vi.fn((await importOriginal()).applyReciprocalSync),
  wakePeerProbe: vi.fn(),
  pairPeerSyncSecret: vi.fn(),
  acceptPeerSyncSecretFromPeer: vi.fn(),
  updatePeer: vi.fn(),
  addPeer: vi.fn(),
  enqueueReciprocalSync: vi.fn(),
  sanitizePeerForClient: vi.fn((peer) => peer),
  redactPeerForWire: vi.fn((peer) => peer),
  handleAnnounce: vi.fn(),
  listPendingDiscoveries: vi.fn(() => []),
  approvePendingDiscovery: vi.fn(),
  dismissPendingDiscovery: vi.fn(),
  getAssignableInstances: vi.fn(),
  getPeers: vi.fn(),
  probePeer: vi.fn(),
}));
// This suite's routes/instances.js import pulls getSelf/updateSelf from the
// identity leaf (#6836) — double it too so an untested route (e.g. GET /
// self-view) can never fall through to a real data/instances.json read.
vi.mock('../services/instanceIdentity.js', () => ({
  getSelf: vi.fn(),
  updateSelf: vi.fn(),
  loadData: vi.fn(),
  withData: vi.fn(),
}));
vi.mock('../services/sharing/peerSync.js', () => ({
  getFullSyncCoverageForPeer: vi.fn(),
}));
vi.mock('../services/certProvisioner.js', () => ({
  provisionTailscaleCert: vi.fn(),
}));
vi.mock('../lib/tailscale.js', () => ({
  getTailscaleStatus: vi.fn(),
}));

import { getFullSyncCoverageForPeer } from '../services/sharing/peerSync.js';
import { getSyncStatus } from '../services/syncOrchestrator.js';
import * as instances from '../services/instances.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { provisionTailscaleCert } from '../services/certProvisioner.js';
vi.mock('../services/tailcatPeer.js', async (original) => ({
  ...(await original()),
  addPeerViaTailcat: vi.fn(),
  listTailcatForwards: vi.fn(),
  retryTailcatForward: vi.fn(),
  forgetTailcatForward: vi.fn(),
}));
vi.mock('../services/tailcatServe.js', async (original) => ({
  ...(await original()),
  getTailcatDevices: vi.fn(),
  approveTailcatDevice: vi.fn(),
  revokeTailcatDevice: vi.fn(),
  setTailcatDeviceEnforcement: vi.fn(),
  getTailcatServeStatus: vi.fn(),
  ensureTailcatServe: vi.fn(),
  retryTailcatServe: vi.fn(),
  stopTailcatServe: vi.fn(),
}));
import {
  addPeerViaTailcat,
  listTailcatForwards,
  retryTailcatForward,
  forgetTailcatForward,
} from '../services/tailcatPeer.js';
import {
  getTailcatDevices,
  approveTailcatDevice,
  revokeTailcatDevice,
  setTailcatDeviceEnforcement,
  getTailcatServeStatus,
  ensureTailcatServe,
  retryTailcatServe,
  stopTailcatServe,
} from '../services/tailcatServe.js';
import instancesRoutes from './instances.js';

const buildApp = (authContext) => {
  const app = express();
  app.use(express.json());
  if (authContext) {
    app.use((req, _res, next) => {
      req.portosAuthContext = authContext;
      next();
    });
    app.use(hostControlRouteGate);
  }
  app.use('/api/instances', instancesRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('POST /api/instances/peers/:id/reciprocate', () => {
  beforeEach(() => {
    instances.getPeers.mockResolvedValue([{ id: 'peer-1' }]);
  });

  it.each([
    ['no-peer-identity', 409, 'PEER_NOT_READY'],
    ['no-categories', 409, 'PEER_NOT_READY'],
    ['http-403', 502, 'PEER_RECIPROCATE_FAILED'],
    ['fetch failed', 502, 'PEER_RECIPROCATE_FAILED'],
  ])('maps %s to HTTP %i with its reason', async (reason, status, code) => {
    instances.enqueueReciprocalSync.mockResolvedValueOnce({ ok: false, reason });

    const res = await request(buildApp()).post('/api/instances/peers/peer-1/reciprocate');

    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code, context: { reason } });
  });

  it.each([undefined, null])('returns HTTP 502 for an absent result (%s)', async (result) => {
    instances.enqueueReciprocalSync.mockResolvedValueOnce(result);

    const res = await request(buildApp()).post('/api/instances/peers/peer-1/reciprocate');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'PEER_RECIPROCATE_FAILED', context: { reason: 'no-result' } });
  });

  it.each([true, false])('passes applied=%s through as 200 JSON', async (applied) => {
    instances.enqueueReciprocalSync.mockResolvedValueOnce({ ok: true, applied });

    const res = await request(buildApp()).post('/api/instances/peers/peer-1/reciprocate');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, applied });
  });
});

describe('POST /api/instances/provision-cert', () => {
  const path = '/api/instances/provision-cert';
  const passwordFree = { enabled: false };
  beforeEach(() => { provisionTailscaleCert.mockReset(); });

  it.each([
    ['local password-free operator', passwordFree, false],
    ['delegated operator session', { enabled: true, authenticated: true, method: 'session' }, true],
  ])('passes the restart hint through for a %s', async (_principal, authContext, remote) => {
    const result = { ok: true, mode: 'tailscale', hostname: 'h.ts.net', wroteNew: true, requiresRestart: true, message: 'Cert installed' };
    provisionTailscaleCert.mockResolvedValue(result);
    const app = buildApp(authContext);
    const res = await request(remote ? remoteRequestHandler(app) : app).post(path);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
  });

  it.each([
    ['anonymous remote caller', passwordFree],
    ['scoped peer', { enabled: true, authenticated: true, method: 'peer' }],
  ])('refuses a %s before invoking the provisioner', async (_principal, authContext) => {
    const res = await request(remoteRequestHandler(buildApp(authContext))).post(path);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(provisionTailscaleCert).not.toHaveBeenCalled();
  });

  it.each([
    ['no-magic-dns', 'No MagicDNS hostname'],
    ['cert-files-missing', 'tailscale cert returned success but cert files are missing.'],
    ['tailscale-cert-failed', 'tailscale cert returned an invalid certificate or private key.'],
    ['tailscale-sandboxed', 'Install the unsandboxed CLI with `brew install tailscale`.'],
  ])('maps the %s failure to HTTP 400 with its message', async (reason, message) => {
    provisionTailscaleCert.mockResolvedValue({ ok: false, reason, message });
    const res = await request(buildApp(passwordFree)).post(path);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: reason, error: message });
  });
});

describe('GET /api/instances/tailnet-suffix', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the shared normalized MagicDNS snapshot used by setup guidance', async () => {
    getTailscaleStatus.mockResolvedValue({
      reason: 'running',
      dnsName: 'host-alpha.example-tailnet.ts.net',
      magicDnsSuffix: 'example-tailnet.ts.net',
      peers: [{
        dnsName: 'host-beta.example-tailnet.ts.net',
        hostName: 'host-beta',
        ips: ['100.64.0.50'],
      }],
    });

    const res = await request(buildApp()).get('/api/instances/tailnet-suffix');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      reason: 'running',
      self: 'host-alpha.example-tailnet.ts.net',
      suffix: 'example-tailnet.ts.net',
      peers: [{
        dnsName: 'host-beta.example-tailnet.ts.net',
        hostName: 'host-beta',
        ips: ['100.64.0.50'],
      }],
    });
  });
});

// #4520: the CoS task form's instance picker reads this. It is deliberately
// narrower than GET /api/instances — no addresses, no sync state, no peer that
// has yet to advertise a federation identity.
describe('GET /api/instances/assignable', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the assignable id/name pairs the picker renders', async () => {
    const assignable = [
      { instanceId: 'self-id', name: 'workstation', isSelf: true },
      { instanceId: 'peer-id', name: 'render-box', isSelf: false }
    ];
    instances.getAssignableInstances.mockResolvedValue(assignable);
    const res = await request(buildApp()).get('/api/instances/assignable');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ instances: assignable });
  });

  it('is not shadowed by the peer routes — a real handler answers it', async () => {
    instances.getAssignableInstances.mockResolvedValue([]);
    const res = await request(buildApp()).get('/api/instances/assignable');
    expect(res.status).toBe(200);
    expect(instances.getAssignableInstances).toHaveBeenCalled();
  });
});

describe('GET /api/instances/sync-status — forPeer scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSyncStatus.mockResolvedValue({ local: { brainSeq: 0, memorySeq: 0, checksums: {} } });
  });

  it('accepts a non-GUID forPeer (older PortOS / `unknown` sentinel) instead of throwing a 500', async () => {
    // Regression: an older PortOS or a prober carrying the `unknown` instance-id
    // sentinel hits us with a non-GUID value. The route must degrade
    // gracefully, not throw a ServerError on every probe cycle.
    const res = await request(buildApp()).get('/api/instances/sync-status?forPeer=unknown');
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: 'unknown' });
  });

  it('accepts a bare empty ?forPeer= (the value z.string().guid() used to 500 on) → undefined', async () => {
    const res = await request(buildApp()).get('/api/instances/sync-status?forPeer=');
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: undefined });
  });

  it('trims whitespace and caps an oversized forPeer at 128 chars', async () => {
    const long = 'x'.repeat(200);
    const res = await request(buildApp()).get(`/api/instances/sync-status?forPeer=%20${long}%20`);
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: 'x'.repeat(128) });
  });

  it('drops a blank/whitespace-only forPeer to undefined (unscoped self-view)', async () => {
    const res = await request(buildApp()).get('/api/instances/sync-status?forPeer=%20%20');
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: undefined });
  });

  it('drops a repeated forPeer (array) to undefined so only a scalar id scopes', async () => {
    const res = await request(buildApp()).get('/api/instances/sync-status?forPeer=a&forPeer=b');
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: undefined });
  });

  it('omits forPeer entirely (legacy inbound-only shape) → undefined', async () => {
    const res = await request(buildApp()).get('/api/instances/sync-status');
    expect(res.status).toBe(200);
    expect(getSyncStatus).toHaveBeenCalledWith({ includeChecksums: true, forPeer: undefined });
  });

  it('surfaces cursorForYou only when getSyncStatus returns one', async () => {
    getSyncStatus.mockResolvedValue({
      local: { brainSeq: 3, memorySeq: 5, checksums: { universe: 'abc' } },
      cursorForYou: 42,
    });
    const res = await request(buildApp()).get('/api/instances/sync-status?forPeer=peer-1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ brainSeq: 3, memorySeq: 5, cursorForYou: 42 });
  });
});

describe('sync-category route validation', () => {
  const instanceId = '11111111-1111-4111-8111-111111111111';
  const categories = Object.fromEntries(
    Object.keys(instances.DEFAULT_SYNC_CATEGORIES).map((key, index) => [key, index % 2 === 0])
  );

  beforeEach(() => {
    vi.clearAllMocks();
    instances.updatePeer.mockImplementation(async (id, updates) => ({ id, ...updates }));
    instances.applyReciprocalSync.mockResolvedValue({ changed: false });
  });

  it('preserves every service category and strips unknown keys on peer updates', async () => {
    const res = await request(buildApp()).put('/api/instances/peers/peer-1')
      .send({ syncCategories: { ...categories, unknownCategory: true } });
    expect(res.status).toBe(200);
    expect(instances.updatePeer).toHaveBeenCalledWith('peer-1', { syncCategories: categories });
  });

  it('allows peer updates that omit syncCategories', async () => {
    const res = await request(buildApp()).put('/api/instances/peers/peer-1')
      .send({ name: 'Example peer' });
    expect(res.status).toBe(200);
    expect(instances.updatePeer).toHaveBeenCalledWith('peer-1', { name: 'Example peer' });
  });

  it('rejects nonboolean known values before updating a peer', async () => {
    const key = Object.keys(categories)[0];
    const res = await request(buildApp()).put('/api/instances/peers/peer-1')
      .send({ syncCategories: { [key]: 'true' } });
    expect(res.status).toBe(400);
    expect(instances.updatePeer).not.toHaveBeenCalled();
  });

  it('preserves the category map through reciprocal validation', async () => {
    const res = await request(buildApp()).post('/api/instances/peers/sync-categories')
      .send({ instanceId, syncCategories: { ...categories, unknownCategory: true } });
    expect(res.status).toBe(200);
    expect(instances.applyReciprocalSync).toHaveBeenCalledWith(instanceId, categories, { fullSync: undefined });
  });

  it('requires the reciprocal category field but accepts an empty map', async () => {
    const app = buildApp();
    const missing = await request(app).post('/api/instances/peers/sync-categories')
      .send({ instanceId });
    expect(missing.status).toBe(400);
    expect(instances.applyReciprocalSync).not.toHaveBeenCalled();

    const empty = await request(app).post('/api/instances/peers/sync-categories')
      .send({ instanceId, syncCategories: {} });
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ applied: false });
    expect(instances.applyReciprocalSync).toHaveBeenCalledWith(instanceId, {}, { fullSync: undefined });
  });
});

describe('POST /api/instances/peers — local address refusal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    instances.addPeer.mockImplementation(async (data) => ({ id: 'peer-new', ...data }));
  });

  it.each(['0.0.0.0', '127.0.0.1', '169.254.1.1'])('rejects %s', async (address) => {
    const res = await request(buildApp()).post('/api/instances/peers').send({ address });
    expect(res.status).toBe(400);
    expect(instances.addPeer).not.toHaveBeenCalled();
  });

  it('accepts a LAN address', async () => {
    const res = await request(buildApp()).post('/api/instances/peers').send({ address: '192.0.2.10' });
    expect(res.status).toBe(201);
  });
});

describe('PUT /api/instances/peers/:id — media provider selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    instances.updatePeer.mockImplementation(async (id, updates) => ({ id, ...updates }));
  });

  it('validates and preserves mixed-version fields in the consumer allowlist', async () => {
    const mediaProvider = {
      enabled: true,
      futureField: 'keep',
      audioModels: [{
        engine: 'minimax-music3',
        modelId: 'minimax-music3',
        futureModelField: 'keep-too',
      }],
    };

    const res = await request(buildApp())
      .put('/api/instances/peers/peer-example')
      .send({ mediaProvider });

    expect(res.status).toBe(200);
    expect(instances.updatePeer).toHaveBeenCalledWith('peer-example', { mediaProvider });
    expect(res.body.mediaProvider).toEqual(mediaProvider);
  });

  it('rejects duplicate engine/model pairs before mutating the peer record', async () => {
    const model = { engine: 'minimax-music3', modelId: 'minimax-music3' };
    const res = await request(buildApp())
      .put('/api/instances/peers/peer-example')
      .send({ mediaProvider: { enabled: true, audioModels: [model, model] } });

    expect(res.status).toBe(400);
    expect(instances.updatePeer).not.toHaveBeenCalled();
  });
});

describe('POST /api/instances/peers/tailcat', () => {
  const tcAddress = 'tcEXAMPLE' + 'A'.repeat(40);
  beforeEach(() => vi.clearAllMocks());

  it('passes the selected HTTPS protocol and credentials through the managed transport', async () => {
    const peer = { id: 'peer-example', transport: 'tailcat', address: '127.0.0.1', port: 15555, protocol: 'https' };
    addPeerViaTailcat.mockResolvedValue(peer);
    const auth = { password: 'example-password' };
    const res = await request(buildApp()).post('/api/instances/peers/tailcat')
      .send({ tcAddress: ` ${tcAddress} `, protocol: 'https', auth });
    expect(res.status).toBe(201);
    expect(addPeerViaTailcat).toHaveBeenCalledWith({ tcAddress, protocol: 'https', auth, remotePort: 5565 });
    expect(instances.sanitizePeerForClient).toHaveBeenCalledWith(peer);
    expect(res.body).toEqual(peer);
  });

  it('rejects invalid addresses and protocols without starting a transport', async () => {
    for (const body of [{ tcAddress: 'invalid' }, { tcAddress, protocol: 'file' }]) {
      const res = await request(buildApp()).post('/api/instances/peers/tailcat').send(body);
      expect(res.status).toBe(400);
    }
    expect(addPeerViaTailcat).not.toHaveBeenCalled();
  });

  it('keeps the classic loopback guard in force', async () => {
    const res = await request(buildApp()).post('/api/instances/peers')
      .send({ address: '127.0.0.1', port: 15555, transport: 'tailcat' });
    expect(res.status).toBe(400);
    expect(instances.addPeer).not.toHaveBeenCalled();
    expect(addPeerViaTailcat).not.toHaveBeenCalled();
  });
});

describe('saved tailcat forward routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists saved forwards ahead of the /peers/:id patterns', async () => {
    const rows = [{ id: 'fwd_1', tcAddress: 'tcEX…wxyz', status: 'failed', lastError: 'startup timed out' }];
    listTailcatForwards.mockResolvedValue(rows);
    const res = await request(buildApp()).get('/api/instances/peers/tailcat/forwards');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ forwards: rows });
  });

  it('probes a repaired forward immediately instead of returning stale offline backoff', async () => {
    const peer = { id: 'peer-example', transport: 'tailcat', address: '127.0.0.1', port: 15556 };
    retryTailcatForward.mockResolvedValue(peer);
    const recovered = { ...peer, status: 'online', consecutiveFailures: 0, nextProbeAt: null };
    instances.probePeer.mockResolvedValue(recovered);
    const res = await request(buildApp()).post('/api/instances/peers/tailcat/forwards/fwd_1/retry');
    expect(res.status).toBe(200);
    expect(retryTailcatForward).toHaveBeenCalledWith('fwd_1', {});
    expect(instances.probePeer).toHaveBeenCalledWith(peer);
    expect(instances.sanitizePeerForClient).toHaveBeenCalledWith(recovered);
    expect(res.body).toEqual(recovered);
  });

  it('keeps a reachable but unpaired peer distinct from a recovered peer', async () => {
    const peer = { id: 'peer-example', transport: 'tailcat', port: 15555 };
    retryTailcatForward.mockResolvedValue(peer);
    instances.probePeer.mockResolvedValue({ ...peer, status: 'offline', authRequired: true });
    const res = await request(buildApp()).post('/api/instances/peers/tailcat/forwards/fwd_1/retry');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authRequired: true, status: 'offline' });
  });

  it('validates replacement capabilities before restarting a saved forward', async () => {
    const tcAddress = 'tcEXAMPLE' + 'A'.repeat(40);
    const peer = { id: 'peer-example', port: 15555 };
    retryTailcatForward.mockResolvedValue(peer);
    instances.probePeer.mockResolvedValue(peer);
    const ok = await request(buildApp()).post('/api/instances/peers/tailcat/forwards/fwd_1/retry').send({ tcAddress });
    expect(ok.status).toBe(200);
    expect(retryTailcatForward).toHaveBeenCalledWith('fwd_1', { tcAddress });
    retryTailcatForward.mockClear();
    const bad = await request(buildApp()).post('/api/instances/peers/tailcat/forwards/fwd_1/retry').send({ tcAddress: 'x'.repeat(30) });
    expect(bad.status).toBe(400);
    expect(retryTailcatForward).not.toHaveBeenCalled();
  });

  it('forgets a saved forward', async () => {
    forgetTailcatForward.mockResolvedValue({ id: 'fwd_1', peerId: 'peer-example' });
    const res = await request(buildApp()).delete('/api/instances/peers/tailcat/forwards/fwd_1');
    expect(res.status).toBe(200);
    expect(forgetTailcatForward).toHaveBeenCalledWith('fwd_1');
    expect(res.body).toEqual({ id: 'fwd_1', peerId: 'peer-example' });
  });
});


describe('tailcat serve routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns serve status including a copyable address shape', async () => {
    const status = {
      enabled: true,
      status: 'active',
      live: true,
      localPort: 5555,
      keyName: 'portos-api',
      tcAddress: 'tcEXAMPLE' + 'A'.repeat(40),
      tcAddressRedacted: 'tcEX…AAAA',
      hasAddress: true,
      lastError: null,
      lastErrorAt: null,
    };
    getTailcatServeStatus.mockResolvedValue(status);
    const res = await request(buildApp()).get('/api/instances/peers/tailcat/serve');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
  });

  it('starts serve via POST', async () => {
    const status = { enabled: true, live: true, status: 'active', localPort: 5555, keyName: 'portos-api', hasAddress: true };
    ensureTailcatServe.mockResolvedValue(status);
    const res = await request(buildApp()).post('/api/instances/peers/tailcat/serve').send({});
    expect(res.status).toBe(200);
    expect(ensureTailcatServe).toHaveBeenCalled();
    expect(res.body).toEqual(status);
  });

  it('retries and stops serve', async () => {
    retryTailcatServe.mockResolvedValue({ enabled: true, live: true, status: 'active' });
    stopTailcatServe.mockResolvedValue({ enabled: false, live: false, status: 'stopped' });
    const retry = await request(buildApp()).post('/api/instances/peers/tailcat/serve/retry');
    expect(retry.status).toBe(200);
    expect(retryTailcatServe).toHaveBeenCalled();
    const stop = await request(buildApp()).delete('/api/instances/peers/tailcat/serve');
    expect(stop.status).toBe(200);
    expect(stopTailcatServe).toHaveBeenCalledWith({ disable: true });
  });
});

it('rejects main API and HTTP mirror ports for managed serving', async () => {
  for (const localPort of [5555, 5553]) {
    const response = await request(buildApp()).post('/api/instances/peers/tailcat/serve').send({ localPort });
    expect(response.status).toBe(400);
  }
});

describe('GET /api/instances/peers/:id/full-sync-coverage', () => {
  it('preserves unavailable coverage and partial counts on the local endpoint', async () => {
    instances.getPeers.mockResolvedValue([{ id: 'peer-1', instanceId: 'remote-1' }]);
    const coverage = {
      total: 2, confirmed: 2, pending: 0, fullyMirrored: false,
      available: false, partial: true,
      failedReads: [{ kind: 'universe', operation: 'records' }],
      byKind: { universe: { total: 0, confirmed: 0, pending: 0, partial: true } },
    };
    getFullSyncCoverageForPeer.mockResolvedValue(coverage);
    const res = await request(buildApp()).get('/api/instances/peers/peer-1/full-sync-coverage');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(coverage);
    expect(getFullSyncCoverageForPeer).toHaveBeenCalledWith('remote-1');
  });
});


describe('local peer admission configuration', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(verifySession).mockResolvedValue(false); });
  it('starts automatic pairing from an authenticated local session', async () => {
    vi.mocked(verifySession).mockResolvedValue(true);
    instances.pairPeerSyncSecret.mockResolvedValue({ id: 'peer-a', hasSyncSecret: true });
    const res = await request(buildApp()).post('/api/instances/peers/peer-a/pair-secret');
    expect(res.status).toBe(200);
    expect(instances.pairPeerSyncSecret).toHaveBeenCalledWith('peer-a');
  });

  it.each([
    ['RFC UUID', '11111111-1111-4111-8111-111111111111', 200],
    ['legacy GUID', '191aaece-a492-f1ee-666d-d4661eadc132', 200],
    ['malformed identity', 'not-a-guid', 400],
  ])('validates the %s during Basic-auth bootstrap', async (_label, instanceId, status) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.portosAuthContext = { enabled: true, authenticated: true, method: 'basic' };
      next();
    });
    app.use('/api/instances', instancesRoutes);
    app.use(errorMiddleware);
    instances.acceptPeerSyncSecretFromPeer.mockResolvedValue({ id: 'peer-a' });
    const res = await request(remoteRequestHandler(app)).post('/api/instances/peers/pair-secret')
      .set('X-PortOS-Instance-Id', instanceId)
      .send({ syncSecret: 'synthetic-pair-secret-32-characters-long' });
    expect(res.status).toBe(status);
    if (status === 400) {
      expect(res.body.code).toBe('PEER_IDENTITY_REQUIRED');
      expect(instances.acceptPeerSyncSecretFromPeer).not.toHaveBeenCalled();
      return;
    }
    expect(res.body).toEqual({ paired: true });
    expect(instances.acceptPeerSyncSecretFromPeer).toHaveBeenCalledWith(instanceId, 'synthetic-pair-secret-32-characters-long');
  });

  it('does not let a scoped peer credential use the setup endpoint', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.portosAuthContext = { enabled: true, authenticated: true, method: 'peer' };
      next();
    });
    app.use('/api/instances', instancesRoutes);
    app.use(errorMiddleware);
    const res = await request(remoteRequestHandler(app)).post('/api/instances/peers/pair-secret')
      .set('X-PortOS-Instance-Id', '11111111-1111-4111-8111-111111111111')
      .send({ syncSecret: 'synthetic-pair-secret-32-characters-long' });
    expect(res.status).toBe(403);
    expect(instances.acceptPeerSyncSecretFromPeer).not.toHaveBeenCalled();
  });

  it('rejects an anonymous remote transport even when it forwards localhost headers', async () => {
    const res = await request(remoteRequestHandler(buildApp())).put('/api/instances/peers/peer-a')
      .set('Host', 'localhost').set('Origin', 'http://localhost').set('X-Forwarded-For', '127.0.0.1')
      .send({ syncSecret: 'synthetic-pair-secret-32-characters-long' });
    expect(res.status).toBe(403);
    expect(instances.updatePeer).not.toHaveBeenCalled();
  });
  it('rejects a request the auth gate never classified, even over loopback', async () => {
    const res = await request(buildApp()).put('/api/instances/peers/peer-a')
      .send({ syncSecret: 'synthetic-pair-secret-32-characters-long' });
    expect(res.status).toBe(403);
    expect(instances.updatePeer).not.toHaveBeenCalled();
  });

  const buildAppWithAuth = (auth) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.portosAuthContext = auth; next(); });
    app.use('/api/instances', instancesRoutes);
    app.use(errorMiddleware);
    return app;
  };
  const passwordFree = { enabled: false, authenticated: false, method: null };

  it('admits a local caller on a password-free install to peer CRUD', async () => {
    instances.updatePeer.mockResolvedValue({ id: 'peer-a' });
    const res = await request(buildAppWithAuth(passwordFree)).put('/api/instances/peers/peer-a')
      .send({ name: 'Peer A' });
    expect(res.status).toBe(200);
    expect(instances.updatePeer).toHaveBeenCalledWith('peer-a', { name: 'Peer A' });
  });

  it('still refuses a remote password-free caller and a peer credential on peer CRUD', async () => {
    const remote = await request(remoteRequestHandler(buildAppWithAuth(passwordFree))).put('/api/instances/peers/peer-a')
      .send({ name: 'Peer A' });
    expect(remote.status).toBe(403);
    const peer = await request(buildAppWithAuth({ enabled: false, authenticated: true, method: 'peer', peerId: 'peer-a' }))
      .put('/api/instances/peers/peer-a').send({ name: 'Peer A' });
    expect(peer.status).toBe(403);
    expect(instances.updatePeer).not.toHaveBeenCalled();
  });

  describe('reciprocal sync callback', () => {
    const instanceId = '11111111-1111-4111-8111-111111111111';
    const path = '/api/instances/peers/sync-categories';
    const syncSecret = 'synthetic-pair-secret-32-characters-long';
    const body = { instanceId, syncCategories: { goals: true } };
    let data;
    let app;
    let peer;

    beforeEach(() => {
      instances.applyReciprocalSync.mockReset();
      peer = { id: 'peer-a', instanceId, syncSecret, syncCategories: {}, syncEnabled: false };
      data = { peers: [peer] };
      loadData.mockResolvedValue(data);
      withData.mockImplementation(async (mutate) => mutate(data, vi.fn()));

      const authenticatedApp = express();
      authenticatedApp.use(express.json());
      authenticatedApp.use(authGate);
      authenticatedApp.use('/api/instances', instancesRoutes);
      authenticatedApp.use(errorMiddleware);
      app = remoteRequestHandler(authenticatedApp);
    });

    const pairedCallback = () => request(app).post(path)
      .set(PEER_INSTANCE_HEADER, instanceId)
      .set(PEER_AUTH_HEADER, derivePeerAuthToken(syncSecret, instanceId));

    it('applies a paired peer’s requested categories to its own record', async () => {
      const res = await pairedCallback().send(body);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ applied: true });
      expect(peer).toMatchObject({ syncCategories: { goals: true }, syncEnabled: true });

      const repeat = await pairedCallback().send(body);
      expect(repeat.status).toBe(200);
      expect(repeat.body).toEqual({ applied: false });
    });

    it('refuses a peer credential reciprocating for a different instance id', async () => {
      const otherInstance = '22222222-2222-4222-8222-222222222222';
      const other = { id: 'peer-b', instanceId: otherInstance, syncCategories: {}, syncEnabled: false };
      data.peers.push(other);
      const res = await pairedCallback().send({ ...body, instanceId: otherInstance });

      expect(res.status).toBe(403);
      expect(other.syncCategories).toEqual({});
      expect(instances.applyReciprocalSync).not.toHaveBeenCalled();
    });

    it('refuses an anonymous remote caller with the same instance header', async () => {
      const res = await request(app).post(path).set(PEER_INSTANCE_HEADER, instanceId).send(body);

      expect(res.status).toBe(403);
      expect(peer).toMatchObject({ syncCategories: {}, syncEnabled: false });
      expect(instances.applyReciprocalSync).not.toHaveBeenCalled();
    });

    it('refuses Basic callers', async () => {
      const res = await request(remoteRequestHandler(buildAppWithAuth({ enabled: true, authenticated: true, method: 'basic' })))
        .post(path).set(PEER_INSTANCE_HEADER, instanceId).send(body);

      expect(res.status).toBe(403);
      expect(instances.applyReciprocalSync).not.toHaveBeenCalled();
    });

    it('applies an operator session’s categories to an unpaired record', async () => {
      delete peer.syncSecret;
      vi.mocked(verifySession).mockResolvedValue(true);

      const res = await request(app).post(path).set('Authorization', 'Bearer synthetic-operator-token').send(body);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ applied: true });
      expect(peer).toMatchObject({ syncCategories: { goals: true }, syncEnabled: true });
    });
  });
  it('refuses anonymous reciprocal admission of discovery peers', async () => {
    const res = await request(remoteRequestHandler(buildApp())).post('/api/instances/peers/sync-categories')
      .send({ instanceId: '11111111-1111-4111-8111-111111111111', syncCategories: { universe: true }, fullSync: true });
    expect(res.status).toBe(403);
    expect(instances.applyReciprocalSync).not.toHaveBeenCalled();
  });
  it('allows an authenticated operator to configure the secret remotely', async () => {
    vi.mocked(verifySession).mockResolvedValue(true);
    instances.updatePeer.mockResolvedValue({ id: 'peer-a', hasSyncSecret: true });
    const res = await request(remoteRequestHandler(buildApp())).put('/api/instances/peers/peer-a')
      .set('Authorization', 'Bearer synthetic-operator-token')
      .send({ syncSecret: 'synthetic-pair-secret-32-characters-long' });
    expect(res.status).toBe(200);
    expect(instances.updatePeer).toHaveBeenCalledWith('peer-a', { syncSecret: 'synthetic-pair-secret-32-characters-long' });
  });
});

describe('Tailcat device management routes', () => {
  beforeEach(() => { vi.clearAllMocks(); verifySession.mockResolvedValue(true); });
  const publicKey = `nodekey:${'3'.repeat(64)}`;
  it('accepts only explicit public identities and boolean enforcement', async () => {
    approveTailcatDevice.mockResolvedValue({ devices: [{ id: 'example', publicKey }] });
    expect((await request(buildApp()).post('/api/instances/peers/tailcat/devices').send({ label: 'Example phone', publicKey })).status).toBe(200);
    expect(approveTailcatDevice).toHaveBeenCalledWith({ label: 'Example phone', publicKey });
    for (const body of [{ label: 'Phone', publicKey: 'privkey:example' }, { label: 'Phone', publicKey, privateKey: 'example' }]) {
      expect((await request(buildApp()).post('/api/instances/peers/tailcat/devices').send(body)).status).toBe(400);
    }
    setTailcatDeviceEnforcement.mockResolvedValue({ enforcement: { enabled: true } });
    expect((await request(buildApp()).patch('/api/instances/peers/tailcat/devices/enforcement').send({ enabled: true })).status).toBe(200);
    expect(setTailcatDeviceEnforcement).toHaveBeenCalledWith(true);
    expect((await request(buildApp()).patch('/api/instances/peers/tailcat/devices/enforcement').send({ enabled: 'true' })).status).toBe(400);
    revokeTailcatDevice.mockResolvedValue({ devices: [] });
    expect((await request(buildApp()).delete('/api/instances/peers/tailcat/devices/example')).status).toBe(200);
    expect(revokeTailcatDevice).toHaveBeenCalledWith('example');
    getTailcatDevices.mockResolvedValue({ devices: [] });
    expect((await request(buildApp()).get('/api/instances/peers/tailcat/devices')).status).toBe(200);
  });

  it('refuses remote capability holders and header spoofing without an operator session', async () => {
    verifySession.mockResolvedValue(false);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.portosAuthContext = { enabled: false }; next(); });
    app.use((req, res, next) => remoteRequestHandler(() => next())(req, res));
    app.use('/api/instances', instancesRoutes);
    app.use(errorMiddleware);
    for (const [method, path, body] of [
      ['get', '/devices'], ['post', '/devices', { label: 'Unapproved', publicKey }],
      ['patch', '/devices/enforcement', { enabled: false }], ['delete', '/devices/example'], ['get', '/serve'],
    ]) {
      const response = await request(app)[method](`/api/instances/peers/tailcat${path}`)
        .set('X-PortOS-Local', 'true').set('X-Forwarded-For', '127.0.0.1').send(body);
      expect(response.status).toBe(403);
    }
    expect(approveTailcatDevice).not.toHaveBeenCalled();
    expect(setTailcatDeviceEnforcement).not.toHaveBeenCalled();
    expect(revokeTailcatDevice).not.toHaveBeenCalled();
    expect(getTailcatDevices).not.toHaveBeenCalled();
  });
});

describe('POST /api/instances/peers/announce rate limiting and identity binding', () => {
  const peerInstanceId = '11111111-1111-4111-8111-111111111111';
  const otherInstanceId = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    vi.clearAllMocks();
    __resetAnnounceRateLimitForTests();
    instances.getPeers.mockResolvedValue([]);
    instances.handleAnnounce.mockResolvedValue({
      created: false,
      pending: true,
      queued: true,
      peer: null,
      discovery: { id: 'disc-1', address: '127.0.0.1', port: 5555, instanceId: peerInstanceId },
    });
  });

  it('returns HTTP 202 pending for unapproved announcements and HTTP 429 once the per-IP rate limit is exceeded', async () => {
    const app = buildApp({ enabled: false, authenticated: false, method: null });

    for (let i = 0; i < ANNOUNCE_PER_IP_LIMIT; i += 1) {
      const res = await request(app).post('/api/instances/peers/announce')
        .send({ instanceId: peerInstanceId, port: 5555 + i, name: `peer-${i}` });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ pending: true, queued: true, peer: null });
    }
    expect(instances.handleAnnounce).toHaveBeenCalledTimes(ANNOUNCE_PER_IP_LIMIT);

    instances.handleAnnounce.mockClear();
    const throttled = await request(app).post('/api/instances/peers/announce')
      .send({ instanceId: otherInstanceId, port: 5999, name: 'burst' });
    expect(throttled.status).toBe(429);
    expect(throttled.body.code).toBe('ANNOUNCE_RATE_LIMITED');
    expect(throttled.headers['retry-after']).toBeDefined();
    expect(instances.handleAnnounce).not.toHaveBeenCalled();
  });

  it('rejects a paired peer announcing a different instanceId with HTTP 403', async () => {
    instances.getPeers.mockResolvedValue([
      { id: 'peer-a', instanceId: peerInstanceId, syncSecret: 'synthetic-pair-secret-32-characters-long' },
    ]);
    const app = buildApp({ enabled: true, authenticated: true, method: 'peer', peerId: 'peer-a' });

    const forbidden = await request(remoteRequestHandler(app))
      .post('/api/instances/peers/announce')
      .set(PEER_INSTANCE_HEADER, peerInstanceId)
      .send({ instanceId: otherInstanceId, port: 5555, name: 'spoofed' });

    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('PEER_IDENTITY_MISMATCH');
    expect(instances.handleAnnounce).not.toHaveBeenCalled();

    instances.handleAnnounce.mockResolvedValueOnce({
      created: false,
      peer: { instanceId: peerInstanceId },
    });
    const allowed = await request(remoteRequestHandler(app))
      .post('/api/instances/peers/announce')
      .set(PEER_INSTANCE_HEADER, peerInstanceId)
      .send({ instanceId: peerInstanceId, port: 5555, name: 'self' });
    expect(allowed.status).toBe(200);
    expect(instances.handleAnnounce).toHaveBeenCalledOnce();
  });
});

describe('Pending discovery operator routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifySession).mockResolvedValue(true);
  });

  it('lists, approves, and dismisses pending discoveries for an operator', async () => {
    const discovery = { id: 'disc-1', address: '192.0.2.10', port: 5555, name: 'New Peer', host: null };
    const promoted = { id: 'peer-new', address: '192.0.2.10', port: 5555, name: 'New Peer', host: null };
    instances.listPendingDiscoveries.mockReturnValue([discovery]);
    instances.approvePendingDiscovery.mockResolvedValue(promoted);
    instances.dismissPendingDiscovery.mockReturnValue(discovery);

    const app = buildApp({ enabled: false, authenticated: false, method: null });
    const listRes = await request(app).get('/api/instances/peers/discoveries');
    expect(listRes.status).toBe(200);
    expect(listRes.body).toEqual({ discoveries: [discovery] });

    const approveRes = await request(app).post('/api/instances/peers/discoveries/disc-1/approve');
    expect(approveRes.status).toBe(201);
    expect(approveRes.body).toEqual(promoted);
    expect(instances.approvePendingDiscovery).toHaveBeenCalledWith('disc-1');

    const dismissRes = await request(app).delete('/api/instances/peers/discoveries/disc-1');
    expect(dismissRes.status).toBe(200);
    expect(dismissRes.body).toEqual({ success: true });
    expect(instances.dismissPendingDiscovery).toHaveBeenCalledWith('disc-1');
  });

  it('returns 404 when approving or dismissing an unknown discovery', async () => {
    instances.approvePendingDiscovery.mockResolvedValue(null);
    instances.dismissPendingDiscovery.mockReturnValue(null);

    const app = buildApp({ enabled: false, authenticated: false, method: null });
    expect((await request(app).post('/api/instances/peers/discoveries/missing/approve')).status).toBe(404);
    expect((await request(app).delete('/api/instances/peers/discoveries/missing')).status).toBe(404);
  });

  it('refuses anonymous remote and scoped peer callers on pending discovery routes', async () => {
    vi.mocked(verifySession).mockResolvedValue(false);
    const remoteAnon = remoteRequestHandler(buildApp({ enabled: false, authenticated: false, method: null }));
    const scopedPeer = remoteRequestHandler(buildApp({ enabled: true, authenticated: true, method: 'peer', peerId: 'peer-a' }));

    for (const app of [remoteAnon, scopedPeer]) {
      expect((await request(app).get('/api/instances/peers/discoveries')).status).toBe(403);
      expect((await request(app).post('/api/instances/peers/discoveries/disc-1/approve')).status).toBe(403);
      expect((await request(app).delete('/api/instances/peers/discoveries/disc-1')).status).toBe(403);
    }
    expect(instances.approvePendingDiscovery).not.toHaveBeenCalled();
    expect(instances.dismissPendingDiscovery).not.toHaveBeenCalled();
  });
});


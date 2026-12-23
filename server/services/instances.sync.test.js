import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'dns/promises';
import { registerInstanceExecutionAuthorityGuard } from './instanceIdentity.js';
import { readJSONFile, atomicWrite } from '../lib/fileUtils.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { instanceEvents } from './instanceEvents.js';
import { connectToPeer, disconnectFromPeer } from './peer/peerSocketRelay.js';
import { peerBaseUrl } from '../lib/peer/peerUrl.js';
import {
  handleAnnounce,
  approvePendingDiscovery,
  dismissPendingDiscovery,
  listPendingDiscoveries,
  stopPolling,
  __resetPeersSeenOnlineForTests,
  __resetPeerWakesForTests,
  __resetPendingDiscoveriesForTests,
} from './instances.js';

// This suite tests the real instances.js implementation — cancel the global
// vitest.setup.js mock so the real getPeers (and all other exports) are used.
// The global mock stubs getPeers → [] to prevent live peer fan-out in tests
// that create records; here we instead mock instances.js's own dependencies
// (fileUtils, asyncMutex, etc.) to make the real code deterministic.
vi.unmock('./instances.js');

const { ensureDirMock, atomicWriteMock } = vi.hoisted(() => ({
  ensureDirMock: vi.fn().mockResolvedValue(undefined),
  atomicWriteMock: vi.fn().mockResolvedValue(undefined),
}));

// Mock dependencies before importing the module
vi.mock('fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../lib/fileCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureDir: ensureDirMock,
  atomicWrite: atomicWriteMock,
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  tryReadFile: vi.fn().mockResolvedValue(null),
  dataPath: (name) => `/mock/data/${name}`,
  readJSONFile: vi.fn(),
  ensureDir: ensureDirMock,
  atomicWrite: atomicWriteMock,
  PATHS: { data: '/mock/data' }
}));

vi.mock('../lib/asyncMutex.js', () => ({
  createMutex: () => (fn) => fn()
}));

vi.mock('dns/promises', () => ({ default: { lookup: vi.fn() } }));

// HTTPS must use the same per-test transport as HTTP, after real host admission.
vi.mock('../lib/httpClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  insecureFetch: () => (...args) => fetch(...args)
}));

vi.mock('./instanceEvents.js', () => ({
  instanceEvents: {
    emit: vi.fn()
  }
}));

vi.mock('./peer/peerSocketRelay.js', () => ({
  connectToPeer: vi.fn(),
  disconnectFromPeer: vi.fn()
}));

vi.mock('./tailcatPeer.js', () => ({
  stopForwardForPeer: vi.fn().mockResolvedValue(undefined),
  listTailcatForwards: vi.fn().mockResolvedValue([]),
  attachTailcatForwardsToPeers: async (peers) => peers,
  attachTailcatForwardToPeer: async (peer) => peer,
}));

vi.mock('../lib/ports.js', () => ({
  DEFAULT_PEER_PORT: 5555
}));

vi.mock('../lib/tailscale.js', () => ({
  getTailscaleStatus: vi.fn()
}));

describe('instances.js', () => {
beforeEach(() => {
    vi.clearAllMocks();
    registerInstanceExecutionAuthorityGuard(null);
    __resetPeersSeenOnlineForTests();
    __resetPeerWakesForTests();
    __resetPendingDiscoveriesForTests();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn());
    dns.lookup.mockResolvedValue([]);
    readJSONFile.mockResolvedValue({ self: null, peers: [] });
    getTailscaleStatus.mockResolvedValue({ available: true, running: true, state: 'Running', reason: 'running' });
  });

afterEach(() => {
    stopPolling();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

describe('handleAnnounce', () => {
    let expectedUpdates;
    let expectedProbes;
    let expectedReplies;
    let completedWrites;

    const response = (body) => ({ ok: true, status: 200, json: async () => body });
    const transport = async (url) => {
      const { pathname } = new URL(url);
      if (pathname === '/api/system/health/details') return response({ version: '1.7.0' });
      if (pathname === '/api/apps') return response([]);
      if (pathname === '/api/instances/sync-status') return response({});
      if (pathname === '/api/instances/peers/announce') return response({});
      throw new Error(`Unexpected announcement fixture endpoint: ${pathname}`);
    };
    const announce = (payload) => {
      expectedUpdates++;
      return handleAnnounce(payload);
    };
    const settleAnnouncements = () => vi.waitFor(() => {
      expect(connectToPeer.mock.calls.length + disconnectFromPeer.mock.calls.length).toBe(expectedProbes);
      expect(fetch.mock.calls.filter(([url]) => new URL(url).pathname === '/api/instances/peers/announce')).toHaveLength(expectedReplies);
      // Registration/wake, probe persistence, then markDirection after a reply.
      expect(completedWrites).toBe(expectedUpdates + expectedProbes + expectedReplies);
      expect(vi.getTimerCount()).toBe(0);
    });

    beforeEach(() => {
      expectedUpdates = 0;
      expectedProbes = 1;
      expectedReplies = 0;
      completedWrites = 0;
      fetch.mockImplementation(transport);
      dns.lookup.mockResolvedValue([{ address: '192.0.2.10', family: 4 }]);
      atomicWrite.mockImplementation(async () => { completedWrites++; });
    });

    afterEach(async () => {
      await settleAnnouncements();
      atomicWrite.mockResolvedValue(undefined);
    });

    it.each(['approved', 'wake'])('waits for a delayed %s probe and its follow-on writes before fixture teardown', async (kind) => {
      const waking = kind === 'wake';
      expectedReplies = 1;
      const peer = {
        id: 'peer-delayed', instanceId: 'remote-delayed', address: '192.0.2.10', port: 5555,
        status: 'offline', enabled: true, directions: ['inbound'],
        syncSecret: 'synthetic-pair-secret-32-characters-long'
      };
      const store = {
        self: { instanceId: 'local-instance', name: 'Example local' },
        peers: waking ? [peer] : []
      };
      readJSONFile.mockResolvedValue(store);
      const healthStarted = Promise.withResolvers();
      const healthBody = Promise.withResolvers();
      const replyStarted = Promise.withResolvers();
      const replyResponse = Promise.withResolvers();
      const writeStarted = Promise.withResolvers();
      const finishWrite = Promise.withResolvers();
      const write = atomicWrite.getMockImplementation();
      atomicWrite.mockImplementation(async (...args) => {
        const stored = args[1].peers[0];
        if (stored?.lastProbe && stored.directions.includes('outbound')) {
          writeStarted.resolve();
          await finishWrite.promise;
        }
        await write(...args);
      });
      fetch.mockImplementation(async (url) => {
        if (new URL(url).pathname === '/api/system/health/details') {
          return { ...response({}), json: () => {
            healthStarted.resolve();
            return healthBody.promise;
          } };
        }
        if (new URL(url).pathname === '/api/instances/peers/announce') {
          replyStarted.resolve();
          return replyResponse.promise;
        }
        return transport(url);
      });

      let approvedPeer = null;
      if (waking) {
        const result = await announce({ instanceId: peer.instanceId, address: peer.address, port: peer.port });
        expect(result.created).toBe(false);
      } else {
        const queued = await handleAnnounce({ instanceId: peer.instanceId, address: peer.address, port: peer.port });
        expect(queued.pending).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
        expectedUpdates++;
        approvedPeer = await approvePendingDiscovery(queued.discovery.id);
      }
      let settled = false;
      const settlement = settleAnnouncements().then(() => { settled = true; });
      try {
        await healthStarted.promise;
        expect(settled).toBe(false);
        expect(connectToPeer).not.toHaveBeenCalled();
        healthBody.resolve({ instanceId: peer.instanceId, version: '1.7.0' });
        await replyStarted.promise;
        expect(settled).toBe(false);
        expect(connectToPeer).toHaveBeenCalledWith(waking ? peer : approvedPeer);
        replyResponse.resolve(response({}));
        await writeStarted.promise;
        expect(settled).toBe(false);
        expect(vi.isFakeTimers()).toBe(true);
        expect(vi.isMockFunction(globalThis.fetch)).toBe(true);
      } finally {
        healthBody.resolve({ instanceId: peer.instanceId });
        replyResponse.resolve(response({}));
        finishWrite.resolve();
        await settlement;
      }
      expect(settled).toBe(true);
      const probed = waking ? peer : approvedPeer;
      expect(probed.lastProbe.ok).toBe(true);
      expect(connectToPeer).toHaveBeenCalledWith(probed);
      expect(probed.directions).toContain('outbound');
    });

    it('emits peer:online once per process when an announce marks a known peer online (#11750)', async () => {
      const peer = { id: 'peer-local', instanceId: 'peer-a', address: '192.0.2.10', port: 5555,
        name: 'Example peer', status: 'online', directions: ['outbound'] };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      const onlineEmits = () => instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online').length;

      await announce({ instanceId: 'peer-a', address: '192.0.2.10', port: 5555 });
      expect(onlineEmits()).toBe(1);

      await announce({ instanceId: 'peer-a', address: '192.0.2.10', port: 5555 });
      expect(onlineEmits()).toBe(1);
    });

    it('does not emit peer:online for a forged announce that was not trusted', async () => {
      const peer = { id: 'peer-local', instanceId: 'peer-a', address: '192.0.2.10', port: 5555,
        name: 'Example peer', status: 'online', directions: ['outbound'] };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      await announce({ instanceId: 'peer-a', address: '198.51.100.99', port: 5555 });
      expect(instanceEvents.emit).not.toHaveBeenCalledWith('peer:online', expect.anything());
    });

    it('keeps an admitted peer identity, callback endpoint and consent unchanged after forged discovery', async () => {
      expectedProbes = 0;
      const peer = { id: 'peer-local', instanceId: 'peer-a', address: '192.0.2.10', port: 5555,
        host: 'configured.example.com', directions: ['inbound'], syncSecret: 'synthetic-pair-secret-32-characters-long',
        syncEnabled: false, syncCategories: { universe: false } };
      const before = structuredClone(peer);
      readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });
      await announce({ instanceId: 'peer-forged', address: '192.0.2.10', port: 5555, host: 'attacker.example.com' });
      expect(peer).toEqual(before);
    });

    it('ignores host/port/name/status from an announce whose address does not match the stored peer, even without a syncSecret', async () => {
      expectedReplies = 1;
      // instanceId is public (GET /api/system/health, unauthenticated), so a caller
      // that only knows it — but isn't calling from the peer's real address — must
      // not be able to redirect this peer record to a host of their choosing.
      const peer = {
        id: 'peer-local', instanceId: 'peer-a', address: '192.0.2.10', port: 5555,
        host: 'configured.example.com', name: 'configured.example.com', status: 'offline',
        directions: ['outbound']
      };
      const before = structuredClone(peer);
      readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });

      const result = await announce({
        instanceId: 'peer-a', address: '198.51.100.99', port: 443,
        host: 'attacker.example.com', name: 'attacker'
      });

      expect(result.created).toBe(false);
      // Forged callers learn nothing beyond the public instanceId they already sent.
      expect(result.peer).toEqual({ instanceId: 'peer-a' });
      expect(peerBaseUrl(peer)).toBe(peerBaseUrl(before));
      expect(peer.host).toBe(before.host);
      expect(peer.port).toBe(before.port);
      expect(peer.name).toBe(before.name);
      expect(peer.status).toBe(before.status);
    });

    it('returns only the instanceId for an already-paired peer', async () => {
      const peer = { id: 'peer-local', instanceId: 'peer-a', address: '192.0.2.10', port: 5555,
        syncSecret: 'synthetic-pair-secret-32-characters-long', lastHealth: { ok: true }, lastApps: [{ id: 'x' }] };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      const result = await announce({ instanceId: 'peer-a', address: '192.0.2.10', port: 5555 });
      expect(result).toEqual({ created: false, peer: { instanceId: 'peer-a' } });
      await settleAnnouncements();
    });

    it('refuses a remote-ingress announce with an unknown instanceId: no peer created, no probe', async () => {
      expectedProbes = 0;
      expectedUpdates = 0;
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      await expect(handleAnnounce({ address: '127.0.0.1', port: 5553, instanceId: 'new-id', host: null, viaRemoteIngress: true }))
        .rejects.toMatchObject({ status: 400 });
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('refuses to create a peer at a loopback address even without remote ingress', async () => {
      expectedProbes = 0;
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      await expect(handleAnnounce({ address: '127.0.0.1', port: 5553, instanceId: 'new-id' }))
        .rejects.toMatchObject({ status: 400 });
    });

    it('does not let a port-15555 announce match, mutate or return a tailcat peer', async () => {
      expectedProbes = 0;
      const tc = { id: 'tc', address: '127.0.0.1', port: 15555, transport: 'tailcat', instanceId: 'real-id', directions: ['outbound'] };
      const before = structuredClone(tc);
      readJSONFile.mockResolvedValue({ self: null, peers: [tc] });
      await expect(handleAnnounce({ address: '127.0.0.1', port: 15555, instanceId: 'attacker-id', viaRemoteIngress: true }))
        .rejects.toMatchObject({ status: 400 });
      expect(tc).toEqual(before);
    });

    it('still lets an existing tailcat peer announce by instanceId over remote ingress', async () => {
      const tc = { id: 'tc', address: '127.0.0.1', port: 15555, transport: 'tailcat', instanceId: 'real-id', directions: ['outbound'] };
      readJSONFile.mockResolvedValue({ self: null, peers: [tc] });
      const result = await announce({ address: '127.0.0.1', port: 5555, instanceId: 'real-id', viaRemoteIngress: true });
      expect(result.created).toBe(false);
      expect(result.peer.instanceId).toBe('real-id');
      expect(result.peer.port).toBe(15555);
    });

    it('preserves the managed tailcat endpoint when the remote announces its own host and port', async () => {
      const existing = {
        id: 'tailcat-peer', address: '127.0.0.1', port: 15555, host: null,
        transport: 'tailcat', instanceId: 'remote-instance', directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '192.0.2.10', port: 5555, host: 'peer.example.com',
        instanceId: 'remote-instance', name: 'Example peer'
      });

      expect(result.created).toBe(false);
      expect(result.peer).toMatchObject({
        address: '127.0.0.1', port: 15555, host: null, transport: 'tailcat', status: 'online'
      });
      expect(result.peer.directions).toEqual(['outbound', 'inbound']);
      expect(atomicWrite).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ peers: [result.peer] }), { mode: 0o600 });
    });

    it.each(['localhost', 'api.localhost', '127.0.0.1', '169.254.169.254', 'unverified-target-1.invalid'])(
      'drops caller-supplied host %s on unapproved announcements without probing or writing to disk', async (unverifiedHost) => {
        expectedProbes = 0;
        const store = { self: null, peers: [] };
        readJSONFile.mockResolvedValue(store);
        const result = await handleAnnounce({ address: '192.0.2.10', port: 5555, instanceId: 'bad', host: unverifiedHost });
        expect(result.pending).toBe(true);
        expect(result.peer).toBeNull();
        expect(result.discovery.host).toBeNull();
        expect(store.peers).toHaveLength(0);
        expect(atomicWrite).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      });

    it('queues an unknown announcement as pending without persisting or probing, then promotes and probes on approval', async () => {
      const store = { self: null, peers: [] };
      readJSONFile.mockResolvedValue(store);

      const result = await handleAnnounce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'remote-host',
        host: 'unverified-target.invalid',
      });

      expect(result.created).toBe(false);
      expect(result.pending).toBe(true);
      expect(result.queued).toBe(true);
      expect(result.peer).toBeNull();
      expect(result.discovery).toMatchObject({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'remote-host',
        host: null,
      });
      expect(store.peers).toHaveLength(0);
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(instanceEvents.emit).toHaveBeenCalledWith('discoveries:updated', expect.any(Array));
      expect(instanceEvents.emit).not.toHaveBeenCalledWith('peers:updated', expect.anything());

      // Operator approval promotes the peer into data.peers and probes it
      expectedUpdates = 1;
      const promoted = await approvePendingDiscovery(result.discovery.id);
      expect(promoted).toMatchObject({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'remote-host',
        host: null,
        enabled: true,
        directions: ['inbound'],
      });
      expect(store.peers).toHaveLength(1);
      expect(listPendingDiscoveries()).toHaveLength(0);
      expect(instanceEvents.emit).toHaveBeenCalledWith('peers:updated', expect.any(Array));
    });

    it('dismisses a pending discovery without adding or probing it', async () => {
      expectedProbes = 0;
      const store = { self: null, peers: [] };
      readJSONFile.mockResolvedValue(store);

      const result = await handleAnnounce({
        address: '10.0.0.6',
        port: 5555,
        instanceId: 'dismiss-me',
        name: 'stranger',
      });
      expect(listPendingDiscoveries()).toHaveLength(1);

      const dismissed = dismissPendingDiscovery(result.discovery.id);
      expect(dismissed.id).toBe(result.discovery.id);
      expect(listPendingDiscoveries()).toHaveLength(0);
      expect(store.peers).toHaveLength(0);
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('preserves a tailcat listener when its remote announces a different endpoint', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{
        id: 'peer-tunnel', instanceId: 'remote-example', transport: 'tailcat',
        address: '127.0.0.1', port: 15555, host: null, hostManual: true,
        name: 'Example peer', directions: ['outbound'],
      }] });
      const { peer } = await announce({ address: '192.0.2.10', port: 5555,
        instanceId: 'remote-example', host: 'peer.example.com' });
      expect(peer).toMatchObject({ address: '127.0.0.1', port: 15555, host: null });
    });

    it('should update existing peer matched by instanceId but preserve user-set name', async () => {
      const existing = {
        id: 'p1',
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'custom-name',
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'remote-hostname'
      });

      expect(result.created).toBe(false);
      expect(result.peer.name).toBe('custom-name'); // user-set name preserved
      expect(result.peer.status).toBe('online');
      expect(result.peer.directions).toContain('inbound');
      expect(result.peer.directions).toContain('outbound');
    });

    it('should auto-update name from announce when current name is an IP', async () => {
      const existing = {
        id: 'p1',
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: '10.0.0.5',
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'remote-hostname'
      });

      expect(result.created).toBe(false);
      expect(result.peer.name).toBe('remote-hostname'); // IP auto-updated to hostname
      expect(result.peer.status).toBe('online');
    });

    it('should match existing peer by address+port when instanceId differs', async () => {
      const existing = {
        id: 'p1',
        address: '10.0.0.5',
        port: 5555,
        instanceId: null,
        name: 'host',
        status: 'unknown',
        directions: []
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'new-id',
        name: 'host'
      });

      expect(result.created).toBe(false);
      expect(result.peer.instanceId).toBe('new-id');
      expect(result.peer.directions).toContain('inbound');
    });

    it('should preserve user-set name on announce even with NaN hostname', async () => {
      const existing = {
        id: 'p1',
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote',
        name: 'good-name',
        status: 'offline',
        directions: []
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote',
        name: 'NaN'
      });

      // Name preserved because 'good-name' is not an IP address
      expect(result.peer.name).toBe('good-name');
    });

    it('keeps an IP-address name when the announced name is the literal "undefined" (#23731)', async () => {
      const existing = { id: 'p1', address: '10.0.0.5', port: 5555, instanceId: 'remote', name: '10.0.0.5', status: 'offline', directions: [] };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({ address: '10.0.0.5', port: 5555, instanceId: 'remote', name: 'undefined' });

      expect(result.peer.name).toBe('10.0.0.5');
    });

    it('should not duplicate inbound direction on re-announce', async () => {
      const existing = {
        id: 'p1',
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote',
        name: 'host',
        status: 'online',
        directions: ['inbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '10.0.0.5',
        port: 5555,
        instanceId: 'remote',
        name: 'host'
      });

      const inboundCount = result.peer.directions.filter(d => d === 'inbound').length;
      expect(inboundCount).toBe(1);
    });

    it('drops caller-supplied Tailscale host on an unapproved announcement until approved', async () => {
      expectedProbes = 0;
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      const result = await handleAnnounce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'host-beta.example-tailnet.ts.net'
      });

      expect(result.pending).toBe(true);
      expect(result.discovery.host).toBeNull();
      expect(result.discovery.name).toBe('100.64.0.50');
    });

    it('should learn host on existing peer when previously absent', async () => {
      const existing = {
        id: 'p1',
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: null,
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'host-beta.example-tailnet.ts.net'
      });

      expect(result.peer.host).toBe('host-beta.example-tailnet.ts.net');
    });

    it('should not overwrite a user-set host on existing peer', async () => {
      const existing = {
        id: 'p1',
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'manual.example.ts.net',
        status: 'online',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'auto.different.ts.net'
      });

      expect(result.peer.host).toBe('manual.example.ts.net');
    });

    it('should not re-adopt host on cleared peer when hostManual is true', async () => {
      // Reproduces the original "can't undo Tailnet DNS" bug: user cleared
      // peer.host, but the next inbound announce silently re-adopted the DNS
      // name because the only safeguard was "is existing.host empty?".
      const existing = {
        id: 'p1',
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: null,
        hostManual: true,
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'host-beta.example-tailnet.ts.net'
      });

      expect(result.peer.host).toBeNull();
      expect(result.peer.hostManual).toBe(true);
    });

    it('should still learn host on a fresh peer when hostManual is unset', async () => {
      // Auto-learn must remain the default for never-touched peers — only
      // explicit user intervention should latch hostManual.
      const existing = {
        id: 'p1',
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: null,
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'host-beta.example-tailnet.ts.net'
      });

      expect(result.peer.host).toBe('host-beta.example-tailnet.ts.net');
    });

    it('should drop invalid host strings via validHost on existing peers', async () => {
      const existing = {
        id: 'p1',
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: null,
        status: 'offline',
        directions: ['outbound']
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [existing] });

      const result = await announce({
        address: '100.64.0.50',
        port: 5555,
        instanceId: 'remote-instance',
        name: 'null',
        host: 'has spaces and:colons'
      });

      expect(result.peer.host).toBeNull();
    });

    it('probes a paired peer on the top backoff tier immediately when it announces, emits peer:online, and preserves host/port/name (#12621)', async () => {
      expectedReplies = 1;
      const peer = {
        id: 'peer-paired',
        instanceId: 'remote-paired',
        address: '192.0.2.10',
        port: 5555,
        host: null,
        name: 'Stored Box Name',
        status: 'offline',
        consecutiveFailures: 5,
        nextProbeAt: new Date(Date.now() + 3_600_000).toISOString(),
        syncSecret: 'synthetic-pair-secret-32-characters-long',
        enabled: true,
      };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });

      fetch.mockImplementation(async (url) => {
        if (url.includes('/api/system/health/details')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ instanceId: 'remote-paired', version: '1.7.0' }),
          };
        }
        return transport(url);
      });

      const onlineEmits = () => instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online');

      const result = await announce({
        instanceId: 'remote-paired',
        address: '192.0.2.10',
        port: 5555,
        host: 'attacker-host.example.com',
        name: 'Attacker Attempt Name',
      });

      expect(result.created).toBe(false);
      expect(result.peer).toEqual({ instanceId: 'remote-paired' });

      await vi.waitFor(() => expect(onlineEmits().length).toBe(1));
      expect(onlineEmits()[0][1]).toMatchObject({
        id: 'peer-paired',
        status: 'online',
        host: null,
        port: 5555,
        name: 'Stored Box Name',
        consecutiveFailures: 0,
        nextProbeAt: null,
      });
    });

    it('triggers probe to stored address only when a forged announce with mismatched address arrives (#12621)', async () => {
      const peer = {
        id: 'peer-paired',
        instanceId: 'remote-paired',
        address: '192.0.2.10',
        port: 5555,
        host: null,
        name: 'Stored Box Name',
        status: 'offline',
        consecutiveFailures: 5,
        nextProbeAt: new Date(Date.now() + 3_600_000).toISOString(),
        syncSecret: 'synthetic-pair-secret-32-characters-long',
        enabled: true,
      };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });

      const fetchedUrls = [];
      fetch.mockImplementation(async (url) => {
        fetchedUrls.push(url);
        return { ok: false, status: 500 };
      });

      const result = await announce({
        instanceId: 'remote-paired',
        address: '198.51.100.99', // forged IP
        port: 9999,
        host: 'attacker-host.example.com',
        name: 'Attacker Attempt Name',
      });

      expect(result.created).toBe(false);
      expect(result.peer).toEqual({ instanceId: 'remote-paired' });

      await settleAnnouncements();
      for (const url of fetchedUrls) {
        expect(url).not.toContain('198.51.100.99');
        expect(url).not.toContain('9999');
        expect(url).not.toContain('attacker-host.example.com');
        expect(url).toContain('192.0.2.10');
      }
    });

    it('rate-limits announce wakes to at most once per 30 seconds per peer (#12621)', async () => {
      const peer = {
        id: 'peer-paired',
        instanceId: 'remote-paired',
        address: '192.0.2.10',
        port: 5555,
        status: 'offline',
        syncSecret: 'synthetic-pair-secret-32-characters-long',
        enabled: true,
      };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });

      let probeCount = 0;
      fetch.mockImplementation(async (url) => {
        if (url.includes('/api/system/health/details')) probeCount++;
        return { ok: false, status: 500 };
      });

      // First announce wakes the probe
      await announce({ instanceId: 'remote-paired', address: '192.0.2.10', port: 5555 });
      await vi.waitFor(() => expect(probeCount).toBe(1));

      // Second announce 5s later does not wake
      vi.advanceTimersByTime(5_000);
      await announce({ instanceId: 'remote-paired', address: '192.0.2.10', port: 5555 });
      expect(probeCount).toBe(1);

      await settleAnnouncements();

      // Third announce after 30s interval wakes again
      expectedProbes++;
      vi.advanceTimersByTime(26_000); // 31s total
      await announce({ instanceId: 'remote-paired', address: '192.0.2.10', port: 5555 });
      await vi.waitFor(() => expect(probeCount).toBe(2));
    });
  });
});

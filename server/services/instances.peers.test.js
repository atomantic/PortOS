import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'dns/promises';
import { registerInstanceExecutionAuthorityGuard } from './instanceIdentity.js';
import { stopForwardForPeer } from './tailcatPeer.js';
import { readJSONFile, atomicWrite } from '../lib/fileUtils.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { instanceEvents } from './instanceEvents.js';
import { disconnectFromPeer } from './peer/peerSocketRelay.js';
import { setTailcatPeerPort, getPeers, getAssignableInstances, addPeer, peerLogLabel, removePeer, updatePeer, redactPeerForWire, sanitizePeerForClient, resolveEffectiveCategories, stopPolling, __resetPeersSeenOnlineForTests, __resetPeerWakesForTests } from './instances.js';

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

describe('committed peer notifications', () => {
    const fixture = () => ({ self: { instanceId: 'self' }, peers: [{
      id: 'p1', address: '192.0.2.10', port: 5555, name: 'fixture', enabled: true,
      transport: 'tailcat', directions: ['outbound']
    }] });

    it('keeps subscribers on committed state when authority or storage rejects an update', async () => {
      const persisted = fixture();
      readJSONFile.mockImplementation(async () => structuredClone(persisted));
      registerInstanceExecutionAuthorityGuard(() => { throw new Error('authority refused'); });
      await expect(updatePeer('p1', { enabled: false })).rejects.toThrow('authority refused');
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(instanceEvents.emit).not.toHaveBeenCalled();
      registerInstanceExecutionAuthorityGuard(null);
      atomicWrite.mockRejectedValueOnce(new Error('storage refused'));
      await expect(updatePeer('p1', { enabled: false })).rejects.toThrow('storage refused');
      expect(instanceEvents.emit).not.toHaveBeenCalled();
      expect((await getPeers())[0].enabled).toBe(true);
    });

    it.each([
      ['add', () => addPeer({ address: '192.0.2.11' })],
      ['update', () => updatePeer('p1', { name: 'committed' })],
      ['remove', () => removePeer('p1', { stopTransport: false })]
    ])('publishes %s only after its write resolves', async (_name, mutate) => {
      let persisted = fixture();
      readJSONFile.mockImplementation(async () => structuredClone(persisted));
      let releaseWrite;
      atomicWrite.mockImplementationOnce(async (_path, data) => {
        await new Promise(resolve => { releaseWrite = resolve; });
        persisted = structuredClone(data);
      });
      const pending = mutate();
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf('function'));
      expect(instanceEvents.emit).not.toHaveBeenCalled();
      releaseWrite();
      await pending;
      expect(instanceEvents.emit).toHaveBeenCalledWith('peers:updated', persisted.peers);
      await vi.dynamicImportSettled();
    });

    it('does not report a committed update as rejected when a subscriber throws', async () => {
      readJSONFile.mockImplementation(async () => fixture());
      instanceEvents.emit.mockImplementationOnce(() => { throw new Error('subscriber failed'); });
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(updatePeer('p1', { name: 'committed' })).resolves.toMatchObject({ name: 'committed' });
      expect(atomicWrite).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith('❌ Instance post-commit notification failed: subscriber failed');
      log.mockRestore();
    });

    it('keeps missing-peer and unchanged tailcat port paths silent', async () => {
      readJSONFile.mockImplementation(async () => fixture());
      await updatePeer('missing', {});
      await removePeer('missing');
      await setTailcatPeerPort('p1', 5555);
      expect(instanceEvents.emit).not.toHaveBeenCalled();
    });
  });

// --- Self Identity is services/instanceIdentity.test.js (#6836) ---

  // --- Assignable instances (#4520) ---

  describe('getAssignableInstances', () => {
    it('lists self plus every enabled full-sync peer that has advertised an identity', async () => {
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'self-id', name: 'workstation' },
        peers: [
          { id: 'p1', instanceId: 'peer-id', name: 'render-box', address: '192.0.2.10', fullSync: true, enabled: true },
          // Never probed: no federation identity yet, so pinning to it would
          // strand the task unrunnable on every peer.
          { id: 'p2', instanceId: null, name: 'not-yet-connected', address: '192.0.2.11', fullSync: true }
        ]
      });
      expect(await getAssignableInstances()).toEqual([
        { instanceId: 'self-id', name: 'workstation', isSelf: true },
        { instanceId: 'peer-id', name: 'render-box', isSelf: false }
      ]);
    });

    it('omits peers the CoS task sweep never reaches (not full-sync, or disabled)', async () => {
      // peerCosSync only sweeps `fullSync === true && enabled !== false` peers, so
      // pinning to any other peer strands the task: it never leaves this machine,
      // and this machine skips it for being pinned elsewhere.
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'self-id', name: 'workstation' },
        peers: [
          { id: 'p1', instanceId: 'category-sync-peer', name: 'partial', fullSync: false, enabled: true },
          { id: 'p2', instanceId: 'disabled-peer', name: 'paused', fullSync: true, enabled: false },
          { id: 'p3', instanceId: 'legacy-peer', name: 'legacy-no-flag' }
        ]
      });
      expect(await getAssignableInstances()).toEqual([
        { instanceId: 'self-id', name: 'workstation', isSelf: true }
      ]);
    });

    it('is empty before this install has an identity of its own', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      expect(await getAssignableInstances()).toEqual([]);
    });

    it('falls back to a peer address, then its id, when the peer is unnamed', async () => {
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'self-id', name: 'workstation' },
        peers: [
          { id: 'p1', instanceId: 'peer-a', name: '', address: '192.0.2.10', fullSync: true },
          { id: 'p2', instanceId: 'peer-b', name: '', address: '', fullSync: true }
        ]
      });
      const assignable = await getAssignableInstances();
      expect(assignable.map(i => i.name)).toEqual(['workstation', '192.0.2.10', 'peer-b']);
    });
  });

// --- Peer CRUD ---

  describe('getPeers', () => {
    it('should return peers array', async () => {
      const peers = [{ id: '1', address: '10.0.0.1' }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await getPeers();

      expect(result).toEqual(peers);
    });

    it('should return empty array when no peers', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      const result = await getPeers();

      expect(result).toEqual([]);
    });
  });

describe('peerLogLabel', () => {
    it('uses anonymous cycle ordinals without exposing peer identity', () => {
      expect(peerLogLabel()).toBe('peer');
      expect(peerLogLabel(0)).toBe('peer 1');
      expect(peerLogLabel(1)).toBe('peer 2');
      expect(peerLogLabel({ name: 'Example Machine', host: 'peer.example', address: '192.0.2.20', instanceId: 'abc123def456' })).toBe('peer');
    });
  });

describe('addPeer', () => {
    it('persists the tailcat protocol without changing classic peer records', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      const secure = await addPeer({ address: '127.0.0.1', port: 15555, transport: 'tailcat', protocol: 'https' });
      const plain = await addPeer({ address: '127.0.0.1', port: 15556, transport: 'tailcat' });
      const classic = await addPeer({ address: '192.0.2.10', protocol: 'https' });

      expect(secure).toMatchObject({ transport: 'tailcat', protocol: 'https' });
      expect(plain).toMatchObject({ transport: 'tailcat', protocol: 'http' });
      expect(classic).not.toHaveProperty('protocol');
      expect(atomicWrite).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ peers: [secure, plain, classic] }), { mode: 0o600 });
    });

    it('logs and skips the self-announce when instances data becomes unreadable (#12978)', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      const writesBefore = atomicWrite.mock.calls.length;
      // addPeer persists first; only the fire-and-forget announce reads afterwards.
      readJSONFile.mockImplementation(async () => {
        if (atomicWrite.mock.calls.length > writesBefore) throw new Error('EIO: read failed');
        return { self: null, peers: [] };
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        await addPeer({ address: '192.0.2.30' });
        // Suite may run fake timers: flush microtasks instead of sleeping.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Announce skipped'));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        log.mockRestore();
      }
    });

    it('should add a peer with correct defaults', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.2', name: 'remote-host' });

      expect(peer).toMatchObject({
        id: expect.any(String),
        address: '10.0.0.2',
        port: 5555,
        name: 'remote-host',
        instanceId: null,
        status: 'unknown',
        enabled: true,
        mediaProvider: { enabled: false, audioModels: [] },
        directions: ['outbound']
      });
      expect(peer.addedAt).toBeDefined();
      expect(instanceEvents.emit).toHaveBeenCalledWith('peers:updated', expect.any(Array));
    });

    it('should use address as name when name is not provided', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.3' });

      expect(peer.name).toBe('10.0.0.3');
    });

    it('should accept NaN as a valid hostname', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.4', name: 'NaN' });

      expect(peer.name).toBe('NaN');
    });

    it.each(['null', ' Undefined '])('falls back to the address when the name is the literal %j (#23731)', async (name) => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.4', name });

      expect(peer.name).toBe('10.0.0.4');
    });

    it('should use custom port when specified', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.5', port: 8080 });

      expect(peer.port).toBe(8080);
    });

    it('should default hostManual to false when no host provided (allow auto-learn)', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.6' });

      expect(peer.host).toBeNull();
      expect(peer.hostManual).toBe(false);
    });

    it('should latch hostManual when host is provided at add time', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.7', host: 'host-delta.example-tailnet.ts.net' });

      expect(peer.host).toBe('host-delta.example-tailnet.ts.net');
      expect(peer.hostManual).toBe(true);
    });

    it('should default auth to null when no credential is provided', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.8' });

      expect(peer.auth).toBeNull();
    });

    it('should store a sanitized credential when provided', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.9', auth: { username: '  alice  ', password: 's3cret' } });

      expect(peer.auth).toEqual({ username: 'alice', password: 's3cret' });
    });

    it('should treat a blank credential as no auth', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.10', auth: { username: '', password: '' } });

      expect(peer.auth).toBeNull();
    });

    it('should store a password-only credential (username defaults to "")', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.11', auth: { password: 'tok3n' } });

      expect(peer.auth).toEqual({ username: '', password: 'tok3n' });
    });

    it('should ignore a username-only payload (no blank-password store)', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));

      const peer = await addPeer({ address: '10.0.0.12', auth: { username: 'alice' } });

      // A username-only payload (e.g. a redacted client peer round-tripped back)
      // must not store a blank-password credential — it's ignored, so a new peer
      // is left with no auth.
      expect(peer.auth).toBeNull();
    });
  });

describe('removePeer', () => {
    it('should remove existing peer by id', async () => {
      const peers = [
        { id: 'peer-1', name: 'host1', address: '10.0.0.1' },
        { id: 'peer-2', name: 'host2', address: '10.0.0.2' }
      ];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const removed = await removePeer('peer-1');

      expect(removed).toMatchObject({ id: 'peer-1', name: 'host1' });
      expect(stopForwardForPeer).not.toHaveBeenCalled();
      expect(disconnectFromPeer).toHaveBeenCalledWith('peer-1');
      expect(instanceEvents.emit).toHaveBeenCalledWith('peers:updated', expect.any(Array));
    });

    it('keeps a tailcat peer recoverable when forward retirement fails, then removes it on retry', async () => {
      const peer = { id: 'tailcat-peer', transport: 'tailcat', address: '127.0.0.1', port: 15555 };
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });
      stopForwardForPeer.mockRejectedValueOnce(new Error('forward metadata write failed'));

      await expect(removePeer(peer.id)).rejects.toThrow('forward metadata write failed');
      expect(peers).toEqual([peer]);
      expect(atomicWrite).not.toHaveBeenCalled();

      await expect(removePeer(peer.id)).resolves.toEqual(peer);
      expect(stopForwardForPeer).toHaveBeenCalledWith(peer.id);
      expect(peers).toEqual([]);
    });

    it('allows transport-owned rollback without re-entering transport cleanup', async () => {
      const peer = { id: 'tailcat-peer', transport: 'tailcat' };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });

      await expect(removePeer(peer.id, { stopTransport: false })).resolves.toEqual(peer);
      expect(stopForwardForPeer).not.toHaveBeenCalled();
    });

    it('should return null for non-existent peer', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      const removed = await removePeer('non-existent');

      expect(removed).toBeNull();
      expect(disconnectFromPeer).toHaveBeenCalledWith('non-existent');
    });
  });

it('pairing a legacy peer preserves its outbound relationship', async () => {
    const peer = { id: 'legacy-peer', instanceId: 'peer-a', enabled: true, syncEnabled: false };
    readJSONFile.mockResolvedValue({ self: { instanceId: 'local-instance' }, peers: [peer] });
    await updatePeer('legacy-peer', { syncSecret: 'synthetic-pair-secret-32-characters-long' }, { probe: false });
    await vi.runAllTimersAsync();
    expect(peer.directions).toEqual(['outbound', 'inbound']);
    expect(peer.syncEnabled).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(peer).not.toHaveProperty('lastProbe');
  });

describe('redactPeerForWire', () => {
    it('strips credentials and local media-routing state before a peer crosses the wire', () => {
      const peer = {
        id: 'peer-1',
        name: 'host',
        auth: { username: 'a', password: 'b' },
        syncSecret: 'synthetic-pair-secret-32-characters-long',
        mediaProvider: { enabled: true, audioModels: [{ engine: 'example', modelId: 'example' }] },
        mediaProviderStatus: { state: 'ready' },
        status: 'online',
      };
      const redacted = redactPeerForWire(peer);

      expect(redacted).not.toHaveProperty('auth');
      expect(redacted).not.toHaveProperty('syncSecret');
      expect(sanitizePeerForClient(peer)).not.toHaveProperty('syncSecret');
      expect(sanitizePeerForClient(peer).hasSyncSecret).toBe(true);
      expect(redacted).not.toHaveProperty('mediaProvider');
      expect(redacted).not.toHaveProperty('mediaProviderStatus');
      expect(redacted).toMatchObject({ id: 'peer-1', name: 'host', status: 'online' });
      // Does not mutate the original
      expect(peer.auth).toEqual({ username: 'a', password: 'b' });
    });

    it('is a no-op for a peer without auth', () => {
      const peer = { id: 'peer-1', name: 'host' };
      expect(redactPeerForWire(peer)).toBe(peer);
    });
  });

// handleAnnounce auto-creates an inbound-only peer for ANY host that can reach
  // the port — no approval step, and auth is off by default. A default-ON
  // category must not reach those, or announcing would be enough to get a
  // stranger's numbers pulled into this install's fleet report.
  describe('resolveEffectiveCategories — default-ON scope', () => {
    it('does not default a category on for an unapproved announce peer', () => {
      const announced = { id: 'p1', directions: ['inbound'], syncEnabled: false };
      expect(resolveEffectiveCategories(announced).usage).toBe(false);
    });

    it('does default it on for a peer the user added here', () => {
      expect(resolveEffectiveCategories({ id: 'p1', directions: ['outbound'] }).usage).toBe(true);
      // A legacy record with no directions array stays permissive.
      expect(resolveEffectiveCategories({ id: 'p2' }).usage).toBe(true);
    });

    it('honors an explicit opt-IN on an announce peer — that is a user decision', () => {
      const announced = { id: 'p1', directions: ['inbound'], syncCategories: { usage: true } };
      expect(resolveEffectiveCategories(announced).usage).toBe(true);
    });
  });

// Video-history rows are the metadata half of Media Collections — one toggle.
  describe('resolveEffectiveCategories — videoHistory folded into mediaCollections', () => {
    it('implies videoHistory whenever mediaCollections is on', () => {
      const peer = { id: 'p1', syncCategories: { mediaCollections: true, videoHistory: false } };
      expect(resolveEffectiveCategories(peer)).toMatchObject({ mediaCollections: true, videoHistory: true });
    });

    it('keeps a legacy videoHistory-only peer syncing, and adds nothing when both are off', () => {
      expect(resolveEffectiveCategories({ id: 'p1', syncCategories: { videoHistory: true } }))
        .toMatchObject({ mediaCollections: false, videoHistory: true });
      expect(resolveEffectiveCategories({ id: 'p2', syncCategories: {} }))
        .toMatchObject({ mediaCollections: false, videoHistory: false });
    });
  });

describe('sanitizePeerForClient', () => {
    it('never exposes a legacy tailcat capability on either wire surface', () => {
      const peer = { id: 'peer-example', tcAddress: 'tcEXAMPLE' + 'A'.repeat(40) };
      expect(sanitizePeerForClient(peer)).not.toHaveProperty('tcAddress');
      expect(redactPeerForWire(peer)).not.toHaveProperty('tcAddress');
    });

    // The sync path layers DEFAULT_SYNC_CATEGORIES *under* the stored map so a
    // peer record written before a category existed picks up its shipped default
    // with no migration. Shipping the RAW map to the client would render a
    // default-ON category's checkbox off while the server actively syncs it.
    it('resolves the effective category map so the UI matches what actually syncs', () => {
      const sanitized = sanitizePeerForClient({ id: 'p1', syncCategories: { brain: true } });
      expect(sanitized.syncCategories.brain).toBe(true);
      expect(sanitized.syncCategories.usage).toBe(true);   // default-ON, absent from the stored map
      expect(sanitized.syncCategories.goals).toBe(false);
    });

    it('lets an explicit opt-out survive the default merge', () => {
      const sanitized = sanitizePeerForClient({ id: 'p1', syncCategories: { usage: false } });
      expect(sanitized.syncCategories.usage).toBe(false);
    });

    // The UI renders syncEnabled separately, so the payload shows what the user
    // CONFIGURED. Masking here would render every box on a syncEnabled:false peer
    // unchecked, and ticking one would silently reactivate the rest.
    it('shows the configured selection on a peer whose master switch is off', () => {
      const sanitized = sanitizePeerForClient({
        id: 'p1', syncEnabled: false, syncCategories: { brain: true, universe: true },
      });
      expect(sanitized.syncCategories.brain).toBe(true);
      expect(sanitized.syncCategories.universe).toBe(true);
    });

    it('redacts the password to a hasPassword marker but keeps the username', () => {
      const peer = { id: 'peer-1', name: 'host', auth: { username: 'alice', password: 'secret' }, status: 'online' };
      const sanitized = sanitizePeerForClient(peer);

      expect(sanitized.auth).toEqual({ username: 'alice', hasPassword: true });
      expect(sanitized.auth.password).toBeUndefined();
      expect(sanitized).toMatchObject({ id: 'peer-1', status: 'online' });
      // Original (server-side record) keeps the real password
      expect(peer.auth.password).toBe('secret');
    });

    it('leaves a credential-less peer\'s credential alone', () => {
      const peer = { id: 'peer-1', name: 'host', auth: null };
      const sanitized = sanitizePeerForClient(peer);
      expect(sanitized.auth).toBeNull();
      expect(sanitized.id).toBe('peer-1');
    });
  });
});

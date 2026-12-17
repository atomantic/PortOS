import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'dns/promises';
import { registerInstanceExecutionAuthorityGuard } from './instanceIdentity.js';
import { readJSONFile, atomicWrite } from '../lib/fileUtils.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { disconnectFromPeer } from './peer/peerSocketRelay.js';
import { updatePeer, applyReciprocalSync, requestReciprocalSync, enqueueReciprocalSync, stopPolling, __resetPeersSeenOnlineForTests, __resetPeerWakesForTests } from './instances.js';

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

describe('updatePeer', () => {
    it('should update peer name', async () => {
      const peers = [{ id: 'peer-1', name: 'old-name', enabled: true }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { name: 'new-name' });

      expect(result.name).toBe('new-name');
    });

    it('stores the media sync mode and ignores an unknown one', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'peer-1', name: 'host', enabled: true }] });
      expect((await updatePeer('peer-1', { mediaSyncMode: 'host' })).mediaSyncMode).toBe('host');
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'peer-1', name: 'host', enabled: true, mediaSyncMode: 'host' }] });
      expect((await updatePeer('peer-1', { mediaSyncMode: 'stream-everything' })).mediaSyncMode).toBe('host');
    });

    it('should update peer enabled state', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { enabled: false });

      expect(result.enabled).toBe(false);
      expect(disconnectFromPeer).toHaveBeenCalledWith('peer-1');
    });

    it('should return null for non-existent peer', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      const result = await updatePeer('missing', { name: 'x' });

      expect(result).toBeNull();
    });

    it.each(['undefined', 'null'])('keeps the existing name when renamed to the literal %j (#23731)', async (name) => {
      const peers = [{ id: 'peer-1', name: 'good-name', enabled: true }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { name });

      expect(result.name).toBe('good-name');
    });

    it('should set a credential on a peer', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, auth: null }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { auth: { username: 'bob', password: 'pw' } }, { probe: false });
      await vi.runAllTimersAsync();

      expect(result.auth).toEqual({ username: 'bob', password: 'pw' });
      expect(fetch).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('lastProbe');
    });

    it('should clear a credential when auth is null', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, auth: { username: 'bob', password: 'pw' } }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { auth: null }, { probe: false });
      await vi.runAllTimersAsync();

      expect(result.auth).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('lastProbe');
    });

    it('should ignore a malformed auth value rather than wiping a working credential', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, auth: { username: 'bob', password: 'pw' } }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { auth: 'not-an-object' });

      expect(result.auth).toEqual({ username: 'bob', password: 'pw' });
    });

    it('should ignore a username-only payload rather than wiping a working password', async () => {
      // The client only ever receives a redacted peer ({ username, hasPassword }).
      // Round-tripping that shape back into a PATCH sends auth.username with no
      // password — it must not clear the stored secret with a blank password.
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, auth: { username: 'bob', password: 'pw' } }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { auth: { username: 'bob' } });

      expect(result.auth).toEqual({ username: 'bob', password: 'pw' });
      expect(disconnectFromPeer).not.toHaveBeenCalled();
    });

    it('should reconnect the relay and re-probe immediately when the credential changes', async () => {
      // Peer is deep in backoff from prior 401s — the new credential must
      // trigger an immediate probe, not wait out nextProbeAt.
      const peers = [{ id: 'peer-1', name: 'host', address: '192.0.2.10', port: 5555, enabled: true, status: 'offline', consecutiveFailures: 5, nextProbeAt: '2999-01-01T00:00:00Z', auth: { username: 'bob', password: 'old' } }];
      readJSONFile.mockResolvedValue({ self: null, peers });
      fetch.mockResolvedValue({ ok: false, status: 401 });
      // The failed probe's final relay update follows persistence and all
      // transport work. Own that completion before per-test globals reset.
      const probeFinished = new Promise((resolve) => {
        disconnectFromPeer.mockImplementationOnce(() => {}).mockImplementationOnce(resolve);
      });

      await updatePeer('peer-1', { auth: { username: 'bob', password: 'new' } });
      await probeFinished;

      // Relay pins the Basic header at connect time, so a credential change
      // must tear it down to reconnect with the new extraHeaders.
      expect(disconnectFromPeer).toHaveBeenCalledWith('peer-1');
      expect(disconnectFromPeer).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/api/system/health/details', '/api/apps', '/api/instances/sync-status',
      ]);
      for (const [url, options] of fetch.mock.calls) {
        expect(new URL(url).origin).toBe('http://192.0.2.10:5555');
        expect(options.headers.Authorization).toBe(`Basic ${Buffer.from('bob:new').toString('base64')}`);
      }
      expect(peers[0].lastProbe).toMatchObject({ ok: false, httpStatus: 401 });
      expect(peers[0].consecutiveFailures).toBe(6);
      expect(peers[0].nextProbeAt).not.toBe('2999-01-01T00:00:00Z');
    });

    it('should NOT reconnect or re-probe on a no-op credential write', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, auth: { username: 'bob', password: 'pw' } }];
      readJSONFile.mockResolvedValue({ self: null, peers });
      fetch.mockRejectedValue(new Error('offline'));

      await updatePeer('peer-1', { auth: { username: 'bob', password: 'pw' } });

      expect(disconnectFromPeer).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('should not disconnect when enabling a peer', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: false }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      await updatePeer('peer-1', { enabled: true });

      expect(disconnectFromPeer).not.toHaveBeenCalled();
    });

    it('stores a disabled remote-media allowlist while preserving future config fields', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', {
        mediaProvider: {
          enabled: false,
          futureField: 'keep',
          audioModels: [{ engine: ' minimax-music3 ', modelId: 'minimax-music3', futureModel: 'keep-too' }],
        },
      });

      expect(result.mediaProvider).toEqual({
        enabled: false,
        futureField: 'keep',
        audioModels: [{ engine: 'minimax-music3', modelId: 'minimax-music3', futureModel: 'keep-too' }],
        imageModels: [],
        videoModels: [],
      });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('should set a valid DNS host and disconnect the relay so it reconnects via HTTPS', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: null }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { host: 'host-alpha.example-tailnet.ts.net' });

      expect(result.host).toBe('host-alpha.example-tailnet.ts.net');
      expect(disconnectFromPeer).toHaveBeenCalledWith('peer-1');
    });

    it('should clear host when empty string is passed', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: 'old.example.com' }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { host: '' });

      expect(result.host).toBeNull();
    });

    it('should latch hostManual when user explicitly sets host', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: null, hostManual: false }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { host: 'host-delta.example-tailnet.ts.net' });

      expect(result.host).toBe('host-delta.example-tailnet.ts.net');
      expect(result.hostManual).toBe(true);
    });

    it('should latch hostManual when user explicitly clears host (the un-revert bug)', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: 'host-delta.example-tailnet.ts.net', hostManual: false }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { host: '' });

      expect(result.host).toBeNull();
      expect(result.hostManual).toBe(true);
    });

    it('should ignore invalid host (leave unchanged)', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: 'good.example.com' }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const result = await updatePeer('peer-1', { host: 'bad!!host' });

      expect(result.host).toBe('good.example.com');
    });

    it('should not disconnect the relay when host is invalid or unchanged', async () => {
      const peers = [{ id: 'peer-1', name: 'host', enabled: true, host: 'same.example.com' }];
      readJSONFile.mockResolvedValue({ self: null, peers });

      await updatePeer('peer-1', { host: 'same.example.com' });
      expect(disconnectFromPeer).not.toHaveBeenCalled();

      await updatePeer('peer-1', { host: 'bad!!host' });
      expect(disconnectFromPeer).not.toHaveBeenCalled();
    });
  });

// --- Bidirectional sync reciprocation ---

  describe('applyReciprocalSync', () => {
    it('mirrors a peer\'s enabled categories onto our local record for that peer', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: false, goals: false } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { changed, peer } = await applyReciprocalSync('inst-A', { brain: true });

      expect(changed).toBe(true);
      expect(peer.syncCategories.brain).toBe(true);
      expect(peer.syncEnabled).toBe(true); // recomputed from the resulting map
      expect(peer._reciprocalChanged).toBeUndefined(); // no transient marker leaks onto the record
      // And the persisted payload must not carry any transient marker either.
      const written = atomicWrite.mock.calls.at(-1)?.[1];
      expect(written.peers[0]._reciprocalChanged).toBeUndefined();
    });

    it('is a no-op (changed:false) when our record already matches — the echo guard', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { changed } = await applyReciprocalSync('inst-A', { brain: true });

      expect(changed).toBe(false);
    });

    it('echo guard treats absent-vs-false alike: adding goals:false to a partial map is a no-op', async () => {
      // prev is a partial map missing `goals`; incoming sets goals:false, which
      // is already the effective state → must NOT report changed (the baseline
      // is defaulted so `false !== undefined` can't spuriously trip the guard).
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { changed } = await applyReciprocalSync('inst-A', { goals: false });

      expect(changed).toBe(false);
    });

    // `usage` is the one default-ON category. `syncEnabled` is derived from the
    // category map AND gates per-record outbound pushes (peerAllowsOutbound), so
    // a default-ON category must never flip it on by itself — otherwise adding
    // one would silently widen what every existing peer may receive.
    // The client used to compute syncEnabled itself by summing the whole category
    // map — which reads a default-ON category as "something is enabled" and
    // widens the peer's outbound push consent (peerAllowsOutbound). syncEnabled
    // is DERIVED, so a syncCategories edit recomputes it and ignores the value
    // a caller sent alongside.
    it('recomputes syncEnabled from the categories, ignoring a caller-sent value', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true, usage: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const peer = await updatePeer('p1', { syncCategories: { brain: false }, syncEnabled: true });

      expect(peer.syncCategories.usage).toBe(true);
      expect(peer.syncEnabled).toBe(false);
    });

    it('a default-ON category alone does not flip syncEnabled on', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { peer } = await applyReciprocalSync('inst-A', { brain: false, usage: true });

      expect(peer.syncCategories.usage).toBe(true);
      expect(peer.syncEnabled).toBe(false); // no CONTENT category left enabled
    });

    it('applies an all-false map to clear a stale enabled category (the offline-disable recovery path)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { changed, peer } = await applyReciprocalSync('inst-A', { brain: false });

      expect(changed).toBe(true);
      expect(peer.syncCategories.brain).toBe(false);
      expect(peer.syncEnabled).toBe(false); // nothing left enabled
    });

    it('full-mirror is intentional: a peer\'s category:false disables a category we independently enabled (issue #1094)', async () => {
      // Decision (issue #1094): sync categories are a symmetric full mirror, not
      // two strictly-independent per-direction switches. So when a peer announces
      // `{ goals: false }` (e.g. via 'Make mutual' pushing its current set), it
      // DISABLES goals on our record for that peer even though we had enabled it
      // toward them independently. This pins that behavior so a future refactor to
      // enable-only reciprocation can't silently regress 'Make mutual' / the
      // offline-disable recovery path without tripping this test.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true, goals: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { changed, peer } = await applyReciprocalSync('inst-A', { goals: false });

      expect(changed).toBe(true);
      expect(peer.syncCategories.goals).toBe(false); // announced false is authoritative — clobbers our independent enable
      expect(peer.syncCategories.brain).toBe(true);  // omitted keys preserved untouched
      expect(peer.syncEnabled).toBe(true);           // brain still on
    });

    it('returns changed:false for an unknown peer instanceId', async () => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers: [] });
      const { changed, peer } = await applyReciprocalSync('nope', { brain: true });
      expect(changed).toBe(false);
      expect(peer).toBeNull();
    });

    it('drops unknown/garbage category keys (only DEFAULT_SYNC_CATEGORIES keys applied)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: false } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });

      const { peer } = await applyReciprocalSync('inst-A', { brain: true, __proto__: true, bogus: true });

      expect(peer.syncCategories.brain).toBe(true);
      expect(peer.syncCategories.bogus).toBeUndefined();
    });

    it('ignores a non-object categories payload', async () => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers: [] });
      const { changed } = await applyReciprocalSync('inst-A', 'not-an-object');
      expect(changed).toBe(false);
    });
  });

describe('requestReciprocalSync', () => {
    it.each([true, false])('POSTs our identity and sanitized categories and returns applied=%s', async (applied) => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me-id', name: 'me' }, peers: [] });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ applied }) });
      vi.stubGlobal('fetch', fetchMock);

      const result = await requestReciprocalSync(
        { id: 'p1', address: '10.0.0.2', port: 5555, name: 'B' },
        { brain: true, bogus: true }
      );

      expect(result).toEqual({ ok: true, applied });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, opts] = fetchMock.mock.calls[0];
      expect(url).toContain('/api/instances/peers/sync-categories');
      const body = JSON.parse(opts.body);
      expect(body.instanceId).toBe('me-id');
      expect(body.syncCategories).toEqual({ brain: true }); // bogus dropped
    });

    it('returns ok:false (not throw) when the peer 404s the endpoint (older version)', async () => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me-id' }, peers: [] });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));

      const result = await requestReciprocalSync(
        { id: 'p1', address: '10.0.0.2', port: 5555, name: 'B' },
        { brain: true }
      );

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('http-404');
    });

    it('returns ok:false when we have no self identity', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      const result = await requestReciprocalSync({ id: 'p1', address: '10.0.0.2', port: 5555 }, { brain: true });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no-self-identity');
    });
  });

describe('enqueueReciprocalSync', () => {
    it('reads the FRESHEST persisted categories at send time (last enqueue wins, not enqueue-time snapshot)', async () => {
      // readJSONFile is re-read on each send; point it at the latest map so the
      // serialized send carries final state regardless of when it was enqueued.
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'me-id' },
        peers: [{ id: 'p1', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true, goals: true } }]
      });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ applied: true }) });
      vi.stubGlobal('fetch', fetchMock);

      await enqueueReciprocalSync('p1');

      const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
      expect(body.syncCategories).toEqual({ brain: true, goals: true });
    });

    it('serializes per peer so sends leave in enqueue order (no stale-map race)', async () => {
      // Unique peer id so the module-level per-peer tail can't chain onto another
      // test's queue. The second send resolves immediately; the first blocks on
      // resolveFirst. If sends raced, order would be ['second', 'first']; ordered
      // serialization yields ['first', 'second'].
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'me-id' },
        peers: [{ id: 'p-serial', instanceId: 'inst-A', name: 'A', syncCategories: { brain: true } }]
      });
      const order = [];
      let resolveFirst;
      let firstReachedFetch;
      const firstFetchStarted = new Promise(r => { firstReachedFetch = r; });
      const fetchMock = vi.fn()
        .mockImplementationOnce(() => new Promise(r => {
          resolveFirst = () => { order.push('first'); r({ ok: true, status: 200, json: async () => ({ applied: true }) }); };
          firstReachedFetch();
        }))
        .mockImplementationOnce(async () => { order.push('second'); return { ok: true, status: 200, json: async () => ({ applied: true }) }; });
      vi.stubGlobal('fetch', fetchMock);

      const p1 = enqueueReciprocalSync('p-serial');
      const p2 = enqueueReciprocalSync('p-serial');
      // The second send resolves immediately; the first blocks until we release
      // it. If the two ran concurrently (unserialized), 'second' would land
      // first. Wait for the first send to signal it reached its (blocked) fetch —
      // a deterministic signal, independent of how many awaits precede fetch —
      // then release it; the recorded order proves serialization.
      await firstFetchStarted;
      resolveFirst();
      await Promise.all([p1, p2]);
      expect(order).toEqual(['first', 'second']);
    });

    it('no-ops cleanly for a peer that lost its instanceId', async () => {
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'me-id' },
        peers: [{ id: 'p-noinst', name: 'A', syncCategories: { brain: true } }] // no instanceId
      });
      vi.stubGlobal('fetch', vi.fn());
      const result = await enqueueReciprocalSync('p-noinst');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no-peer-identity');
    });

    it('a full-sync peer reciprocates the ALL-ON category view + the fullSync flag (not its raw all-false map)', async () => {
      // A full-sync peer mirrors everything; its stored syncCategories can be
      // all-false underneath. Sending that raw would tell the peer to DISABLE
      // everything (reciprocal apply is an authoritative overlay). It must send
      // every category on, plus fullSync:true so a new-enough peer adopts mirror
      // mode too.
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'me-id' },
        peers: [{ id: 'p-full', instanceId: 'inst-A', name: 'A', fullSync: true, syncCategories: { brain: false } }]
      });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ applied: true }) });
      vi.stubGlobal('fetch', fetchMock);

      await enqueueReciprocalSync('p-full');

      const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
      expect(body.fullSync).toBe(true);
      // Every category present and true.
      expect(Object.values(body.syncCategories).every(Boolean)).toBe(true);
      expect(body.syncCategories.brain).toBe(true);
      expect(body.syncCategories.tracks).toBe(true);
    });
  });
});

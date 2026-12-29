import { atomicWriteMock } from './instances.test.fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'node:dns/promises';
import { registerInstanceExecutionAuthorityGuard } from './instanceIdentity.js';
import { readJSONFile } from '../lib/fileUtils.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { instanceEvents } from './instanceEvents.js';
import { connectToPeer, disconnectFromPeer } from './peer/peerSocketRelay.js';
import { addPeer, updatePeer, probePeer, probeAllPeers, applyReciprocalSync, enqueueReciprocalSync, DEFAULT_SYNC_CATEGORIES, stopPolling, __resetPeersSeenOnlineForTests, __resetPeerWakesForTests } from './instances.js';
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

describe('fullSync (full-mirror) peer mode', () => {
    it('addPeer defaults fullSync off when no self default is set', async () => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));
      const peer = await addPeer({ address: '10.0.0.9', name: 'p' });
      expect(peer.fullSync).toBe(false);
    });

    it('addPeer inherits the self-side defaultPeerFullSync for new peers', async () => {
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me', defaultPeerFullSync: true }, peers: [] });
      fetch.mockRejectedValue(new Error('not reachable'));
      const peer = await addPeer({ address: '10.0.0.10', name: 'p' });
      expect(peer.fullSync).toBe(true);
      expect(peer.runsPeerTasks).toBe(true);
      expect(peer.syncEnabled).toBe(true);
    });

    it('updatePeer enabling fullSync implies syncEnabled on', async () => {
      const peers = [{ id: 'p1', name: 'A', enabled: true, fullSync: false, syncEnabled: false, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const result = await updatePeer('p1', { fullSync: true });
      expect(result.fullSync).toBe(true);
      expect(result.syncEnabled).toBe(true);
    });

    it('updatePeer disabling fullSync recomputes syncEnabled from the preserved category map', async () => {
      // brain was on underneath → still sync-enabled after turning mirror off.
      const onPeer = [{ id: 'p1', name: 'A', enabled: true, fullSync: true, syncEnabled: true, syncCategories: { brain: true } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers: onPeer });
      const stillOn = await updatePeer('p1', { fullSync: false });
      expect(stillOn.fullSync).toBe(false);
      expect(stillOn.syncEnabled).toBe(true);

      // empty map → nothing left to sync.
      const emptyPeer = [{ id: 'p2', name: 'B', enabled: true, fullSync: true, syncEnabled: true, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers: emptyPeer });
      const off = await updatePeer('p2', { fullSync: false });
      expect(off.syncEnabled).toBe(false);
    });

    it('applyReciprocalSync adopts fullSync even when the category map is empty', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', fullSync: false, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', {}, { fullSync: true });
      expect(changed).toBe(true);
      expect(peer.fullSync).toBe(true);
      expect(peer.syncEnabled).toBe(true);
    });

    it('adopting full mirror via reciprocation preserves the underlying per-category selection', async () => {
      // The sender includes an all-on compat map alongside fullSync:true. A
      // fullSync-aware receiver must NOT overwrite its own selection with it —
      // otherwise a later disable would leave every category on instead of
      // restoring the user's choice (only brain here).
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', fullSync: false, syncCategories: { brain: true } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const allOn = Object.fromEntries(Object.keys(DEFAULT_SYNC_CATEGORIES).map(k => [k, true]));
      const { changed, peer } = await applyReciprocalSync('inst-A', allOn, { fullSync: true });
      expect(changed).toBe(true);
      expect(peer.fullSync).toBe(true);
      expect(peer.syncCategories.brain).toBe(true);
      expect(peer.syncCategories.universe).toBeFalsy(); // not clobbered to true
    });

    it('applyReciprocalSync drops our mirror when the peer reports fullSync:false (disable reciprocation)', async () => {
      // The peer stopped mirroring us — symmetric with the enable path. The
      // preserved per-category map (brain on) becomes authoritative again.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', fullSync: true, syncEnabled: true, syncCategories: { brain: true } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { brain: true }, { fullSync: false });
      expect(changed).toBe(true);
      expect(peer.fullSync).toBe(false);
      expect(peer.syncEnabled).toBe(true); // brain still on underneath
    });

    it('applyReciprocalSync ignores an absent fullSync field (older peer) — mirror untouched', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', fullSync: true, syncEnabled: true, syncCategories: { brain: true } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      // No fullSync key in opts → undefined → must not clear the mirror.
      const { peer } = await applyReciprocalSync('inst-A', { brain: true });
      expect(peer.fullSync).toBe(true);
    });

    // --- Outbound consent on reciprocation (#1636) ---
    // An `/announce`-created peer record is inbound-only until the user here adds
    // it back. peerAllowsOutbound refuses to push to an inbound-only peer, so a
    // reciprocally-enabled per-record category / fullSync would silently never
    // back-subscribe — leaving the "mirror" one-directional. An explicit
    // reciprocal-sync request IS the peer's consent to receive our pushes, so we
    // adopt `outbound` when (and only when) we turn a per-record kind on.

    it('adopts `outbound` on an inbound-only peer when a per-record category is reciprocally enabled (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], syncCategories: { universe: false } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { universe: true });
      expect(changed).toBe(true);
      expect(peer.syncCategories.universe).toBe(true);
      expect(peer.directions).toContain('outbound'); // backfill/push now unblocked
      expect(peer.directions).toContain('inbound');  // existing direction preserved
    });

    it('adopts `outbound` on an inbound-only peer when fullSync is reciprocally adopted (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], fullSync: false, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', {}, { fullSync: true });
      expect(changed).toBe(true);
      expect(peer.fullSync).toBe(true);
      expect(peer.directions).toContain('outbound');
    });

    it('does NOT add `outbound` when the peer reports fullSync:false — a disable is not consent to push (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], fullSync: true, syncEnabled: true, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', {}, { fullSync: false });
      expect(changed).toBe(true);
      expect(peer.fullSync).toBe(false);
      expect(peer.directions).not.toContain('outbound'); // mirror dropped, not widened
    });

    it('leaves directions untouched when only a snapshot category (no per-record kind) is reciprocated (#1636)', async () => {
      // brain/goals sync via the snapshot path, which does not gate on directions —
      // so there is no backfill to unblock and no reason to widen consent.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], syncCategories: { brain: false } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { brain: true });
      expect(changed).toBe(true);
      expect(peer.syncCategories.brain).toBe(true);
      expect(peer.directions).toEqual(['inbound']); // not widened to outbound
    });

    it('does not duplicate `outbound` when the peer record already pushes — idempotent (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound', 'outbound'], syncCategories: { universe: false } }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { peer } = await applyReciprocalSync('inst-A', { universe: true });
      expect(peer.directions.filter(d => d === 'outbound')).toHaveLength(1);
    });

    it('heals a pre-existing inbound-only record that already adopted fullSync — a re-sent request with no flip still adopts outbound (#1636)', async () => {
      // The population this issue exists to fix: a record that adopted fullSync (or
      // categories) BEFORE the fix landed but stayed inbound-only, so it never
      // back-filled. Nothing flips on a re-sent reciprocal request, so outbound
      // adoption must drive change detection itself or the echo guard returns first.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], fullSync: true, syncEnabled: true, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', {}, { fullSync: true });
      expect(changed).toBe(true);           // NOT echo-guarded — the missing direction is a real change
      expect(peer.fullSync).toBe(true);     // unchanged
      expect(peer.directions).toContain('outbound');
    });

    it('heals a pre-existing inbound-only record with an already-enabled per-record category (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], syncCategories: { universe: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { universe: true });
      expect(changed).toBe(true);
      expect(peer.directions).toContain('outbound');
    });

    it('stays a no-op when a fullSync re-send arrives on a record that already pushes (echo guard intact) (#1636)', async () => {
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound', 'outbound'], fullSync: true, syncEnabled: true, syncCategories: {} }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed } = await applyReciprocalSync('inst-A', {}, { fullSync: true });
      expect(changed).toBe(false); // already outbound + already fullSync → nothing to do
    });

    it('does not adopt outbound (or report changed) for a snapshot-only category that already matches on an inbound-only peer (#1636)', async () => {
      // brain is a snapshot category, not a per-record push kind — it doesn't gate
      // on directions, so there's no backfill to unblock and no consent to widen.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], syncCategories: { brain: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { brain: true });
      expect(changed).toBe(false);
      expect(peer.directions).toEqual(['inbound']);
    });

    it('a snapshot-only reciprocal request does NOT widen outbound just because a per-record category is already enabled locally (#1636)', async () => {
      // Consent is scoped to THIS request: reciprocating `goals` (a snapshot
      // category) must not opportunistically start pushing the locally-enabled
      // `universe` records back — the peer never asked us to mirror universe here.
      const peers = [{ id: 'p1', instanceId: 'inst-A', name: 'A', directions: ['inbound'], syncCategories: { universe: true }, syncEnabled: true }];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'me' }, peers });
      const { changed, peer } = await applyReciprocalSync('inst-A', { goals: true });
      expect(changed).toBe(true);                 // goals (snapshot) was enabled
      expect(peer.syncCategories.goals).toBe(true);
      expect(peer.syncCategories.universe).toBe(true); // preserved
      expect(peer.directions).toEqual(['inbound']);    // NOT widened to outbound
    });

    it('disabling fullSync reciprocates fullSync:false even with an empty category map', async () => {
      // The empty-map case is the one the no-categories send guard used to drop:
      // a just-disabled mirror peer whose underlying syncCategories is empty must
      // STILL POST fullSync:false so the remote learns to drop its mirror.
      readJSONFile.mockResolvedValue({
        self: { instanceId: 'me-id' },
        peers: [{ id: 'p1', instanceId: 'inst-A', name: 'A', enabled: true, fullSync: false, syncCategories: {} }],
      });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ applied: true }) });
      vi.stubGlobal('fetch', fetchMock);
      const result = await enqueueReciprocalSync('p1');
      expect(result.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
      expect(body.fullSync).toBe(false);
      expect(body.syncCategories).toEqual({}); // valid object so the receiver schema parses
    });
    // updateSelf itself (including the defaultPeerFullSync field this block's
    // addPeer tests rely on) is covered by instanceIdentity.test.js (#6836).
  });

// --- Probing ---

  describe('probePeer', () => {
    const makePeer = (overrides = {}) => ({
      id: 'peer-1',
      address: '10.0.0.1',
      port: 5555,
      name: 'remote',
      status: 'unknown',
      lastSeen: null,
      lastHealth: null,
      lastApps: null,
      remoteSyncSeqs: null,
      enabled: true,
      ...overrides
    });

    it('refuses to probe a DNS host that resolves to loopback or link-local, but probes a tailnet answer', async () => {
      const peer = makePeer({ host: 'rebind.example.com' });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      for (const address of ['127.0.0.1', '169.254.169.254']) {
        dns.lookup.mockResolvedValueOnce([{ address, family: 4 }]);
        const result = await probePeer(peer);
        expect(result.status).toBe('offline');
        expect(JSON.stringify(result.lastProbe)).toContain('loopback or link-local');
      }

      dns.lookup.mockResolvedValueOnce([{ address: '100.64.0.50', family: 4 }]);
      fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ instanceId: 'remote-id' }) });
      const allowed = await probePeer(peer);
      expect(JSON.stringify(allowed.lastProbe)).not.toContain('loopback or link-local');
    });

    it('keeps peer name, host, address and instanceId out of probe-failure logs', async () => {
      const peer = makePeer({
        id: 'peer-secret-id', instanceId: 'inst-secret-id', name: 'Secret Machine', host: 'secret-host.example-tailnet.ts.net', address: '192.0.2.77',
      });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      dns.lookup.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await probePeer(peer);
        expect(result.status).toBe('offline');
        const logged = [log, warn, error].flatMap((spy) => spy.mock.calls).flat().join('\n');
        expect(logged).toContain('Probe failed for peer');
        const rebind = makePeer({ name: 'Secret Machine', host: 'rebind-secret.example.com' });
        dns.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
        await probePeer(rebind);
        expect([log, warn, error].flatMap((spy) => spy.mock.calls).flat().join('\n')).not.toMatch(/rebind-secret/);
        expect(logged).not.toMatch(/Secret Machine|secret-host|192\.0\.2\.77|peer-secret-id|inst-secret-id/);
      } finally {
        log.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('should mark peer online on successful probe', async () => {
      const peer = makePeer();
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const healthData = { instanceId: 'remote-id', version: '1.0.0', hostname: 'remote-host' };
      const appsData = [{
        id: 'app1', name: 'MyApp', icon: 'package', overallStatus: 'online',
        uiPort: 3000, apiPort: 3001, type: 'express',
      }];

      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(healthData) }) // health
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(appsData) }) // apps
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ seq: 1 }) }); // sync

      const result = await probePeer(peer);

      expect(result.status).toBe('online');
      expect(result.instanceId).toBe('remote-id');
      expect(result.version).toBe('1.0.0');
      expect(result.lastSeen).toBeDefined();
      expect(result.lastApps).toEqual(appsData);
      expect(connectToPeer).toHaveBeenCalledWith(peer);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[1][0]).toBe('http://10.0.0.1:5555/api/apps?view=probe');
    });

    it('discovers and persists capacity only for an opted-in media provider peer', async () => {
      const target = makePeer({
        mediaProvider: {
          enabled: true,
          audioModels: [{ engine: 'minimax-music3', modelId: 'minimax-music3' }],
        },
      });
      readJSONFile.mockResolvedValue({ self: null, peers: [target] });
      const providerStatus = {
        wireVersion: 1,
        generatedAt: new Date().toISOString(),
        staleAfterMs: 60_000,
        status: 'ready',
        kinds: ['audio'],
        queue: { totalActive: 0, providerActive: 0, queued: 0, running: 0, maxQueuedJobs: 2, accepting: true },
        capabilities: [{
          kind: 'audio', engine: 'minimax-music3', engineName: 'MiniMax Music 3',
          modelId: 'minimax-music3', modelName: 'MiniMax Music 3', ready: true,
          unavailableReason: null, runtimeReady: true, platformSupported: true,
          cudaRequired: true, cudaState: 'available', minDurationSec: 10,
          maxDurationSec: 300, defaultDurationSec: 60, lyrics: true, autoDuration: false,
        }],
      };
      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          return { ok: true, json: async () => ({ instanceId: 'remote-id', version: '1.0.0' }) };
        }
        if (String(url).includes('/api/apps?view=probe')) return { ok: true, json: async () => [] };
        if (String(url).includes('/api/instances/sync-status')) return { ok: true, json: async () => ({}) };
        if (String(url).includes('/api/federation/media/v1/status')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(providerStatus) };
        }
        return { ok: false, status: 404, text: async () => '' };
      });

      const result = await probePeer(target);

      expect(result.mediaProviderStatus).toMatchObject({ state: 'ready', reason: null });
      // Every known kind is requested, not just already-allowlisted ones — a
      // fresh consumer has no visual allowlist, and scoping the question to it
      // is what previously made image/video capabilities undiscoverable (#4348).
      expect(fetch).toHaveBeenCalledWith(
        'http://10.0.0.1:5555/api/federation/media/v1/status?kinds=audio,image,video',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('should mark peer offline on fetch failure', async () => {
      const peer = makePeer({ lastSeen: '2024-01-01T00:00:00Z', lastHealth: { uptime: 100 } });
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      fetch.mockRejectedValue(new Error('Connection refused'));

      const result = await probePeer(peer);

      expect(result.status).toBe('offline');
      expect(result.lastSeen).toBe('2024-01-01T00:00:00Z');
      expect(result.lastHealth).toEqual({ uptime: 100 });
      expect(result.lastProbe).toMatchObject({ ok: false, class: expect.any(String) });
      expect(result.lastProbe.message).toBeTruthy();
      expect(disconnectFromPeer).toHaveBeenCalledWith('peer-1');
    });

    it('classifies a tailcat loopback refuse as local_refused on lastProbe', async () => {
      const peer = makePeer({
        transport: 'tailcat',
        address: '127.0.0.1',
        port: 15555,
      });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:15555'), { code: 'ECONNREFUSED' });
      fetch.mockRejectedValue(refused);

      const result = await probePeer(peer);

      expect(result.status).toBe('offline');
      expect(result.lastProbe).toMatchObject({
        ok: false,
        class: 'local_refused',
      });
      expect(result.lastProbe.message).toMatch(/forward is not listening/i);
    });

    it('persists lastProbe ok + latency on a successful probe', async () => {
      const peer = makePeer();
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ instanceId: 'r-id' }) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false });

      const result = await probePeer(peer);

      expect(result.status).toBe('online');
      expect(result.lastProbe).toMatchObject({ ok: true, class: 'ok', httpStatus: 200 });
      expect(typeof result.lastProbe.latencyMs).toBe('number');
    });

    it('should mark peer offline on non-ok health response', async () => {
      const peer = makePeer();
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      fetch
        .mockResolvedValueOnce({ ok: false, status: 500 }) // health
        .mockResolvedValueOnce(null) // apps (caught)
        .mockResolvedValueOnce(null); // sync (caught)

      const result = await probePeer(peer);

      expect(result.status).toBe('offline');
      expect(result.authRequired).toBe(false);
    });

    it('should set authRequired when the peer responds 401', async () => {
      const peer = makePeer();
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      fetch
        .mockResolvedValueOnce({ ok: false, status: 401 }) // health — auth-gated proxy
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const result = await probePeer(peer);

      expect(result.status).toBe('offline');
      expect(result.authRequired).toBe(true);
    });

    it('should clear authRequired on a successful probe', async () => {
      const peer = makePeer({ authRequired: true });
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ instanceId: 'r-id' }) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false });

      const result = await probePeer(peer);

      expect(result.status).toBe('online');
      expect(result.authRequired).toBe(false);
    });

    it('latches the receiver confirmation of the pair token, and drops it on an auth failure (#8356)', async () => {
      const peer = makePeer({ syncSecret: 'example-pair-secret-0123456789-abcdef' });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      const health = (body) => ({ ok: true, json: () => Promise.resolve({ instanceId: 'r-id', ...body }) });

      // An older receiver never answers: the sender keeps presenting Basic.
      fetch.mockResolvedValueOnce(health({})).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      expect((await probePeer(peer)).peerAuthAccepted).toBe(false);

      fetch.mockResolvedValueOnce(health({ peerAuth: { version: 1, accepted: true } }))
        .mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      expect((await probePeer(peer)).peerAuthAccepted).toBe(true);

      // A timeout keeps the confirmation; a 401 (lost pairing, downgrade) clears it.
      fetch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      expect((await probePeer(peer)).peerAuthAccepted).toBe(true);
      fetch.mockResolvedValueOnce({ ok: false, status: 401 }).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      expect((await probePeer(peer)).peerAuthAccepted).toBe(false);
    });

    it('should auto-update name from hostname when name is an IP', async () => {
      const peer = makePeer({ name: '10.0.0.1' });
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const healthData = { instanceId: 'r-id', hostname: 'proper-hostname' };
      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(healthData) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false });

      const result = await probePeer(peer);

      expect(result.name).toBe('proper-hostname');
    });

    it('keeps an IP-address name when the probed hostname is the literal "null" (#23731)', async () => {
      const peer = makePeer({ name: '10.0.0.1' });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });

      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ instanceId: 'r-id', hostname: 'null' }) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false });

      const result = await probePeer(peer);

      expect(result.name).toBe('10.0.0.1');
    });

    it('should emit peer:online when transitioning to online', async () => {
      const peer = makePeer({ status: 'offline' });
      const peers = [peer];
      readJSONFile.mockResolvedValue({ self: null, peers });

      const healthData = { instanceId: 'r-id' };
      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(healthData) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false })
        // announceSelf calls
        .mockRejectedValue(new Error('announce failed'));

      const result = await probePeer(peer);

      expect(result.status).toBe('online');
      expect(instanceEvents.emit).toHaveBeenCalledWith('peer:online', expect.any(Object));
    });

    it('emits peer:online on the first probe after boot for a peer persisted as online, then only on transitions (#11750)', async () => {
      // The persisted status survives a restart, so without the per-process
      // first-sighting rule an edit stranded by the restart is never retried.
      const peer = makePeer({ status: 'online' });
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      const healthData = { instanceId: 'r-id' };
      fetch.mockImplementation(async () => ({ ok: true, json: () => Promise.resolve(healthData) }));
      const onlineEmits = () => instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online').length;

      await probePeer(peer);
      expect(onlineEmits()).toBe(1);

      await probePeer(peer);
      expect(onlineEmits()).toBe(1);
    });

    it('should return null if peer is removed during probe', async () => {
      const peer = makePeer({ id: 'removed-peer' });
      // The peer list does NOT contain this peer
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      const healthData = { instanceId: 'r-id' };
      fetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(healthData) })
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: false });

      const result = await probePeer(peer);

      expect(result).toBeNull();
    });
  });

describe('probeAllPeers', () => {
    it('should skip probing when no enabled peers', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      await probeAllPeers();

      expect(fetch).not.toHaveBeenCalled();
    });

    it('should only probe enabled peers', async () => {
      const peers = [
        { id: 'p1', address: '10.0.0.1', port: 5555, name: 'h1', enabled: true, status: 'unknown' },
        { id: 'p2', address: '10.0.0.2', port: 5555, name: 'h2', enabled: false, status: 'unknown' }
      ];
      readJSONFile.mockResolvedValue({ self: null, peers });

      // Probe will call fetch for enabled peer only
      fetch.mockRejectedValue(new Error('offline'));

      await probeAllPeers();

      // Only 3 fetch calls for p1 (health, apps, sync), not 6
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('batches all peer probe outcomes into one atomic write and two reads, emitting peers:updated via afterCommit', async () => {
      const peers = [
        { id: 'p1', address: '10.0.0.1', port: 5555, name: 'h1', enabled: true, status: 'online', instanceId: 'inst-1' },
        { id: 'p2', address: '10.0.0.2', port: 5555, name: 'h2', enabled: true, status: 'online', instanceId: 'inst-2' },
        { id: 'p3', address: '10.0.0.3', port: 5555, name: 'h3', enabled: true, status: 'offline', instanceId: 'inst-3' },
        { id: 'p4', address: '10.0.0.4', port: 5555, name: 'h4', enabled: false, status: 'unknown', instanceId: 'inst-4' },
      ];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      const eventsOrder = [];
      atomicWriteMock.mockImplementationOnce(async () => { eventsOrder.push('write'); });
      instanceEvents.emit.mockImplementation((event) => { eventsOrder.push(`emit:${event}`); });
      connectToPeer.mockImplementation((p) => { eventsOrder.push(`connect:${p.id}`); });
      disconnectFromPeer.mockImplementation((id) => { eventsOrder.push(`disconnect:${id}`); });

      fetch.mockImplementation(async (url) => {
        if (String(url).includes('10.0.0.3')) throw new Error('offline');
        if (String(url).endsWith('/api/system/health/details')) {
          return { ok: true, json: async () => ({ version: '2.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      await probeAllPeers();

      // 1 atomic write and 2 reads (initial snapshot + locked read inside withData; no trailing loadData)
      expect(atomicWriteMock).toHaveBeenCalledTimes(1);
      expect(readJSONFile).toHaveBeenCalledTimes(2);
      expect(peers[0].status).toBe('online');
      expect(peers[0].version).toBe('2.0.0');
      expect(peers[0].lastProbe).toMatchObject({ ok: true, class: 'ok' });
      expect(peers[1].status).toBe('online');
      expect(peers[2].status).toBe('offline');
      expect(peers[2].consecutiveFailures).toBe(1);
      expect(peers[3].status).toBe('unknown');

      // peers:updated emitted once via afterCommit, before post-commit side effects run
      const updatedEmits = instanceEvents.emit.mock.calls.filter(([name]) => name === 'peers:updated');
      expect(updatedEmits).toHaveLength(1);
      expect(updatedEmits[0][1]).toBe(peers);
      expect(eventsOrder[0]).toBe('write');
      expect(eventsOrder[1]).toBe('emit:peers:updated');
      expect(connectToPeer).toHaveBeenCalledWith(peers[0]);
      expect(connectToPeer).toHaveBeenCalledWith(peers[1]);
      expect(disconnectFromPeer).toHaveBeenCalledWith('p3');
      // First online sighting in this process emits peer:online for online peers after commit
      const onlineEmits = instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online').map(([, p]) => p.id);
      expect(onlineEmits).toEqual(['p1', 'p2']);
    });

    it('ignores a peer deleted mid-sweep without throwing, re-inserting, or running its side effects', async () => {
      const p1 = { id: 'p1', address: '10.0.0.1', port: 5555, name: 'h1', enabled: true, status: 'online', instanceId: 'inst-1' };
      const p2 = { id: 'p2', address: '10.0.0.2', port: 5555, name: 'h2', enabled: true, status: 'online', instanceId: 'inst-2' };
      const remaining = [p1];
      readJSONFile
        .mockResolvedValueOnce({ self: { instanceId: 'self-id' }, peers: [p1, p2] })
        .mockResolvedValueOnce({ self: { instanceId: 'self-id' }, peers: remaining });

      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          return { ok: true, json: async () => ({ version: '2.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      await probeAllPeers();

      expect(atomicWriteMock).toHaveBeenCalledTimes(1);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe('p1');
      expect(remaining[0].version).toBe('2.0.0');
      expect(connectToPeer).toHaveBeenCalledTimes(1);
      expect(connectToPeer).toHaveBeenCalledWith(p1);
      const onlineEmits = instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online').map(([, p]) => p.id);
      expect(onlineEmits).toEqual(['p1']);
    });

    it('coalesces concurrent probeAllPeers calls onto one in-flight sweep and allows a fresh sweep afterward', async () => {
      const peers = [
        { id: 'p1', address: '10.0.0.1', port: 5555, name: 'h1', enabled: true, status: 'online', instanceId: 'inst-1' },
        { id: 'p2', address: '10.0.0.2', port: 5555, name: 'h2', enabled: true, status: 'online', instanceId: 'inst-2' },
      ];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      let releaseBarrier;
      let barrier = new Promise((resolve) => { releaseBarrier = resolve; });
      let healthCalls = 0;
      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          healthCalls++;
          await barrier;
          return { ok: true, json: async () => ({ version: '2.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      const first = probeAllPeers();
      const second = probeAllPeers();
      expect(second).toBe(first);

      await vi.waitFor(() => expect(healthCalls).toBe(2));
      // Trigger a third call while probes are still in flight
      const third = probeAllPeers();
      expect(third).toBe(first);
      expect(healthCalls).toBe(2);

      releaseBarrier();
      await Promise.all([first, second, third]);
      expect(atomicWriteMock).toHaveBeenCalledTimes(1);

      // Subsequent sweep after settlement starts fresh
      barrier = Promise.resolve();
      const next = probeAllPeers();
      expect(next).not.toBe(first);
      await next;
      expect(healthCalls).toBe(4);
      expect(atomicWriteMock).toHaveBeenCalledTimes(2);
    });

    it('invokes executionAuthorityGuard when a batched sweep changes peer authority fields', async () => {
      const guard = vi.fn().mockResolvedValue(undefined);
      registerInstanceExecutionAuthorityGuard(guard);
      const peers = [
        { id: 'p1', address: '10.0.0.1', port: 5555, name: 'h1', enabled: true, status: 'online', instanceId: null },
      ];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });
      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          return { ok: true, json: async () => ({ instanceId: 'discovered-id', version: '2.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      await probeAllPeers();

      expect(guard).toHaveBeenCalledTimes(1);
      expect(peers[0].instanceId).toBe('discovered-id');
      expect(atomicWriteMock).toHaveBeenCalledTimes(1);
    });

    it('skips a peer disabled while another peer stalls before batch commit and never reconnects it', async () => {
      const peerA = { id: 'pA', address: '10.0.0.1', port: 5555, name: 'A', enabled: true, status: 'offline', instanceId: 'inst-A' };
      const peerB = { id: 'pB', address: '10.0.0.2', port: 5555, name: 'B', enabled: true, status: 'online', instanceId: 'inst-B' };
      const peers = [peerA, peerB];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      let releaseB;
      const bGate = new Promise((resolve) => { releaseB = resolve; });
      let aProbed = false;
      let bStarted = false;
      fetch.mockImplementation(async (url) => {
        if (String(url).includes('10.0.0.1') && String(url).endsWith('/api/system/health/details')) {
          aProbed = true;
          return { ok: true, json: async () => ({ version: '2.0.0' }) };
        }
        if (String(url).includes('10.0.0.2') && String(url).endsWith('/api/system/health/details')) {
          bStarted = true;
          await bGate;
          return { ok: true, json: async () => ({ version: '2.1.0' }) };
        }
        return { ok: false, status: 404 };
      });

      const sweep = probeAllPeers();
      await vi.waitFor(() => expect(aProbed && bStarted).toBe(true));

      // Operator disables A while B is still stalling
      await updatePeer('pA', { enabled: false });
      expect(disconnectFromPeer).toHaveBeenCalledWith('pA');
      connectToPeer.mockClear();
      instanceEvents.emit.mockClear();

      // Now B completes and the batch commits
      releaseB();
      await sweep;

      // Peer A must remain disabled/offline and untouched by the stale online outcome
      expect(peerA.enabled).toBe(false);
      expect(peerA.status).toBe('offline');
      expect(peerA.version).toBeUndefined();
      expect(peerA.lastProbe).toBeUndefined();
      // Peer B commits and connects normally; Peer A never reconnects or emits peer:online
      expect(peerB.version).toBe('2.1.0');
      expect(connectToPeer).toHaveBeenCalledTimes(1);
      expect(connectToPeer).toHaveBeenCalledWith(peerB);
      const onlineEmits = instanceEvents.emit.mock.calls.filter(([name]) => name === 'peer:online').map(([, p]) => p.id);
      expect(onlineEmits).toEqual(['pB']);
    });

    it('skips stale batch outcome when operator updates credentials and triggers a newer direct probe while another peer stalls', async () => {
      const peerA = {
        id: 'pA',
        address: '10.0.0.1',
        port: 5555,
        name: 'A',
        enabled: true,
        status: 'offline',
        instanceId: 'inst-A',
        auth: { username: 'u', password: 'old-password' },
        authRequired: true,
        consecutiveFailures: 2,
      };
      const peerB = { id: 'pB', address: '10.0.0.2', port: 5555, name: 'B', enabled: true, status: 'online', instanceId: 'inst-B' };
      const peers = [peerA, peerB];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      let releaseB;
      const bGate = new Promise((resolve) => { releaseB = resolve; });
      let aHealthCalls = 0;
      let bStarted = false;
      fetch.mockImplementation(async (url, opts) => {
        if (String(url).includes('10.0.0.1') && String(url).endsWith('/api/system/health/details')) {
          aHealthCalls++;
          const authHeader = opts?.headers?.Authorization || '';
          const expectedNew = `Basic ${Buffer.from('u:new-password').toString('base64')}`;
          if (authHeader === expectedNew) {
            return { ok: true, json: async () => ({ version: '3.0.0', instanceId: 'inst-A' }) };
          }
          return { ok: false, status: 401 };
        }
        if (String(url).includes('10.0.0.2') && String(url).endsWith('/api/system/health/details')) {
          bStarted = true;
          await bGate;
          return { ok: true, json: async () => ({ version: '2.0.0', instanceId: 'inst-B' }) };
        }
        return { ok: false, status: 404 };
      });

      const sweep = probeAllPeers();
      await vi.waitFor(() => expect(aHealthCalls).toBe(1));
      await vi.waitFor(() => expect(bStarted).toBe(true));

      // Operator updates A's credentials while B stalls; updatePeer disconnects and fires a direct probePeer(A)
      await updatePeer('pA', { auth: { username: 'u', password: 'new-password' } });
      await vi.waitFor(() => expect(peerA.status).toBe('online'));
      expect(peerA.authRequired).toBe(false);
      expect(peerA.version).toBe('3.0.0');
      expect(peerA.consecutiveFailures).toBe(0);
      expect(peerA.nextProbeAt).toBeNull();
      expect(connectToPeer).toHaveBeenCalledWith(expect.objectContaining({ id: 'pA', auth: { username: 'u', password: 'new-password' } }));

      connectToPeer.mockClear();
      disconnectFromPeer.mockClear();

      // Release B — stale 401 outcome for A must NOT overwrite newer direct probe or disconnect A
      releaseB();
      await sweep;

      expect(peerA.status).toBe('online');
      expect(peerA.authRequired).toBe(false);
      expect(peerA.version).toBe('3.0.0');
      expect(peerA.consecutiveFailures).toBe(0);
      expect(peerA.nextProbeAt).toBeNull();
      expect(peerA.auth).toEqual({ username: 'u', password: 'new-password' });
      expect(disconnectFromPeer).not.toHaveBeenCalledWith('pA');
      expect(connectToPeer).toHaveBeenCalledTimes(1);
      expect(connectToPeer).toHaveBeenCalledWith(peerB);
    });

    it('skips stale batch outcome when a newer direct probePeer commits for A while B stalls', async () => {
      const peerA = { id: 'pA', address: '10.0.0.1', port: 5555, name: 'A', enabled: true, status: 'offline', instanceId: 'inst-A' };
      const peerB = { id: 'pB', address: '10.0.0.2', port: 5555, name: 'B', enabled: true, status: 'online', instanceId: 'inst-B' };
      const peers = [peerA, peerB];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      let releaseB;
      const bGate = new Promise((resolve) => { releaseB = resolve; });
      let aHealthCalls = 0;
      let bStarted = false;
      fetch.mockImplementation(async (url) => {
        if (String(url).includes('10.0.0.1') && String(url).endsWith('/api/system/health/details')) {
          aHealthCalls++;
          if (aHealthCalls === 1) {
            // Batch probe for A fails
            throw new Error('transient network error');
          }
          // Newer direct probe for A succeeds
          return { ok: true, json: async () => ({ version: '4.0.0', instanceId: 'inst-A' }) };
        }
        if (String(url).includes('10.0.0.2') && String(url).endsWith('/api/system/health/details')) {
          bStarted = true;
          await bGate;
          return { ok: true, json: async () => ({ version: '2.0.0', instanceId: 'inst-B' }) };
        }
        return { ok: false, status: 404 };
      });

      const sweep = probeAllPeers();
      await vi.waitFor(() => expect(aHealthCalls).toBe(1));
      await vi.waitFor(() => expect(bStarted).toBe(true));

      // Newer direct probe commits while B is still stalling (even within the same fake-timer millisecond)
      const directResult = await probePeer(peerA);
      expect(directResult.status).toBe('online');
      expect(directResult.version).toBe('4.0.0');
      expect(directResult.consecutiveFailures).toBe(0);
      expect(directResult.nextProbeAt).toBeNull();

      connectToPeer.mockClear();
      disconnectFromPeer.mockClear();

      // Release B — batch must skip A's stale offline outcome
      releaseB();
      await sweep;

      expect(peerA.status).toBe('online');
      expect(peerA.version).toBe('4.0.0');
      expect(peerA.consecutiveFailures).toBe(0);
      expect(peerA.nextProbeAt).toBeNull();
      expect(disconnectFromPeer).not.toHaveBeenCalledWith('pA');
      expect(connectToPeer).toHaveBeenCalledTimes(1);
      expect(connectToPeer).toHaveBeenCalledWith(peerB);
    });

    it('skips stale batch outcome when endpoint or instanceId changes mid-sweep before commit', async () => {
      const peerA = { id: 'pA', address: '10.0.0.1', host: null, port: 5555, name: 'A', enabled: true, status: 'offline', instanceId: 'inst-A' };
      const peerB = { id: 'pB', address: '10.0.0.2', host: null, port: 5555, name: 'B', enabled: true, status: 'offline', instanceId: 'inst-B' };
      const peers = [peerA, peerB];
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers });

      let releaseB;
      const bGate = new Promise((resolve) => { releaseB = resolve; });
      let aProbed = false;
      let bStarted = false;
      fetch.mockImplementation(async (url) => {
        if (String(url).includes('10.0.0.1') && String(url).endsWith('/api/system/health/details')) {
          aProbed = true;
          return { ok: true, json: async () => ({ version: 'old-endpoint-v1' }) };
        }
        if (String(url).includes('10.0.0.2') && String(url).endsWith('/api/system/health/details')) {
          bStarted = true;
          await bGate;
          return { ok: true, json: async () => ({ version: 'old-instance-v1' }) };
        }
        return { ok: false, status: 404 };
      });

      const sweep = probeAllPeers();
      await vi.waitFor(() => expect(aProbed && bStarted).toBe(true));

      // Change peerA's endpoint via updatePeer (without probing) and mutate peerB's instanceId
      await updatePeer('pA', { host: 'peer-a.tailnet.ts.net' }, { probe: false });
      peerB.instanceId = 'inst-B-replaced';
      connectToPeer.mockClear();
      instanceEvents.emit.mockClear();

      releaseB();
      await sweep;

      // Both stale outcomes are skipped — neither connects with old endpoint/identity or emits peers:updated
      expect(peerA.status).toBe('offline');
      expect(peerA.version).toBeUndefined();
      expect(peerB.status).toBe('offline');
      expect(peerB.version).toBeUndefined();
      expect(connectToPeer).not.toHaveBeenCalled();
      expect(instanceEvents.emit.mock.calls.filter(([name]) => name === 'peers:updated')).toHaveLength(0);
    });
  });

// --- Announce (Bidirectional Registration) ---

  it('keeps tailcat routing managed while applying ordinary peer settings', async () => {
    const peer = {
      id: 'tailcat-peer', transport: 'tailcat', address: '127.0.0.1', port: 15555, host: null, protocol: 'https'
    };
    readJSONFile.mockResolvedValue({ self: null, peers: [peer] });

    const updated = await updatePeer(peer.id, {
      address: '192.0.2.10', port: 5555, host: 'peer.example.com', protocol: 'http', name: 'Example peer', enabled: false
    });

    expect(updated).toMatchObject({
      address: '127.0.0.1', port: 15555, host: null, protocol: 'https', name: 'Example peer', enabled: false
    });
  });
});

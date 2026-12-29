import './instances.test.fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'node:dns/promises';
import { registerInstanceExecutionAuthorityGuard } from './instanceIdentity.js';
import { readJSONFile } from '../lib/fileUtils.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { connectToPeer, disconnectFromPeer } from './peer/peerSocketRelay.js';
import { pairPeerSyncSecret, acceptPeerSyncSecretFromPeer, setPeerSchemaGap, probePeer, startPolling, stopPolling, __resetPeersSeenOnlineForTests, __resetPeerWakesForTests, BACKOFF_TIERS_MS, PEER_WAKE_RATE_LIMIT_MS, wakePeerProbe } from './instances.js';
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

describe('probe backoff and wake (#12621)', () => {
    it('pins the tier sequence and caps backoff at 1 hour (#12621)', () => {
      expect(BACKOFF_TIERS_MS).toEqual([
        30_000,
        60_000,
        300_000,
        900_000,
        3_600_000,
      ]);
      expect(BACKOFF_TIERS_MS.at(-1)).toBe(3_600_000);
    });

    it('caps backoff tier at 1h (3_600_000 ms) on repeated consecutive failures', async () => {
      const peer = {
        id: 'peer-failing',
        address: '192.0.2.20',
        port: 5555,
        name: 'Failing peer',
        status: 'offline',
        consecutiveFailures: 10,
        enabled: true,
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });
      fetch.mockRejectedValue(new Error('offline'));

      const updated = await probePeer(peer);
      expect(updated.consecutiveFailures).toBe(11);
      const expectedTime = new Date(Date.now() + 3_600_000).toISOString();
      expect(updated.nextProbeAt).toBe(expectedTime);
    });

    it('wakePeerProbe clears nextProbeAt and fires probePeer rate-limited to once per 30s', async () => {
      const peer = {
        id: 'peer-sleepy',
        address: '192.0.2.30',
        port: 5555,
        name: 'Sleepy peer',
        status: 'offline',
        nextProbeAt: new Date(Date.now() + 3_600_000).toISOString(),
        enabled: true,
      };
      readJSONFile.mockResolvedValue({ self: null, peers: [peer] });

      let probeCalled = 0;
      fetch.mockImplementation(async (url) => {
        if (url.includes('/api/system/health/details')) probeCalled++;
        return { ok: false, status: 500 };
      });

      const first = wakePeerProbe(peer);
      expect(first).toBe(true);
      await vi.waitFor(() => expect(probeCalled).toBe(1));

      // Second call immediately is rate-limited
      const second = wakePeerProbe(peer);
      expect(second).toBe(false);
      expect(probeCalled).toBe(1);

      // After 30s passes, it wakes again
      vi.advanceTimersByTime(PEER_WAKE_RATE_LIMIT_MS);
      const third = wakePeerProbe(peer);
      expect(third).toBe(true);
      await vi.waitFor(() => expect(probeCalled).toBe(2));
    });

    it('wakePeerProbe ignores disabled peers', () => {
      const disabled = { id: 'peer-off', enabled: false };
      expect(wakePeerProbe(disabled)).toBe(false);
    });
  });

// --- Polling ---

  describe('startPolling / stopPolling', () => {
    let logSpy;

    beforeEach(() => {
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    // startPolling now defers to an async gate (loadData + Tailscale check);
    // flush the resolved-promise chain so the gate reaches beginPolling().
    const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
    const logged = (frag) => logSpy.mock.calls.some(c => String(c[0]).includes(frag));

    it('starts polling immediately with no peers (solo install), without probing Tailscale', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });
      getTailscaleStatus.mockResolvedValue({ running: false, state: 'Stopped', reason: 'tailscale-stopped' });

      startPolling();
      await flush();

      expect(logged('Instance polling started')).toBe(true);
      // No peers → never even asks Tailscale.
      expect(getTailscaleStatus).not.toHaveBeenCalled();
      stopPolling();
    });

    it('starts polling when tailnet peers exist and Tailscale is connected', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'p1', enabled: true, host: 'p1.tailnet.ts.net' }] });
      getTailscaleStatus.mockResolvedValue({ running: true, state: 'Running', reason: 'running' });

      startPolling();
      await flush();

      expect(getTailscaleStatus).toHaveBeenCalled();
      expect(logged('Instance polling started')).toBe(true);
      expect(logged('Peer sync deferred')).toBe(false);
      stopPolling();
    });

    it('probes immediately for a LAN/IP peer even when Tailscale is down (never stranded)', async () => {
      // A peer addressed by a plain LAN IP (no MagicDNS host, not a CGNAT addr)
      // is reachable without Tailscale, so the gate must not defer it.
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'lan', enabled: true, address: '192.168.1.50' }] });
      getTailscaleStatus.mockResolvedValue({ running: false, state: 'Stopped', reason: 'tailscale-stopped' });

      startPolling();
      await flush();

      expect(logged('Instance polling started')).toBe(true);
      expect(logged('Peer sync deferred')).toBe(false);
      // A non-tailnet peer means we don't even need to ask Tailscale.
      expect(getTailscaleStatus).not.toHaveBeenCalled();
      stopPolling();
    });

    it('defers polling when all peers are tailnet-only and Tailscale is down, then starts once it comes up', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'p1', enabled: true, host: 'p1.tailnet.ts.net' }] });
      getTailscaleStatus.mockResolvedValue({ running: false, state: 'Stopped', reason: 'tailscale-stopped' });

      startPolling();
      await flush();

      expect(logged('Peer sync deferred')).toBe(true);
      expect(logged('Instance polling started')).toBe(false);

      // Tailscale connects; the recheck watcher should pick it up and start polling.
      getTailscaleStatus.mockResolvedValue({ running: true, state: 'Running', reason: 'running' });
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();

      expect(logged('Tailscale connected — starting peer sync polling')).toBe(true);
      expect(logged('Instance polling started')).toBe(true);
      stopPolling();
    });

    it('does not start twice', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [] });

      startPolling();
      startPolling(); // second call should be a no-op
      await flush();

      const starts = logSpy.mock.calls.filter(c => String(c[0]).includes('Instance polling started')).length;
      expect(starts).toBe(1);
      stopPolling();
    });

    it('stop clears a pending Tailscale watch so it never starts polling later', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'p1', enabled: true, host: 'p1.tailnet.ts.net' }] });
      getTailscaleStatus.mockResolvedValue({ running: false, state: 'Stopped', reason: 'tailscale-stopped' });

      startPolling();
      await flush();
      expect(logged('Peer sync deferred')).toBe(true);

      stopPolling();
      stopPolling(); // double stop should be safe

      // Even if Tailscale comes up after stop, the (cleared) watcher must not fire.
      getTailscaleStatus.mockResolvedValue({ running: true, state: 'Running', reason: 'running' });
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();

      expect(logged('Instance polling started')).toBe(false);
    });

    it('aborts startup if stopPolling is called during the async gate window', async () => {
      readJSONFile.mockResolvedValue({ self: null, peers: [{ id: 'p1', enabled: true, host: 'p1.tailnet.ts.net' }] });
      getTailscaleStatus.mockResolvedValue({ running: true, state: 'Running', reason: 'running' });

      startPolling();      // kicks off the async gate (loadData → getTailscaleStatus)
      stopPolling();       // lands before the gate resolves — must cancel it
      await flush();

      // The generation bump makes the resolving gate bail before beginPolling().
      expect(logged('Instance polling started')).toBe(false);

      // And a fresh start afterward still works (state wasn't left wedged).
      startPolling();
      await flush();
      expect(logged('Instance polling started')).toBe(true);
      stopPolling();
    });

    it('never overlaps slow sweeps past POLL_INTERVAL_MS and schedules the next tick only after settlement', async () => {
      const peer = { id: 'lan', enabled: true, address: '192.168.1.50', port: 5555, name: 'LAN', status: 'online', instanceId: 'inst-lan' };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers: [peer] });

      let releaseProbe = null;
      let activeSweeps = 0;
      let maxActiveSweeps = 0;
      let healthCalls = 0;
      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          healthCalls++;
          activeSweeps++;
          maxActiveSweeps = Math.max(maxActiveSweeps, activeSweeps);
          await new Promise((resolve) => { releaseProbe = resolve; });
          activeSweeps--;
          return { ok: true, json: async () => ({ version: '1.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      startPolling();
      await flush();

      // Trigger the initial probe after 2s
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(healthCalls).toBe(1));

      // Calling startPolling while a sweep is active is a no-op
      startPolling();
      await flush();

      // Advance well past multiple 30s poll intervals while sweep #1 is still in flight
      await vi.advanceTimersByTimeAsync(90_000);
      expect(healthCalls).toBe(1);
      expect(maxActiveSweeps).toBe(1);

      // Settle sweep #1 — next tick should arm for 30s from settlement
      releaseProbe();
      await flush();
      await vi.waitFor(() => expect(activeSweeps).toBe(0));

      await vi.advanceTimersByTimeAsync(29_999);
      expect(healthCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(healthCalls).toBe(2));
      expect(maxActiveSweeps).toBe(1);

      releaseProbe();
      await flush();
      stopPolling();
    });

    it('stopPolling during an active sweep prevents any new sweep from scheduling after settlement', async () => {
      const peer = { id: 'lan', enabled: true, address: '192.168.1.50', port: 5555, name: 'LAN', status: 'online', instanceId: 'inst-lan' };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers: [peer] });

      let releaseProbe = null;
      let healthCalls = 0;
      fetch.mockImplementation(async (url) => {
        if (String(url).endsWith('/api/system/health/details')) {
          healthCalls++;
          await new Promise((resolve) => { releaseProbe = resolve; });
          return { ok: true, json: async () => ({ version: '1.0.0' }) };
        }
        return { ok: false, status: 404 };
      });

      startPolling();
      await flush();

      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(healthCalls).toBe(1));

      // Stop polling while sweep #1 is still in flight
      stopPolling();
      expect(logged('Instance polling stopped')).toBe(true);

      // Finish sweep #1 and advance past multiple poll intervals
      releaseProbe();
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();

      expect(healthCalls).toBe(1);
    });
  });

describe('automatic peer sync pairing', () => {
    const selfId = '11111111-1111-4111-8111-111111111111';
    const peerId = '9f131a42-3103-4a68-9ad7-5f58d7926c1e';
    const makePeer = (overrides = {}) => ({
      id: 'peer-record', instanceId: peerId, address: '192.0.2.20', port: 5555,
      enabled: true, status: 'online', syncEnabled: true, directions: ['outbound'],
      auth: { username: '', password: 'synthetic-instance-password' },
      ...overrides,
    });

    beforeEach(() => {
      fetch.mockImplementation(async (url) => {
        const responses = {
          '/api/instances/peers/pair-secret': { paired: true },
          '/api/system/health/details': { instanceId: peerId },
          '/api/apps': [],
          '/api/instances/sync-status': {},
        };
        const path = new URL(url).pathname;
        if (!Object.hasOwn(responses, path)) throw new Error(`Unexpected pairing request: ${path}`);
        return new Response(JSON.stringify(responses[path]), { headers: { 'Content-Type': 'application/json' } });
      });
    });

    it('generates one secret, provisions it remotely with Basic auth, then stores it locally', async () => {
      const peer = makePeer();
      readJSONFile.mockResolvedValue({ self: { instanceId: selfId }, peers: [peer] });

      const updated = await pairPeerSyncSecret(peer.id);
      expect(updated.lastProbe).toMatchObject({ ok: true });
      expect(connectToPeer).toHaveBeenCalledWith(peer);
      expect(fetch).toHaveBeenCalledTimes(4);
      const pairCall = fetch.mock.calls.find(([url]) => url.endsWith('/api/instances/peers/pair-secret'));
      expect(pairCall).toBeDefined();
      const [, options] = pairCall;
      const headers = Object.fromEntries(Object.entries(options.headers).map(([key, value]) => [key.toLowerCase(), value]));
      const generatedSecret = JSON.parse(options.body).syncSecret;
      expect(generatedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(updated.syncSecret).toBe(generatedSecret);
      expect(peer.syncSecret).toBe(generatedSecret);
      expect(options.redirect).toBe('error');
      expect(options.maxBytes).toBe(64 * 1024);
      expect(headers).toMatchObject({
        authorization: expect.stringMatching(/^Basic /),
        'x-portos-instance-id': expect.any(String),
        'x-portos-peer-auth': '',
      });
    });

    it('reuses an unconfirmed local secret when remote provisioning needs a retry', async () => {
      const secret = 'synthetic-pair-secret-32-characters-long';
      const peer = makePeer({ syncSecret: secret, peerAuthAccepted: false });
      readJSONFile.mockResolvedValue({ self: { instanceId: selfId }, peers: [peer] });

      const updated = await pairPeerSyncSecret(peer.id);
      expect(updated.lastProbe).toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(4);

      const pairCall = fetch.mock.calls.find(([url]) => url.endsWith('/api/instances/peers/pair-secret'));
      expect(JSON.parse(pairCall[1].body).syncSecret).toBe(secret);
    });

    it('does not store a newly generated secret when the peer rejects pairing', async () => {
      const peer = makePeer();
      readJSONFile.mockResolvedValue({ self: { instanceId: selfId }, peers: [peer] });
      fetch.mockResolvedValue({ ok: false, status: 404, json: vi.fn().mockResolvedValue({}) });

      await expect(pairPeerSyncSecret(peer.id)).rejects.toMatchObject({ code: 'PEER_PAIR_REJECTED' });
      expect(peer).not.toHaveProperty('syncSecret');
    });

    it('ends a stalled pairing body, preserves the local secret and releases the pairing queue', async () => {
      const peer = makePeer({ enabled: false });
      readJSONFile.mockResolvedValue({ self: { instanceId: selfId }, peers: [peer] });
      let stream;
      const cancel = vi.fn();
      const response = new Response(new ReadableStream({ start(controller) { stream = controller; }, cancel }));
      fetch.mockResolvedValueOnce(response);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let outcome;
      const pending = pairPeerSyncSecret(peer.id).catch(error => { outcome = error; });
      try {
        await vi.waitFor(() => expect(response.body.locked).toBe(true));
        await vi.advanceTimersByTimeAsync(5000);
        expect(outcome).toMatchObject({ code: 'PEER_PAIR_UNCONFIRMED' });
        expect(cancel).toHaveBeenCalledOnce();
        expect(peer).not.toHaveProperty('syncSecret');
        expect(await pairPeerSyncSecret(peer.id)).toHaveProperty('syncSecret');
      } finally {
        stream.error(new Error('Synthetic stream cleanup'));
        await pending;
        vi.useRealTimers();
      }
    });

    it('accepts a generated secret only for one registered peer and preserves sync consent', async () => {
      const peer = makePeer({ syncEnabled: false, syncCategories: { universe: false } });
      readJSONFile.mockResolvedValue({ self: { instanceId: selfId }, peers: [peer] });
      const accepted = await acceptPeerSyncSecretFromPeer(peerId, 'synthetic-pair-secret-32-characters-long');

      expect(accepted.syncSecret).toBe('synthetic-pair-secret-32-characters-long');
      expect(accepted.directions).toEqual(['outbound', 'inbound']);
      expect(accepted.syncEnabled).toBe(false);
      expect(disconnectFromPeer).toHaveBeenCalledWith(peer.id);
      expect(await acceptPeerSyncSecretFromPeer('unknown-peer', 'synthetic-pair-secret-32-characters-long')).toBeNull();
    });
  });

describe('setPeerSchemaGap', () => {
    const gap = (n) => ({ detectedAt: '2026-01-01T00:00:00.000Z', ahead: [n], behind: [], senderPortosVersion: '9.9.9' });
    const seed = (schemaGaps) => {
      const peer = { id: 'p1', instanceId: 'remote-1', ...(schemaGaps ? { schemaGaps } : {}) };
      readJSONFile.mockResolvedValue({ self: { instanceId: 'self-id' }, peers: [peer] });
      return peer;
    };

    it('keeps both gaps when two categories are recorded concurrently', async () => {
      const peer = seed();
      await Promise.all([
        setPeerSchemaGap('remote-1', 'universe', gap('universe')),
        setPeerSchemaGap('remote-1', 'pipeline', gap('pipeline'))
      ]);
      expect(Object.keys(peer.schemaGaps).sort()).toEqual(['pipeline', 'universe']);
    });

    it('leaves exactly the recorded category when another is cleared concurrently', async () => {
      const peer = seed({ B: gap('B') });
      await Promise.all([
        setPeerSchemaGap('remote-1', 'A', gap('A')),
        setPeerSchemaGap('remote-1', 'B', null)
      ]);
      expect(Object.keys(peer.schemaGaps)).toEqual(['A']);
    });

    it('removes the schemaGaps key when the last gap clears and ignores unknown peers', async () => {
      const peer = seed({ A: gap('A') });
      await setPeerSchemaGap('remote-1', 'A', null);
      expect(peer).not.toHaveProperty('schemaGaps');
      expect(await setPeerSchemaGap('nobody', 'A', gap('A'))).toBeNull();
    });
  });
});

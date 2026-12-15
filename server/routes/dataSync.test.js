import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Only the tombstone-sweep helpers are exercised here — the snapshot-sync
// routes have their own coverage via `dataSync` service tests + the
// peer-sync integration tests.
vi.mock('../services/sharing/tombstoneGc.js', () => ({
  sweepTombstones: vi.fn(),
  getSweepStatus: vi.fn(),
  TOMBSTONE_GRACE_MS: 24 * 60 * 60 * 1000,
}));
// The three I/O entry points are stubbed so the route test never touches real
// stores — but `getSupportedCategories` delegates to the REAL export (#5705).
// It is a pure `Object.keys(CATEGORIES)` with no I/O, and it is the source of
// truth the route's hand-maintained `syncCategoryParamSchema` enum has to match; a stub
// would make the parity tests below compare the route to a copy of itself.
vi.mock('../services/dataSync.js', async () => ({
  getHostedMediaInventory: vi.fn(),
  getImageLibraryInventory: vi.fn(),
  getChecksum: vi.fn(),
  getSnapshot: vi.fn(),
  getManifest: vi.fn(),
  getSupportedCategories: (await vi.importActual('../services/dataSync.js')).getSupportedCategories,
}));

vi.mock('../services/peer/peerUsage.js', async () => ({
  ...(await vi.importActual('../services/peer/peerUsage.js')),
  getUsageReceiptPart: vi.fn(),
}));

// Stub only the two leaves the REAL peer-pull gate reads — the peer registry
// and the settings file — so `findPeerById` / `peerAllowsOutbound` and the
// warn-first ramp all run for real here. Mocking `authorizePeerPull` itself
// would let the route and the gate drift, which is the whole bug (#5663).
const peers = [];
vi.mock('../services/instances.js', async () => ({
  // Keep the REAL resolveEffectiveCategories + shipped category defaults: a
  // hand-written stand-in would let the gate's idea of "enabled for this peer"
  // drift from the sync loop's and the settings UI's.
  ...(await vi.importActual('../services/instances.js')),
  getPeers: async () => peers,
}));
let settings = {};
// Spreads the real module rather than listing one export: pulling the real
// `getSupportedCategories` above loads the whole dataSync graph, which reaches
// modules importing other settings exports — a hand-listed stub would break
// again the next time that graph grows an import.
vi.mock('../services/settings.js', async () => ({
  ...(await vi.importActual('../services/settings.js')),
  getSettings: async () => settings,
}));

import { sweepTombstones, getSweepStatus } from '../services/sharing/tombstoneGc.js';
import { getHostedMediaInventory, getImageLibraryInventory, getChecksum, getSnapshot, getManifest, getSupportedCategories } from '../services/dataSync.js';
import { PEER_INSTANCE_ID_HEADER, __resetPullWarnThrottleForTests } from '../services/sharing/peerPullAuthorization.js';
import { getUsageReceiptPart } from '../services/peer/peerUsage.js';
import { MAX_MANIFEST_SLOTS } from '../lib/syncManifest.js';
import dataSyncRoutes from './dataSync.js';
import { syncCategoryParamSchema } from '../lib/dataSyncValidation.js';

const PEER_ID = 'peer-a-instance-id';
// Obviously-fake peer record. `fullSync` stands in for "the user ticked every
// category for this peer" — the snapshot gate's unit of consent is the sync
// CATEGORY, so a fixture without one would be denied on category grounds and
// the identity assertions below would pass for the wrong reason.
const allowedPeer = (overrides = {}) => ({
  instanceId: PEER_ID,
  name: 'Example Peer',
  enabled: true,
  syncEnabled: true,
  fullSync: true,
  directions: ['outbound', 'inbound'],
  ...overrides,
});
const setPeers = (...next) => {
  peers.length = 0;
  peers.push(...next);
};

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sync', dataSyncRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('GET /api/sync/tombstones/status', () => {
  beforeEach(() => vi.clearAllMocks());

  it("wins the lookup against /:category/* (literal 'tombstones' is not a category)", async () => {
    // Regression: if the tombstone routes were declared AFTER `/:category/*`,
    // Express would try to parse "tombstones" as a category and the Zod
    // enum check would 400 before our handler runs.
    getSweepStatus.mockResolvedValue({ refused: [] });
    const res = await request(buildApp()).get('/api/sync/tombstones/status');
    expect(res.status).toBe(200);
  });
});

describe('POST /api/sync/tombstones/sweep', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the per-kind prune counts + refused list with no body (default graceMs)', async () => {
    sweepTombstones.mockResolvedValue({ universes: 3, series: 1, issues: 7, refused: [] });
    const res = await request(buildApp()).post('/api/sync/tombstones/sweep').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ universes: 3, series: 1, issues: 7, refused: [] });
    expect(sweepTombstones).toHaveBeenCalledWith({});
  });

  it('forwards graceMs:0 to the service so the UI button can skip the 24h buffer', async () => {
    sweepTombstones.mockResolvedValue({ universes: 0, series: 0, issues: 0, refused: [] });
    const res = await request(buildApp()).post('/api/sync/tombstones/sweep').send({ graceMs: 0 });
    expect(res.status).toBe(200);
    expect(sweepTombstones).toHaveBeenCalledWith({ graceMs: 0 });
  });

  it('rejects graceMs > 24h so the manual trigger can only SHRINK the grace', async () => {
    const tooBig = 25 * 60 * 60 * 1000;
    const res = await request(buildApp()).post('/api/sync/tombstones/sweep').send({ graceMs: tooBig });
    expect(res.status).toBe(400);
    expect(sweepTombstones).not.toHaveBeenCalled();
  });

  it('rejects negative graceMs', async () => {
    const res = await request(buildApp()).post('/api/sync/tombstones/sweep').send({ graceMs: -1 });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      context: { details: [{ path: 'graceMs', message: expect.any(String) }] },
    });
    expect(sweepTombstones).not.toHaveBeenCalled();
  });

  it('rejects unknown fields (strict schema — prevents typos like graceMS from silently no-op-ing)', async () => {
    const res = await request(buildApp()).post('/api/sync/tombstones/sweep').send({ graceMS: 0 });
    expect(res.status).toBe(400);
    expect(sweepTombstones).not.toHaveBeenCalled();
  });
});

describe('GET /api/sync/:category/checksum — forPeer scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = {};
    setPeers(allowedPeer());
    __resetPullWarnThrottleForTests();
    getChecksum.mockResolvedValue({ checksum: 'abc' });
    getSnapshot.mockResolvedValue({ data: {}, checksum: 'abc' });
  });

  it('threads a trimmed forPeer to getChecksum as forPeerId', async () => {
    const res = await request(buildApp()).get('/api/sync/universe/checksum?forPeer=%20peer-1%20');
    expect(res.status).toBe(200);
    expect(getChecksum).toHaveBeenCalledWith('universe', { forPeerId: 'peer-1' });
  });

  it('drops a blank/whitespace-only forPeer to undefined (full snapshot)', async () => {
    const res = await request(buildApp()).get('/api/sync/universe/checksum?forPeer=%20%20');
    expect(res.status).toBe(200);
    expect(getChecksum).toHaveBeenCalledWith('universe', { forPeerId: undefined });
  });

  it('drops a repeated forPeer (array) to undefined so only a scalar id scopes', async () => {
    const res = await request(buildApp()).get('/api/sync/universe/checksum?forPeer=a&forPeer=b');
    expect(res.status).toBe(200);
    expect(getChecksum).toHaveBeenCalledWith('universe', { forPeerId: undefined });
  });

  it('caps an oversized forPeer at 128 chars on checksum and snapshot routes', async () => {
    const long = 'p'.repeat(200);
    const checksum = await request(buildApp()).get(`/api/sync/universe/checksum?forPeer=%20${long}%20`);
    expect(checksum.status).toBe(200);
    expect(getChecksum).toHaveBeenCalledWith('universe', { forPeerId: 'p'.repeat(128) });

    const snapshot = await request(buildApp())
      .get(`/api/sync/universe/snapshot?forPeer=%20${long}%20`)
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(snapshot.status).toBe(200);
    expect(getSnapshot).toHaveBeenCalledWith('universe', { forPeerId: 'p'.repeat(128), slots: undefined });
  });
});

// The data-sync category enum is hand-maintained and has to match
// `dataSync.getSupportedCategories()` exactly. Drift in either direction is a
// live bug: a service category missing from the enum 400s before its handler
// can run (#730 hit that for `storyBuilder`), and an enum entry the service
// retired lets a request through to a 404 at the service. Both directions are
// asserted against the REAL export here — the earlier version of this suite
// stubbed it and iterated a hardcoded copy of the enum, so it compared the
// route to itself and could not catch either (#5705).
describe('/api/sync/:category — enum parity with getSupportedCategories()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = {};
    // A configured, fully-shared peer so the PII categories clear the pull gate
    // (#5663) and this stays a test of the ENUM, not of authorization.
    setPeers(allowedPeer());
    __resetPullWarnThrottleForTests();
    getChecksum.mockResolvedValue({ checksum: 'abc' });
  });

  it('matches the service category list exactly', () => {
    // Symmetric on purpose: a missing entry also trips the sweep below, but
    // only this gives a stale entry (a category the service retired, which now
    // reaches a 404 at the service) a failure at all — and it names the drift
    // in the diff instead of as N route errors.
    expect([...syncCategoryParamSchema.options].sort()).toEqual([...getSupportedCategories()].sort());
  });

  it.each(getSupportedCategories())('serves a checksum for the %s category', async (category) => {
    const res = await request(buildApp())
      .get(`/api/sync/${category}/checksum`)
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
    expect(getChecksum).toHaveBeenCalledWith(category, { forPeerId: undefined });
  });
});

// #5759 — the manifest leg that lets a puller fetch only the per-instance slots
// that moved, instead of the whole digest map every 60s cycle.
describe('GET /api/sync/:category/manifest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = {};
    setPeers(allowedPeer());
    __resetPullWarnThrottleForTests();
    getSnapshot.mockResolvedValue({ data: {}, checksum: 'abc' });
    getManifest.mockResolvedValue({ data: { instances: { 'inst-a': '2026-09-01T10:00:00.000Z' }, tombstones: [] }, checksum: 'abc' });
  });

  it('serves the version map for a manifest category', async () => {
    const res = await request(buildApp())
      .get('/api/sync/usage/manifest')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
    expect(res.body.data.instances).toEqual({ 'inst-a': '2026-09-01T10:00:00.000Z' });
  });

  // The puller reads a 404 as "no manifest here" and falls back to the whole
  // snapshot — the same signal a pre-manifest peer gives by not having the route.
  it('404s a category that serves no manifest', async () => {
    getManifest.mockResolvedValue(null);
    const res = await request(buildApp())
      .get('/api/sync/goals/manifest')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(404);
  });

  it('runs the same peer-pull gate as the other two reads', async () => {
    // A manifest is a fingerprint of the same payload, so it must not become
    // the weaker door (#5663).
    const res = await request(buildApp()).get('/api/sync/digitalTwin/manifest');
    expect(res.status).toBe(403);
    expect(getManifest).not.toHaveBeenCalled();
  });
});

describe('GET /api/sync/:category/snapshot — slots scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = {};
    setPeers(allowedPeer());
    __resetPullWarnThrottleForTests();
    getSnapshot.mockResolvedValue({ data: {}, checksum: 'abc' });
  });

  const getSlots = async (qs) => {
    const res = await request(buildApp())
      .get(`/api/sync/usage/snapshot${qs}`)
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
    return getSnapshot.mock.calls.at(-1)[1].slots;
  };

  it('threads trimmed, comma-separated slot ids through to the service', async () => {
    expect(await getSlots('?slots=inst-a%2C%20inst-b')).toEqual(['inst-a', 'inst-b']);
  });

  it('passes only valid held receipt fingerprints to the snapshot service', async () => {
    const fingerprint = 'a'.repeat(32);
    await getSlots(`?slots=inst-a&held=broken,inst-a:${fingerprint}`);
    expect(getSnapshot.mock.calls.at(-1)[1].held).toEqual(new Map([['inst-a', fingerprint]]));
    await getSlots('?slots=inst-a&held=a&held=b');
    expect(getSnapshot.mock.calls.at(-1)[1].held).toBeUndefined();
  });

  it('opts in to receipt segments only for a supported version', async () => {
    await getSlots('?slots=inst-a&receiptSegments=1');
    expect(getSnapshot.mock.calls.at(-1)[1].receiptSegments).toBe(true);
    await getSlots('?slots=inst-a&receiptSegments=2');
    expect(getSnapshot.mock.calls.at(-1)[1].receiptSegments).toBeUndefined();
  });

  it('serves the whole payload when slots is absent, blank, or repeated', async () => {
    expect(await getSlots('')).toBeUndefined();
    expect(await getSlots('?slots=%20%2C%20')).toBeUndefined();
    expect(await getSlots('?slots=a&slots=b')).toBeUndefined();
  });

  it('caps the slot count so a hostile query string cannot become an unbounded set', async () => {
    const many = Array.from({ length: MAX_MANIFEST_SLOTS * 2 }, (_, i) => `inst-${i}`).join(',');
    expect(await getSlots(`?slots=${many}`)).toHaveLength(MAX_MANIFEST_SLOTS);
  });

  it('caps each id length', async () => {
    const slots = await getSlots(`?slots=${'x'.repeat(500)}`);
    expect(slots[0]).toHaveLength(128);
  });
});

// #5663 — the snapshot transport predates the peer-pull gate #3659 added to
// `/api/peer-sync/*`, so it served the user's identity record to anything that
// could reach the port.
describe('GET /api/sync/:category — peer-pull authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = {};
    setPeers(allowedPeer());
    __resetPullWarnThrottleForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getChecksum.mockResolvedValue({ checksum: 'abc' });
    getSnapshot.mockResolvedValue({ data: { identity: 'redacted' }, checksum: 'abc' });
  });

  it('403s the digitalTwin snapshot for a caller with no X-PortOS-Instance-Id', async () => {
    const res = await request(buildApp()).get('/api/sync/digitalTwin/snapshot');
    expect(res.status).toBe(403);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('403s the digitalTwin snapshot for an id that matches no configured peer', async () => {
    const res = await request(buildApp())
      .get('/api/sync/digitalTwin/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, 'some-other-instance');
    expect(res.status).toBe(403);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('403s the digitalTwin snapshot for a peer the user disabled sync for', async () => {
    setPeers(allowedPeer({ fullSync: false, syncEnabled: false, syncCategories: { digitalTwin: true } }));
    const res = await request(buildApp())
      .get('/api/sync/digitalTwin/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(403);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('403s the digitalTwin snapshot for a peer the user only enabled for universe', async () => {
    // Per-category consent, not just per-peer: this is the record-side hole
    // #3659 closed, applied to the snapshot transport's unit of sharing.
    setPeers(allowedPeer({ fullSync: false, syncCategories: { universe: true } }));
    const res = await request(buildApp())
      .get('/api/sync/digitalTwin/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(403);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('403s a peer that only ANNOUNCED itself (inbound-only, never approved here)', async () => {
    setPeers(allowedPeer({ directions: ['inbound'] }));
    const res = await request(buildApp())
      .get('/api/sync/digitalTwin/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(403);
  });

  it('keeps serving the default-ON usage category to a peer whose other sync is off', async () => {
    // `usage` survives the master switch by design; folding the switch into the
    // resolved category map (rather than checking it separately) is what keeps
    // that true here. Non-PII, so this is the warn-first tier.
    settings = { federation: { strictPullAuthorization: true } };
    setPeers(allowedPeer({ fullSync: false, syncEnabled: false }));
    const res = await request(buildApp())
      .get('/api/sync/usage/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
  });

  it('applies Usage sharing to bounded receipt-part requests', async () => {
    const fingerprint = 'a'.repeat(64);
    const path = '/api/sync/usage/receipt-part';
    const query = { slot: 'source', fingerprint, segment: '2026-08-30:bc' };
    const getPart = (options = query) => request(buildApp()).get(`${path}?${new URLSearchParams(options)}`)
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    settings = { federation: { strictPullAuthorization: true } };
    setPeers(allowedPeer({ fullSync: false, syncCategories: { usage: false } }));
    expect((await getPart()).status).toBe(403);
    expect(getUsageReceiptPart).not.toHaveBeenCalled();

    setPeers(allowedPeer({ fullSync: false, syncCategories: { usage: true } }));
    expect((await getPart({ ...query, slot: 'x'.repeat(129) })).status).toBe(400);
    expect(getUsageReceiptPart).not.toHaveBeenCalled();
    getUsageReceiptPart.mockResolvedValueOnce(null);
    expect((await getPart()).status).toBe(404);
    getUsageReceiptPart.mockResolvedValueOnce({ fingerprint, key: query.segment, rows: [] });
    expect((await getPart()).body).toEqual({ fingerprint, key: query.segment, rows: [] });
    expect(getUsageReceiptPart).toHaveBeenLastCalledWith(query);
  });

  it.each(['digitalTwin', 'meatspace', 'character', 'goals'])(
    '403s the %s checksum too — a checksum must not be the weaker door',
    async (category) => {
      const res = await request(buildApp()).get(`/api/sync/${category}/checksum`);
      expect(res.status).toBe(403);
      expect(getChecksum).not.toHaveBeenCalled();
    },
  );

  it('refuses a PII category even with strictPullAuthorization explicitly off', async () => {
    settings = { federation: { strictPullAuthorization: false } };
    const res = await request(buildApp()).get('/api/sync/meatspace/snapshot');
    expect(res.status).toBe(403);
  });

  it('403s the goals snapshot for unidentified or outbound-disabled peers even with strictPullAuthorization off', async () => {
    settings = { federation: { strictPullAuthorization: false } };
    expect((await request(buildApp()).get('/api/sync/goals/snapshot')).status).toBe(403);

    setPeers(allowedPeer({ fullSync: false, syncEnabled: false, syncCategories: { goals: true } }));
    expect((await request(buildApp()).get('/api/sync/goals/snapshot').set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(403);

    setPeers(allowedPeer({ directions: ['inbound'] }));
    expect((await request(buildApp()).get('/api/sync/goals/snapshot').set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(403);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('serves the goals snapshot to a paired peer with goals sync authorized', async () => {
    settings = { federation: { strictPullAuthorization: false } };
    setPeers(allowedPeer({ fullSync: false, syncCategories: { goals: true } }));
    const payload = { data: { birthDate: '1980-01-01', goals: [{ id: 'g1', title: 'Run' }] }, checksum: 'g1' };
    getSnapshot.mockResolvedValue(payload);
    const res = await request(buildApp())
      .get('/api/sync/goals/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(payload);
    expect(getSnapshot).toHaveBeenCalledWith('goals', { forPeerId: undefined, slots: undefined });
  });

  it('serves the digitalTwin snapshot to a configured, outbound-allowed peer', async () => {
    const res = await request(buildApp())
      .get('/api/sync/digitalTwin/snapshot')
      .set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(res.status).toBe(200);
    expect(getSnapshot).toHaveBeenCalledWith('digitalTwin', { forPeerId: undefined, slots: undefined });
  });

  it('still serves a non-PII snapshot to an unidentified caller, warning once', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/sync/universe/snapshot')).status).toBe(200);
    expect((await request(app).get('/api/sync/universe/snapshot')).status).toBe(200);
    expect(getSnapshot).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('403s a non-PII snapshot once the user opts into strict enforcement', async () => {
    settings = { federation: { strictPullAuthorization: true } };
    const res = await request(buildApp()).get('/api/sync/universe/snapshot');
    expect(res.status).toBe(403);
  });
});

describe('video history inventory authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings = { federation: { strictPullAuthorization: true } };
    setPeers(allowedPeer());
    getHostedMediaInventory.mockResolvedValue({ version: 1, filenames: ['v.mp4'] });
  });

  it('gates image ownership with the collection peer/category authorization', async () => {
    const url = '/api/sync/mediaCollections/image-inventory';
    expect((await request(buildApp()).get(url).set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(200);
    expect(getHostedMediaInventory).toHaveBeenCalledWith('mediaCollections', 'image');
    setPeers(allowedPeer({ fullSync: false, syncCategories: { mediaCollections: false } }));
    expect((await request(buildApp()).get(url).set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(403);
    setPeers(allowedPeer({ enabled: false }));
    expect((await request(buildApp()).get(url).set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(403);
    expect(getHostedMediaInventory).toHaveBeenCalledTimes(1);
  });

  it('gates the whole-library image inventory with the collection peer/category authorization', async () => {
    getImageLibraryInventory.mockResolvedValue({ version: 1, filenames: ['a.png'], checked: ['a.png'], mtimes: { 'a.png': 1 } });
    const url = '/api/sync/mediaCollections/image-library-inventory';
    expect((await request(buildApp()).get(url).set(PEER_INSTANCE_ID_HEADER, PEER_ID)).body.mtimes).toEqual({ 'a.png': 1 });
    setPeers(allowedPeer({ fullSync: false, syncCategories: { mediaCollections: false } }));
    expect((await request(buildApp()).get(url).set(PEER_INSTANCE_ID_HEADER, PEER_ID)).status).toBe(403);
    expect(getImageLibraryInventory).toHaveBeenCalledTimes(1);
  });

  it('uses the same peer/category gate as history snapshots', async () => {
    const allowed = await request(buildApp()).get('/api/sync/videoHistory/video-inventory').set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(allowed.status).toBe(200);
    expect(allowed.body.filenames).toEqual(['v.mp4']);
    setPeers(allowedPeer({ fullSync: false, syncCategories: { videoHistory: false } }));
    const denied = await request(buildApp()).get('/api/sync/videoHistory/video-inventory').set(PEER_INSTANCE_ID_HEADER, PEER_ID);
    expect(denied.status).toBe(403);
    expect(getHostedMediaInventory).toHaveBeenCalledTimes(1);
  });
});

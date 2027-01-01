import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { RECEIPT_MANIFEST_BYTES, RECEIPT_SEGMENT_BYTES } from '../../lib/usageReceiptSegments.js';
import { mockPathsDataRoot, ownTestBodies } from '../../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-peer-usage-' });
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makeProxy(actual);
});

// peerUsage resolves this machine's identity through a dynamic import of
// instanceIdentity.js (#6836; kept off dataSync's module graph); the digest
// itself is whatever usage.js currently holds.
const self = { instanceId: 'inst-self', name: 'Workshop' };
let configuredPeers = [];
// importActual so UNKNOWN_INSTANCE_ID stays the REAL sentinel — a hand-written
// copy here would let the real one drift and silently stop being filtered.
vi.mock('../instanceIdentity.js', async () => ({
  ...(await vi.importActual('../instanceIdentity.js')),
  getSelf: vi.fn(async () => self),
  loadData: vi.fn(async () => ({ peers: configuredPeers })),
}));

vi.mock('../userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('UTC'),
}));

let localUsage;
vi.mock('../usage/usage.js', async () => {
  const actual = await vi.importActual('../usage/usage.js');
  return {
    ...actual,
    getUsage: () => localUsage,
    buildUsageReport: vi.fn(actual.buildUsageReport),
    providerVolumeSinceBlock: vi.fn(actual.providerVolumeSinceBlock),
  };
});

const { getUserTimezone } = await import('../userTimezone.js');
const { buildUsageDigest, buildUsageReport, providerVolumeSinceBlock } = await import('../usage/usage.js');
const { familyForProviderId } = await import('../../lib/provider/providerFamilies.js');
const { roundCents } = await import('../../lib/subscriptionSavings.js');
const { DAY_MS, addInto, dayMs, instanceDailyUsage, stackCosts, utcDay } = await import('./peerUsageReportShared.js');
const {
  getUsageSnapshot,
  getUsageManifest,
  getUsageReceiptPart,
  applyUsageRemote,
  getFleetUsage,
  getFleetQuotaEntries,
  getFleetClaudeCodeModels,
  getFleetRollingCost,
  forgetInstanceUsage,
  PEER_USAGE_FILE,
  ROLLING_COST_RANGES,
} = await import('./peerUsage.js');
const { TRANSCRIPT_USAGE_FILE } = await import('../claudeCodeTranscriptUsage.js');
const { recordLocalQuotaCards, readLocalQuotaCards, PROVIDER_QUOTAS_FILE } = await import('../provider/providerQuotaShare.js');
const { PROVIDER_BILLING_CLASSES_FILE, declareProviderBillingClass } = await import('../provider/providerBillingClasses.js');

const receiptWork = ownTestBodies(it);
afterAll(async () => {
  try { await receiptWork.drain(); }
  finally { cleanup(); }
});

// A minimal but realistic usage shape: one provider/model day bucket plus the
// all-time totals the report folds in on an unbounded window.
const usageFixture = ({ day = '2026-08-30', tokensOut = 1000, lastUpdated = '2026-08-30T12:00:00.000Z' } = {}) => ({
  totalSessions: 2,
  totalMessages: 5,
  totalToolCalls: 7,
  totalTokens: { input: 500, output: tokensOut },
  byProvider: { anthropic: { name: 'Anthropic', sessions: 2, messages: 5, tokens: tokensOut } },
  byModel: { 'claude-opus-5': { sessions: 2, messages: 5, tokens: tokensOut } },
  dailyActivity: {
    [day]: {
      sessions: 2,
      messages: 5,
      tokens: tokensOut,
      byProvider: {
        anthropic: {
          name: 'Anthropic',
          sessions: 2,
          messages: 5,
          tokensIn: 500,
          tokensOut,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          source: 'measured',
          byModel: {
            'claude-opus-5': {
              sessions: 2, messages: 5, tokensIn: 500, tokensOut,
              cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
            },
          },
        },
      },
    },
  },
  monthlyActivity: {},
  hourlyActivity: Array(24).fill(0),
  earliestActivityDay: day,
  lastUpdated,
  // Machine-local idempotency bookkeeping keyed by LOCAL run ids — meaningless
  // on a peer, and the largest field in the file.
  reconciledRuns: { 'run-1': '2026-08-30T12:00:00.000Z' },
});

const peerEntry = (overrides = {}) => {
  const usage = overrides.usage || buildUsageDigest(usageFixture({ tokensOut: 4000 }));
  const ids = new Set(Object.values({ ...usage.dailyActivity, ...usage.monthlyActivity })
    .flatMap((bucket) => Object.keys(bucket.byProvider || {})));
  const providerClasses = Object.fromEntries([...ids].map((id) => [id, { free: false, family: familyForProviderId(id) }]));
  return { instanceId: 'inst-peer', name: 'Studio', capturedAt: '2026-08-30T09:00:00.000Z', usage, providerClasses, ...overrides };
};

const readStoreFile = async () => JSON.parse(await readFile(PEER_USAGE_FILE, 'utf8'));

beforeEach(async () => {
  // Vitest may stop waiting for a timed-out receipt case before its writes end.
  await receiptWork.drain();
  // Keep the dated peer fixtures inside the digest's daily retention window.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
  localUsage = usageFixture();
  // Reset the stores between cases — every test starts with no peer digests
  // and no quota readings of our own.
  const { atomicWrite } = await import('../../lib/fileUtils.js');
  await atomicWrite(PEER_USAGE_FILE, { instances: {} });
  await atomicWrite(PROVIDER_QUOTAS_FILE, { quotas: [] });
  await atomicWrite(TRANSCRIPT_USAGE_FILE, { days: {}, updatedAt: null });
  // Remembered provider classes outlive a provider's deletion, so each case starts with none.
  await atomicWrite(PROVIDER_BILLING_CLASSES_FILE, { providers: {} });
  configuredPeers = [];
});

afterEach(() => vi.useRealTimers());

const quotaCard = (over = {}) => ({
  family: 'claude',
  label: 'Claude Code',
  supported: true,
  plan: 'subscription',
  limits: [{ key: 'week', label: 'Current week', percentUsed: 40, percentRemaining: 60, resetsAt: null, timezone: null }],
  activity: [{ period: 'Last 24h', requests: 10, sessions: 1, notes: [] }],
  fetchedAt: '2026-08-31T00:00:00.000Z',
  ...over,
});

describe('federated usage digest', () => {
  // The wire shape is an allowlist. `reconciledRuns` is local run-id bookkeeping
  // (meaningless on a peer, and the biggest field in the file); all-time
  // byProvider/byModel are a coarser restatement of the day buckets that already
  // ride along. Both would otherwise be pure recurring wire weight.
  it('ships an allowlist, not the whole usage file', () => {
    const digest = buildUsageDigest(usageFixture());
    expect(Object.keys(digest).sort()).toEqual([
      'dailyActivity', 'earliestActivityDay', 'hourlyActivity', 'lastUpdated',
      'monthlyActivity', 'totalMessages', 'totalSessions', 'totalTokens', 'totalToolCalls',
    ]);
  });

  it('folds days past the wire retention window into their month, preserving counts', () => {
    const source = usageFixture({ day: '2026-01-05' });
    const digest = buildUsageDigest(source, { retentionDays: 30, now: new Date('2026-08-30T00:00:00Z') });
    expect(digest.dailyActivity['2026-01-05']).toBeUndefined();
    expect(digest.monthlyActivity['2026-01'].byProvider.anthropic.tokensOut).toBe(1000);
    // Pure: the rollup runs over a shallow copy, so the caller's maps survive.
    expect(source.dailyActivity['2026-01-05']).toBeTruthy();
    expect(source.monthlyActivity).toEqual({});
  });
});

describe('usage sync category', () => {
  it('publishes this instance under its own id', async () => {
    const { data } = await getUsageSnapshot();
    expect(Object.keys(data.instances)).toEqual(['inst-self']);
    expect(data.instances['inst-self'].name).toBe('Workshop');
    expect(Date.parse(data.instances['inst-self'].capturedAt)).toBeGreaterThan(Date.parse(localUsage.lastUpdated));
  });

  it('keeps the checksum stable while local usage has not moved', async () => {
    const a = await getUsageSnapshot();
    const b = await getUsageSnapshot();
    expect(b.checksum).toBe(a.checksum);
  });

  it('persists a monotonic version for projection-only changes and preserves peer writes', async () => {
    const first = await getUsageSnapshot();
    const firstStamp = first.data.instances['inst-self'].capturedAt;
    expect((await getUsageSnapshot()).data.instances['inst-self'].capturedAt).toBe(firstStamp);
    await recordLocalQuotaCards([quotaCard()]);
    await Promise.all([
      getUsageSnapshot(),
      applyUsageRemote({ instances: { 'inst-peer': peerEntry() } }),
    ]);
    const second = await getUsageSnapshot();
    expect(Date.parse(second.data.instances['inst-self'].capturedAt)).toBeGreaterThan(Date.parse(firstStamp));
    expect(second.data.instances['inst-peer']).toBeDefined();
    expect((await readStoreFile()).selfVersion.capturedAt).toBe(second.data.instances['inst-self'].capturedAt);
    expect((await getUsageSnapshot()).checksum).toBe(second.checksum);
  });

  it('stores a peer digest side by side instead of summing it into local usage', async () => {
    const result = await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    expect(result).toEqual({ applied: true, count: 1 });

    const store = await readStoreFile();
    expect(store.instances['inst-peer'].usage.totalTokens.output).toBe(4000);
    // The local file's own counters are untouched — summing them would
    // double-count on the very next round trip.
    expect(localUsage.totalTokens.output).toBe(1000);
    const { data } = await getUsageSnapshot();
    expect(data.instances['inst-self'].usage.totalTokens.output).toBe(1000);
  });

  // A peer one version behind still runs the retired cutover barrier (#15279):
  // idle, its wire is the plain map; holding a fence or epoch, it stamps `cutover`.
  it('stays wire-compatible with a peer that still runs the cutover barrier', async () => {
    const stamp = { migrationEpoch: 'epoch-a', state: 'activated', barrierSchema: 1 };
    expect(await applyUsageRemote({ instances: {}, tombstones: [], cutover: { ...stamp, instances: { 'inst-peer': peerEntry() } } }))
      .toEqual({ applied: false, count: 0 });
    expect((await readStoreFile())?.instances?.['inst-peer']).toBeUndefined();

    expect(await applyUsageRemote({ instances: { 'inst-peer': peerEntry() }, tombstones: [] })).toEqual({ applied: true, count: 1 });
    const [snapshot, manifest] = await Promise.all([getUsageSnapshot(), getUsageManifest()]);
    expect(Object.keys(snapshot.data).sort()).toEqual(['instances', 'tombstones']);
    expect(Object.keys(manifest.data).sort()).toEqual(['instances', 'tombstones']);
    expect(Object.keys(manifest.data.instances).sort()).toEqual(['inst-peer', 'inst-self']);
  });

  it('re-applying the same snapshot is a no-op', async () => {
    const snapshot = { instances: { 'inst-peer': peerEntry() } };
    await applyUsageRemote(snapshot);
    expect(await applyUsageRemote(snapshot)).toEqual({ applied: false, count: 0 });
  });

  it('replaces a peer digest only when the incoming one is newer', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });

    const stale = peerEntry({
      capturedAt: '2026-08-29T00:00:00.000Z',
      usage: buildUsageDigest(usageFixture({ tokensOut: 1 })),
    });
    expect(await applyUsageRemote({ instances: { 'inst-peer': stale } })).toEqual({ applied: false, count: 0 });
    expect((await readStoreFile()).instances['inst-peer'].usage.totalTokens.output).toBe(4000);

    const fresh = peerEntry({
      capturedAt: '2026-08-31T00:00:00.000Z',
      usage: buildUsageDigest(usageFixture({ tokensOut: 9000 })),
    });
    expect(await applyUsageRemote({ instances: { 'inst-peer': fresh } })).toEqual({ applied: true, count: 1 });
    expect((await readStoreFile()).instances['inst-peer'].usage.totalTokens.output).toBe(9000);
  });

  it('ignores a peer echoing a stale copy of US back', async () => {
    const echo = peerEntry({
      instanceId: 'inst-self',
      name: 'Workshop',
      capturedAt: '2099-01-01T00:00:00.000Z',
      usage: buildUsageDigest(usageFixture({ tokensOut: 999999 })),
    });
    expect(await applyUsageRemote({ instances: { 'inst-self': echo } })).toEqual({ applied: false, count: 0 });
    const { data } = await getUsageSnapshot();
    expect(data.instances['inst-self'].usage.totalTokens.output).toBe(1000);
  });

  it('rejects an entry whose instanceId does not match the key it arrived under', async () => {
    const spoofed = peerEntry({ instanceId: 'inst-self' });
    expect(await applyUsageRemote({ instances: { 'inst-peer': spoofed } })).toEqual({ applied: false, count: 0 });
  });

  it('forwards known peer digests so a third instance propagates through us', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const { data } = await getUsageSnapshot();
    expect(Object.keys(data.instances).sort()).toEqual(['inst-peer', 'inst-self']);
  });
});

describe('usage sync manifest (#5759)', () => {
  const otherEntry = (overrides = {}) => peerEntry({
    instanceId: 'inst-other',
    name: 'Render Box',
    capturedAt: '2026-08-30T08:00:00.000Z',
    ...overrides,
  });

  it('publishes one capturedAt per instance instead of the digests', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });

    const { data } = await getUsageManifest();
    expect(data.instances).toEqual({
      'inst-self': expect.any(String),
      'inst-peer': '2026-08-30T09:00:00.000Z',
      'inst-other': '2026-08-30T08:00:00.000Z',
    });
  });

  // The two endpoints must agree or the puller caches a checksum for state it
  // never fetched. A pre-manifest peer only ever sees the snapshot's, so this
  // is also what keeps ITS short-circuit honest.
  it('reports the same checksum as the snapshot, whole or slot-scoped', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });

    const manifest = await getUsageManifest();
    expect((await getUsageSnapshot()).checksum).toBe(manifest.checksum);
    expect((await getUsageSnapshot({ slots: ['inst-peer'] })).checksum).toBe(manifest.checksum);
  });

  it('changes only when an instance digest actually advances', async () => {
    const before = (await getUsageManifest()).checksum;
    // A digest that loses the LWW race moves no capturedAt, so nothing to fetch.
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const withPeer = (await getUsageManifest()).checksum;
    expect(withPeer).not.toBe(before);

    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ capturedAt: '2026-08-29T00:00:00.000Z' }) } });
    expect((await getUsageManifest()).checksum).toBe(withPeer);
  });

  it('reuses matching receipts, preserves fleet totals, and sends changed receipts in full', async () => {
    const receipts = Array.from({ length: 1000 }, (_, i) => ({
      id: i.toString(16).padStart(64, '0'), renderKey: 'a'.repeat(64),
      occurredAt: '2026-08-30T12:00:00.000Z', identitySource: 'portos-job', driverTotal: null,
    }));
    const slots = ['inst-peer'];
    const imageReceipts = { complete: true, receipts };
    const first = peerEntry({ imageReceipts, imageReceiptsFingerprint: 'untrusted' });
    const apply = entry => applyUsageRemote({ instances: { 'inst-peer': entry } });
    await apply(first);
    const stored = (await readStoreFile()).instances['inst-peer'];
    const held = new Map(Object.entries((await getUsageManifest({ includeHeld: true })).held));
    expect(held.get('inst-peer')).toMatch(/^[a-f0-9]{32}$/);
    const full = (await getUsageSnapshot({ slots })).data.instances['inst-peer'];
    expect(full.imageReceipts).toEqual(imageReceipts);
    const before = (await getFleetUsage()).imageRenders;

    const omitted = (await getUsageSnapshot({ slots, held })).data.instances['inst-peer'];
    expect(omitted.imageReceiptsOmitted).toBe(true);
    expect(omitted).not.toHaveProperty('imageReceipts');
    expect(JSON.stringify(full).length - JSON.stringify(omitted).length).toBeGreaterThan(200000);
    const update = { ...omitted, capturedAt: '2026-08-31T12:00:00.000Z', usage: { ...omitted.usage, totalSessions: 42 } };
    expect(await apply(update)).toMatchObject({ applied: true, count: 1 });
    const updated = (await readStoreFile()).instances['inst-peer'];
    expect(updated.imageReceipts).toEqual(stored.imageReceipts);
    expect(updated.usage.totalSessions).toBe(42);
    expect((await getFleetUsage()).imageRenders).toEqual(before);
    expect(await readFile(PEER_USAGE_FILE, 'utf8')).toBe(JSON.stringify(await readStoreFile()));

    // Another sync replaces the receipt list while an omitted snapshot is in flight.
    await apply({ ...first, capturedAt: '2026-09-01T12:00:00.000Z', imageReceipts: { complete: true, receipts: [] } });
    const changed = (await getUsageSnapshot({ slots, held })).data.instances['inst-peer'];
    expect(changed.imageReceipts).toEqual({ complete: true, receipts: [] });
    expect(changed.imageReceiptsFingerprint).not.toBe(stored.imageReceiptsFingerprint);
    expect(await apply({ ...update, capturedAt: '2026-09-02T12:00:00.000Z' }))
      .toEqual({ applied: false, count: 0, retryFullSnapshot: true });
    expect((await readStoreFile()).instances['inst-peer']).toEqual(changed);
  });

  it('serves only the requested slots, so one instance advancing moves one digest', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });

    const { data } = await getUsageSnapshot({ slots: ['inst-peer'] });
    expect(Object.keys(data.instances)).toEqual(['inst-peer']);
    expect(data.instances['inst-peer'].usage.totalTokens.output).toBe(4000);
  });

  it('still serves everything when no slots are named (a pre-manifest peer)', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });

    for (const slots of [undefined, [], null]) {
      const { data } = await getUsageSnapshot({ slots });
      expect(Object.keys(data.instances).sort()).toEqual(['inst-other', 'inst-peer', 'inst-self']);
    }
  });

  // A retirement advances no slot's capturedAt, so it can only reach a peer by
  // riding every response — the slot-scoped one included.
  it('rides tombstones on the manifest and on a slot-scoped snapshot', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });
    await forgetInstanceUsage('inst-peer');

    expect((await getUsageManifest()).data.tombstones).toEqual([
      { instanceId: 'inst-peer', deletedAt: expect.any(String) },
    ]);
    expect((await getUsageSnapshot({ slots: ['inst-other'] })).data.tombstones).toHaveLength(1);
  });

  // The whole round trip, both directions, against the shipped merge: a puller
  // that fetches ONLY the diffed slot converges exactly as a whole-payload one.
  it('converges a receiver that fetches only the advanced slot', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry(), 'inst-other': otherEntry() } });
    const held = (await getUsageManifest()).data.instances;

    // A source peer whose `inst-other` digest moved on; everything else is level.
    const advanced = otherEntry({ capturedAt: '2026-09-02T00:00:00.000Z', usage: buildUsageDigest(usageFixture({ tokensOut: 7777 })) });
    const remoteManifest = { ...held, 'inst-other': advanced.capturedAt };
    const { diffManifestSlots } = await import('../../lib/syncManifest.js');
    const stale = diffManifestSlots(remoteManifest, held);
    expect(stale).toEqual(['inst-other']);

    const partial = { instances: Object.fromEntries(stale.map((id) => [id, advanced])) };
    expect(await applyUsageRemote(partial)).toEqual({ applied: true, count: 1 });
    const store = await readStoreFile();
    expect(store.instances['inst-other'].usage.totalTokens.output).toBe(7777);
    // The slot we did NOT fetch is untouched, not dropped.
    expect(store.instances['inst-peer'].usage.totalTokens.output).toBe(4000);
  });
});

describe('untrusted digest handling', () => {
  it('skips a peer-chosen __proto__ instance key instead of re-parenting the instance map', async () => {
    // Computed key: a literal `__proto__:` would set the prototype and never reach Object.entries.
    // instanceId must match the key, or sanitizeEntry drops the entry before the store is touched.
    const payload = { instances: { ['__proto__']: peerEntry({ instanceId: '__proto__' }), 'inst-peer': peerEntry() } };
    expect(Object.hasOwn(payload.instances, '__proto__')).toBe(true);
    expect(await applyUsageRemote(payload)).toEqual({ applied: true, count: 1 });
    const stored = await readStoreFile();
    expect(Object.getPrototypeOf(stored.instances)).toBe(Object.prototype);
    expect(Object.keys(stored.instances)).toEqual(['inst-peer']);
    expect(({}).capturedAt).toBeUndefined();
  });

  // canonicalStringify (this category's checksum) recurses in JS, with a far
  // smaller depth budget than native JSON.stringify — so a digest that survives
  // atomicWrite but blows that recursion would 500 the snapshot endpoint for
  // every peer, permanently and across restarts. The digest is rebuilt to the
  // known shallow shape rather than stored as it arrived, so depth is fixed.
  it('rebuilds a hostile digest to the wire shape instead of storing it', async () => {
    let deep = { tokensOut: 1 };
    for (let i = 0; i < 5000; i++) deep = { nested: deep };
    const hostile = peerEntry({ usage: { ...buildUsageDigest(usageFixture()), evil: deep } });

    expect(await applyUsageRemote({ instances: { 'inst-peer': hostile } })).toEqual({ applied: true, count: 1 });
    expect((await readStoreFile()).instances['inst-peer'].usage.evil).toBeUndefined();
    // The checksum must still be computable — this is the failure being pinned.
    await expect(getUsageSnapshot()).resolves.toMatchObject({ checksum: expect.any(String) });
  });

  it('drops junk bucket keys and coerces non-numeric counts', async () => {
    const junk = peerEntry({ usage: {
      ...buildUsageDigest(usageFixture()),
      dailyActivity: { 'not-a-day': { tokensOut: 5 }, '2026-08-30': { tokensOut: '900', sessions: 2 } },
    } });
    await applyUsageRemote({ instances: { 'inst-peer': junk } });

    const stored = (await readStoreFile()).instances['inst-peer'].usage.dailyActivity;
    expect(stored['not-a-day']).toBeUndefined();
    expect(stored['2026-08-30']).toEqual({ sessions: 2 }); // the string count is dropped, not NaN'd
  });
});

describe('retiring an instance', () => {
  // Our snapshot forwards every digest we hold, so a plain delete is undone by
  // the next peer that still has it — the decommissioned machine's spend would
  // sit in the fleet total forever.
  it('tombstones a removed instance so a peer cannot hand it back', async () => {
    const entry = peerEntry();
    await applyUsageRemote({ instances: { 'inst-peer': entry } });
    await forgetInstanceUsage('inst-peer');
    expect((await readStoreFile()).instances['inst-peer']).toBeUndefined();

    // A peer that hasn't seen the removal re-forwards the same digest.
    expect(await applyUsageRemote({ instances: { 'inst-peer': entry } })).toEqual({ applied: false, count: 0 });
    expect((await readStoreFile()).instances['inst-peer']).toBeUndefined();
  });

  it('propagates the retirement to a peer that still holds the digest', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const { data } = await getUsageSnapshot();
    expect(data.instances['inst-peer']).toBeTruthy();

    // The remote retired it; its snapshot carries the tombstone.
    const result = await applyUsageRemote({ instances: {}, tombstones: [{ instanceId: 'inst-peer', deletedAt: '2026-08-31T00:00:00.000Z' }] });
    expect(result.count).toBe(1);
    expect((await readStoreFile()).instances['inst-peer']).toBeUndefined();
  });

  it('persists a tombstone for an instance this machine never held, and a newer re-delete', async () => {
    const first = { instanceId: 'inst-gone', deletedAt: '2026-08-30T00:00:00.000Z' };
    expect(await applyUsageRemote({ instances: {}, tombstones: [first] })).toEqual({ applied: false, count: 0 });
    expect((await readStoreFile()).tombstones).toEqual([first]);

    const newer = { instanceId: 'inst-gone', deletedAt: '2026-08-31T00:00:00.000Z' };
    await applyUsageRemote({ instances: {}, tombstones: [newer] });
    expect((await readStoreFile()).tombstones).toEqual([newer]);
  });

  it('lets a machine that comes back supersede its own tombstone', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    await forgetInstanceUsage('inst-peer');

    const returned = peerEntry({ capturedAt: '2099-01-01T00:00:00.000Z' });
    expect(await applyUsageRemote({ instances: { 'inst-peer': returned } })).toEqual({ applied: true, count: 1 });
    expect((await readStoreFile()).instances['inst-peer']).toBeTruthy();
  });
});

describe('fleet report', () => {
  it('keeps the local report when no peer digest has synced', async () => {
    expect(await getFleetUsage({ providers: [] })).toMatchObject({
      instances: [], totals: null, report: { totals: { sessions: 2 } },
      coverage: { instanceCount: 1, missingInstances: [] },
    });
  });

  it('ends the local-only fleet trend on the configured calendar day', async () => {
    vi.setSystemTime(new Date('2026-08-31T02:00:00Z'));
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    try {
      const { last7Days } = await getFleetUsage();
      expect(last7Days).toHaveLength(7);
      expect(last7Days[0].date).toBe('2026-08-24');
      expect(last7Days.at(-1)).toEqual({
        date: '2026-08-30', label: 'Sun', sessions: 2, messages: 5, tokens: 1000
      });
    } finally {
      getUserTimezone.mockResolvedValue('UTC');
    }
  });

  it('keeps seven local calendar days across DST and rolls over at local midnight', async () => {
    getUserTimezone.mockResolvedValue('America/Los_Angeles');
    localUsage = usageFixture({ day: '2025-03-08' });
    const trendAt = async (instant) => {
      vi.setSystemTime(new Date(instant));
      return (await getFleetUsage()).last7Days;
    };
    try {
      // 23:30 Saturday PST. UTC midnight has already passed.
      expect((await trendAt('2025-03-09T07:30:00Z')).at(-1)).toMatchObject({ date: '2025-03-08', label: 'Sat', tokens: 1000 });
      expect((await trendAt('2025-03-09T08:30:00Z')).map(({ date, label }) => [date, label])).toEqual([
        ['2025-03-03', 'Mon'], ['2025-03-04', 'Tue'], ['2025-03-05', 'Wed'],
        ['2025-03-06', 'Thu'], ['2025-03-07', 'Fri'], ['2025-03-08', 'Sat'],
        ['2025-03-09', 'Sun']
      ]);
      // At 00:30 Monday PDT, subtracting 24 hours as instants skips Sunday.
      expect((await trendAt('2025-03-10T07:30:00Z')).slice(-2)).toMatchObject([
        { date: '2025-03-09', label: 'Sun', sessions: 0, messages: 0, tokens: 0 },
        { date: '2025-03-10', label: 'Mon', sessions: 0, messages: 0, tokens: 0 }
      ]);
    } finally {
      getUserTimezone.mockResolvedValue('UTC');
    }
  });

  it.each([
    ['America/Los_Angeles', '2026-08-30'],
    ['Australia/Sydney', '2026-08-31'],
  ])('reads limit blocks, renders and the newest rolling day by the local day in %s', async (timezone, today) => {
    vi.setSystemTime(new Date('2026-08-31T04:00:00Z'));
    getUserTimezone.mockResolvedValue(timezone);
    const receipt = { id: 'a'.repeat(64), renderKey: 'b'.repeat(64), occurredAt: '2026-08-31T03:00:00.000Z', identitySource: 'portos-job', driverTotal: null };
    localUsage.blockEvents = [{ providerId: 'anthropic', model: null, category: 'usage-limit', message: null, resetHint: null, at: Date.parse('2026-08-31T03:00:00Z') }];
    try {
      await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ imageReceipts: { version: 1, complete: true, receipts: [receipt] } }) } });
      const fleet = await getFleetUsage({ from: today, to: today });
      expect(fleet.blocks).toHaveLength(1);
      expect(fleet.imageRenders.savedOutputs).toBe(1);
      expect(fleet.activity.map(({ date }) => date)).toEqual([today]);
      const elsewhere = today === '2026-08-30' ? '2026-08-31' : '2026-08-30';
      expect(await getFleetUsage({ from: elsewhere, to: elsewhere })).toMatchObject({ blocks: [], imageRenders: { savedOutputs: 0 } });
      expect((await getFleetRollingCost({ range: '1m' })).points.at(-1).date).toBe(today);
    } finally {
      getUserTimezone.mockResolvedValue('UTC');
    }
  });

  it('reports one row per instance plus the combined totals', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const fleet = await getFleetUsage({ providers: [] });

    expect(fleet.instances.map((i) => i.instanceId)).toEqual(['inst-self', 'inst-peer']);
    expect(fleet.instances[0].self).toBe(true);
    expect(fleet.instances[1].capturedAt).toBe('2026-08-30T09:00:00.000Z');
    expect(fleet.totals.tokensOut).toBe(5000);
    expect(fleet.totals.sessions).toBe(4);
    expect(fleet.instances.every((i) => i.usesSubscriptions)).toBe(true);
  });

  it('ages a peer row by its snapshot, not its last ledger write', async () => {
    // A native-history refresh moves capturedAt without touching the ledger.
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ capturedAt: '2026-08-30T18:00:00.000Z' }) } });
    const fleet = await getFleetUsage({ providers: [] });

    expect(fleet.instances[1].capturedAt).toBe('2026-08-30T18:00:00.000Z');
  });

  // A machine that pays API rates is still listed — the spend is real — but
  // must not inflate the combined "what subscriptions covered" total.
  it('leaves an API-billed instance listed but out of the combined total', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const fleet = await getFleetUsage({ providers: [], apiBilledInstanceIds: ['inst-peer'] });

    expect(fleet.instances.map((i) => [i.instanceId, i.usesSubscriptions])).toEqual([
      ['inst-self', true],
      ['inst-peer', false],
    ]);
    expect(fleet.totals.tokensOut).toBe(1000);
    expect(fleet.totals.sessions).toBe(2);
    expect(fleet.report.totals.sessions).toBe(4);
    expect(fleet.subscriptionReport.totals.sessions).toBe(2);
  });

  it('keeps API-billed peer token, block, and image observations in general usage', async () => {
    localUsage.blockEvents = [];
    const receipt = { id: 'a'.repeat(64), renderKey: 'b'.repeat(64), occurredAt: '2026-08-30T13:00:00.000Z',
      identitySource: 'codex-session', driverTotal: 12 };
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({
      imageReceipts: { complete: true, receipts: [receipt] },
      blockEvents: [{ providerId: 'anthropic', at: Date.parse('2026-08-30T13:00:00Z') }],
      claudeCode: { updatedAt: '2026-08-31T00:00:00.000Z', days: { '2026-08-30': { 'claude-synthetic': { output: 20 } } } },
    }) } });
    const options = { from: '2026-08-30', to: '2026-08-30', apiBilledInstanceIds: ['inst-peer'] };
    const fleet = await getFleetUsage(options);
    expect(fleet.report.totals).toMatchObject({ sessions: 4, tokensOut: 5000 });
    expect(fleet.subscriptionReport.totals.sessions).toBe(2);
    expect(fleet.blocks).toHaveLength(1);
    expect(fleet.imageRenders.savedOutputs).toBe(1);
    expect((await getFleetClaudeCodeModels(options)).totals.total).toBe(20);
  });

  it('combines origin snapshots once and keeps period, provider, model and monthly totals consistent', async () => {
    const peer = peerEntry();
    await applyUsageRemote({ instances: { 'inst-peer': peer } });
    await applyUsageRemote({ instances: { 'inst-peer': peer, 'inst-self': peerEntry({ instanceId: 'inst-self' }) } });
    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'anthropic', type: 'api' }] });
    const [provider] = fleet.report.providers;
    expect(fleet.coverage.instanceCount).toBe(2);
    expect(fleet.report.totals).toMatchObject({ sessions: 4, messages: 10, tokensIn: 1000, tokensOut: 5000 });
    expect(provider).toMatchObject({ id: 'anthropic', sessions: 4, tokensOut: 5000 });
    expect(provider.models[0]).toMatchObject({ model: 'claude-opus-5', sessions: 4, tokensOut: 5000 });
    expect(fleet.activity).toEqual([expect.objectContaining({ date: '2026-08-30', label: '08-30', sessions: 4 })]);
    expect(fleet.monthly.history[0]).toMatchObject({ month: '2026-08', tokens: 6000, estimatedCost: fleet.report.totals.estimatedCost });
    const empty = await getFleetUsage({ from: '2026-09-01', to: '2026-09-01' });
    expect(empty.report.totals.sessions).toBe(0);
    expect(empty.report.providers).toEqual([]);
    expect(empty.activity[0].sessions).toBe(0);
  });

  it('reports peers that have never supplied a snapshot', async () => {
    configuredPeers = [{ instanceId: 'inst-missing', name: 'Missing', directions: ['outbound'] }];
    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(fleet.coverage.missingInstances).toEqual(['Missing']);
    expect(fleet.coverage.subscriptionIncomplete).toBe(true);
    expect(fleet.report.totals.sessions).toBe(2);
  });

  it('keeps saved history without expecting new reports from peers opted out of usage sync', async () => {
    localUsage.blockEvents = [];
    localUsage.dailyActivity['2026-08-30'].hourlyActivity = [2, ...Array(23).fill(0)];
    const remote = usageFixture({ tokensOut: 4000 });
    remote.dailyActivity['2026-08-30'].hourlyActivity = [2, ...Array(23).fill(0)];
    await applyUsageRemote({ instances: {
      saved: peerEntry({ instanceId: 'saved', name: 'Saved peer', usage: buildUsageDigest(remote) }),
    } });
    configuredPeers = [
      { instanceId: 'saved', name: 'Saved peer', directions: ['outbound'], syncCategories: { usage: false } },
      { instanceId: 'never', name: 'Never synced', directions: ['outbound'], syncCategories: { usage: false } },
    ];

    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'anthropic', type: 'api' }] });
    expect(fleet.report.totals).toMatchObject({ sessions: 4, tokensOut: 5000 });
    expect(fleet.coverage).toMatchObject({ missingInstances: [], notSyncingInstances: ['Saved peer'],
      classificationUnreported: [], transcriptUnreported: [], blockEventsUnreported: [], hourlyIncomplete: false,
      subscriptionIncomplete: false });
    expect(fleet.imageRenders.incomplete).toBe(false);
    expect((await getFleetClaudeCodeModels()).pendingInstances).toEqual([]);
    const quotas = await getFleetQuotaEntries({ includeEmpty: true });
    expect(quotas).toEqual([expect.objectContaining({ instanceId: 'saved', quotaReported: false, usageExpected: false })]);
  });

  it('uses the effective usage category, including defaults and full-sync precedence', async () => {
    configuredPeers = [
      { instanceId: 'legacy', name: 'Legacy', directions: ['outbound'] },
      { instanceId: 'master-off', name: 'Master off', directions: ['outbound'], syncEnabled: false },
      { instanceId: 'full', name: 'Full sync', directions: ['outbound'], fullSync: true, syncCategories: { usage: false } },
      { instanceId: 'opt-out', name: 'Opted out', directions: ['outbound'], syncCategories: { usage: false } },
      { instanceId: 'disabled', name: 'Disabled', enabled: false, fullSync: true },
      { instanceId: 'inbound', name: 'Inbound only', directions: ['inbound'] },
      { instanceId: 'inbound-on', name: 'Inbound with usage', directions: ['inbound'], syncCategories: { usage: true } },
      { instanceId: null, name: 'Disabled unprobed', enabled: false },
      { instanceId: null, name: 'Waiting for ID', directions: ['outbound'] },
    ];
    const fleet = await getFleetUsage();
    expect(fleet.coverage.missingInstances).toEqual(['Legacy', 'Master off', 'Full sync', 'Inbound with usage', 'Waiting for ID']);
    expect((await getFleetQuotaEntries({ includeEmpty: true })).map((entry) => entry.name))
      .toEqual(['Legacy', 'Master off', 'Full sync', 'Inbound with usage', 'Waiting for ID']);
  });

  it('still reports missing API-billed and unknown forwarded peers in fleet-wide coverage', async () => {
    localUsage.blockEvents = [];
    await applyUsageRemote({ instances: {
      billed: peerEntry({ instanceId: 'billed', name: 'API peer' }),
      forwarded: peerEntry({ instanceId: 'forwarded', name: 'Forwarded peer' }),
    } });
    configuredPeers = [
      { instanceId: 'billed', name: 'API peer', directions: ['outbound'], syncCategories: { usage: true } },
      { instanceId: 'missing-billed', name: 'Missing API peer', directions: ['outbound'] },
    ];
    const result = await getFleetUsage({ apiBilledInstanceIds: ['billed', 'missing-billed'] });
    expect(result.report.totals.sessions).toBe(6);
    expect(result.subscriptionReport.totals.sessions).toBe(4);
    expect(result.coverage).toMatchObject({ missingInstances: ['Missing API peer'],
      transcriptUnreported: ['API peer', 'Forwarded peer'], blockEventsUnreported: ['API peer', 'Forwarded peer'],
      subscriptionIncomplete: false });
    expect(result.imageRenders.incomplete).toBe(true);
    expect((await getFleetClaudeCodeModels({ apiBilledInstanceIds: ['billed'] })).pendingInstances)
      .toEqual(['API peer', 'Forwarded peer']);
  });

  it('expects a shared instance when any configured route still syncs its usage', async () => {
    localUsage.blockEvents = [];
    await applyUsageRemote({ instances: { shared: peerEntry({ instanceId: 'shared', name: 'Shared peer' }) } });
    configuredPeers = [
      { instanceId: 'shared', name: 'Inactive route', directions: ['outbound'], syncCategories: { usage: false } },
      { instanceId: 'shared', name: 'Active route', directions: ['outbound'], syncCategories: { usage: true } },
      { instanceId: 'missing', name: 'First active route', directions: ['outbound'], syncCategories: { usage: true } },
      { instanceId: 'missing', name: 'Second active route', directions: ['outbound'], syncCategories: { usage: true } },
    ];
    const result = await getFleetUsage();
    expect(result.coverage).toMatchObject({ missingInstances: ['First active route'], notSyncingInstances: [],
      transcriptUnreported: ['Shared peer'], blockEventsUnreported: ['Shared peer'] });
    expect(result.imageRenders.incomplete).toBe(true);
    expect((await getFleetClaudeCodeModels()).pendingInstances).toEqual(['Shared peer']);
    expect(await getFleetQuotaEntries({ includeEmpty: true })).toEqual([
      expect.objectContaining({ instanceId: 'shared', usageExpected: true }),
      expect.objectContaining({ instanceId: 'missing', name: 'First active route', usageExpected: true }),
    ]);
  });

  it('retains genuine gaps and receipt conflicts in included historical snapshots', async () => {
    localUsage.blockEvents = [];
    const receipt = { id: 'a'.repeat(64), renderKey: 'b'.repeat(64), occurredAt: '2026-08-30T23:00:00.000Z', identitySource: 'codex-session', driverTotal: 12 };
    await applyUsageRemote({ instances: {
      saved: peerEntry({ instanceId: 'saved', name: 'Saved peer', providerClasses: null,
        imageReceipts: { complete: true, receipts: [receipt] },
        blockEvents: [{ providerId: 'anthropic', at: Date.parse('2026-08-30T13:00:00Z') }],
        claudeCode: { updatedAt: '2026-08-31T00:00:00.000Z', days: { '2026-08-30': { 'claude-synthetic': { output: 20 } } } } }),
      active: peerEntry({ instanceId: 'active', name: 'Active peer', imageReceipts: { complete: true,
        receipts: [{ ...receipt, renderKey: 'c'.repeat(64) }] }, blockEvents: [],
        claudeCode: { updatedAt: '2026-08-31T00:00:00.000Z', days: {} } }),
    } });
    configuredPeers = [{ instanceId: 'saved', name: 'Saved peer', directions: ['outbound'], syncCategories: { usage: false } }];
    const result = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'anthropic', type: 'api' }] });
    expect(result.coverage).toMatchObject({ pricingIncomplete: true, classificationUnreported: ['Saved peer'], hourlyIncomplete: true });
    expect(result.blocks).toEqual([expect.objectContaining({ originName: 'Saved peer' })]);
    expect(result.imageRenders).toMatchObject({ savedOutputs: 1, conflicts: true, incomplete: true });
    const tokens = await getFleetClaudeCodeModels();
    expect(tokens.instances.find((row) => row.instanceId === 'saved').totals.total).toBe(20);
  });

  it('keeps an explicitly partial saved image projection marked incomplete after opt-out', async () => {
    await applyUsageRemote({ instances: {
      saved: peerEntry({ instanceId: 'saved', name: 'Saved peer', imageReceipts: { complete: false, receipts: [] } }),
    } });
    configuredPeers = [{ instanceId: 'saved', directions: ['outbound'], syncCategories: { usage: false } }];
    expect((await getFleetUsage()).imageRenders.incomplete).toBe(true);
  });

  it('uses each origin’s provider classification even when provider ids collide', async () => {
    const rename = (usage) => {
      const source = structuredClone(usage);
      const day = source.dailyActivity['2026-08-30'];
      day.byProvider.shared = day.byProvider.anthropic;
      delete day.byProvider.anthropic;
      return source;
    };
    localUsage = rename(usageFixture());
    const peer = peerEntry({ usage: buildUsageDigest(rename(usageFixture({ tokensOut: 4000 }))), providerClasses: { shared: { free: false, family: 'codex' } } });
    await applyUsageRemote({ instances: { 'inst-peer': peer } });
    const result = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'shared', ollamaBacked: true }] });
    expect(result.report.providers).toHaveLength(2);
    expect(result.report.providers.find((row) => row.free)).toMatchObject({ tokensOut: 1000, estimatedCost: 0 });
    expect(result.report.providers.find((row) => row.family === 'codex')).toMatchObject({ tokensOut: 4000, classificationKnown: true });
    expect(result.report.providers.find((row) => row.family === 'codex').estimatedCost).toBeGreaterThan(0);
  });

  it('does not price an older peer whose classification was never reported', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ providerClasses: null }) } });
    const result = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'anthropic', type: 'api' }] });
    expect(result.coverage).toMatchObject({ pricingIncomplete: true, classificationUnreported: ['Studio'] });
    expect(result.report.providers.find((row) => !row.classificationKnown)).toMatchObject({ estimatedCost: null, tokensOut: 4000 });
  });

  it('identifies only affected origins without borrowing classification from a matching provider id', async () => {
    await applyUsageRemote({ instances: {
      old: peerEntry({ instanceId: 'old', name: 'Old peer', providerClasses: null }),
      configured: peerEntry({ instanceId: 'configured', providerClasses: {} }),
      free: peerEntry({ instanceId: 'free', providerClasses: { anthropic: { free: true, family: null } } }),
    } });
    const providers = [{ id: 'anthropic', type: 'api' }];
    const result = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers });
    expect(result.coverage.range).toEqual({ from: '2026-08-30', to: '2026-08-30' });
    expect(result.coverage.classificationGaps).toHaveLength(2);
    expect(result.coverage.classificationGaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ instanceId: 'old', instanceName: 'Old peer', self: false,
        capturedAt: '2026-08-30T09:00:00.000Z', providerId: 'anthropic', providerName: 'Anthropic',
        models: ['claude-opus-5'], tokens: 4500, sessions: 2,
        from: '2026-08-30', to: '2026-08-30', resolution: 'day', hasUndatedUsage: false,
        reason: 'classification-not-reported' }),
      expect.objectContaining({ instanceId: 'configured', reason: 'provider-not-configured' }),
    ]));
    expect((await getFleetUsage({ from: '2026-09-01', to: '2026-09-30', providers })).coverage.classificationGaps).toEqual([]);
    // A provider deleted after it was seen keeps its last class on this machine.
    const removed = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(removed.coverage.classificationGaps.find((row) => row.self)).toBeUndefined();
    // One never seen with a configuration (deleted before classes were remembered) stays a gap.
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    await atomicWrite(PROVIDER_BILLING_CLASSES_FILE, { providers: {} });
    const local = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(local.coverage.classificationGaps.find((row) => row.self)).toMatchObject({
      instanceId: 'inst-self', reason: 'provider-not-configured', tokens: 1500,
    });
  });

  it('distinguishes month buckets, mixed resolutions and undated legacy residuals', async () => {
    const bucket = usageFixture().dailyActivity['2026-08-30'];
    localUsage = { dailyActivity: { '2026-08-30': bucket }, monthlyActivity: { '2026-07': bucket },
      totalTokens: { input: 1000, output: 2100 }, totalSessions: 4, totalMessages: 10 };
    const month = await getFleetUsage({ from: '2026-07-01', to: '2026-07-31' });
    expect(month.coverage.classificationGaps).toEqual([expect.objectContaining({
      providerId: 'anthropic', from: '2026-07-01', to: '2026-07-31', resolution: 'month', tokens: 1500,
    })]);
    expect((await getFleetUsage({ from: '2026-07-10', to: '2026-07-20' })).coverage.classificationGaps).toEqual([]);
    const all = await getFleetUsage();
    expect(all.coverage.classificationGaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'anthropic', resolution: 'mixed', from: '2026-07-01', to: '2026-08-30', tokens: 3000 }),
      expect.objectContaining({ providerId: 'legacy', reason: 'legacy-unattributed', resolution: 'undated',
        hasUndatedUsage: true, from: null, to: null, tokens: 100 }),
    ]));
  });

  it('reports rolling coverage for the contributing window including the preceding 29 days', async () => {
    localUsage = usageFixture({ day: '2026-07-06' });
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ providerClasses: null,
      usage: buildUsageDigest(usageFixture({ day: '2026-07-05' }), { now: new Date('2026-09-01T12:00:00Z') }) }) } });
    const result = await getFleetRollingCost({ range: '1m', now: new Date('2026-09-01T12:00:00Z') });
    expect(result.points[0].date).toBe('2026-08-03');
    expect(result.coverage.range).toEqual({ from: '2026-07-05', to: '2026-09-01' });
    expect(result.coverage.classificationGaps).toHaveLength(2);
    expect(result.coverage.classificationGaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ self: true, from: '2026-07-06', reason: 'provider-not-configured' }),
      expect.objectContaining({ instanceId: 'inst-peer', from: '2026-07-05', reason: 'classification-not-reported' }),
    ]));
    expect((await getFleetUsage({ from: '2026-08-01', to: '2026-08-31' })).coverage.classificationGaps).toEqual([]);
    const later = await getFleetRollingCost({ range: '1m', now: new Date('2026-09-03T12:00:00Z') });
    expect(later.coverage.classificationGaps).toEqual([]);
    configuredPeers = [{ instanceId: 'missing', name: 'Missing machine', directions: ['inbound'], syncCategories: { usage: true } }];
    expect((await getFleetRollingCost({ range: '1m', now: new Date('2026-09-03T12:00:00Z') })).coverage.missingInstances).toContain('Missing machine');
  });

  it('describes rolling month buckets without inventing daily precision or including unused rollups', async () => {
    const bucket = usageFixture().dailyActivity['2026-08-30'];
    localUsage = { dailyActivity: {}, monthlyActivity: { '2026-07': bucket, '2026-06': bucket } };
    const now = new Date('2026-09-01T12:00:00Z');
    const result = await getFleetRollingCost({ range: '1m', now });
    expect(result.coverage.classificationGaps).toEqual([expect.objectContaining({
      providerId: 'anthropic', resolution: 'month', from: '2026-07-01', to: '2026-07-31', tokens: 1500,
    })]);
    localUsage = { ...localUsage, lastUpdated: '2026-09-01T12:00:00Z', dailyActivity: Object.fromEntries(
      Array.from({ length: 31 }, (_, i) => [`2026-07-${String(i + 1).padStart(2, '0')}`, {}])),
    };
    expect((await getFleetRollingCost({ range: '1m', now })).coverage.classificationGaps).toEqual([]);
  });

  it('keeps external transcript usage and empty months in the selected monthly chart', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({
      claudeCode: { updatedAt: '2026-09-30T12:00:00Z', days: { '2026-09-15': { 'claude-opus-5': { output: 1000 } } } },
    }) } });
    const fleet = await getFleetUsage({ from: '2026-08-01', to: '2026-10-31' });
    expect(fleet.monthly.history.map((row) => row.month)).toEqual(['2026-08', '2026-09', '2026-10']);
    expect(fleet.monthly.history[1].tokens).toBe(1000);
    expect(fleet.monthly.history[2].tokens).toBe(0);
  });

  it('does not add a transcript again to its rolled-up ledger month', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    const source = usageFixture({ day: '2026-03-01', tokensOut: 0 });
    source.dailyActivity['2026-03-01'].byProvider['claude-code'] = source.dailyActivity['2026-03-01'].byProvider.anthropic;
    delete source.dailyActivity['2026-03-01'].byProvider.anthropic;
    const provider = source.dailyActivity['2026-03-01'].byProvider['claude-code'];
    provider.tokensIn = 31;
    provider.byModel['claude-opus-5'].tokensIn = 31;
    localUsage = buildUsageDigest(source, { retentionDays: 1, now: new Date('2026-04-15T00:00:00Z') });
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { updatedAt: '2026-04-16T00:00:00Z', days: {
      '2026-03-01': { 'claude-opus-5': { messages: 1, input: 31, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } });
    const fleet = await getFleetUsage({ from: '2026-03-01', to: '2026-03-31', providers: [{ id: 'claude-code', command: 'claude', type: 'cli' }] });
    expect(fleet.monthly.history[0].tokens).toBe(31);
  });

  it('keeps separately configured API usage apart from Claude Code transcripts', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    const day = localUsage.dailyActivity['2026-08-30'];
    day.tokens = 0;
    day.byProvider['claude-api'] = day.byProvider.anthropic;
    delete day.byProvider.anthropic;
    const provider = day.byProvider['claude-api'];
    provider.tokensIn = 1_000_000;
    provider.tokensOut = 0;
    provider.byModel['claude-opus-5'].tokensIn = 1_000_000;
    provider.byModel['claude-opus-5'].tokensOut = 0;
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { updatedAt: '2026-09-02T00:00:00Z', days: {
      '2026-08-30': { 'claude-opus-5': { messages: 1, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } });
    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'claude-api', type: 'api' }] });
    expect(fleet.monthly.history[0]).toMatchObject({ tokens: 2_000_000, estimatedCost: 10 });
  });

  it('accumulates sub-cent transcript costs over the selected month', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    localUsage = { dailyActivity: {}, monthlyActivity: {}, lastUpdated: null };
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { updatedAt: '2026-09-02T00:00:00Z', days: {
      '2026-08-29': { 'claude-opus-5': { messages: 1, input: 800, output: 0, cacheRead: 0, cacheWrite: 0 } },
      '2026-08-30': { 'claude-opus-5': { messages: 1, input: 800, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } });
    const fleet = await getFleetUsage({ from: '2026-08-01', to: '2026-08-31' });
    expect(fleet.monthly.history[0]).toMatchObject({ tokens: 1600, estimatedCost: 0.01 });
  });

  it('preserves mixed provider and model rows and counts undated legacy totals only for all time', async () => {
    localUsage.totalSessions = 5;
    localUsage.totalMessages = 8;
    const other = usageFixture({ tokensOut: 3000 });
    const provider = other.dailyActivity['2026-08-30'].byProvider.anthropic;
    delete other.dailyActivity['2026-08-30'].byProvider.anthropic;
    other.dailyActivity['2026-08-30'].byProvider['codex-cli'] = provider;
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(other) }) } });
    const selected = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(selected.report.providers.map((row) => row.id).sort()).toEqual(['anthropic', 'codex-cli']);
    expect(selected.report.totals.sessions).toBe(4);
    expect(selected.report.providers.find((row) => row.id === 'codex-cli').family).toBe('codex');
    const all = await getFleetUsage();
    expect(all.report.totals).toMatchObject({ sessions: 7, messages: 13 });
    expect(all.report.providers.find((row) => row.id === 'legacy')).toMatchObject({ sessions: 3, messages: 3 });
    expect(all.activity.find((row) => row.date === 'undated')?.sessions).toBe(3);
  });

  it('rounds after combining instance costs, keeping fleet and report totals consistent', async () => {
    const small = usageFixture({ tokensOut: 0 });
    small.totalTokens.input = 1000;
    const provider = small.dailyActivity['2026-08-30'].byProvider.anthropic;
    provider.tokensIn = 1000;
    provider.byModel['claude-opus-5'].tokensIn = 1000;
    localUsage = small;
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(small) }) } });
    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30', providers: [{ id: 'anthropic', type: 'api' }] });
    expect(fleet.instances.map((row) => row.totals.estimatedCost)).toEqual([0.01, 0.01]);
    expect(fleet.totals.estimatedCost).toBe(0.01);
    expect(fleet.report.totals.estimatedCost).toBe(0.01);
    expect(fleet.monthly.history[0].estimatedCost).toBe(0.01);
  });

  // The wire digest folds days past its retention window into WHOLE months, and
  // buildUsageReport includes a month bucket whole whenever its month overlaps
  // the range. Routing this machine's own row through the digest therefore made
  // the "This machine" row report a whole month where the headline above it
  // reported ten days — measured at 10x. The self row must read the live maps.
  it('prices this machine from live usage, not from its own wire digest', async () => {
    localUsage = usageFixture({ day: '2026-01-05', tokensOut: 1000 });
    localUsage.dailyActivity['2026-01-15'] = { sessions: 1, messages: 1, tokens: 100, byProvider: {
      anthropic: { name: 'Anthropic', sessions: 1, messages: 1, tokensIn: 50, tokensOut: 100, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured', byModel: {} },
    } };
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });

    const fleet = await getFleetUsage({ from: '2026-01-10', to: '2026-01-20', providers: [] });
    const selfRow = fleet.instances.find((i) => i.self);
    // Only the 2026-01-15 bucket is in range; the 2026-01-05 one is not.
    expect(selfRow.totals.tokensOut).toBe(100);
  });

  // buildUsageReport folds an OVERLAPPING month bucket in whole. Locally that is
  // safe (months only exist past the 400-day daily retention, far outside any
  // range anyone asks for), but a peer's digest rolls up at 120 days — well
  // inside a reachable window — so a narrow explicit from/to over a rolled-up
  // month would silently count days outside it.
  it('does not count a rolled-up month the window only clips', async () => {
    const rolledUp = peerEntry({
      usage: buildUsageDigest(usageFixture({ day: '2026-05-02', tokensOut: 7000 }), {
        retentionDays: 30, now: new Date('2026-09-01T00:00:00Z'),
      }),
    });
    await applyUsageRemote({ instances: { 'inst-peer': rolledUp } });
    expect(rolledUp.usage.monthlyActivity['2026-05']).toBeTruthy();

    const clipped = await getFleetUsage({ from: '2026-05-10', to: '2026-05-15', providers: [] });
    expect(clipped.totals.tokensOut).toBe(0);
    expect(clipped.coverage.incompleteMonths).toEqual(['2026-05']);
    expect(clipped.coverage.subscriptionIncomplete).toBe(true);
    expect(clipped.monthly.history).toEqual([expect.objectContaining({ month: '2026-05', tokens: 0, partial: true })]);
    const apiBilled = await getFleetUsage({ from: '2026-05-10', to: '2026-05-15', apiBilledInstanceIds: ['inst-peer'] });
    expect(apiBilled.coverage.incompleteMonths).toEqual(['2026-05']);
    expect(apiBilled.coverage.subscriptionIncomplete).toBe(false);

    // A window that covers the whole month still reports it.
    const whole = await getFleetUsage({ from: '2026-05-01', to: '2026-05-31', providers: [] });
    expect(whole.totals.tokensOut).toBe(7000);
    expect(whole.activity).toEqual([expect.objectContaining({ date: '2026-05', label: '2026-05', sessions: 2 })]);
  });

  it('carries a peer\'s media units and long-context subsets through the wire digest', async () => {
    const usage = usageFixture({ day: '2026-01-15', tokensOut: 100 });
    const bucket = usage.dailyActivity['2026-01-15'].byProvider.anthropic;
    Object.assign(bucket, { images: 3, videoSeconds: 12, inputImages: 2, longTokensIn: 40, longTokensOut: 5 });
    Object.assign(bucket.byModel['claude-opus-5'], { images: 3, videoSeconds: 12, inputImages: 2, longTokensIn: 40, longTokensOut: 5 });
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(usage, { now: new Date('2026-01-20T00:00:00Z') }) }) } });

    const { data } = await getUsageSnapshot();
    const stored = data.instances['inst-peer'].usage.dailyActivity['2026-01-15'].byProvider.anthropic;
    expect(stored).toMatchObject({ images: 3, videoSeconds: 12, inputImages: 2, longTokensIn: 40, longTokensOut: 5 });
    expect(stored.byModel['claude-opus-5']).toMatchObject({ images: 3, videoSeconds: 12, inputImages: 2, longTokensIn: 40 });
  });

  it('scopes every instance to the same report window', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } });
    const outside = await getFleetUsage({ from: '2026-09-01', to: '2026-09-30', providers: [] });
    expect(outside.totals.tokensOut).toBe(0);
  });

  it('derives the all-time subscription window from the included instances', async () => {
    const earlier = usageFixture({ day: '2026-01-01' });
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(earlier, { now: new Date('2026-01-10T00:00:00Z') }) }) } });
    const all = await getFleetUsage();
    const excluded = await getFleetUsage({ apiBilledInstanceIds: ['inst-peer'] });
    expect(all.subscriptionFirstActivityDay).toBe('2026-01-01');
    expect(excluded.subscriptionFirstActivityDay).toBe('2026-08-30');
    expect(excluded.firstActivityDay).toBe('2026-01-01');
  });

  it('batches non-transcript monthly pricing and matches per-day instanceDailyUsage across mixed buckets, rollups, partial ranges, and transcripts', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    const providers = [
      { id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude' },
      { id: 'codex-cli', name: 'Codex CLI', type: 'cli', command: 'codex' },
    ];
    const providerClasses = {
      'claude-code': { free: false, family: 'claude' },
      'codex-cli': { free: false, family: 'codex' },
    };
    const makeDayBucket = (claudeOut, codexOut) => ({
      sessions: 2,
      messages: 4,
      tokens: claudeOut + codexOut,
      byProvider: {
        ...(claudeOut > 0 ? {
          'claude-code': {
            name: 'Claude Code', sessions: 1, messages: 2,
            tokensIn: 500, tokensOut: claudeOut, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
            byModel: {
              'claude-opus-5': {
                sessions: 1, messages: 2, tokensIn: 500, tokensOut: claudeOut,
                cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
              },
            },
          },
        } : {}),
        ...(codexOut > 0 ? {
          'codex-cli': {
            name: 'Codex CLI', sessions: 1, messages: 2,
            tokensIn: 400, tokensOut: codexOut, cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
            byModel: {
              'gpt-5': {
                sessions: 1, messages: 2, tokensIn: 400, tokensOut: codexOut,
                cacheReadTokens: 0, cacheWriteTokens: 0, source: 'measured',
              },
            },
          },
        } : {}),
      },
    });

    const localDaily = {};
    for (let d = 1; d <= 10; d++) {
      localDaily[`2026-08-${String(d).padStart(2, '0')}`] = makeDayBucket(1000 * d, 500 * d);
    }
    for (let d = 1; d <= 5; d++) {
      localDaily[`2026-09-${String(d).padStart(2, '0')}`] = makeDayBucket(1500 * d, 600 * d);
    }
    localUsage = {
      ...usageFixture(),
      dailyActivity: localDaily,
      monthlyActivity: { '2026-06': makeDayBucket(8000, 2000) },
    };
    const localTranscriptDays = {
      '2026-06-12': { 'claude-opus-5': { messages: 2, input: 10_000, output: 20_000, cacheRead: 0, cacheWrite: 0 } },
      '2026-09-02': { 'claude-opus-5': { messages: 3, input: 5000, output: 25_000, cacheRead: 0, cacheWrite: 0 } },
      '2026-09-04': { 'claude-opus-5': { messages: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0 } },
    };
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { updatedAt: '2026-09-20T00:00:00Z', days: localTranscriptDays });

    const peerDaily = {};
    for (let d = 5; d <= 14; d++) {
      peerDaily[`2026-08-${String(d).padStart(2, '0')}`] = makeDayBucket(800 * d, 400 * d);
    }
    const peerUsage = {
      ...buildUsageDigest(usageFixture()),
      dailyActivity: peerDaily,
      monthlyActivity: {
        '2026-06': makeDayBucket(4000, 0),
        '2026-07': makeDayBucket(0, 6000),
      },
    };
    const peerTranscriptDays = {
      '2026-07-15': { 'claude-opus-5': { messages: 2, input: 3000, output: 9000, cacheRead: 0, cacheWrite: 0 } },
    };
    await applyUsageRemote({
      instances: {
        'inst-peer': peerEntry({
          usage: peerUsage,
          providerClasses,
          claudeCode: { updatedAt: '2026-09-20T00:00:00Z', days: peerTranscriptDays },
        }),
      },
    });

    const referenceMonthly = (from, to) => {
      const dropPartial = (monthly) => Object.fromEntries(Object.entries(monthly).filter(([month]) => {
        if (from && from > `${month}-01`) return false;
        if (to) {
          const [y, m] = month.split('-').map(Number);
          const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
          if (to < last) return false;
        }
        return true;
      }));
      const histories = [
        { daily: localDaily, monthly: dropPartial(localUsage.monthlyActivity), transcript: localTranscriptDays, providerClasses },
        { daily: peerDaily, monthly: dropPartial(peerUsage.monthlyActivity), transcript: peerTranscriptDays, providerClasses },
      ];
      const labels = new Map();
      const rows = [];
      for (const month of ['2026-06', '2026-07', '2026-08', '2026-09']) {
        const [y, m] = month.split('-').map(Number);
        const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const monthStart = `${month}-01`;
        const monthEnd = `${month}-${String(daysInMonth).padStart(2, '0')}`;
        const beginDay = from > monthStart ? from : monthStart;
        const endDay = to < monthEnd ? to : monthEnd;
        const span = Array.from({ length: Math.floor((dayMs(endDay) - dayMs(beginDay)) / DAY_MS) + 1 }, (_, i) => utcDay(dayMs(beginDay) + i * DAY_MS));
        const costs = {};
        let tokens = 0;
        for (const history of histories) {
          for (const usage of instanceDailyUsage(history, span, providers, labels)) {
            addInto(costs, usage.costs);
            tokens += usage.tokens;
          }
        }
        rows.push({ month, costs, tokens, partial: beginDay !== monthStart || endDay !== monthEnd });
      }
      const { series, values } = stackCosts(rows.map((row) => row.costs), labels);
      return {
        series,
        history: rows.map((row, i) => ({
          month: row.month,
          estimatedCost: roundCents(values[i].reduce((sum, v) => sum + v, 0)),
          values: values[i].map(roundCents),
          tokens: Math.round(row.tokens),
          partial: row.partial,
        })),
      };
    };

    for (const [from, to] of [['2026-06-01', '2026-09-30'], ['2026-06-10', '2026-09-03']]) {
      const actual = (await getFleetUsage({ from, to, providers })).monthly;
      const expected = referenceMonthly(from, to);
      expect(actual.series).toEqual(expected.series);
      expect(actual.history).toHaveLength(expected.history.length);
      for (let i = 0; i < expected.history.length; i++) {
        expect(actual.history[i].month).toBe(expected.history[i].month);
        expect(actual.history[i].partial).toBe(expected.history[i].partial);
        expect(actual.history[i].tokens).toBe(expected.history[i].tokens);
        expect(Math.abs(actual.history[i].estimatedCost - expected.history[i].estimatedCost)).toBeLessThanOrEqual(0.01);
        for (let j = 0; j < expected.history[i].values.length; j++) {
          expect(Math.abs(actual.history[i].values[j] - expected.history[i].values[j])).toBeLessThanOrEqual(0.01);
        }
      }
    }

    // Batching guard: 2026-08 has 20 active daily buckets across 2 peers and no transcripts.
    // getFleetUsage must call buildUsageReport once per peer-month (6 total: 2 sourceReports + report + subscriptionReport + 2 batched monthly), never per day (24).
    buildUsageReport.mockClear();
    await getFleetUsage({ from: '2026-08-01', to: '2026-08-31', providers });
    expect(buildUsageReport).toHaveBeenCalledTimes(6);
  });

  it('preserves per-day pricing in monthly aggregation for inconsistent provider/model, token-tier, and mixed legacy/imported/peer buckets', async () => {
    const providers = [
      { id: 'anthropic', type: 'api' },
      { id: 'xai', type: 'api' },
    ];

    // Local history: exact reproduction (day 1 unattributed $15 + day 2 over-attributed $50 = $65)
    // plus pure legacy flat counts, mixed legacy+provider residual, and normalized provider key collision.
    localUsage = {
      totalSessions: 10,
      totalMessages: 20,
      totalToolCalls: 0,
      totalTokens: { input: 1_500_000, output: 5_000_000 },
      dailyActivity: {
        // Day 1: Anthropic provider output 1M, no model ($15 at provider default rate).
        '2026-08-01': {
          sessions: 1,
          messages: 2,
          tokens: 1_000_000,
          byProvider: {
            anthropic: { name: 'Anthropic', sessions: 1, messages: 2, tokensOut: 1_000_000 },
          },
        },
        // Day 2: Anthropic provider output 1M, claude-opus-5 output 2M ($50; clamped gap = 0).
        '2026-08-02': {
          sessions: 1,
          messages: 2,
          tokens: 1_000_000,
          byProvider: {
            anthropic: {
              name: 'Anthropic',
              sessions: 1,
              messages: 2,
              tokensOut: 1_000_000,
              byModel: { 'claude-opus-5': { sessions: 1, messages: 2, tokensOut: 2_000_000 } },
            },
          },
        },
        // Day 3: pure flat legacy bucket (no byProvider).
        '2026-08-03': {
          sessions: 2,
          messages: 4,
          tokensIn: 500_000,
          tokensOut: 500_000,
        },
        // Day 4: mixed flat legacy residual + consistent provider/model bucket.
        '2026-08-04': {
          sessions: 3,
          messages: 6,
          tokensIn: 1_000_000,
          tokensOut: 1_500_000,
          byProvider: {
            anthropic: {
              name: 'Anthropic',
              sessions: 1,
              messages: 2,
              tokensIn: 500_000,
              tokensOut: 500_000,
              byModel: { 'claude-opus-5': { sessions: 1, messages: 2, tokensIn: 500_000, tokensOut: 500_000 } },
            },
          },
        },
        // Day 5: normalized provider key collision ('anthropic' + ' anthropic ') where combined model sum > combined provider total.
        '2026-08-05': {
          sessions: 2,
          messages: 4,
          tokens: 1_000_000,
          byProvider: {
            anthropic: { name: 'Anthropic', sessions: 1, messages: 2, tokensOut: 1_000_000 },
            ' anthropic ': {
              name: 'Anthropic',
              sessions: 1,
              messages: 2,
              tokensOut: 0,
              byModel: { 'claude-opus-5': { sessions: 1, messages: 2, tokensOut: 1_500_000 } },
            },
          },
        },
      },
      monthlyActivity: {},
      hourlyActivity: Array(24).fill(0),
      earliestActivityDay: '2026-08-01',
      lastUpdated: '2026-08-30T12:00:00.000Z',
    };

    // Exact 2-day reproduction check on local-only window [2026-08-01, 2026-08-02]:
    // Day 1 = $15, Day 2 = $50 -> must be $65, not $50.
    const repro = await getFleetUsage({ from: '2026-08-01', to: '2026-08-02', providers });
    expect(repro.monthly.history).toHaveLength(1);
    expect(repro.monthly.history[0].estimatedCost).toBe(65);

    // Peer-imported digest accepted by peerUsageSanitize with both base and non-base (longTokensOut) discrepancies.
    const peerUsage = {
      totalSessions: 4,
      totalMessages: 8,
      totalToolCalls: 0,
      totalTokens: { input: 0, output: 4_000_000 },
      dailyActivity: {
        // Day 1: unattributed xai longTokensOut gap (1M).
        '2026-08-01': {
          sessions: 1,
          messages: 2,
          tokensOut: 1_000_000,
          byProvider: {
            xai: { name: 'xAI', sessions: 1, messages: 2, tokensOut: 1_000_000, longTokensOut: 1_000_000 },
          },
        },
        // Day 2: xai model longTokensOut (1M) exceeds provider longTokensOut (200k).
        '2026-08-02': {
          sessions: 1,
          messages: 2,
          tokensOut: 1_000_000,
          byProvider: {
            xai: {
              name: 'xAI',
              sessions: 1,
              messages: 2,
              tokensOut: 1_000_000,
              longTokensOut: 200_000,
              byModel: {
                'grok-4.7': { sessions: 1, messages: 2, tokensOut: 1_000_000, longTokensOut: 1_000_000 },
              },
            },
          },
        },
        // Day 3 & Day 4: consistent peer buckets that should remain batched together.
        '2026-08-03': {
          sessions: 1,
          messages: 2,
          tokensOut: 1_000_000,
          byProvider: {
            xai: {
              name: 'xAI',
              sessions: 1,
              messages: 2,
              tokensOut: 1_000_000,
              byModel: { 'grok-4.7': { sessions: 1, messages: 2, tokensOut: 1_000_000 } },
            },
          },
        },
        '2026-08-04': {
          sessions: 1,
          messages: 2,
          tokensOut: 1_000_000,
          byProvider: {
            xai: {
              name: 'xAI',
              sessions: 1,
              messages: 2,
              tokensOut: 1_000_000,
              byModel: { 'grok-4.7': { sessions: 1, messages: 2, tokensOut: 1_000_000 } },
            },
          },
        },
      },
      monthlyActivity: {},
      hourlyActivity: Array(24).fill(0),
      earliestActivityDay: '2026-08-01',
      lastUpdated: '2026-08-30T12:00:00.000Z',
    };
    const peerClasses = { xai: { free: false, family: 'grok' } };
    await applyUsageRemote({
      instances: {
        'inst-peer': peerEntry({
          usage: peerUsage,
          providerClasses: peerClasses,
        }),
      },
    });

    const fleet = await getFleetUsage({ from: '2026-08-01', to: '2026-08-31', providers });

    // Compute per-day reference via instanceDailyUsage over the exact same sanitized peer + local data.
    const storedPeer = (await readStoreFile()).instances['inst-peer'];
    const span = Array.from({ length: 31 }, (_, i) => `2026-08-${String(i + 1).padStart(2, '0')}`);
    const labels = new Map();
    const refCosts = {};
    let refTokens = 0;
    const refHistories = [
      { daily: localUsage.dailyActivity, monthly: {}, transcript: {}, providerClasses: { anthropic: { free: false, family: null }, xai: { free: false, family: null } } },
      { daily: storedPeer.usage.dailyActivity, monthly: {}, transcript: {}, providerClasses: storedPeer.providerClasses },
    ];
    for (const history of refHistories) {
      for (const usage of instanceDailyUsage(history, span, providers, labels)) {
        addInto(refCosts, usage.costs);
        refTokens += usage.tokens;
      }
    }
    const { series, values } = stackCosts([refCosts], labels);
    const expectedCost = roundCents(values[0].reduce((sum, v) => sum + v, 0));

    expect(fleet.monthly.series).toEqual(series);
    expect(fleet.monthly.history).toHaveLength(1);
    expect(fleet.monthly.history[0].tokens).toBe(Math.round(refTokens));
    expect(fleet.monthly.history[0].estimatedCost).toBe(expectedCost);
    expect(fleet.monthly.history[0].values).toEqual(values[0].map(roundCents));
  });
});

describe('selected-period hourly and image observations', () => {
  it('sums daily hours across instances, filters dates and flags legacy buckets', async () => {
    const localHours = Array(24).fill(0); localHours[8] = 2;
    localUsage.dailyActivity['2026-08-30'].hourlyActivity = localHours;
    const remote = usageFixture();
    const remoteHours = Array(24).fill(0); remoteHours[9] = 2;
    remote.dailyActivity['2026-08-30'].hourlyActivity = remoteHours;
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(remote) }) } });
    const selected = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(selected.hourlyActivity[8]).toBe(2);
    expect(selected.hourlyActivity[9]).toBe(2);
    expect(selected.coverage.hourlyIncomplete).toBe(false);
    const empty = await getFleetUsage({ from: '2026-09-01', to: '2026-09-02' });
    expect(empty.hourlyActivity.reduce((a, b) => a + b, 0)).toBe(0);
    localUsage.dailyActivity['2026-08-30'] = { byProvider: { example: { sessions: 1 } } };
    const legacy = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(legacy.coverage.hourlyIncomplete).toBe(true);
    localUsage.totalSessions = 0;
    expect((await getFleetUsage()).coverage.hourlyIncomplete).toBe(true);
  });

  it('deduplicates projected image outputs, filters output dates, and reports missing peers', async () => {
    const receipt = { id: 'a'.repeat(64), renderKey: 'b'.repeat(64), occurredAt: '2026-08-30T23:00:00.000Z', identitySource: 'codex-session', driverTotal: 12, privatePrompt: 'do not transmit' };
    const next = { ...receipt, id: 'c'.repeat(64), occurredAt: '2026-08-31T01:00:00.000Z' };
    const projection = { complete: true, receipts: [receipt, next] };
    await applyUsageRemote({ instances: {
      'inst-peer': peerEntry({ imageReceipts: projection }),
      'inst-two': peerEntry({ instanceId: 'inst-two', imageReceipts: projection }),
    } });
    const snapshot = await getUsageSnapshot();
    expect(JSON.stringify(snapshot.data.instances['inst-peer'].imageReceipts)).not.toContain('do not transmit');
    const first = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(first.imageRenders).toMatchObject({ codexSessions: 1, savedOutputs: 1, incomplete: false, driverTokens: { reportedTotal: 12, sessionsMeasured: 1 } });
    const second = await getFleetUsage({ from: '2026-08-31', to: '2026-08-31' });
    expect(second.imageRenders).toMatchObject({ codexSessions: 0, savedOutputs: 1 });
    configuredPeers = [{ instanceId: 'offline', name: 'Offline' }];
    expect((await getFleetUsage()).imageRenders.incomplete).toBe(true);
  });

  it('reports per-origin block observations in the selected period without sharing error prose', async () => {
    localUsage.blockEvents = [{ providerId: 'anthropic', model: 'example', at: Date.parse('2026-08-30T12:00:00Z'), message: 'private error content' }];
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ blockEvents: [
      { providerId: 'anthropic', model: 'example', at: Date.parse('2026-08-30T13:00:00Z'), resetHint: 'private hint' },
      { providerId: 'anthropic', at: Date.parse('2026-08-31T13:00:00Z') },
    ] }) } });
    const result = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks.map((block) => block.originName).sort()).toEqual(['Studio', 'Workshop']);
    expect(JSON.stringify((await getUsageSnapshot()).data)).not.toMatch(/private (?:error content|hint)/);
  });

  it('pre-filters top-20 block events before computing volumeSince and preserves exact block output', async () => {
    const baseMs = Date.parse('2026-08-30T23:00:00Z');
    const localDay = usageFixture({ day: '2026-08-30', tokensOut: 1200 }).dailyActivity['2026-08-30'];
    const laterDay = usageFixture({ day: '2026-08-31', tokensOut: 9000 }).dailyActivity['2026-08-31'];
    localUsage = {
      ...usageFixture({ day: '2026-08-30', tokensOut: 1200 }),
      dailyActivity: { '2026-08-30': localDay, '2026-08-31': laterDay },
      // 205 local events: oldest 5 fall outside the 200-event window, newest includes resetHint
      blockEvents: Array.from({ length: 205 }, (_, i) => ({
        providerId: 'anthropic',
        model: 'claude-opus-5',
        at: baseMs - (204 - i) * 300_000,
        resetHint: `local-hint-${i}`,
      })),
    };
    const peerAUsage = buildUsageDigest(usageFixture({ day: '2026-08-30', tokensOut: 3400 }));
    const peerBUsage = buildUsageDigest(usageFixture({ day: '2026-08-30', tokensOut: 5600 }));
    const peerABlocks = Array.from({ length: 25 }, (_, i) => ({
      providerId: 'anthropic',
      model: 'claude-opus-5',
      at: baseMs - i * 300_000 - 60_000,
    }));
    const peerBBlocks = Array.from({ length: 25 }, (_, i) => ({
      providerId: 'anthropic',
      model: 'claude-opus-5',
      at: baseMs - i * 300_000 - 120_000,
    }));
    // Add an out-of-range block after `to` that must be filtered out before top-20 slicing.
    peerABlocks.push({ providerId: 'anthropic', model: 'claude-opus-5', at: Date.parse('2026-08-31T10:00:00Z') });

    await applyUsageRemote({
      instances: {
        'peer-a': peerEntry({ instanceId: 'peer-a', name: 'Peer A', usage: peerAUsage, blockEvents: peerABlocks }),
        'peer-b': peerEntry({ instanceId: 'peer-b', name: 'Peer B', usage: peerBUsage, blockEvents: peerBBlocks }),
      },
    });

    providerVolumeSinceBlock.mockClear();
    const result = await getFleetUsage({ from: '2026-08-01', to: '2026-08-30' });
    expect(providerVolumeSinceBlock).toHaveBeenCalledTimes(20);
    expect(result.blocks).toHaveLength(20);

    // Verify exact equivalence against an unpruned reference over the same sources.
    const expected = [
      ...localUsage.blockEvents.slice(-200).map((e) => ({
        providerId: e.providerId, model: e.model, at: e.at, resetHint: e.resetHint,
        originName: 'Workshop',
        volumeSince: { sessions: 2, messages: 5, tokensIn: 500, tokensOut: 1200 },
      })),
      ...peerABlocks.filter((e) => new Date(e.at).toISOString().slice(0, 10) <= '2026-08-30').map((e) => ({
        providerId: e.providerId, model: e.model, at: e.at,
        originName: 'Peer A',
        volumeSince: { sessions: 2, messages: 5, tokensIn: 500, tokensOut: 3400 },
      })),
      ...peerBBlocks.map((e) => ({
        providerId: e.providerId, model: e.model, at: e.at,
        originName: 'Peer B',
        volumeSince: { sessions: 2, messages: 5, tokensIn: 500, tokensOut: 5600 },
      })),
    ].sort((a, b) => b.at - a.at).slice(0, 20);

    expect(result.blocks).toEqual(expected);
  });
});

describe('segmented fleet image history', () => {
  const directory = join(tempRoot, 'image-render-usage');
  const origin = self.instanceId;
  const oldest = '2025-01-01';
  const makeReceipt = (i, day = '2026-08-30') => {
    const id = createHash('sha256').update(String(i)).digest('hex');
    return { version: 1, id, renderKey: id, occurredAt: `${day}T00:00:00.000Z`,
      timestampSource: 'createdAt', identitySource: 'codex-session', driverModel: null,
      driverTokens: { reportedTotal: 12, source: 'codex-cli-footer' },
      imageTokens: null, imageCostUsd: null, allowanceUnits: null, source: 'portos-saved-render' };
  };
  const writeReceipt = receipt => writeFile(join(directory, `${receipt.id}.json`), JSON.stringify(receipt));

  afterEach(receiptWork.drain);

  // Freeze real endpoint responses to replay them to a different instance.
  async function capture(parts) {
    const { data } = await getUsageSnapshot({ slots: [origin], receiptSegments: true });
    const entry = data.instances[origin];
    const options = { slot: origin, fingerprint: entry.imageReceiptProjection };
    expect(entry).not.toHaveProperty('imageReceipts');
    expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(4096);
    const manifest = await getUsageReceiptPart(options);
    expect(Buffer.byteLength(JSON.stringify(manifest))).toBeLessThan(RECEIPT_MANIFEST_BYTES);
    const pieces = new Map([[undefined, manifest]]);
    const previous = parts.get(options.fingerprint);
    for (const { key } of manifest.segments) {
      const part = previous?.get(key) ?? await getUsageReceiptPart({ ...options, segment: key });
      expect(part.rows.length).toBeLessThanOrEqual(128);
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(RECEIPT_SEGMENT_BYTES);
      pieces.set(key, part);
    }
    parts.set(options.fingerprint, pieces);
    return data;
  }

  receiptWork.it('converges past 10,000 receipts, forwards, and atomically retries a changed projection', async ({ signal }) => {
    const { readRenderProjectionRows, recordRenderReceipt, summarizeRenderReceipts } =await import('../imageRenderUsage.js');
    const receipts = [makeReceipt(0, oldest), ...Array.from({ length: 10_000 }, (_, i) => makeReceipt(i + 1))];
    const parts = new Map();
    try {
      await mkdir(directory, { recursive: true });
      // Await every write in each batch even when one fails, before removing the ledger.
      const batchSize = 32;
      for (let start = 0; start < receipts.length; start += batchSize) {
        if (signal.aborted) return;
        const writes = await Promise.allSettled(receipts.slice(start, start + batchSize).map(writeReceipt));
        const failures = writes.filter(write => write.status === 'rejected');
        if (failures.length) throw new AggregateError(failures.map(write => write.reason), 'Receipt seeding failed');
      }
      if (signal.aborted) return;
      const first = await capture(parts);
      const local = summarizeRenderReceipts((await readRenderProjectionRows({ directory })).receipts, { from: oldest, to: oldest });
      const legacy = await getUsageSnapshot({ slots: [origin] });
      expect(legacy.data.instances[origin].imageReceipts).toMatchObject({ complete: false });
      expect(legacy.data.instances[origin].imageReceipts.receipts).toHaveLength(10_000);
      expect(legacy.data.instances[origin].imageReceipts.receipts.every(row => !row.occurredAt.startsWith(oldest))).toBe(true);

      if (signal.aborted) return;
      localUsage = usageFixture({ tokensOut: 6000, lastUpdated: '2026-08-30T14:00:00.000Z' });
      const counters = await capture(parts);
      expect(counters.instances[origin].imageReceiptProjection).toBe(first.instances[origin].imageReceiptProjection);
      const added = makeReceipt(10_001, oldest);
      // Append through the normal indexed write path instead of invalidating all 10,001 rows.
      expect(await recordRenderReceipt(added, { directory })).toBe(true);
      const next = await capture(parts);
      const nextFingerprint = next.instances[origin].imageReceiptProjection;
      expect(await getUsageReceiptPart({ slot: origin, fingerprint: first.instances[origin].imageReceiptProjection })).toBeNull();
      if (signal.aborted) return;
      // Retire the source ledger from this case's active path without timing deletion of 10,001 files.
      await rename(directory, join(tempRoot, 'forwarded-image-render-usage'));
      self.instanceId = 'forwarder';
      await applyUsageRemote(legacy.data);
      expect((await getFleetUsage({ from: oldest, to: oldest })).imageRenders.incomplete).toBe(true);
      const fetchReceiptPart = vi.fn(async (_slot, fingerprint, segment) => parts.get(fingerprint)?.get(segment));
      const apply = data => applyUsageRemote(data, null, { fetchReceiptPart });
      expect(await apply(first)).toEqual({ applied: true, count: 1 });
      const relayed = await getUsageSnapshot({ slots: [origin], receiptSegments: true });
      expect(relayed.data.instances[origin].imageReceiptProjection).toBe(first.instances[origin].imageReceiptProjection);
      const firstKey = parts.get(first.instances[origin].imageReceiptProjection).get(undefined).segments[0].key;
      expect(await getUsageReceiptPart({ slot: origin, fingerprint: first.instances[origin].imageReceiptProjection, segment: firstKey }))
        .toEqual(parts.get(first.instances[origin].imageReceiptProjection).get(firstKey));

      // Model a mirrored receipt and still require exact local ledger parity.
      await applyUsageRemote({ instances: { mirror: peerEntry({ instanceId: 'mirror', imageReceipts: {
        complete: true, receipts: [{ ...receipts[0], driverTotal: 12 }],
      } }) } });
      const fleet = (await getFleetUsage({ from: oldest, to: oldest })).imageRenders;
      expect(fleet).toMatchObject({ savedOutputs: local.savedOutputs, codexSessions: local.codexSessions,
        driverTokens: local.driverTokens, imageCostUsd: local.imageCostUsd, incomplete: false });
      expect((await getFleetUsage()).imageRenders).toMatchObject({
        ...summarizeRenderReceipts(receipts), scope: 'federated-codex-saved-renders', incomplete: false,
      });

      fetchReceiptPart.mockClear();
      expect((await apply(counters)).applied).toBe(true);
      expect(fetchReceiptPart).not.toHaveBeenCalled();

      const held = (await readStoreFile()).instances[origin];
      fetchReceiptPart.mockImplementationOnce(async () => parts.get(nextFingerprint).get(undefined))
        .mockRejectedValueOnce(new Error('transfer interrupted'));
      expect(await apply(next)).toEqual({ applied: false, count: 0, retryFullSnapshot: true });
      expect((await readStoreFile()).instances[origin]).toEqual(held);

      fetchReceiptPart.mockClear();
      fetchReceiptPart.mockImplementationOnce(async () => parts.get(nextFingerprint).get(undefined))
        .mockImplementationOnce(async (_slot, _fingerprint, segment) => ({
          ...parts.get(nextFingerprint).get(segment), fingerprint: held.imageReceiptProjection,
        }));
      expect(await apply(next)).toEqual({ applied: false, count: 0, retryFullSnapshot: true });
      expect((await readStoreFile()).instances[origin]).toEqual(held);

      fetchReceiptPart.mockClear();
      expect((await apply(next)).applied).toBe(true);
      expect(fetchReceiptPart.mock.calls.map(([, , segment]) => segment)).toEqual([undefined, `${oldest}:`]);
      expect((await getFleetUsage()).imageRenders.savedOutputs).toBe(receipts.length + 1);
    } finally {
      self.instanceId = origin;
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  receiptWork.it('transfers a damaged ledger as incomplete without refetching unchanged rows', async () => {
    const parts = new Map();
    try {
      await mkdir(directory, { recursive: true });
      await writeReceipt(makeReceipt(0));
      const first = await capture(parts);
      await writeFile(join(directory, `${'f'.repeat(64)}.json`), 'invalid');
      const damaged = await capture(parts);

      await rm(directory, { recursive: true });
      self.instanceId = 'forwarder';
      const fetchReceiptPart = vi.fn(async (_slot, fingerprint, segment) => parts.get(fingerprint)?.get(segment));
      expect(await applyUsageRemote(first, null, { fetchReceiptPart })).toEqual({ applied: true, count: 1 });
      expect((await getFleetUsage()).imageRenders).toMatchObject({ savedOutputs: 1, incomplete: false });

      fetchReceiptPart.mockClear();
      expect(await applyUsageRemote(damaged, null, { fetchReceiptPart })).toEqual({ applied: true, count: 1 });
      expect(fetchReceiptPart.mock.calls.map(([, , segment]) => segment)).toEqual([undefined]);
      expect((await getFleetUsage()).imageRenders).toMatchObject({ savedOutputs: 1, incomplete: true });
    } finally {
      self.instanceId = origin;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('fleet rolling 30-day cost', () => {
  const fixtureProviders = [{ id: 'anthropic', type: 'api' }, { id: 'claude-code', type: 'cli', command: 'claude' }];
  const dayCost = (usage, day) => buildUsageReport({ [day]: usage.dailyActivity[day] }, { providers: fixtureProviders }).totals.estimatedCost;

  it('marks removed local provider classifications incomplete instead of guessing', async () => {
    const now = new Date('2026-09-01T00:00:00Z');
    const chart = await getFleetRollingCost({ providers: [], now });
    expect(chart.pricingIncomplete).toBe(true);
    expect(chart.points.at(-1).cost).toBe(0);
  });

  it('prices a removed provider from the owner’s declared class and keeps local runs out of Claude', async () => {
    const now = new Date('2026-09-01T00:00:00Z');
    await declareProviderBillingClass('anthropic', { free: true }, []);
    const chart = await getFleetRollingCost({ providers: [], now });
    expect(chart.pricingIncomplete).toBe(false);
    expect(chart.coverage.classificationGaps).toEqual([]);
    expect(chart.points.at(-1).cost).toBe(0);
    expect(chart.series.map((row) => row.key)).not.toContain('claude');
  });

  it('keeps a paid-plan harness running a local model out of Claude cost', async () => {
    const now = new Date('2026-09-01T00:00:00Z');
    const local = [{ id: 'anthropic', type: 'tui', command: 'claude', splashBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' } }];
    const chart = await getFleetRollingCost({ providers: local, now });
    expect(chart.pricingIncomplete).toBe(false);
    expect(chart.points.at(-1).cost).toBe(0);
  });

  // Every instance counts — including one marked API-billed, whose spend at API
  // rates is exactly what this chart totals — and a day leaves the window 30
  // days later.
  it('sums every instance over a trailing 30-day window', async () => {
    const peer = peerEntry();
    await applyUsageRemote({ instances: { 'inst-peer': peer } });
    const both = dayCost(localUsage, '2026-08-30') + dayCost(peer.usage, '2026-08-30');
    expect(both).toBeGreaterThan(0);

    const series = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-28T12:00:00Z') });
    expect(series.instanceCount).toBe(2);
    expect(series.points).toHaveLength(90);
    const at = (date) => series.points.find((p) => p.date === date).cost;
    expect(series.points.at(-1).date).toBe('2026-09-28');
    expect(at('2026-08-29')).toBe(0);
    expect(at('2026-08-30')).toBeCloseTo(both, 2);
    expect(at('2026-09-28')).toBeCloseTo(both, 2);

    // Split by plan; a provider no subscription family claims stands alone.
    expect(series.series).toEqual([{ key: 'provider:anthropic', label: 'Anthropic' }]);
    expect(series.points.at(-1).values[0]).toBeCloseTo(both, 2);

    const later = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-29T00:00:00Z') });
    expect(later.points.at(-1).cost).toBe(0);
  });

  // Past a peer's 120-day day retention only month buckets remain; their cost
  // is spread over the month so a long range still totals correctly.
  it('spreads a rolled-up month over its days on a long range', async () => {
    const rolledUp = peerEntry({
      usage: buildUsageDigest(usageFixture({ day: '2026-03-10', tokensOut: 7000 }), {
        retentionDays: 30, now: new Date('2026-09-01T00:00:00Z'),
      }),
    });
    await applyUsageRemote({ instances: { 'inst-peer': rolledUp } });
    const monthCost = buildUsageReport({}, { monthlyActivity: rolledUp.usage.monthlyActivity, providers: fixtureProviders }).totals.estimatedCost;
    expect(monthCost).toBeGreaterThan(0);

    const series = await getFleetRollingCost({ providers: fixtureProviders, range: 'all', now: new Date('2026-09-01T00:00:00Z') });
    const at = (date) => series.points.find((p) => p.date === date).cost;
    expect(series.range).toBe('all');
    expect(series.points[0].date).toBe('2026-03-01');
    // 31 March days share the month; the window ending Mar 30 holds 30 of them.
    expect(at('2026-03-30')).toBeCloseTo((monthCost * 30) / 31, 1);
    expect(at('2026-08-30')).toBeCloseTo(dayCost(localUsage, '2026-08-30'), 2);

    const year = await getFleetRollingCost({ providers: fixtureProviders, range: '1y', now: new Date('2026-09-01T00:00:00Z') });
    expect(year.points).toHaveLength(365);
  });

  // Two provider records on the same plan (here one only a peer has configured)
  // stack as one Claude Code area.
  it('stacks providers of one plan together', async () => {
    const asProvider = (usage, id) => {
      const out = structuredClone(usage);
      for (const day of Object.values(out.dailyActivity)) day.byProvider = { [id]: day.byProvider.anthropic };
      return out;
    };
    localUsage = asProvider(usageFixture(), 'claude-code');
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: buildUsageDigest(asProvider(usageFixture({ tokensOut: 4000 }), 'claude-opus-cli')) }) } });
    const series = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-01T00:00:00Z') });
    expect(series.series).toEqual([{ key: 'claude', label: 'Claude Code' }]);
    expect(series.points.at(-1).values).toEqual([series.points.at(-1).cost]);
  });

  it('invalidates the rolling chart when a provider changes subscription family', async () => {
    const bucket = localUsage.dailyActivity['2026-08-30'];
    bucket.byProvider['claude-api'] = bucket.byProvider.anthropic;
    delete bucket.byProvider.anthropic;
    const now = new Date('2026-09-01T00:00:00Z');
    const api = await getFleetRollingCost({ now, providers: [{ id: 'claude-api', type: 'api' }] });
    const cli = await getFleetRollingCost({ now, providers: [{ id: 'claude-api', type: 'cli', command: 'claude' }] });
    expect(api.series[0].key).toBe('provider:claude-api');
    expect(cli.series[0].key).toBe('claude');
  });

  it('keeps transcript dates when a rolled-up month contains only another provider', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    localUsage = { dailyActivity: {}, monthlyActivity: { '2026-03': { byProvider: {
      'codex-cli': { tokensIn: 1_000_000, byModel: { 'gpt-5': { tokensIn: 1_000_000 } } },
    } } }, lastUpdated: '2026-03-30T00:00:00Z' };
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { updatedAt: '2026-03-30T00:00:00Z', days: {
      '2026-03-15': { 'claude-opus-5': { messages: 1, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } });
    const chart = await getFleetRollingCost({ now: new Date('2026-03-30T00:00:00Z'), range: '1m' });
    const claude = chart.series.findIndex((row) => row.key === 'claude');
    expect(chart.points.find((row) => row.date === '2026-03-14').values[claude]).toBe(0);
    expect(chart.points.find((row) => row.date === '2026-03-15').values[claude]).toBeGreaterThan(0);
  });

  // Transcripts hold every Claude Code session on the machine, PortOS's own
  // runs included, and the ledger holds a subset of them: each day takes the
  // larger, never the sum.
  it('counts Claude Code from transcripts where they exceed the ledger, never on top', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    const { summarizeTranscriptDays } = await import('../claudeCodeModelReport.js');
    localUsage = usageFixture();
    const bucket = localUsage.dailyActivity['2026-08-30'];
    bucket.byProvider = { 'claude-code': bucket.byProvider.anthropic };
    const ledger = dayCost(localUsage, '2026-08-30');
    const counts = (output) => ({ messages: 4, input: 2_000_000, output, cacheRead: 0, cacheWrite: 0 });
    const transcript = { '2026-08-30': { 'claude-opus-5': counts(3_000_000) }, '2026-08-29': { 'claude-opus-5': counts(1_000_000) } };
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { days: transcript, updatedAt: '2026-08-31T00:00:00.000Z' });
    const dayTranscript = (day) => summarizeTranscriptDays({ [day]: transcript[day] }).totals.estimatedCost;
    expect(dayTranscript('2026-08-30')).toBeGreaterThan(ledger);

    const series = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-01T00:00:00Z') });
    expect(series.series).toEqual([{ key: 'claude', label: 'Claude Code' }]);
    expect(series.points.at(-1).cost).toBeCloseTo(dayTranscript('2026-08-30') + dayTranscript('2026-08-29'), 1);

    // A day where the ledger already holds more keeps the ledger's figure.
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { days: { '2026-08-30': { 'claude-opus-5': { messages: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }, updatedAt: '2026-08-31T01:00:00.000Z' });
    const lower = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-01T00:00:00Z') });
    expect(lower.points.at(-1).cost).toBeCloseTo(ledger, 2);
  });

  it('charts this machine alone before any peer has synced', async () => {
    const series = await getFleetRollingCost({ providers: fixtureProviders, now: new Date('2026-09-01T00:00:00Z') });
    expect(series.instanceCount).toBe(1);
    expect(series.points.at(-1).cost).toBeCloseTo(dayCost(localUsage, '2026-08-30'), 2);
  });

  it('keeps rolling cost output identical across all ROLLING_COST_RANGES with rolled-up monthly buckets', async () => {
    const now = new Date('2026-09-01T00:00:00Z');
    const rolledBucket = usageFixture({ day: '2026-03-10', tokensOut: 7000 }).dailyActivity['2026-03-10'];
    localUsage = {
      ...usageFixture({ day: '2026-08-30', tokensOut: 1000 }),
      monthlyActivity: {
        '2025-11': rolledBucket,
        '2026-01': rolledBucket,
      },
    };
    const peerUsage = {
      ...buildUsageDigest(usageFixture({ day: '2026-08-25', tokensOut: 4000 }), { now }),
      monthlyActivity: {
        '2025-12': rolledBucket,
        '2026-03': rolledBucket,
        '2026-06': rolledBucket,
      },
    };
    await applyUsageRemote({ instances: { 'inst-peer': peerEntry({ usage: peerUsage }) } });

    const monthCost = buildUsageReport({}, { monthlyActivity: { '2026-03': rolledBucket }, providers: fixtureProviders }).totals.estimatedCost;
    const recentCost = dayCost(localUsage, '2026-08-30') + dayCost(peerUsage, '2026-08-25');

    for (const [range, expectedPoints] of Object.entries(ROLLING_COST_RANGES)) {
      const result = await getFleetRollingCost({ providers: fixtureProviders, range, now });
      expect(result.range).toBe(range);
      expect(result.instanceCount).toBe(2);
      expect(result.series).toEqual([{ key: 'provider:anthropic', label: 'Anthropic' }]);
      if (expectedPoints !== null) {
        expect(result.points).toHaveLength(expectedPoints);
      } else {
        expect(result.points[0].date).toBe('2025-11-01');
      }
      expect(result.points.at(-1).date).toBe('2026-09-01');
      expect(result.points.at(-1).cost).toBeCloseTo(recentCost, 2);
      const march30 = result.points.find((p) => p.date === '2026-03-30');
      if (march30) {
        expect(march30.cost).toBeCloseTo((monthCost * 30) / 31, 1);
      }
      const june30 = result.points.find((p) => p.date === '2026-06-30');
      if (june30) {
        expect(june30.cost).toBeCloseTo(monthCost, 1);
      }
      expect(result.points.every((p) => Number.isFinite(p.cost) && p.cost >= 0)).toBe(true);
    }
  });
});

describe('federated subscription-quota readings', () => {
  it('replaces an obsolete quota with an explicitly unsupported provider', async () => {
    await recordLocalQuotaCards([quotaCard()]);
    await recordLocalQuotaCards([{ family: 'claude', label: 'Claude', supported: false, limits: [], activity: [], fetchedAt: '2026-09-01T00:00:00.000Z' }], { families: ['claude'], complete: true });
    expect((await readLocalQuotaCards()).quotas[0]).toMatchObject({ supported: false, limits: [] });
  });
  it('distinguishes a partial family refresh from a complete empty scan and retires disabled families', async () => {
    await recordLocalQuotaCards([quotaCard()]);
    expect((await readLocalQuotaCards()).reported).toBe(false);
    await recordLocalQuotaCards([quotaCard({ family: 'codex' })], { families: ['codex'], complete: true });
    expect((await readLocalQuotaCards()).quotas.map((card) => card.family)).toEqual(['codex']);
    expect((await readLocalQuotaCards()).reported).toBe(true);
    await recordLocalQuotaCards([], { families: [], complete: true });
    expect(await readLocalQuotaCards()).toMatchObject({ quotas: [], reported: true });
  });

  it('publishes this machine\'s readings and advances the LWW stamp past them', async () => {
    await recordLocalQuotaCards([quotaCard()]);
    const { data } = await getUsageSnapshot();
    const self = data.instances['inst-self'];
    expect(self.quotas).toEqual([expect.objectContaining({ family: 'claude', plan: 'subscription' })]);
    // A quota refresh with no new AI runs must still move the slot, or no peer
    // would ever pull it: `capturedAt` is both the LWW stamp and the manifest.
    expect(Date.parse(self.capturedAt)).toBeGreaterThanOrEqual(Date.parse('2026-08-31T00:00:00.000Z'));
  });

  // `capturedAt` is the manifest fingerprint, so it has to move whenever the
  // entry does. Deriving it from the freshest card's `fetchedAt` only worked
  // while every adapter stamped its read clock: a Codex card carries the
  // timestamp of the turn that produced it, so a corrected Codex reading can
  // sit behind a sibling card's stamp and — without a write clock — leave the
  // slot pinned, so no peer ever pulls the correction.
  it('moves the LWW stamp when a card changes behind a newer sibling card', async () => {
    await recordLocalQuotaCards([
      quotaCard({ fetchedAt: '2026-08-31T12:00:00.000Z' }),
      quotaCard({ family: 'codex', label: 'Codex', fetchedAt: '2026-08-30T08:00:00.000Z' }),
    ]);
    const before = (await readLocalQuotaCards()).capturedAt;

    // New Codex telemetry, still older than the claude card's stamp.
    const spent = [{ key: 'week', label: 'Current week', percentUsed: 100, percentRemaining: 0, resetsAt: null, timezone: null }];
    const write = await recordLocalQuotaCards([
      quotaCard({ family: 'codex', label: 'Codex', fetchedAt: '2026-08-30T09:00:00.000Z', limits: spent }),
    ]);
    expect(write.changed).toBe(true);
    expect(Date.parse(write.capturedAt)).toBeGreaterThan(Date.parse(before));
  });

  it('publishes a new observation time without rewriting identical cached or derived reads', async () => {
    expect((await recordLocalQuotaCards([quotaCard()])).changed).toBe(true);
    expect((await recordLocalQuotaCards([quotaCard()])).changed).toBe(false);
    const later = quotaCard({ fetchedAt: '2026-08-31T01:00:00.000Z' });
    expect((await recordLocalQuotaCards([later])).changed).toBe(true);
    expect((await readLocalQuotaCards()).quotas[0].fetchedAt).toBe(later.fetchedAt);
    expect((await recordLocalQuotaCards([quotaCard({ fetchedAt: later.fetchedAt, limits: [] })])).changed).toBe(true);

    const image = quotaCard({ family: 'imagegen', label: 'Image Gen' });
    expect((await recordLocalQuotaCards([image])).changed).toBe(true);
    expect((await recordLocalQuotaCards([{ ...image, fetchedAt: later.fetchedAt }])).changed).toBe(false);

    const unsupported = { family: 'grok', label: 'Grok', supported: false, limits: [], activity: [], fetchedAt: quotaCard().fetchedAt };
    expect((await recordLocalQuotaCards([unsupported])).changed).toBe(true);
    expect((await recordLocalQuotaCards([{ ...unsupported, fetchedAt: later.fetchedAt }])).changed).toBe(false);
  });

  // Codex cards are stamped with the TELEMETRY that produced them, not the
  // clock they were read at, so a rollout-log tail can arrive AFTER a live
  // account reading while describing an older moment. Letting it through would
  // publish a reading this machine already knows is superseded.
  it('keeps the newer reading when an older card for the same family arrives after it', async () => {
    const spent = [{ key: 'week', label: 'Current week', percentUsed: 100, percentRemaining: 0, resetsAt: null, timezone: null }];
    const live = quotaCard({ family: 'codex', label: 'Codex', fetchedAt: '2026-08-31T12:00:00.000Z', limits: spent });
    const stale = quotaCard({ family: 'codex', label: 'Codex', fetchedAt: '2026-08-29T09:00:00.000Z' });
    expect((await recordLocalQuotaCards([live])).changed).toBe(true);
    expect((await recordLocalQuotaCards([stale])).changed).toBe(false);
    const { quotas } = await readLocalQuotaCards();
    expect(quotas.find((q) => q.family === 'codex').limits[0].percentUsed).toBe(100);
  });

  it('merges a narrowed read instead of retiring the families it skipped', async () => {
    await recordLocalQuotaCards([quotaCard(), quotaCard({ family: 'codex', label: 'Codex' })]);
    await recordLocalQuotaCards([quotaCard({ activity: [{ period: 'Last 24h', requests: 99, sessions: 3, notes: [] }] })]);
    const { quotas } = await readLocalQuotaCards();
    expect(quotas.map((q) => q.family).sort()).toEqual(['claude', 'codex']);
    expect(quotas.find((q) => q.family === 'claude').activity[0].requests).toBe(99);
  });

  it('rebuilds a peer\'s readings to the wire shape and excludes API-billed instances', async () => {
    await applyUsageRemote({
      instances: {
        'inst-peer': peerEntry({ quotas: [quotaCard({ raw: 'transcript', limits: [{ key: 'week', percentUsed: 90 }] })] }),
        'inst-billed': peerEntry({ instanceId: 'inst-billed', name: 'Rented Box', quotas: [quotaCard()] }),
      },
    });
    const all = await getFleetQuotaEntries();
    expect(all.map((e) => e.instanceId).sort()).toEqual(['inst-billed', 'inst-peer']);
    const peer = all.find((e) => e.instanceId === 'inst-peer');
    expect(Object.hasOwn(peer.quotas[0], 'raw')).toBe(false);
    expect(peer.quotas[0].limits[0].percentRemaining).toBe(10);

    const kept = await getFleetQuotaEntries({ excludeInstanceIds: ['inst-billed'] });
    expect(kept.map((e) => e.instanceId)).toEqual(['inst-peer']);
  });

  it('leaves out a peer that published no readings', async () => {
    expect(await applyUsageRemote({ instances: { 'inst-peer': peerEntry() } })).toEqual({ applied: true, count: 1 });
    expect(await getFleetQuotaEntries({ includeEmpty: true })).toEqual([
      expect.objectContaining({ instanceId: 'inst-peer', quotas: [], quotaReported: false }),
    ]);
    expect(await getFleetQuotaEntries()).toEqual([]);
  });

  it('excludes billed peers from retained quota snapshots and missing-report placeholders', async () => {
    await applyUsageRemote({ instances: {
      billed: peerEntry({ instanceId: 'billed', name: 'Billed peer', quotas: [quotaCard()] }),
      kept: peerEntry({ instanceId: 'kept', name: 'Included peer', quotas: [quotaCard()] }),
    } });
    configuredPeers = [
      { instanceId: 'billed', name: 'Billed peer', directions: ['outbound'], syncCategories: { usage: false } },
      { instanceId: 'missing-billed', name: 'Missing billed peer', directions: ['outbound'] },
      { instanceId: 'missing-included', name: 'Missing included peer', directions: ['outbound'] },
    ];
    const entries = await getFleetQuotaEntries({ excludeInstanceIds: ['billed', 'missing-billed'], includeEmpty: true });
    expect(entries.map((entry) => entry.instanceId)).toEqual(['kept', 'missing-included']);
  });
});

describe('federated Claude Code tokens per model', () => {
  const counts = (o) => ({ messages: 2, input: 1_000_000, output: o, cacheRead: 0, cacheWrite: 0 });
  const days = (o) => ({ '2026-09-10': { 'claude-opus-5-5': counts(o) }, '2026-08-01': { 'claude-opus-5-5': counts(o) } });

  it('publishes this machine\'s history, moves the LWW stamp with it, and totals it with a peer', async () => {
    const { atomicWrite } = await import('../../lib/fileUtils.js');
    await atomicWrite(TRANSCRIPT_USAGE_FILE, { days: days(1_000_000), updatedAt: '2026-09-20T00:00:00.000Z',
      dayZone: 'America/Los_Angeles', earlierZones: [{ beforeMs: 1, zone: 'UTC' }] });
    const { data } = await getUsageSnapshot();
    // The file's own day zones are not part of the payload older peers read.
    expect(Object.keys(data.instances['inst-self'].claudeCode).sort()).toEqual(['coverageStart', 'days', 'family', 'scanVersion', 'updatedAt']);
    expect(data.instances['inst-self'].claudeCode.days['2026-09-10']['claude-opus-5-5'].output).toBe(1_000_000);
    expect(Date.parse(data.instances['inst-self'].capturedAt)).toBeGreaterThanOrEqual(Date.parse('2026-09-20T00:00:00.000Z'));

    await applyUsageRemote({ instances: { 'inst-peer': { ...peerEntry(), claudeCode: { updatedAt: '2026-09-21T00:00:00.000Z', days: days(3_000_000) } } } });
    const fleet = await getFleetClaudeCodeModels({ from: '2026-09-01', to: '2026-09-30' });
    expect(fleet.instances.map((i) => i.instanceId).sort()).toEqual(['inst-peer', 'inst-self']);
    // Window scoping: the 2026-08-01 day is excluded from every row and the total.
    expect(fleet.models).toEqual([expect.objectContaining({ model: 'claude-opus-5-5', messages: 4, output: 4_000_000 })]);
    expect(fleet.totals.estimatedCost).toBeGreaterThan(0);
  });

  it('includes API-billed instances in the combined figures and tolerates a peer with no history', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': { ...peerEntry(), claudeCode: { updatedAt: '2026-09-21T00:00:00.000Z', days: days(3_000_000) } }, 'inst-old': peerEntry() } });
    const fleet = await getFleetClaudeCodeModels({ apiBilledInstanceIds: ['inst-peer'] });
    expect(fleet.instances).toEqual([expect.objectContaining({ instanceId: 'inst-peer', usesSubscriptions: false })]);
    expect(fleet.totals.total).toBe(8_000_000);
  });

  it('distinguishes a completed empty transcript scan from an unavailable peer', async () => {
    await applyUsageRemote({ instances: {
      'inst-peer': peerEntry({ claudeCode: { updatedAt: '2026-09-21T00:00:00.000Z', days: {} } }),
      'inst-old': peerEntry({ instanceId: 'inst-old', name: 'Old' }),
    } });
    const fleet = await getFleetUsage({ from: '2026-08-30', to: '2026-08-30' });
    expect(fleet.coverage.transcriptUnreported).toEqual(['Old']);
    expect((await getFleetClaudeCodeModels()).pendingInstances).toEqual(['Old']);
  });

  it('rebuilds a hostile peer history to the fixed shape', async () => {
    await applyUsageRemote({ instances: { 'inst-peer': { ...peerEntry(), claudeCode: { updatedAt: '2026-09-21T00:00:00.000Z', days: { '2026-09-10': { m: { messages: 1, evil: 5 } }, junk: {} } } } } });
    expect((await readStoreFile()).instances['inst-peer'].claudeCode.days).toEqual({ '2026-09-10': { m: { messages: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  });

  it('discards prototype-polluting keys in peer buckets without polluting Object.prototype', async () => {
    const maliciousUsage = {
      dailyActivity: {
        '2026-09-10': {
          byProvider: {
            __proto__: { cost: 100 },
            constructor: { cost: 100 },
            prototype: { cost: 100 },
            openai: {
              byModel: {
                __proto__: { messages: 100 },
                constructor: { messages: 100 },
                prototype: { messages: 100 },
                'gpt-4': { messages: 1, inputTokens: 10 },
              },
            },
          },
        },
      },
    };

    await applyUsageRemote({
      instances: {
        'inst-peer': peerEntry({
          capturedAt: '2026-09-22T00:00:00.000Z',
          usage: maliciousUsage,
        }),
      },
    });

    expect(Object.prototype.cost).toBeUndefined();
    expect(Object.prototype.messages).toBeUndefined();
    expect(Object.prototype.inputTokens).toBeUndefined();
    const stored = (await readStoreFile()).instances['inst-peer'];
    const provs = stored.usage.dailyActivity['2026-09-10'].byProvider;
    expect(Object.hasOwn(provs, '__proto__')).toBe(false);
    expect(Object.hasOwn(provs, 'constructor')).toBe(false);
    expect(Object.hasOwn(provs, 'prototype')).toBe(false);
    expect(Object.keys(provs)).toEqual(['openai']);
    expect(Object.keys(provs.openai.byModel)).toEqual(['gpt-4']);
  });
});

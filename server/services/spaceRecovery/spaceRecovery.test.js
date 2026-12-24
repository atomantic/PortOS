import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GB = 1024 ** 3;
const host = vi.hoisted(() => ({ freeGb: 100, cards: [], cos: { config: {}, paused: false }, running: true }));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal()),
  statfs: vi.fn(async () => {
    if (host.freeGb === null) throw new Error('unreadable');
    return { blocks: 1000, bsize: 1024 ** 3, bavail: host.freeGb };
  }),
}));
vi.mock('./hostCacheCleanup.js', () => ({ listHostCaches: vi.fn(), clearHostCache: vi.fn() }));
vi.mock('./simulatorStorage.js', () => ({
  isSimulatorStorageId: (id) => id.startsWith('simulators:'),
  listSimulatorStorage: vi.fn(async () => []), clearSimulatorStorage: vi.fn(),
}));
vi.mock('../systemResources.js', () => ({ getTrackedModelInventory: vi.fn() }));
vi.mock('../../lib/hostPerformance.js', async (importOriginal) => ({ ...(await importOriginal()), readHostPerformance: vi.fn() }));
vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn(async () => host.cos), isDaemonRunning: () => host.running }));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() }, emitLog: vi.fn() }));
vi.mock('../notifications.js', () => ({
  NOTIFICATION_TYPES: { HEALTH_ISSUE: 'health_issue' },
  PRIORITY_LEVELS: { HIGH: 'high', CRITICAL: 'critical' },
  addNotification: vi.fn(async (card) => { host.cards.push(card); }),
  exists: vi.fn(async (_type, field, value) => host.cards.some((card) => card.metadata[field] === value)),
  removeByMetadata: vi.fn(async (field, value) => { host.cards = host.cards.filter((card) => card.metadata[field] !== value); }),
}));

const { listHostCaches, clearHostCache } = await import('./hostCacheCleanup.js');
const { getTrackedModelInventory } = await import('../systemResources.js');
const { readHostPerformance } = await import('../../lib/hostPerformance.js');
const {
  AUTO_CLEAR_COOLDOWN_MS, checkHostResources, peekSpaceRecovery, recoverSpace, refreshSpacePlan, resetSpaceRecoveryForTests, settleSpaceRecovery,
} = await import('./spaceRecovery.js');

const check = async (resourceGuard = {}, extra = {}) => {
  host.cos = { config: { resourceGuard, ...extra.config }, paused: extra.paused ?? false };
  const result = await checkHostResources({ config: host.cos.config });
  await settleSpaceRecovery();
  return result;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  resetSpaceRecoveryForTests();
  host.freeGb = 100;
  host.cards = [];
  host.running = true;
  listHostCaches.mockReset().mockResolvedValue([
    { id: 'cache:uv', label: 'uv package cache', estimatedBytes: 20 * GB, busy: false },
    { id: 'cache:npm', label: 'npm download cache', estimatedBytes: 9 * GB, busy: true },
  ]);
  clearHostCache.mockReset().mockImplementation(async (id) => ({ id, label: id, status: 'cleared', reason: null }));
  getTrackedModelInventory.mockReset().mockResolvedValue({ cleanupCandidates: [
    { id: 'hf:big', label: 'Big model', estimatedBytes: 75 * GB, action: { type: 'hf-model' } },
    { id: 'hf:small', label: 'Small model', estimatedBytes: 1000, action: { type: 'hf-model' } },
    { id: 'hf:loaded', label: 'Loaded model', estimatedBytes: 30 * GB, action: null },
  ] });
  readHostPerformance.mockReset().mockResolvedValue({ loadPerCore: 0.5, memoryPressure: 'normal' });
});
afterEach(() => vi.useRealTimers());

describe('low-space detection', () => {
  it('scans and alerts nothing while space is fine', async () => {
    expect((await check()).issues).toEqual([]);
    expect(listHostCaches).not.toHaveBeenCalled();
    expect(host.cards).toEqual([]);
  });

  it('separates one-click caches from items that need a decision', async () => {
    host.freeGb = 10;
    const { issues } = await check();
    expect(issues).toEqual([{ type: 'warning', category: 'disk', message: 'Low disk space: 10.0 GB free' }]);
    const { plan } = peekSpaceRecovery();
    expect(plan.recommended.map((item) => item.id)).toEqual(['cache:uv']);
    expect(plan.inUse.map((item) => item.id)).toEqual(['cache:npm']);
    expect(plan.review.map((item) => item.id)).toEqual(['hf:big']);
    expect(host.cards).toEqual([expect.objectContaining({ priority: 'high', link: '/system-resources/storage' })]);
  });

  it('alerts once per episode, respects dismissal, and alerts again when it gets worse', async () => {
    host.freeGb = 10;
    await check();
    host.cards = [];
    await check();
    expect(host.cards).toEqual([]);
    host.freeGb = 2;
    await check();
    expect(host.cards.map((card) => card.priority)).toEqual(['critical']);
    host.freeGb = 100;
    await check();
    expect(host.cards).toEqual([]);
  });

  it('reports an unreadable disk as unknown, never as fine or low', async () => {
    host.freeGb = null;
    const { issues, disk } = await check();
    expect(disk.level).toBeNull();
    expect(issues).toEqual([expect.objectContaining({ category: 'disk', message: 'Free disk space could not be read.' })]);
    expect(host.cards).toEqual([]);
  });

  it('retracts the alert and reads nothing once turned off', async () => {
    host.freeGb = 10;
    await check();
    expect(await check({ enabled: false })).toEqual({ issues: [], disk: null, performance: null });
    expect(host.cards).toEqual([]);
  });
});

describe('automatic clearing', () => {
  beforeEach(() => { host.freeGb = 10; });

  it.each([
    ['the grant is off', {}, {}],
    ['CoS is paused', { autoClearCaches: true }, { paused: true }],
    ['CoS may only propose', { autoClearCaches: true }, { config: { domainAutonomy: { cos: 'dry-run' } } }],
  ])('deletes nothing when %s', async (_when, guard, extra) => {
    await check(guard, extra);
    expect(clearHostCache).not.toHaveBeenCalled();
    expect(host.cards).toHaveLength(1);
  });

  it('clears only idle caches, and raises no alert when that is enough', async () => {
    clearHostCache.mockImplementation(async (id) => { host.freeGb = 60; return { id, label: id, status: 'cleared', reason: null }; });
    await check({ autoClearCaches: true });
    expect(clearHostCache.mock.calls.map(([id]) => id)).toEqual(['cache:uv']);
    expect(host.cards).toEqual([]);
    expect(peekSpaceRecovery().lastRecovery).toMatchObject({ trigger: 'auto' });
  });

  const twoIdle = [{ id: 'cache:uv', label: 'uv', estimatedBytes: 2, busy: false }, { id: 'cache:pip', label: 'pip', estimatedBytes: 1, busy: false }];
  const revocations = [
    ['the grant is turned off', () => { host.cos = { config: { resourceGuard: { autoClearCaches: false } }, paused: false }; }],
    ['monitoring is turned off', () => { host.cos = { config: { resourceGuard: { autoClearCaches: true, enabled: false } }, paused: false }; }],
    ['CoS is paused', () => { host.cos = { ...host.cos, paused: true }; }],
    ['CoS leaves Execute', () => { host.cos = { config: { ...host.cos.config, domainAutonomy: { cos: 'dry-run' } }, paused: false }; }],
    ['CoS is stopped', () => { host.running = false; }],
    ['space is no longer low', () => { host.freeGb = 60; }],
  ];

  it.each(revocations)('deletes nothing when %s during the scan', async (_when, revoke) => {
    listHostCaches.mockImplementationOnce(async () => { revoke(); return twoIdle; });
    await check({ autoClearCaches: true });
    expect(clearHostCache).not.toHaveBeenCalled();
  });

  it.each(revocations)('starts no further deletion when %s partway', async (_when, revoke) => {
    listHostCaches.mockResolvedValueOnce(twoIdle);
    clearHostCache.mockImplementation(async (id) => { revoke(); return { id, label: id, status: 'cleared', reason: null }; });
    await check({ autoClearCaches: true });
    expect(clearHostCache.mock.calls.map(([id]) => id)).toEqual(['cache:uv']);
  });

  it('raises no alert when monitoring is turned off during the scan', async () => {
    listHostCaches.mockImplementationOnce(async () => { host.cos = { config: { resourceGuard: { enabled: false } }, paused: false }; return twoIdle; });
    await check({ autoClearCaches: true });
    expect(host.cards).toEqual([]);
  });

  it('waits out the cooldown before clearing again', async () => {
    await check({ autoClearCaches: true });
    await check({ autoClearCaches: true });
    expect(clearHostCache).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + AUTO_CLEAR_COOLDOWN_MS + 1);
    await check({ autoClearCaches: true });
    expect(clearHostCache).toHaveBeenCalledTimes(2);
  });
});

it('recovers on a click without the automatic grant and retracts the alert', async () => {
  host.freeGb = 10;
  await check();
  clearHostCache.mockImplementation(async (id) => { host.freeGb = 60; return { id, label: id, status: 'cleared', reason: null }; });
  const { recovery, state } = await recoverSpace(['cache:uv', 'cache:uv'], { config: {} });
  expect(recovery.results).toHaveLength(1);
  expect(recovery).toMatchObject({ trigger: 'user', freeBytesBefore: 10 * GB, freeBytesAfter: 60 * GB });
  expect(state.level).toBe('ok');
  expect(host.cards).toEqual([]);
});

it('does not bring back a cleared cache from a scan that was already running', async () => {
  let finishScan;
  const before = await listHostCaches();
  listHostCaches.mockReturnValueOnce(new Promise((resolve) => { finishScan = () => resolve(before); })).mockResolvedValue([]);
  const running = refreshSpacePlan();
  const recovering = recoverSpace(['cache:uv'], { config: {} });
  await vi.waitFor(() => expect(clearHostCache).toHaveBeenCalled());
  finishScan();
  await running;
  expect((await recovering).state.plan.recommended).toEqual([]);
});

it('keeps a manual scan while monitoring is off', async () => {
  await refreshSpacePlan();
  await check({ enabled: false });
  expect(peekSpaceRecovery()).toMatchObject({ level: null, plan: { recommended: [expect.objectContaining({ id: 'cache:uv' })] } });
});

it('reports sustained overload and critical memory pressure, and honours the switch', async () => {
  readHostPerformance.mockResolvedValue({ loadPerCore: 6, memoryPressure: 'critical' });
  expect((await check()).issues.map((issue) => issue.category)).toEqual(['performance', 'performance']);
  expect((await check({ performanceAlerts: false })).issues).toEqual([]);
  readHostPerformance.mockResolvedValue({ loadPerCore: null, memoryPressure: null });
  expect((await check()).issues).toEqual([]);
});

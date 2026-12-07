import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetResidentOwnerGrantForTests, ensureResidentOwnerGrant, getResidentOwnerGrantSkip,
  reconcileManagedResident, reconcileResidentIfEnabled, retryAfterResidentSetup,
} from './eidoverseResidentOwnerGrant.js';

const actor = 'u-aaaaaaaaaaaaaaaaaaaa';
const human = 'u-bbbbbbbbbbbbbbbbbbbb';
let residentSeq = 0;

function fixture({ humanRole = 'owner', residentRole, residentValue, present = false, arrives = false, embodiedFails = false } = {}) {
  const residentId = `resident-${++residentSeq}`;
  const components = new Map(residentRole || residentValue ? [[`roles:${actor}`, residentValue ?? { role: residentRole }]] : []);
  const state = { slept: false };
  const request = vi.fn(async () => ({ ok: true }));
  const closes = [];
  const connect = vi.fn(({ spectate }) => {
    const close = vi.fn(async () => {});
    closes.push(close);
    return {
      waitForSnapshot: async () => {
        if (!spectate && embodiedFails) throw new Error('Eidoverse Worlds is unavailable. Code 4002: session takeover');
        return { actor: human, yourRights: { role: humanRole } };
      },
      getReplica: () => ({ entities: new Map([['@world', { components }]]) }),
      hasPresentActor: (id) => id === human && (present || (arrives && state.slept)),
      request, close,
    };
  });
  const deps = {
    connect,
    readConfig: async () => ({ world: 'garden', human: { id: 'Ada', name: 'Ada', avatar: 'robot' } }),
    resident: async () => ({ id: residentId, token: 'resident-token' }),
    identify: vi.fn(async () => ({ actor })),
    sleep: vi.fn(async () => { state.slept = true; }),
    settleMs: 5,
    checkImportedOwner: vi.fn(async () => null),
  };
  return { deps, connect, request, closes };
}

const joins = (f) => f.connect.mock.calls.map(([options]) => (options.spectate ? 'spectate' : 'embody'));

describe('Eidoverse resident Owner grant', () => {
  afterEach(() => vi.restoreAllMocks());

  it('checks silently as a spectator, then grants Owner as the human name account, once', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'granted' });
    expect(joins(f)).toEqual(['spectate', 'embody']);
    expect(f.connect).toHaveBeenCalledWith(expect.objectContaining({ world: 'garden', id: 'Ada', v4: true, asName: true }));
    expect(f.connect.mock.calls.every(([options]) => !('ownerSession' in options))).toBe(true);
    expect(f.request).toHaveBeenCalledExactlyOnceWith('set', { id: '@world', component: `roles:${actor}`, value: { role: 'owner' } }, expect.anything());
    expect(f.closes.every((close) => close.mock.calls.length === 1)).toBe(true);
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'already-owner' });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.deps.identify).toHaveBeenCalledTimes(1);
  });

  it('upgrades an existing timed role to a permanent Owner grant', async () => {
    const f = fixture({ residentValue: { role: 'member', until: 123, note: 'kept' } });
    await ensureResidentOwnerGrant({ deps: f.deps });
    expect(f.request.mock.calls[0][1].value).toEqual({ role: 'owner', note: 'kept' });
  });

  it('never grants from a non-owner (or guest) human and never embodies it', async () => {
    const f = fixture({ humanRole: 'member' });
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'skipped', reason: 'not-owner' });
    expect(joins(f)).toEqual(['spectate']);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ['already in the world', { present: true }],
    ['joining while PortOS waits', { arrives: true }],
  ])('does not take over the human who is %s', async (_label, options) => {
    const f = fixture(options);
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'skipped', reason: 'human-present' });
    expect(joins(f)).toEqual(['spectate']);
  });

  it('records an existing Owner grant from the spectator view, even before the human is an owner', async () => {
    const f = fixture({ residentRole: 'owner', humanRole: 'builder' });
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'already-owner' });
    expect(joins(f)).toEqual(['spectate']);
  });

  it('treats an unreachable runtime or a lost join as a handled skip', async () => {
    const lost = fixture({ embodiedFails: true });
    expect(await ensureResidentOwnerGrant({ deps: lost.deps }))
      .toEqual({ status: 'skipped', reason: expect.stringMatching(/^unavailable: .*4002/) });
    const offline = fixture();
    offline.deps.identify.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await ensureResidentOwnerGrant({ deps: offline.deps })).toEqual({ status: 'skipped', reason: 'unavailable: fetch failed' });
  });

  it('skips with no enrolled resident', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ deps: { ...f.deps, resident: async () => null } }))
      .toEqual({ status: 'skipped', reason: 'not-enrolled' });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('skips before joining as the human when an unbound imported owner matches config.human.name', async () => {
    const f = fixture();
    f.deps.checkImportedOwner.mockResolvedValueOnce({
      status: 'unbound', importedName: 'Ada', willRelease: false, reclaimAvailable: true,
    });
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({
      status: 'skipped',
      reason: 'imported-owner-unbound',
      importedName: 'Ada',
      willRelease: false,
      reclaimAvailable: true,
    });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('distinguishes no-sign-in when no human name is configured or the runtime answers as guest', async () => {
    const unnamed = fixture();
    unnamed.deps.readConfig = async () => ({ world: 'garden', human: { id: '', name: '', avatar: 'robot' } });
    expect(await ensureResidentOwnerGrant({ deps: unnamed.deps })).toEqual({ status: 'skipped', reason: 'no-sign-in' });
    expect(unnamed.connect).not.toHaveBeenCalled();

    const guest = fixture();
    guest.deps.connect = vi.fn(() => ({
      waitForSnapshot: async () => ({ actor: human, yourRights: { role: 'member', guest: true } }),
      getReplica: () => ({ entities: new Map([['@world', { components: new Map() }]]) }),
      hasPresentActor: () => false,
      request: vi.fn(),
      close: vi.fn(async () => {}),
    }));
    expect(await ensureResidentOwnerGrant({ deps: guest.deps })).toEqual({ status: 'skipped', reason: 'no-sign-in' });
  });
});

describe('resident reconcile', () => {
  afterEach(() => {
    __resetResidentOwnerGrantForTests();
    vi.restoreAllMocks();
  });

  it('enrolls, then grants, without using stderr', async () => {
    const f = fixture();
    const lines = { log: [], warn: [], error: [] };
    for (const method of Object.keys(lines)) vi.spyOn(console, method).mockImplementation((...args) => lines[method].push(args.join(' ')));
    const result = await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'enrolled' }) } });
    expect(result).toEqual({ enrollment: { status: 'enrolled' }, grant: { status: 'granted' } });
    expect(lines.log.some((line) => line.includes('Owner'))).toBe(true);
    expect([...lines.warn, ...lines.error]).toEqual([]);
  });

  it('does not attempt a grant before enrollment is possible', async () => {
    const f = fixture();
    const result = await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'not-ready', reason: 'legacy save' }) } });
    expect(result.grant).toEqual({ status: 'skipped', reason: 'not-enrolled' });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('waits a bounded time for a runtime that is still starting after an update', async () => {
    const f = fixture();
    f.deps.identify.mockRejectedValueOnce(new Error('fetch failed'));
    const result = await reconcileManagedResident({ waitMs: 60_000, deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    expect(result.grant).toEqual({ status: 'granted' });
    const stuck = fixture();
    stuck.deps.identify.mockRejectedValue(new Error('fetch failed'));
    const gaveUp = await reconcileManagedResident({ waitMs: 0, deps: { ...stuck.deps, enroll: async () => ({ status: 'already' }) } });
    expect(gaveUp.grant.reason).toBe('unavailable: fetch failed');
  });

  it('tracks the last grant skip reason for world status and clears it once granted', async () => {
    const f = fixture({ humanRole: 'member' });
    await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    expect(getResidentOwnerGrantSkip()).toEqual({ reason: 'not-owner' });

    const unbound = fixture();
    unbound.deps.checkImportedOwner.mockResolvedValueOnce({
      status: 'unbound', importedName: 'Ada', willRelease: true, reclaimAvailable: false,
    });
    await reconcileManagedResident({ deps: { ...unbound.deps, enroll: async () => ({ status: 'already' }) } });
    expect(getResidentOwnerGrantSkip()).toEqual({
      reason: 'imported-owner-unbound', importedName: 'Ada', willRelease: true, reclaimAvailable: false,
    });

    const ok = fixture();
    await reconcileManagedResident({ deps: { ...ok.deps, enroll: async () => ({ status: 'already' }) } });
    expect(getResidentOwnerGrantSkip()).toBeNull();
  });
});

describe('projection retry after resident setup', () => {
  afterEach(() => vi.restoreAllMocks());
  const refusal = (code) => Object.assign(new Error(code), { code });

  it('retries once when the reconcile enrolled or granted', async () => {
    const retry = vi.fn(async () => 'projected');
    const reconcile = vi.fn(async () => ({ enrollment: { status: 'already' }, grant: { status: 'granted' } }));
    expect(await retryAfterResidentSetup(refusal('EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED'), retry, { reconcile })).toBe('projected');
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('rethrows the original refusal when nothing changed or setup failed', async () => {
    const error = refusal('EIDOVERSE_WORLD_ENROLLMENT_REQUIRED');
    const retry = vi.fn();
    const unchanged = async () => ({ enrollment: { status: 'not-ready' }, grant: { status: 'skipped', reason: 'not-enrolled' } });
    await expect(retryAfterResidentSetup(error, retry, { reconcile: unchanged })).rejects.toBe(error);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const broken = async () => { throw new Error('disk failure'); };
    await expect(retryAfterResidentSetup(error, retry, { reconcile: broken })).rejects.toBe(error);
    expect(retry).not.toHaveBeenCalled();
  });

  it('attaches safe skip context to EIDOVERSE_WORLD_GRANT_REQUIRED when reconcile skips with imported-owner-unbound', async () => {
    const error = refusal('EIDOVERSE_WORLD_GRANT_REQUIRED');
    const retry = vi.fn();
    const reconcile = async () => ({
      enrollment: { status: 'already' },
      grant: {
        status: 'skipped',
        reason: 'imported-owner-unbound',
        importedName: 'Ada',
        willRelease: true,
        reclaimAvailable: true,
      },
    });
    await expect(retryAfterResidentSetup(error, retry, { reconcile })).rejects.toBe(error);
    expect(error.context).toEqual({
      reason: 'imported-owner-unbound',
      importedName: 'Ada',
      willRelease: true,
      reclaimAvailable: true,
    });
    expect(retry).not.toHaveBeenCalled();
  });

  it('leaves unrelated failures alone', async () => {
    const error = refusal('EIDOVERSE_WORLD_UNAVAILABLE');
    const reconcile = vi.fn();
    await expect(retryAfterResidentSetup(error, vi.fn(), { reconcile })).rejects.toBe(error);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe('feature gate', () => {
  it('does nothing when the Eidoverse feature is off', async () => {
    const f = fixture();
    expect(await reconcileResidentIfEnabled({ featureEnabled: async () => false, deps: { ...f.deps, enroll: vi.fn() } })).toBeNull();
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('reconciles when enabled', async () => {
    const f = fixture();
    const result = await reconcileResidentIfEnabled({ featureEnabled: async () => true, deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    expect(result.grant).toEqual({ status: 'granted' });
  });
});

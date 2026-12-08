import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureResidentOwnerGrant, getResidentGrantStatus, reconcileManagedResident, reconcileResidentIfEnabled, retryAfterResidentSetup,
} from './eidoverseResidentOwnerGrant.js';

const actor = 'u-aaaaaaaaaaaaaaaaaaaa';
const human = 'u-bbbbbbbbbbbbbbbbbbbb';
let residentSeq = 0;

const imported = 'u-cccccccccccccccccccc';

function fixture({
  humanRole = 'owner', residentRole, residentValue, present = false, arrives = false, embodiedFails = false,
  namesake = { worn: false, wornId: null, candidates: [] }, importedRole, wornRole,
} = {}) {
  const residentId = `resident-${++residentSeq}`;
  const components = new Map(residentRole || residentValue ? [[`roles:${actor}`, residentValue ?? { role: residentRole }]] : []);
  if (importedRole) components.set(`roles:${imported}`, { role: importedRole });
  if (wornRole && namesake.wornId) components.set(`roles:${namesake.wornId}`, { role: wornRole });
  const state = { slept: false };
  const request = vi.fn(async () => ({ ok: true }));
  const closes = [];
  const connect = vi.fn(({ spectate, asName }) => {
    const close = vi.fn(async () => {});
    closes.push(close);
    return {
      waitForSnapshot: async () => {
        if (!spectate && embodiedFails) throw new Error('Eidoverse Worlds is unavailable. Code 4002: session takeover');
        return asName ? { actor: human, yourRights: { role: humanRole } } : { actor, yourRights: { role: residentRole ?? 'member' } };
      },
      getReplica: () => ({ entities: new Map([['@world', { components }]]) }),
      hasPresentActor: (id) => id === human && (present || (arrives && state.slept)),
      request, close,
    };
  });
  const deps = {
    connect,
    readConfig: async () => ({ world: 'garden', human: { id: 'Ada', name: 'Ada', avatar: 'robot' }, cos: { id: 'Orchard', avatar: 'robot' } }),
    resident: async () => ({ id: residentId, token: 'resident-token' }),
    identify: vi.fn(async () => ({ actor })),
    sleep: vi.fn(async () => { state.slept = true; }),
    settleMs: 5,
    findNamesake: vi.fn(async () => namesake),
  };
  return { deps, connect, request, closes };
}

const joins = (f) => f.connect.mock.calls.map(([options]) => `${options.asName ? 'human' : 'resident'} ${options.spectate ? 'spectate' : 'embody'}`);

describe('Eidoverse resident Owner grant', () => {
  afterEach(() => vi.restoreAllMocks());

  it('checks silently as a spectator, then grants Owner as the human name account, once', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'granted' });
    expect(joins(f)).toEqual(['human spectate', 'human embody']);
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
    expect(joins(f)).toEqual(['human spectate']);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ['already in the world', { present: true }],
    ['joining while PortOS waits', { arrives: true }],
  ])('does not take over the human who is %s', async (_label, options) => {
    const f = fixture(options);
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'skipped', reason: 'human-present' });
    expect(joins(f)).toEqual(['human spectate']);
  });

  it('records an existing Owner grant from the spectator view, even before the human is an owner', async () => {
    const f = fixture({ residentRole: 'owner', humanRole: 'builder' });
    expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'already-owner' });
    expect(joins(f)).toEqual(['human spectate']);
  });

  it('treats an unreachable runtime or a lost join as a handled skip', async () => {
    const lost = fixture({ embodiedFails: true });
    expect(await ensureResidentOwnerGrant({ deps: lost.deps }))
      .toEqual({ status: 'skipped', reason: expect.stringMatching(/^unavailable: .*4002/) });
    const offline = fixture();
    offline.deps.identify.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await ensureResidentOwnerGrant({ deps: offline.deps })).toEqual({ status: 'skipped', reason: 'unavailable: fetch failed' });
  });

  describe('an imported owner named like the human', () => {
    const unbound = { worn: false, candidates: [{ id: imported, name: 'ADA' }] };

    it('never joins as the human while its account has no identity', async () => {
      const f = fixture({ namesake: unbound, importedRole: 'owner' });
      expect(await ensureResidentOwnerGrant({ deps: f.deps }))
        .toEqual({ status: 'skipped', reason: 'imported-owner-unbound', importedName: 'ADA' });
      expect(f.deps.findNamesake).toHaveBeenCalledWith('garden', 'Ada');
      expect(joins(f)).toEqual(['resident spectate']);
      expect(f.connect).toHaveBeenCalledWith(expect.objectContaining({ world: 'garden', id: 'Orchard', v4: true, spectate: true }));
      expect(f.request).not.toHaveBeenCalled();
      expect(f.closes.every((close) => close.mock.calls.length === 1)).toBe(true);
    });

    it('records the resident as already an owner from its own view', async () => {
      const f = fixture({ namesake: unbound, importedRole: 'owner', residentRole: 'owner' });
      expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'already-owner' });
      expect(joins(f)).toEqual(['resident spectate']);
    });

    it.each([
      ['the human account already wears an identity', { namesake: { worn: true, candidates: [] }, importedRole: 'owner' }, []],
      ['no imported identity has the name', {}, []],
      ['the namesake is not an owner', { namesake: unbound, importedRole: 'builder' }, ['resident spectate']],
    ])('grants as the human as before when %s', async (_label, options, inspected) => {
      const f = fixture(options);
      expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'granted' });
      expect(joins(f)).toEqual([...inspected, 'human spectate', 'human embody']);
    });

    it('offers reclaim when the account already wears a fresh identity that is not an owner', async () => {
      const wornId = 'u-dddddddddddddddddddd';
      const f = fixture({
        namesake: { worn: true, wornId, candidates: [{ id: imported, name: 'ADA' }] },
        importedRole: 'owner',
      });
      expect(await ensureResidentOwnerGrant({ deps: f.deps }))
        .toEqual({ status: 'skipped', reason: 'imported-owner-unbound', importedName: 'ADA', willRelease: true });
      expect(joins(f)).toEqual(['resident spectate']);
      expect(f.request).not.toHaveBeenCalled();
    });

    it('grants as the human when the identity the account wears is already an owner', async () => {
      const wornId = 'u-dddddddddddddddddddd';
      const f = fixture({
        namesake: { worn: true, wornId, candidates: [{ id: imported, name: 'ADA' }] },
        importedRole: 'owner',
        wornRole: 'owner',
      });
      expect(await ensureResidentOwnerGrant({ deps: f.deps })).toEqual({ status: 'granted' });
      expect(joins(f)).toEqual(['resident spectate', 'human spectate', 'human embody']);
    });

    it('waits on an unreadable identity directory instead of joining', async () => {
      const f = fixture();
      f.deps.findNamesake.mockRejectedValueOnce(new Error('The Eidoverse identity directory has an unknown shape'));
      expect(await ensureResidentOwnerGrant({ deps: f.deps }))
        .toEqual({ status: 'skipped', reason: 'unavailable: The Eidoverse identity directory has an unknown shape' });
      expect(f.connect).not.toHaveBeenCalled();
    });
  });

  it('skips without a human Eidoverse name', async () => {
    const f = fixture();
    const config = { world: 'garden', human: { name: '' } };
    expect(await ensureResidentOwnerGrant({ deps: { ...f.deps, readConfig: async () => config } }))
      .toEqual({ status: 'skipped', reason: 'no-sign-in' });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('skips with no enrolled resident', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ deps: { ...f.deps, resident: async () => null } }))
      .toEqual({ status: 'skipped', reason: 'not-enrolled' });
    expect(f.connect).not.toHaveBeenCalled();
  });
});

describe('resident reconcile', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enrolls, then grants, without using stderr', async () => {
    const f = fixture();
    const lines = { log: [], warn: [], error: [] };
    for (const method of Object.keys(lines)) vi.spyOn(console, method).mockImplementation((...args) => lines[method].push(args.join(' ')));
    const result = await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'enrolled' }) } });
    expect(result).toEqual({ enrollment: { status: 'enrolled' }, grant: { status: 'granted' } });
    expect(lines.log.some((line) => line.includes('Owner'))).toBe(true);
    expect([...lines.warn, ...lines.error]).toEqual([]);
  });

  it('publishes the last outcome without detail text or ids', async () => {
    const f = fixture({ namesake: { worn: false, candidates: [{ id: imported, name: 'Ada' }] }, importedRole: 'owner' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    expect(getResidentGrantStatus()).toEqual({ status: 'skipped', reason: 'imported-owner-unbound', importedName: 'Ada' });
    const offline = fixture();
    offline.deps.identify.mockRejectedValue(new Error('fetch failed at 127.0.0.1'));
    await reconcileManagedResident({ deps: { ...offline.deps, enroll: async () => ({ status: 'already' }) } });
    expect(getResidentGrantStatus()).toEqual({ status: 'skipped', reason: 'unavailable' });
  });

  it('publishes willRelease for a shadowed identity without its id', async () => {
    const wornId = 'u-dddddddddddddddddddd';
    const f = fixture({
      namesake: { worn: true, wornId, candidates: [{ id: imported, name: 'Ada' }] },
      importedRole: 'owner',
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await reconcileManagedResident({ deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    const status = getResidentGrantStatus();
    expect(status).toEqual({ status: 'skipped', reason: 'imported-owner-unbound', importedName: 'Ada', willRelease: true });
    expect(JSON.stringify(status)).not.toContain(wornId);
    expect(JSON.stringify(status)).not.toContain(imported);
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
    expect(error.context).toEqual({ residentGrant: { status: 'skipped', reason: 'not-enrolled' } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const broken = async () => { throw new Error('disk failure'); };
    await expect(retryAfterResidentSetup(error, retry, { reconcile: broken })).rejects.toBe(error);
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

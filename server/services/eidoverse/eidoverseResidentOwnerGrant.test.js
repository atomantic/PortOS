import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureResidentOwnerGrant, reconcileManagedResident, reconcileResidentOnConnect, retryAfterResidentSetup } from './eidoverseResidentOwnerGrant.js';

const sid = 'd'.repeat(64);
const actor = 'u-aaaaaaaaaaaaaaaaaaaa';
let residentSeq = 0;

function fixture({ humanRole = 'owner', residentRole, present = false, signedIn = true, residentValue } = {}) {
  const residentId = `resident-${++residentSeq}`;
  const request = vi.fn(async () => ({ ok: true }));
  const close = vi.fn(async () => {});
  const components = new Map(residentRole || residentValue ? [[`roles:${actor}`, residentValue ?? { role: residentRole }]] : []);
  const connect = vi.fn(() => ({
    waitForSnapshot: async () => ({ actor: 'u-bbbbbbbbbbbbbbbbbbbb', yourRights: { role: humanRole } }),
    getReplica: () => ({ entities: new Map([['@world', { components }]]) }),
    request, close,
  }));
  const fetchImpl = vi.fn(async (url) => {
    const path = new URL(url).pathname;
    if (path === '/whoami') return signedIn ? { ok: true, json: async () => ({ name: 'Ada' }) } : { ok: false, json: async () => ({}) };
    return { ok: true, json: async () => ({ worlds: [{ name: 'garden', people: present ? [{ id: 'Ada' }] : [{ id: 'Visitor' }] }] }) };
  });
  const deps = {
    fetchImpl, connect,
    readConfig: async () => ({ world: 'garden', human: { id: 'Ada', avatar: 'robot' } }),
    resident: async () => ({ id: residentId, token: 'resident-token' }),
    identify: vi.fn(async () => ({ actor })),
  };
  return { deps, connect, request, close, fetchImpl };
}

describe('Eidoverse resident Owner grant', () => {
  afterEach(() => vi.restoreAllMocks());

  it('grants Owner as the signed-in owner, once', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps })).toEqual({ status: 'granted' });
    expect(f.connect).toHaveBeenCalledWith(expect.objectContaining({ world: 'garden', v4: true, ownerSession: sid }));
    expect(f.request).toHaveBeenCalledExactlyOnceWith('set', { id: '@world', component: `roles:${actor}`, value: { role: 'owner' } }, expect.anything());
    expect(f.fetchImpl.mock.calls.every(([, init]) => init.headers.cookie === `ew_sess=${sid}`)).toBe(true);
    expect(f.close).toHaveBeenCalled();
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps })).toEqual({ status: 'already-owner' });
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.deps.identify).toHaveBeenCalledTimes(1);
  });

  it('upgrades an existing timed role to a permanent Owner grant', async () => {
    const f = fixture({ residentValue: { role: 'member', until: 123, note: 'kept' } });
    await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps });
    expect(f.request.mock.calls[0][1].value).toEqual({ role: 'owner', note: 'kept' });
  });

  it('never grants from a non-owner sign-in', async () => {
    const f = fixture({ humanRole: 'member' });
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps })).toEqual({ status: 'skipped', reason: 'not-owner' });
    expect(f.request).not.toHaveBeenCalled();
  });

  it('waits while the human is in the world rather than taking over their tab', async () => {
    const f = fixture({ present: true });
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps })).toEqual({ status: 'skipped', reason: 'human-present' });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('records an existing Owner grant without sending another', async () => {
    const f = fixture({ residentRole: 'owner' });
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: f.deps })).toEqual({ status: 'already-owner' });
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ['no sign-in', { sessions: [] }, 'no-sign-in'],
    ['a signed-out session', { sessions: [sid], signedIn: false }, 'signed-out'],
  ])('skips with %s', async (_label, { sessions, signedIn = true }, reason) => {
    const f = fixture({ signedIn });
    expect(await ensureResidentOwnerGrant({ sessions, deps: f.deps })).toEqual({ status: 'skipped', reason });
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('skips when no resident is enrolled', async () => {
    const f = fixture();
    expect(await ensureResidentOwnerGrant({ sessions: [sid], deps: { ...f.deps, resident: async () => null } }))
      .toEqual({ status: 'skipped', reason: 'not-enrolled' });
  });

  it('enrolls, then grants, without logging the sign-in', async () => {
    const f = fixture();
    const lines = [];
    for (const method of ['log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation((...args) => lines.push(args.join(' ')));
    const result = await reconcileManagedResident({ sessions: [sid], deps: { ...f.deps, enroll: async () => ({ status: 'enrolled' }) } });
    expect(result).toEqual({ enrollment: { status: 'enrolled' }, grant: { status: 'granted' } });
    expect(lines.join('\n')).not.toContain(sid);
    expect(lines.some((line) => line.includes('Owner'))).toBe(true);
  });

  it('does not attempt a grant before enrollment is possible', async () => {
    const f = fixture();
    const result = await reconcileManagedResident({ sessions: [sid], deps: { ...f.deps, enroll: async () => ({ status: 'not-ready', reason: 'legacy save' }) } });
    expect(result.grant).toEqual({ status: 'skipped', reason: 'not-enrolled' });
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('projection retry after resident setup', () => {
  it('retries once when the reconcile enrolled or granted', async () => {
    const error = Object.assign(new Error('grant'), { code: 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED' });
    const retry = vi.fn(async () => 'projected');
    const reconcile = vi.fn(async () => ({ enrollment: { status: 'already' }, grant: { status: 'granted' } }));
    expect(await retryAfterResidentSetup(error, retry, { reconcile, sessions: [sid] })).toBe('projected');
    expect(reconcile).toHaveBeenCalledWith({ sessions: [sid] });
  });

  it('rethrows the original refusal when nothing changed', async () => {
    const error = Object.assign(new Error('enroll'), { code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' });
    const retry = vi.fn();
    const reconcile = async () => ({ enrollment: { status: 'not-ready' }, grant: { status: 'skipped', reason: 'not-enrolled' } });
    await expect(retryAfterResidentSetup(error, retry, { reconcile, sessions: [] })).rejects.toBe(error);
    expect(retry).not.toHaveBeenCalled();
  });

  it('leaves unrelated failures alone', async () => {
    const error = Object.assign(new Error('offline'), { code: 'EIDOVERSE_WORLD_UNAVAILABLE' });
    const reconcile = vi.fn();
    await expect(retryAfterResidentSetup(error, vi.fn(), { reconcile, sessions: [] })).rejects.toBe(error);
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe('socket-connect trigger', () => {
  it('does nothing when the Eidoverse feature is off', async () => {
    const f = fixture();
    expect(await reconcileResidentOnConnect(sid, { featureEnabled: async () => false, deps: { ...f.deps, enroll: vi.fn() } })).toBeNull();
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it('reconciles with the connecting sign-in when enabled', async () => {
    const f = fixture();
    const result = await reconcileResidentOnConnect(sid, { featureEnabled: async () => true, deps: { ...f.deps, enroll: async () => ({ status: 'already' }) } });
    expect(result.grant).toEqual({ status: 'granted' });
  });
});

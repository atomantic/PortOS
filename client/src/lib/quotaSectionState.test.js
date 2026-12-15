// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { finishQuotaRead, initialQuotaState, invalidatePeers, startQuotaRead } from './quotaSectionState.js';

const now = Date.parse('2026-01-01T12:00:00Z');
const meter = (used, family = 'grok') => ({
  family, limits: [{ key: 'week', percentUsed: used }], fetchedAt: new Date(now + used).toISOString(),
});
const local = meter(20);
const peer = { ...meter(40), origin: { self: false, instanceId: 'peer' } };
const unsupported = { family: 'grok', supported: false };
const failure = (error, family = 'grok') => ({ family, error });
const family = { family: 'grok', refresh: true };
const forced = { refresh: true };
const peers = { scope: 'peers' };
const image = { family: 'imagegen', refresh: true };

// Each start returns its own completion so tests can interleave requests
// without timers, network mocks or React scheduling.
function scenario(providers = [local]) {
  let state = initialQuotaState();
  function start(options = {}) {
    const pending = startQuotaRead(state, options);
    state = pending.state;
    return (cards, extra = {}) => {
      const result = cards ? { providers: cards, ...extra } : null;
      const settled = finishQuotaRead(state, pending.request, result, now);
      state = settled.state;
      return settled.reload;
    };
  }
  start()(providers);
  return { start, get state() { return state; } };
}

describe('quota read ordering', () => {
  it('distinguishes a failed first load, a saved empty snapshot and a failed refresh', () => {
    const s = scenario(null);
    expect(s.state).toMatchObject({ error: true, loading: false, localLoaded: false, quotas: null });
    const finish = s.start();
    expect(s.state).toMatchObject({ loading: true, error: false });
    finish([], { cacheOnly: true });
    s.start(forced)(null);
    expect(s.state).toMatchObject({ localLoaded: true, cacheOnly: true, quotas: [], error: true, refreshAllError: true });
  });

  it('supersedes only the matching family and leaves earlier snapshots intact', () => {
    const s = scenario([local, meter(10, 'claude')]);
    const first = s.start(family);
    const prior = s.state;
    const other = s.start({ family: 'claude' });
    const latest = s.start(family);
    s.start()([local, meter(10, 'claude')]);
    expect(first(null)).toBeFalsy();
    expect(s.state.refreshingFamilies.size).toBe(2);
    other([meter(55, 'claude')]);
    latest([meter(77)]);
    expect(s.state.quotas).toEqual([meter(77), meter(55, 'claude')]);
    expect(s.state.refreshingFamilies.size).toBe(0);
    expect(prior.refreshingFamilies).toEqual(new Set(['grok']));
    expect(prior.families.get('grok').completed).toBeUndefined();
  });

  it('requests reconciliation on family transport failure or overlapping full read', () => {
    const s = scenario();
    expect(s.start(family)(null)).toBe(true);
    const full = s.start();
    expect(s.start(family)([meter(77)])).toBe(true);
    full([local]);
    expect(s.state.quotas).toEqual([meter(77)]);
    expect(s.start(family)([meter(80)])).toBe(false);
  });

  it.each([false, true])('keeps newer full observations with federationUnavailable=%s', (federationUnavailable) => {
    const s = scenario();
    const finish = s.start(family);
    s.start()([meter(80)], { federationUnavailable });
    finish([meter(40)]);
    expect(s.state.quotas).toEqual([meter(80)]);
  });

  it.each([[], [peer], [unsupported], [peer, unsupported]].map((cards) => ({ cards })))(
    'honors definitive removal or unsupported status with $cards', ({ cards }) => {
      const s = scenario([local, peer]);
      s.start(family)([failure('old'), peer]);
      const finish = s.start(family);
      s.start()(cards);
      expect(s.state.refreshErrors).toEqual({});
      finish([meter(77), peer]);
      expect(s.state.quotas).toEqual(cards);
      s.start()([local, peer]);
      expect(s.state.refreshErrors).toEqual({});
    });
});

describe('quota diagnostics', () => {
  it.each([family, forced])('a successful $family refresh cannot erase a later passive failure', (options) => {
    const s = scenario();
    const finish = s.start(options);
    s.start()([failure('new')]);
    finish([meter(55)]);
    expect(s.state.passiveErrors.grok.error).toBe('new');
    expect(s.state.quotas).toEqual([options.family ? meter(55) : local]);
  });

  it.each([false, true])('clears earlier passive failures with overlapping read=%s', (overlap) => {
    const s = scenario();
    s.start()([failure('old')]);
    expect(s.state.passiveErrors.grok.error).toBe('old');
    const finish = s.start(family);
    if (overlap) s.start()([{ family: 'grok', pending: true }]);
    finish([meter(55)]);
    expect(s.state.passiveErrors).toEqual({});
    expect(s.state.quotas).toEqual([meter(55)]);
  });

  it('preserves newer full errors through late family failure and passive recovery', () => {
    const s = scenario();
    const finish = s.start(family);
    s.start(forced)([failure('forced')]);
    finish([failure('old')]);
    s.start()([failure('passive')]);
    expect(s.state.passiveErrors.grok.error).toBe('passive');
    s.start()([local]);
    expect(s.state.passiveErrors).toEqual({});
    expect(s.state.refreshErrors.grok.error).toBe('forced');
    s.start(forced)([local]);
    expect(s.state.refreshErrors).toEqual({});
  });

  it('ignores older removal while a newer family request owns the local card', () => {
    const s = scenario([local, peer]);
    s.start(family)([failure('old'), peer]);
    const full = s.start();
    const finish = s.start(family);
    full([peer]);
    expect(s.state.quotas).toEqual([peer, local]);
    expect(s.state.refreshErrors.grok.error).toBe('old');
    finish([failure('new'), peer]);
    expect(s.state.refreshErrors.grok.error).toBe('new');
  });

  it('rejects stale failure telemetry independently for each family', () => {
    const s = scenario();
    const finish = s.start(family);
    const full = s.start(forced);
    finish([meter(80)]);
    full([{ ...failure('old'), fetchedAt: local.fetchedAt }, failure('other', 'claude')]);
    expect(s.state.refreshErrors.grok).toBeUndefined();
    expect(s.state.refreshErrors.claude.error).toBe('other');
    expect(s.state.quotas).toContainEqual(meter(80));
  });

  it('tracks forced attempts independently of socket reads and later attempts', () => {
    const s = scenario();
    const old = s.start(forced);
    const latest = s.start(forced);
    s.start()([meter(80)]);
    latest(null);
    old([local]);
    expect(s.state).toMatchObject({ error: false, refreshAllError: true, quotas: [meter(80)] });
    s.start(forced)([{ ...local, refreshUnavailable: true }]);
    expect(s.state.refreshErrors.grok.error).toMatch(/unavailable/);
    expect(s.state.quotas).toEqual([meter(80)]);
  });
});

describe('independent image and billing updates', () => {
  it.each([family, {}])('a read without image status does not supersede image completion (%o)', (options) => {
    const s = scenario([local, meter(5, 'imagegen')]);
    const finish = s.start(image);
    s.start(options)([local]);
    finish([failure('ledger', 'imagegen')], { imageQuotaComplete: false });
    expect(s.state.imageQuotaComplete).toBe(false);
    expect(s.state.imageReadError.error).toBe('ledger');
    s.start()([local], { imageQuotaComplete: false });
    expect(s.state.refreshErrors.imagegen.error).toBe('ledger');
    s.start()([local], { imageQuotaComplete: true });
    expect(s.state.refreshErrors).toEqual({});
    expect(s.state.imageReadError).toBeNull();
  });

  it('ignores older image status after a definitive recovery', () => {
    const s = scenario();
    const old = s.start();
    s.start(image)([], { imageQuotaComplete: true });
    old([failure('late', 'imagegen')], { imageQuotaComplete: false });
    expect(s.state.imageQuotaComplete).toBe(true);
    expect(s.state.imageReadError).toBeNull();
  });

  it.each([family, {}, peers])('invalidates outstanding peer data immediately for %o', (options) => {
    const s = scenario([local, peer]);
    const pending = startQuotaRead(s.state, options);
    const cleared = invalidatePeers(pending.state);
    expect(cleared.quotas).toEqual([local]);
    const { state } = finishQuotaRead(cleared, pending.request, { providers: [peer, meter(50)] }, now);
    expect(state.quotas).toEqual([options.scope ? local : meter(50)]);
    expect(state.peerBillingLoading).toBe(true);
    expect(state.coverage).toBe(cleared.coverage);
  });

  it('accepts only unchanged families from delayed billing reads', () => {
    const s = scenario();
    const finish = s.start(peers);
    s.start(family)([local, peer]);
    const other = { ...peer, family: 'claude' };
    finish([{ ...peer, limits: [] }, other]);
    expect(s.state.quotas).toEqual([local, other, peer]);
    expect(s.state.coverage.providers).toEqual([local, peer]);
  });

  it('reports billing failure until a newer fleet read succeeds', () => {
    const s = scenario();
    s.start(peers)(null);
    expect(s.state.peerBillingError).toBe(true);
    const finish = s.start(peers);
    s.start()([local, peer]);
    finish(null);
    expect(s.state).toMatchObject({ peerBillingError: false, peerBillingLoading: false, quotas: [peer, local] });
  });

  it('retains eligible peers and latest coverage across partial fleet failure', () => {
    const s = scenario([local, peer]);
    const finish = s.start(family);
    s.start()([local], { federationUnavailable: true, excludedInstanceIds: [] });
    expect(s.state.quotas).toContainEqual(peer);
    finish([local, peer]);
    expect(s.state.quotas).toContainEqual(peer);
    expect(s.state.coverage.federationUnavailable).toBe(true);
    s.start(family)([local], { federationUnavailable: true, excludedInstanceIds: ['peer'] });
    expect(s.state.quotas).toEqual([local]);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetCosAdmissionReservations,
  acquireCosActionReservation,
  acquireCosGlobalSlot,
  pendingCosActionReservations,
  pendingCosGlobalReservations,
  nativeClaimOccupancy,
} from './cosAdmissionReservations.js';

describe('shared CoS admission reservations', () => {
  beforeEach(() => __resetCosAdmissionReservations());

  it('prevents a second admission while a global slot is reserved', () => {
    const first = acquireCosGlobalSlot({ agents: {}, limit: 1, reservationId: 'mind-turn' });
    expect(first.ok).toBe(true);
    expect(acquireCosGlobalSlot({ agents: {}, limit: 1, reservationId: 'task-1' })).toMatchObject({ ok: false });
    first.release();
    expect(pendingCosGlobalReservations()).toBe(0);
  });

  it('does not double-count a spawn reservation after its agent is running', () => {
    const first = acquireCosGlobalSlot({ agents: {}, limit: 2, reservationId: 'task-1' });
    const agents = { a1: { status: 'running', taskId: 'task-1' } };
    expect(pendingCosGlobalReservations(agents)).toBe(0);
    expect(acquireCosGlobalSlot({ agents, limit: 2, reservationId: 'task-2' }).ok).toBe(true);
    first.release();
  });

  it('excludes reservations already counted by the in-flight spawn set', () => {
    const spawn = acquireCosGlobalSlot({ agents: {}, limit: 3, reservationId: 'task-1' });
    const mind = acquireCosGlobalSlot({ agents: {}, limit: 3, reservationId: 'persistent-mind:t' });
    expect(pendingCosGlobalReservations({})).toBe(2);
    expect(pendingCosGlobalReservations({}, ['task-1'])).toBe(1);
    spawn.release();
    mind.release();
  });

  it('atomically reserves the final daily action', () => {
    const budget = { maxActionsPerDay: 1, maxMinutesPerDay: null };
    const usage = { actions: 0, ms: 0 };
    const first = acquireCosActionReservation({ budget, usage, reservationId: 'mind-turn' });
    expect(first.ok).toBe(true);
    expect(acquireCosActionReservation({ budget, usage, reservationId: 'job-1' })).toMatchObject({ ok: false });
    first.release();
    expect(pendingCosActionReservations()).toBe(0);
  });
});

describe('native claim coordinators share the global reservation lifetime', () => {
  beforeEach(() => __resetCosAdmissionReservations());

  const nativeAppIds = new Set(['ios', 'mac']);
  const agent = (taskId, app, analysisType = 'claim-issue', status = 'running') =>
    ({ taskId, status, metadata: { taskApp: app, taskAnalysisType: analysisType } });

  it('reserves the native lane atomically without taking unrelated capacity', () => {
    const options = { limit: 4, nativeClaim: true, nativeClaimLimit: 1, nativeAppIds };
    const first = acquireCosGlobalSlot({ ...options, reservationId: 'first' });
    expect(first.ok).toBe(true);
    expect(acquireCosGlobalSlot({ ...options, reservationId: 'second' })).toMatchObject({ ok: false, reason: expect.stringContaining('Native claim coordinators at capacity') });
    const web = acquireCosGlobalSlot({ limit: 4, reservationId: 'web' });
    expect(web.ok).toBe(true);
    expect(nativeClaimOccupancy({}, nativeAppIds)).toBe(1);
    const agents = { a1: agent('first', 'ios') };
    expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(1);
    first.release();
    expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(1);
    expect(acquireCosGlobalSlot({ ...options, agents, reservationId: 'second' })).toMatchObject({ ok: false });
    expect(acquireCosGlobalSlot({ ...options, agents: { a1: agent('first', 'ios', 'claim-issue', 'completed') }, reservationId: 'second' }).ok).toBe(true);
    web.release();
  });

  it('counts active manual claims and release builds; ordinary repairs and nonnative work do not consume the lane', () => {
    const agents = {
      a1: agent('manual', 'ios'),
      a2: agent('release', 'mac', 'do-release'),
      a3: agent('web', 'web'),
      a4: agent('cleanup', 'mac', 'repo-sync'),
      a5: agent('old', 'mac', 'claim-issue', 'completed'),
    };
    expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(2);
    const manual = acquireCosGlobalSlot({ agents, limit: 8, nativeClaim: true, nativeAppIds, reservationId: 'manual-2' });
    expect(manual.ok).toBe(true);
    expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(3);
    manual.release();
    expect(nativeClaimOccupancy(agents, nativeAppIds)).toBe(2);
  });
});

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  activeMindShellSessionId,
  applyTurnProgressAge,
  describeMindTurnProgress,
  formatMindTurnRuntime,
  mindTurnActivityRuntimeMs,
  mindTurnStage,
} from './mindTurnProgress.js';

const thinkingState = (overrides = {}) => ({
  enabled: true,
  started: true,
  status: 'thinking',
  activeTurnId: 'turn-1',
  pauseReason: null,
  usageLimited: false,
  nextEligibleWakeAt: null,
  ...overrides,
});

const runtimeFor = (inference = {}) => ({
  observedAt: '2026-09-01T00:02:40.000Z',
  inference: {
    active: true,
    turnId: 'turn-1',
    startedAt: '2026-09-01T00:00:00.000Z',
    heartbeatAt: '2026-09-01T00:02:35.000Z',
    elapsedMs: 160_000,
    heartbeatAgeMs: 5_000,
    heartbeatStale: false,
    providerId: 'example-provider',
    model: 'example-model',
    residency: { status: 'loaded', backend: 'ollama', loaded: true },
    ...inference,
  },
});

describe('describeMindTurnProgress', () => {
  it('reports elapsed time, heartbeat freshness, and residency while a turn runs', () => {
    const progress = describeMindTurnProgress({ state: thinkingState(), runtime: runtimeFor() });

    expect(progress.phase).toBe('thinking');
    expect(progress.busy).toBe(true);
    expect(progress.elapsedMs).toBe(160_000);
    expect(progress.detail).toBe('2m 40s · heartbeat 5s ago · model loaded');
  });

  it('names each local residency state so a cold load never reads as a hang', () => {
    const detailFor = (status) => describeMindTurnProgress({
      state: thinkingState(),
      runtime: runtimeFor({ residency: { status, backend: 'ollama', loaded: status === 'loaded' } }),
    }).detail;

    expect(detailFor('not-loaded')).toContain('loading model');
    expect(detailFor('unknown')).toContain('local runtime unreachable');
    // Nothing local to report — a clause here would imply otherwise.
    expect(detailFor('provider-managed')).toBe('2m 40s · heartbeat 5s ago');
  });

  it('separates a stale heartbeat from ordinary thinking', () => {
    const fresh = describeMindTurnProgress({ state: thinkingState(), runtime: runtimeFor() });
    const stale = describeMindTurnProgress({
      state: thinkingState(),
      runtime: runtimeFor({ heartbeatAgeMs: 190_000, heartbeatStale: true }),
    });

    expect(fresh.phase).toBe('thinking');
    expect(stale.phase).toBe('stalled');
    expect(stale.busy).toBe(true);
    expect(stale.detail).toContain('no heartbeat for 3m 10s');
  });

  it('ignores freshness from a snapshot describing a different turn', () => {
    const progress = describeMindTurnProgress({
      state: thinkingState(),
      // The previous turn's snapshot: dating THIS turn with it would report a
      // just-started turn as long-running and stalled.
      runtime: runtimeFor({ turnId: 'turn-0', heartbeatAgeMs: 900_000, heartbeatStale: true }),
    });

    expect(progress.phase).toBe('thinking');
    expect(progress.detail).toBeNull();
  });

  it('keeps a just-started turn distinct from one reporting no measurement at all', () => {
    const justStarted = describeMindTurnProgress({
      state: thinkingState(),
      runtime: runtimeFor({ elapsedMs: 0, heartbeatAgeMs: 0 }),
    });
    const unreported = describeMindTurnProgress({
      state: thinkingState(),
      runtime: runtimeFor({ elapsedMs: null, heartbeatAgeMs: null }),
    });

    expect(justStarted.elapsedMs).toBe(0);
    expect(justStarted.detail).toBe('0s · heartbeat 0s ago · model loaded');
    expect(unreported.elapsedMs).toBeNull();
    expect(unreported.detail).toBe('model loaded');
  });

  it('takes the quota retry time from the probe schedule, which is the only thing that sets it', () => {
    // A usage-limit autopause clears nextEligibleWakeAt (no backoff gate), so a
    // projection that only read that field would never show a retry time for the
    // exact case this feature exists for.
    const quotaState = {
      status: 'paused',
      started: true,
      activeTurnId: null,
      usageLimited: true,
      pauseReason: 'Provider usage limit reached',
      nextEligibleWakeAt: null,
    };
    const progress = describeMindTurnProgress({
      state: quotaState,
      runtime: { usageLimitRetryAt: '2026-09-01T00:30:00.000Z' },
    });

    expect(progress.phase).toBe('blocked');
    expect(progress.busy).toBe(false);
    expect(progress.reason).toBe('Provider usage limit reached');
    expect(progress.retryAt).toBe('2026-09-01T00:30:00.000Z');
    // No probe scheduled yet: say nothing rather than invent a time.
    expect(describeMindTurnProgress({ state: quotaState, runtime: null }).retryAt).toBeNull();
  });

  it('treats a degraded wake as blocked so a failing provider is not read as working', () => {
    const degradedState = { status: 'degraded', started: true, activeTurnId: null, usageLimited: false, pauseReason: 'Provider unavailable or wake failed', nextEligibleWakeAt: '2026-09-01T00:05:00.000Z' };
    const progress = describeMindTurnProgress({
      state: degradedState,
      // A leftover quota probe time must NOT stand in for this wake's own gate.
      runtime: { usageLimitRetryAt: '2026-09-01T09:00:00.000Z' },
    });

    expect(progress.phase).toBe('blocked');
    expect(progress.retryAt).toBe('2026-09-01T00:05:00.000Z');
  });

  it('leaves a user pause and an ordinary wait idle', () => {
    expect(describeMindTurnProgress({ state: { status: 'paused', usageLimited: false } }).phase).toBe('idle');
    expect(describeMindTurnProgress({ state: { status: 'waiting', started: true } }).phase).toBe('idle');
    expect(describeMindTurnProgress({}).phase).toBe('idle');
  });

  it('treats a context-budget autopause as blocked with no invented retry time', () => {
    const state = {
      status: 'paused',
      started: true,
      activeTurnId: null,
      usageLimited: false,
      contextBudgetBlocked: true,
      pauseReason: 'Local context window too small: known 12288-token context is below the 15104-token request budget. Raise provider numCtx (Models → Providers) or shrink mind context, then resume.',
      nextEligibleWakeAt: null,
    };
    const progress = describeMindTurnProgress({
      state,
      runtime: { usageLimitRetryAt: '2026-09-01T09:00:00.000Z' },
    });
    expect(progress.phase).toBe('blocked');
    expect(progress.retryAt).toBeNull();
    expect(progress.reason).toMatch(/12288/);
  });
});

describe('applyTurnProgressAge', () => {
  const sampleEvents = [
    { eventId: 'a', kind: 'mind.wake', turnId: 'turn-1', sequence: 1 },
    { eventId: 'b', kind: 'mind.model.request', turnId: 'turn-1', sequence: 2 },
  ];

  it('matches describeMindTurnProgress exactly across thinking, stalled, and minimal detail shapes', () => {
    const cases = [
      { state: thinkingState(), runtime: runtimeFor(), snapshotAgeMs: 5_000 },
      { state: thinkingState(), runtime: runtimeFor({ elapsedMs: 0, heartbeatAgeMs: 0 }), snapshotAgeMs: 12_000 },
      {
        state: thinkingState(),
        runtime: runtimeFor({ heartbeatAgeMs: null, residency: { status: 'provider-managed' } }),
        snapshotAgeMs: 7_000,
      },
      {
        state: thinkingState(),
        runtime: runtimeFor({ heartbeatAgeMs: 190_000, heartbeatStale: true }),
        snapshotAgeMs: 15_000,
      },
      { state: thinkingState(), runtime: runtimeFor(), snapshotAgeMs: 250 },
    ];

    for (const { state, runtime, snapshotAgeMs } of cases) {
      const base = describeMindTurnProgress({ state, runtime, events: sampleEvents });
      const expected = describeMindTurnProgress({ state, runtime, events: sampleEvents, snapshotAgeMs });
      expect(applyTurnProgressAge(base, snapshotAgeMs)).toEqual(expected);
    }
  });

  it('clamps zero or negative snapshotAgeMs and leaves non-busy or unreported progress unchanged', () => {
    const busy = describeMindTurnProgress({ state: thinkingState(), runtime: runtimeFor() });
    expect(applyTurnProgressAge(busy, 0)).toBe(busy);
    expect(applyTurnProgressAge(busy, -5_000)).toBe(busy);
    expect(applyTurnProgressAge(busy, Number.NaN)).toBe(busy);

    const unreported = describeMindTurnProgress({
      state: thinkingState(),
      runtime: runtimeFor({ elapsedMs: null, heartbeatAgeMs: null }),
    });
    expect(applyTurnProgressAge(unreported, 5_000)).toBe(unreported);

    const idle = describeMindTurnProgress({ state: { status: 'waiting', started: true } });
    expect(applyTurnProgressAge(idle, 5_000)).toBe(idle);

    expect(applyTurnProgressAge(null, 5_000)).toBeNull();
  });
});

describe('mindTurnStage', () => {
  const events = [
    { eventId: 'a', kind: 'mind.wake', turnId: 'turn-1', sequence: 1 },
    { eventId: 'b', kind: 'mind.model.request', turnId: 'turn-1', sequence: 2 },
    { eventId: 'c', kind: 'mind.capability.request', turnId: 'turn-1', sequence: 4 },
    { eventId: 'd', kind: 'mind.model.result', turnId: 'turn-1', sequence: 3 },
    { eventId: 'e', kind: 'mind.model.request', turnId: 'turn-0', sequence: 9 },
  ];

  it('reads the newest stage for the claimed turn by sequence, not array order', () => {
    expect(mindTurnStage({ activeTurnId: 'turn-1' }, events)).toBe('Running a granted action');
  });

  it('ignores events belonging to another turn', () => {
    expect(mindTurnStage({ activeTurnId: 'turn-2' }, events)).toBeNull();
  });

  it('returns null when no turn is claimed or no events are loaded', () => {
    expect(mindTurnStage({ activeTurnId: null }, events)).toBeNull();
    expect(mindTurnStage({ activeTurnId: 'turn-1' }, null)).toBeNull();
  });
});

describe('mindTurnActivityRuntimeMs', () => {
  it('uses live server-clock elapsedMs while a turn is active, and null when unreported', () => {
    const activity = [
      { kind: 'mind.wake', at: '2026-09-01T00:00:00.000Z' },
      { kind: 'mind.model.call', at: '2026-09-01T00:00:10.000Z', data: { elapsedMs: 9_000 } },
    ];
    expect(mindTurnActivityRuntimeMs(activity, { progress: { busy: true, elapsedMs: 25_000 } })).toBe(25_000);
    expect(mindTurnActivityRuntimeMs(activity, { progress: { busy: true, elapsedMs: 0 } })).toBe(0);
    expect(mindTurnActivityRuntimeMs(activity, { progress: { busy: true, elapsedMs: null } })).toBeNull();
  });

  it('prefers server-recorded data.elapsedMs on terminal events over timestamps', () => {
    const activity = [
      { kind: 'mind.turn.completed', at: '2026-09-01T00:03:00.000Z', data: { elapsedMs: 185_000 } },
    ];
    expect(mindTurnActivityRuntimeMs(activity)).toBe(185_000);
  });

  it('reports unknown, not a downtime-inclusive span, for a turn recovered after restart', () => {
    expect(mindTurnActivityRuntimeMs([
      { kind: 'mind.wake', at: '2026-09-01T00:00:00.000Z' },
      { kind: 'mind.failed', at: '2026-09-01T09:00:00.000Z', data: { elapsedUnknown: true } },
    ])).toBeNull();
  });

  it('derives runtime from wake/request to terminal timestamps for historical turns', () => {
    expect(mindTurnActivityRuntimeMs([
      { kind: 'mind.wake', at: '2026-09-01T00:00:00.000Z' },
      { kind: 'mind.model.request', at: '2026-09-01T00:00:02.000Z' },
      { kind: 'mind.turn.completed', at: '2026-09-01T00:02:15.000Z', data: {} },
    ])).toBe(135_000);

    expect(mindTurnActivityRuntimeMs([
      { kind: 'mind.model.request', at: '2026-09-01T00:00:02.000Z' },
      { kind: 'mind.failed', at: '2026-09-01T00:00:20.000Z', data: {} },
    ])).toBe(18_000);
  });

  it('reads runtime up to a separate settled mind.paused event when a turn was paused', () => {
    const activity = [{ kind: 'mind.wake', at: '2026-09-01T00:00:00.000Z' }];
    const paused = { kind: 'mind.paused', at: '2026-09-01T00:00:30.000Z', data: {} };
    expect(mindTurnActivityRuntimeMs(activity, { settledEvent: paused })).toBe(30_000);
    expect(mindTurnActivityRuntimeMs(activity, { settledEvent: { ...paused, data: { elapsedMs: 31_200 } } })).toBe(31_200);
  });

  it('falls back to summing measured model calls when a settled turn has no start/end span', () => {
    expect(mindTurnActivityRuntimeMs([
      { kind: 'mind.model.call', at: '2026-09-01T00:00:05.000Z', data: { elapsedMs: 4_000 } },
      { kind: 'mind.model.call', at: '2026-09-01T00:00:12.000Z', data: { elapsedMs: 6_500 } },
    ])).toBe(10_500);
  });

  it('returns null rather than 0 when no reliable measurement exists', () => {
    expect(mindTurnActivityRuntimeMs([{ kind: 'mind.thought', at: '2026-09-01T00:00:00.000Z' }])).toBeNull();
    expect(mindTurnActivityRuntimeMs([
      { kind: 'mind.wake', at: '2026-09-01T00:01:00.000Z' },
      { kind: 'mind.turn.completed', at: '2026-09-01T00:00:30.000Z' },
    ])).toBeNull();
    expect(mindTurnActivityRuntimeMs([])).toBeNull();
  });
});

describe('formatMindTurnRuntime', () => {
  it('formats durations consistently with sub-second precision for settled turns', () => {
    expect(formatMindTurnRuntime(null)).toBeNull();
    expect(formatMindTurnRuntime(-1)).toBeNull();
    expect(formatMindTurnRuntime(0)).toBe('0s');
    expect(formatMindTurnRuntime(450)).toBe('450ms');
    expect(formatMindTurnRuntime(450, { active: true })).toBe('0s');
    expect(formatMindTurnRuntime(12_000)).toBe('12s');
    expect(formatMindTurnRuntime(160_000)).toBe('2m 40s');
    expect(formatMindTurnRuntime(3_720_000)).toBe('1h 2m');
  });
});

describe('activeMindShellSessionId', () => {
  const shell = (sequence, turnId, shellSessionId) => ({
    kind: 'mind.model.progress', sequence, turnId, data: { stage: 'shell', shellSessionId },
  });
  it('returns the newest open shell of the active turn until its call has a receipt', () => {
    const events = [shell(1, 'turn-0', 'run-old'), shell(2, 'turn-1', 'run-a'), shell(4, 'turn-1', 'run-b')];
    expect(activeMindShellSessionId(events, 'turn-1')).toBe('run-b');
    expect(activeMindShellSessionId(events, 'turn-2')).toBeNull();
    expect(activeMindShellSessionId(events, null)).toBeNull();
    const settled = [...events, { kind: 'mind.model.call', sequence: 5, turnId: 'turn-1', data: { runId: 'run-b' } }];
    expect(activeMindShellSessionId(settled, 'turn-1')).toBeNull();
  });
});

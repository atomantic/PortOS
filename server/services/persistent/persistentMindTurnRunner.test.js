import { describe, expect, it } from 'vitest';
import { createDefaultPersistentMindState, PERSISTENT_MIND_LIMITS } from '../../lib/persistent/persistentMind.js';
import { PROVIDER_USAGE_LIMIT_PAUSE_REASON } from '../../lib/persistent/persistentMindUsageLimit.js';
import { contextBudgetPauseReasonFrom } from '../../lib/persistent/persistentMindContextBudget.js';
import { LOCAL_CATALOG_UNAVAILABLE } from '../../lib/persistent/persistentMindLocalRuntimeWait.js';
import {
  classifyPersistentMindTurnFailure,
  quietSelfWake,
  releaseClaimedWake,
  turnElapsedMs,
} from './persistentMindTurnRunner.js';

const messageWake = (id, extra = {}) => ({
  kind: 'message',
  message: { id, text: `hello ${id}`, createdAt: '2026-01-01T00:00:00.000Z', ...extra },
});
const selfWake = (extra = {}) => ({
  id: 'wake-1', kind: 'self', reason: 'think', sourceTurnId: 'turn-0', createdAt: '2026-01-01T00:00:00.000Z', notBefore: '2026-01-01T00:00:00.000Z', ...extra,
});
const denial = (props = {}) => Object.assign(new Error('call refused'), { persistentMindCallDenied: true, ...props });
const homeProfile = { ok: true, provider: { id: 'example-cloud' }, model: 'example-model' };
const live = () => ({ signal: new AbortController().signal, runStartedAt: Date.now(), profile: homeProfile });

describe('turnElapsedMs', () => {
  it('returns the elapsed milliseconds for ordered timestamps', () => {
    expect(turnElapsedMs('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:02.500Z')).toBe(2500);
  });

  it('returns null for unparseable or reversed timestamps rather than a bogus number', () => {
    expect(turnElapsedMs('nope', '2026-01-01T00:00:00.000Z')).toBeNull();
    expect(turnElapsedMs(undefined, undefined)).toBeNull();
    expect(turnElapsedMs('2026-01-01T00:00:05.000Z', '2026-01-01T00:00:00.000Z')).toBeNull();
  });
});

describe('quietSelfWake', () => {
  it('builds a quiet self wake gated until the quiet period elapses', () => {
    const wake = quietSelfWake('turn-1', 60_000, Date.parse('2026-01-01T00:00:00.000Z'));
    expect(wake).toMatchObject({
      kind: 'self', scheduleKind: 'quiet', sourceTurnId: 'turn-1', notBefore: '2026-01-01T00:01:00.000Z',
    });
    expect(wake.id).toMatch(/^wake-/);
  });

  it('defaults to the maximum quiet period', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    expect(Date.parse(quietSelfWake('t', undefined, base).notBefore) - base).toBe(PERSISTENT_MIND_LIMITS.MAX_QUIET_MS);
  });
});

describe('releaseClaimedWake', () => {
  it('requeues an ordinary message at the head of the queue so it keeps its free retry', () => {
    const mind = { ...createDefaultPersistentMindState(), queuedMessages: [{ id: 'later', text: 'later', createdAt: '2026-01-01T00:00:00.000Z' }] };
    const next = releaseClaimedWake(mind, messageWake('m1'));
    expect(next.queuedMessages.map((m) => m.id)).toEqual(['m1', 'later']);
    expect(next.recentMessageIds).not.toContain('m1');
  });

  it('holds a temporary-preset message: retired into recent ids, not requeued', () => {
    const next = releaseClaimedWake(createDefaultPersistentMindState(), messageWake('m2', { thinkingPresetId: 'deep' }));
    expect(next.queuedMessages.map((m) => m.id)).not.toContain('m2');
    expect(next.recentMessageIds).toContain('m2');
    expect(next.recentMessageFingerprints.some((entry) => entry.id === 'm2')).toBe(true);
  });

  it('requeues an ordinary self wake as the pending self wake', () => {
    const next = releaseClaimedWake(createDefaultPersistentMindState(), selfWake());
    expect(next.selfWake).toMatchObject({ id: 'wake-1', kind: 'self' });
  });
});

describe('classifyPersistentMindTurnFailure', () => {
  it('treats a plain failure as an interrupted, retryable fault that consumed the attempt once the run started', () => {
    const result = classifyPersistentMindTurnFailure(new Error('boom'), live());
    expect(result).toMatchObject({
      message: 'boom', status: 'interrupted', consumedAttempt: true, retireWake: false, markUsageLimit: false, logLevel: 'warn',
    });
  });

  it('does not count the attempt as consumed when the provider run never started', () => {
    const result = classifyPersistentMindTurnFailure(new Error('boom'), { ...live(), runStartedAt: null });
    expect(result.consumedAttempt).toBe(false);
  });

  it('uses the abort reason as the detail when the turn was aborted', () => {
    const controller = new AbortController();
    controller.abort('paused by operator');
    const result = classifyPersistentMindTurnFailure(new Error('socket hang up'), { ...live(), signal: controller.signal });
    expect(result.message).toBe('paused by operator');
    expect(result.markUsageLimit).toBe(false);
  });

  it('autopauses the home profile on a hard usage limit and marks the provider', () => {
    const result = classifyPersistentMindTurnFailure(new Error('You exceeded your current quota'), live());
    expect(result).toMatchObject({
      message: PROVIDER_USAGE_LIMIT_PAUSE_REASON, status: 'paused', markUsageLimit: true, retireWake: false,
    });
  });

  it('retires the wake instead of autopausing when a temporary profile hits a usage limit', () => {
    const result = classifyPersistentMindTurnFailure(new Error('insufficient_quota'), {
      ...live(), profile: { ...homeProfile, temporary: true },
    });
    expect(result.retireWake).toBe(true);
    expect(result.markUsageLimit).toBe(true);
    expect(result.status).not.toBe('paused');
    expect(result.message).not.toBe(PROVIDER_USAGE_LIMIT_PAUSE_REASON);
  });

  it('autopauses a local context-budget failure with the actionable reason and no usage-limit mark', () => {
    const error = new Error('known 2048-token context is below the 8192-token request budget');
    const result = classifyPersistentMindTurnFailure(error, live());
    expect(result).toMatchObject({ status: 'paused', message: contextBudgetPauseReasonFrom(error), markUsageLimit: false });
    expect(result.message).toContain('2048');
  });

  it('keeps a context-budget error from also being read as a usage limit', () => {
    const tagged = Object.assign(new Error('refused'), { errorCategory: 'context-length' });
    const result = classifyPersistentMindTurnFailure(tagged, live());
    expect(result.status).toBe('paused');
    expect(result.markUsageLimit).toBe(false);
  });

  it('never classifies an aborted turn as a usage limit or context budget pause', () => {
    const controller = new AbortController();
    controller.abort('stopped');
    const result = classifyPersistentMindTurnFailure(new Error('insufficient_quota'), { ...live(), signal: controller.signal });
    expect(result).toMatchObject({ markUsageLimit: false, status: 'interrupted', message: 'stopped' });
  });

  describe('call denials', () => {
    it('logs a denial at info and carries the denial status', () => {
      const result = classifyPersistentMindTurnFailure(denial({ deniedStatus: 'degraded' }), live());
      expect(result).toMatchObject({ status: 'degraded', logLevel: 'info', retireWake: false });
      expect(result.logMessage).toContain('refused a further provider call');
    });

    it('pauses on a hold disposition', () => {
      const result = classifyPersistentMindTurnFailure(denial({ retryDisposition: 'hold' }), live());
      expect(result.status).toBe('paused');
    });

    it('does not pause when a held denial requires resubmission, and retires the wake', () => {
      const result = classifyPersistentMindTurnFailure(denial({ retryDisposition: 'hold', requiresResubmission: true }), live());
      expect(result.status).toBe('interrupted');
      expect(result.retireWake).toBe(true);
    });

    it('carries the retry time for a reset-wait denial', () => {
      const result = classifyPersistentMindTurnFailure(
        denial({ retryDisposition: 'reset-wait', retryAt: '2026-01-02T00:00:00.000Z' }), live(),
      );
      expect(result.retryAt).toBe('2026-01-02T00:00:00.000Z');
    });

    it('waits (not pauses) on a rate-limit denial', () => {
      const result = classifyPersistentMindTurnFailure(
        denial({ unavailableReason: 'rate-limit', retryAt: '2026-01-02T00:00:00.000Z' }), live(),
      );
      expect(result).toMatchObject({ status: 'waiting', retryAt: '2026-01-02T00:00:00.000Z' });
    });

    it('recovers a sidelined home provider like a hard usage limit and arms the probe', () => {
      const result = classifyPersistentMindTurnFailure(denial({ unavailableReason: 'usage-limit' }), live());
      expect(result).toMatchObject({
        message: PROVIDER_USAGE_LIMIT_PAUSE_REASON, status: 'paused', armUsageLimitProbe: true,
      });
    });

    it('does not arm the usage-limit probe for a temporary profile', () => {
      const result = classifyPersistentMindTurnFailure(
        denial({ unavailableReason: 'usage-limit' }), { ...live(), profile: { ...homeProfile, temporary: true } },
      );
      expect(result.armUsageLimitProbe).toBeUndefined();
      expect(result.status).not.toBe('paused');
    });

    it('holds the wake visibly while a stopped local runtime is unavailable', () => {
      const result = classifyPersistentMindTurnFailure(
        denial({ unavailableReason: LOCAL_CATALOG_UNAVAILABLE, localRuntime: { kind: 'ollama', label: 'Ollama', manageUrl: '/providers' } }),
        live(),
      );
      expect(result.status).toBe('paused');
      expect(result.localRuntimeWait).toEqual({
        runtimeKind: 'ollama', runtimeLabel: 'Ollama', manageUrl: '/providers', providerId: 'example-cloud', model: 'example-model',
      });
    });

    it('does not wait on a local runtime for a temporary profile', () => {
      const result = classifyPersistentMindTurnFailure(
        denial({ unavailableReason: LOCAL_CATALOG_UNAVAILABLE, localRuntime: { kind: 'ollama' } }),
        { ...live(), profile: { ...homeProfile, temporary: true } },
      );
      expect(result.localRuntimeWait).toBeUndefined();
    });
  });
});

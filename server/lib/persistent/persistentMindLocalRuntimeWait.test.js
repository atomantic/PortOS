import { describe, expect, it } from 'vitest';
import { normalizePersistentMindState } from './persistentMind.js';
import {
  LOCAL_RUNTIME_PROBE_MAX_MS, activeLocalRuntimeWait, localRuntimeProbeDelayMs, localRuntimeWaitPauseReason,
} from './persistentMindLocalRuntimeWait.js';

const wait = {
  runtimeKind: 'splash', runtimeLabel: 'Splash', manageUrl: '/models/llms-runtimes/splash',
  providerId: 'example-local', model: 'example-model', fingerprint: 'a'.repeat(64), since: '2026-01-01T00:00:00.000Z',
};
const held = (patch = {}) => normalizePersistentMindState({
  enabled: true, started: true, status: 'paused', pauseReason: localRuntimeWaitPauseReason('Splash'), localRuntimeWait: wait, ...patch,
});

describe('persistent mind local runtime wait', () => {
  it('keeps the hold only while the mind is paused under the wait reason', () => {
    expect(activeLocalRuntimeWait(held())).toEqual(wait);
    expect(held({ pauseReason: 'Paused by user' }).localRuntimeWait).toBeNull();
    expect(held({ status: 'waiting' }).localRuntimeWait).toBeNull();
    expect(held({ started: false }).localRuntimeWait).toBeNull();
  });

  it('drops a hold missing its identity or carrying an unsafe link', () => {
    expect(held({ localRuntimeWait: { ...wait, fingerprint: 'not-a-hash' } }).localRuntimeWait).toBeNull();
    expect(held({ localRuntimeWait: { ...wait, providerId: '' } }).localRuntimeWait).toBeNull();
    expect(held({ localRuntimeWait: { ...wait, manageUrl: 'https://example.com/x' } }).localRuntimeWait).toMatchObject({ manageUrl: null });
  });

  it('backs off readiness re-checks to a fixed ceiling', () => {
    expect(localRuntimeProbeDelayMs(0)).toBe(30_000);
    expect(localRuntimeProbeDelayMs(1)).toBe(60_000);
    expect(localRuntimeProbeDelayMs(50)).toBe(LOCAL_RUNTIME_PROBE_MAX_MS);
  });
});

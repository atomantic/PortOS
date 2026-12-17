import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_USAGE_LIMIT_PAUSE_REASON, usageLimitProbeDelayMs } from '../../lib/persistent/persistentMindUsageLimit.js';

const mock = vi.hoisted(() => ({
  root: { config: { persistentMindProfile: { providerId: 'example-cloud' } } },
  daemonRunning: true,
  scheduled: new Map(),
  events: new Map(),
  providerAvailable: true,
  resolved: { ok: true, provider: { id: 'example-cloud' } },
  ollama: false,
  emitLog: vi.fn(),
}));

vi.mock('../cos/cosState.js', () => ({
  loadState: vi.fn(async () => mock.root),
  isDaemonRunning: vi.fn(() => mock.daemonRunning),
}));
vi.mock('../cos/cosEvents.js', () => ({ emitLog: (...args) => mock.emitLog(...args) }));
vi.mock('../eventScheduler.js', () => ({
  schedule: vi.fn((config) => { mock.scheduled.set(config.id, config); return config; }),
  cancel: vi.fn((id) => mock.scheduled.delete(id)),
  getEvent: vi.fn((id) => mock.events.get(id) || null),
}));
vi.mock('../cos/cosLocalEndpointSlots.js', () => ({ providerBaseUrl: (provider) => provider?.endpoint || null }));
vi.mock('../../lib/aiToolkit/index.js', () => ({ isOllamaBackedProvider: () => mock.ollama }));
vi.mock('./persistentMindProfile.js', () => ({ resolvePersistentMindProfile: vi.fn(async () => mock.resolved) }));
vi.mock('../provider/providerStatus.js', () => ({ isProviderAvailable: vi.fn(() => mock.providerAvailable) }));

const {
  PERSISTENT_MIND_USAGE_LIMIT_PROBE_EVENT_ID: PROBE_ID,
  createUsageLimitRecovery,
  persistentMindUsageLimitRetryAt,
  trackInFlightCall,
  turnHasLiveCall,
} = await import('./persistentMindRecoveryProbes.js');

const pausedMind = (extra = {}) => ({
  status: 'paused', pauseReason: PROVIDER_USAGE_LIMIT_PAUSE_REASON, enabled: true, started: true,
  queuedMessages: [], selfWake: null, mindId: 'mind-1', ...extra,
});

function makeRecovery(initial, { stopping = false } = {}) {
  const env = {
    mind: initial,
    stopping,
    armWatchdog: vi.fn(),
    scheduleNextWake: vi.fn(async () => {}),
    emitMindStatus: vi.fn(),
    initialSelfWake: vi.fn((reason) => ({ id: 'wake-recovered', reason })),
  };
  const recovery = createUsageLimitRecovery({
    isStopping: () => env.stopping,
    getPersistentMindState: async () => env.mind,
    mutateMindState: async (fn) => {
      const out = fn(env.mind);
      env.mind = out.mind;
      return { state: out.mind, value: out.value };
    },
    initialSelfWake: env.initialSelfWake,
    armWatchdog: env.armWatchdog,
    scheduleNextWake: env.scheduleNextWake,
    emitMindStatus: env.emitMindStatus,
  });
  return { env, recovery };
}

beforeEach(() => {
  mock.root = { config: { persistentMindProfile: { providerId: 'example-cloud' } } };
  mock.daemonRunning = true;
  mock.scheduled.clear();
  mock.events.clear();
  mock.providerAvailable = true;
  mock.resolved = { ok: true, provider: { id: 'example-cloud' } };
  mock.ollama = false;
  mock.emitLog.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('trackInFlightCall / turnHasLiveCall', () => {
  it('reports no call when nothing is in flight', async () => {
    expect(await turnHasLiveCall('turn-none')).toEqual({ alive: false, reason: 'no provider call in flight' });
  });

  it('counts an open non-Ollama call as alive and tears it down once the call settles', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tracked = trackInFlightCall('turn-a', { id: 'example-cloud' }, 'example-model', async () => { await gate; return 'done'; });
    const running = tracked({}, {});
    expect(await turnHasLiveCall('turn-a')).toEqual({ alive: true, reason: 'request open' });
    release();
    expect(await running).toBe('done');
    expect(await turnHasLiveCall('turn-a')).toEqual({ alive: false, reason: 'no provider call in flight' });
  });

  it('tears the in-flight record down when the call rejects', async () => {
    const tracked = trackInFlightCall('turn-b', { id: 'example-cloud' }, 'm', async () => { throw new Error('provider exploded'); });
    await expect(tracked({}, {})).rejects.toThrow('provider exploded');
    expect((await turnHasLiveCall('turn-b')).alive).toBe(false);
  });

  it('passes meta and run through to the wrapped call', async () => {
    const call = vi.fn(async () => 'ok');
    await trackInFlightCall('turn-c', {}, 'm', call)({ purpose: 'turn' }, { reportRunId: 1 });
    expect(call).toHaveBeenCalledWith({ purpose: 'turn' }, { reportRunId: 1 });
  });

  describe('Ollama-backed provider liveness', () => {
    const track = (turnId) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const running = trackInFlightCall(turnId, { id: 'local', endpoint: 'http://127.0.0.1:11434/v1/' }, 'qwen', () => gate)({}, {});
      return { running, release };
    };

    it('is alive while the model is loaded', async () => {
      mock.ollama = true;
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ models: [{ name: 'qwen' }] }) })));
      const { running, release } = track('turn-o1');
      expect(await turnHasLiveCall('turn-o1')).toEqual({ alive: true, reason: 'model loaded' });
      expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:11434/api/ps');
      release();
      await running;
    });

    it('is not alive when Ollama no longer has the model loaded', async () => {
      mock.ollama = true;
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ models: [{ name: 'other' }] }) })));
      const { running, release } = track('turn-o2');
      expect(await turnHasLiveCall('turn-o2')).toEqual({ alive: false, reason: 'Ollama no longer has qwen loaded' });
      release();
      await running;
    });

    it('is not alive when Ollama does not answer', async () => {
      mock.ollama = true;
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
      const { running, release } = track('turn-o3');
      expect(await turnHasLiveCall('turn-o3')).toEqual({ alive: false, reason: 'Ollama is not responding' });
      release();
      await running;
    });
  });
});

describe('persistentMindUsageLimitRetryAt', () => {
  it('is null when no probe is scheduled', () => {
    expect(persistentMindUsageLimitRetryAt()).toBeNull();
  });

  it('reports the next run of an active future probe', () => {
    const at = Date.now() + 60_000;
    mock.events.set(PROBE_ID, { active: true, nextRunAt: at });
    expect(persistentMindUsageLimitRetryAt()).toBe(new Date(at).toISOString());
  });

  it('refuses to advertise a paused, past or unset probe', () => {
    mock.events.set(PROBE_ID, { active: false, nextRunAt: Date.now() + 60_000 });
    expect(persistentMindUsageLimitRetryAt()).toBeNull();
    mock.events.set(PROBE_ID, { active: true, nextRunAt: Date.now() - 1 });
    expect(persistentMindUsageLimitRetryAt()).toBeNull();
    mock.events.set(PROBE_ID, { active: true, nextRunAt: null });
    expect(persistentMindUsageLimitRetryAt()).toBeNull();
  });
});

describe('createUsageLimitRecovery', () => {
  describe('scheduleUsageLimitProbe', () => {
    it('schedules a one-shot probe with the backoff delay for the attempt', () => {
      const { recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(3);
      expect(mock.scheduled.get(PROBE_ID)).toMatchObject({
        type: 'once', delayMs: usageLimitProbeDelayMs(3), metadata: { attempt: 3 },
      });
    });

    it('clamps an invalid attempt to zero', () => {
      const { recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(-5);
      expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(0);
      recovery.scheduleUsageLimitProbe(Number.NaN);
      expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(0);
    });

    it('does not schedule while stopping or when the daemon is down', () => {
      makeRecovery(pausedMind(), { stopping: true }).recovery.scheduleUsageLimitProbe();
      expect(mock.scheduled.size).toBe(0);
      mock.daemonRunning = false;
      makeRecovery(pausedMind()).recovery.scheduleUsageLimitProbe();
      expect(mock.scheduled.size).toBe(0);
    });

    it('reschedules with a longer backoff when the probe handler throws while still usage-limit paused', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      mock.root = null; // loadState() yields null -> probe throws reading config
      const { recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(0);
      await mock.scheduled.get(PROBE_ID).handler();
      expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(1);
      errors.mockRestore();
    });

    it('does not reschedule a throwing probe once the mind is no longer usage-limit paused', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      mock.root = null;
      const { env, recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(0);
      const { handler } = mock.scheduled.get(PROBE_ID);
      env.mind = pausedMind({ pauseReason: 'operator pause' });
      mock.scheduled.clear();
      await handler();
      expect(mock.scheduled.has(PROBE_ID)).toBe(false);
      errors.mockRestore();
    });
  });

  describe('checkPersistentMindUsageLimitRecovery', () => {
    it('ignores and cancels the probe when the pause is not a usage limit', async () => {
      const { env, recovery } = makeRecovery(pausedMind({ pauseReason: 'operator pause' }));
      mock.scheduled.set(PROBE_ID, {});
      expect(await recovery.checkPersistentMindUsageLimitRecovery()).toEqual({ recovered: false, ignored: true });
      expect(mock.scheduled.has(PROBE_ID)).toBe(false);
      expect(env.mind.status).toBe('paused');
    });

    it('ignores a mind that is not paused at all', async () => {
      const { recovery } = makeRecovery(pausedMind({ status: 'waiting', pauseReason: null }));
      expect(await recovery.checkPersistentMindUsageLimitRecovery()).toEqual({ recovered: false, ignored: true });
    });

    it('stays paused and keeps the probe pending when the supervisor is inactive', async () => {
      const { env, recovery } = makeRecovery(pausedMind({ started: false }));
      expect(await recovery.checkPersistentMindUsageLimitRecovery()).toEqual({
        recovered: false, ignored: false, reason: 'supervisor-inactive',
      });
      expect(env.mind.status).toBe('paused');
    });

    it('backs off to the next attempt while the pinned provider is still unavailable', async () => {
      mock.providerAvailable = false;
      const { env, recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(0);
      const result = await recovery.checkPersistentMindUsageLimitRecovery();
      expect(result).toEqual({ recovered: false, ignored: false, reason: 'pinned-provider-unavailable' });
      expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(1);
      expect(env.mind.status).toBe('paused');
    });

    it('backs off when the pinned profile no longer resolves', async () => {
      mock.resolved = { ok: false, error: 'model missing' };
      const { recovery } = makeRecovery(pausedMind());
      const result = await recovery.checkPersistentMindUsageLimitRecovery();
      expect(result.reason).toBe('model missing');
      expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(1);
    });

    it('resumes to waiting with a recovery self wake and clears the probe when the provider is usable', async () => {
      const { env, recovery } = makeRecovery(pausedMind({ lastError: 'limit', nextEligibleWakeAt: '2026-01-01T00:00:00.000Z' }));
      recovery.scheduleUsageLimitProbe(2);
      const result = await recovery.checkPersistentMindUsageLimitRecovery();
      expect(result).toEqual({ recovered: true, ignored: false });
      expect(env.mind).toMatchObject({
        status: 'waiting', pauseReason: null, lastError: null, nextEligibleWakeAt: null,
        selfWake: { id: 'wake-recovered' },
      });
      expect(env.initialSelfWake).toHaveBeenCalledWith('usage-limit-recovered');
      expect(mock.scheduled.has(PROBE_ID)).toBe(false);
      expect(env.armWatchdog).toHaveBeenCalledTimes(1);
      expect(env.scheduleNextWake).toHaveBeenCalledTimes(1);
      expect(env.emitMindStatus).toHaveBeenCalledWith(env.mind);
    });

    it('does not invent a self wake when a queued message already drives the next wake', async () => {
      const { env, recovery } = makeRecovery(pausedMind({ queuedMessages: [{ id: 'm1' }] }));
      await recovery.checkPersistentMindUsageLimitRecovery();
      expect(env.initialSelfWake).not.toHaveBeenCalled();
      expect(env.mind.selfWake).toBeNull();
    });

    it('preserves an existing self wake across recovery', async () => {
      const existing = { id: 'wake-existing' };
      const { env, recovery } = makeRecovery(pausedMind({ selfWake: existing }));
      await recovery.checkPersistentMindUsageLimitRecovery();
      expect(env.mind.selfWake).toBe(existing);
    });

    it('does not resume a mind that another actor un-paused between the probe and the write', async () => {
      const { env } = makeRecovery(pausedMind());
      const original = env.mind;
      let calls = 0;
      const racing = createUsageLimitRecovery({
        isStopping: () => false,
        getPersistentMindState: async () => original,
        mutateMindState: async (fn) => {
          calls += 1;
          const out = fn({ ...original, status: 'waiting', pauseReason: null });
          return { state: out.mind, value: out.value };
        },
        initialSelfWake: env.initialSelfWake,
        armWatchdog: env.armWatchdog,
        scheduleNextWake: env.scheduleNextWake,
        emitMindStatus: env.emitMindStatus,
      });
      expect(await racing.checkPersistentMindUsageLimitRecovery()).toEqual({ recovered: false, ignored: true });
      expect(calls).toBe(1);
      expect(env.armWatchdog).not.toHaveBeenCalled();
      expect(env.emitMindStatus).not.toHaveBeenCalled();
    });
  });

  describe('resetUsageLimitProbe', () => {
    it('cancels the pending probe and restarts attempt counting from zero', () => {
      const { recovery } = makeRecovery(pausedMind());
      recovery.scheduleUsageLimitProbe(4);
      recovery.resetUsageLimitProbe();
      expect(mock.scheduled.has(PROBE_ID)).toBe(false);
      mock.providerAvailable = false;
      return recovery.checkPersistentMindUsageLimitRecovery().then(() => {
        expect(mock.scheduled.get(PROBE_ID).metadata.attempt).toBe(1);
      });
    });
  });
});

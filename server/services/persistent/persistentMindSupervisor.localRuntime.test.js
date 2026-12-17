import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultPersistentMindState } from '../../lib/persistent/persistentMind.js';
import { isLocalRuntimeWaitPauseReason } from '../../lib/persistent/persistentMindLocalRuntimeWait.js';
import { publicPersistentMindState } from '../../lib/persistent/persistentMindPublic.js';
import { PROVIDER_USAGE_LIMIT_PAUSE_REASON } from '../../lib/persistent/persistentMindUsageLimit.js';
import { __resetCosAdmissionReservations } from '../cos/cosAdmissionReservations.js';

// A synthetic local route (an on-demand runtime fronted by an OpenAI-compatible
// catalog) with the maintainer role enabled, so every provider call re-reads the
// catalog through the real maintainer inspection and call guard.
const mock = vi.hoisted(() => ({
  root: null,
  inferenceLedger: null,
  scheduled: new Map(),
  daemonRunning: true,
  profile: null,
  catalog: null,
  catalogProbe: null,
  providerAvailable: true,
}));

vi.mock('../cos/cosState.js', () => ({
  loadState: vi.fn(async () => mock.root),
  saveState: vi.fn(async (state) => { mock.root = state; }),
  withStateLock: vi.fn(async (fn) => fn()),
  isDaemonRunning: vi.fn(() => mock.daemonRunning),
}));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() }, emitLog: vi.fn() }));
vi.mock('../eventScheduler.js', () => ({
  schedule: vi.fn((config) => { mock.scheduled.set(config.id, config); return config; }),
  cancel: vi.fn((id) => mock.scheduled.delete(id)),
  getEvent: vi.fn(() => null),
}));
vi.mock('../domainUsage.js', () => ({
  getDomainBudgetStatus: vi.fn(async () => ({ withinBudget: true, exceeded: null })),
  recordDomainUsage: vi.fn(async () => {}),
}));
vi.mock('../cos/cosLocalEndpointSlots.js', () => ({
  acquireLocalEndpointProviderSlot: vi.fn(async () => ({ ok: true, release: () => {} })),
  localEndpointOfProvider: vi.fn(() => null),
  providerBaseUrl: (provider) => provider?.endpoint || null,
}));
vi.mock('../agent/agentRunEventLog.js', () => ({ appendMindEvent: vi.fn(async (event) => ({ appended: true, event })) }));
vi.mock('./persistentMindContext.js', () => ({
  readPersistentMindReflection: vi.fn(async () => ({ state: 'empty', source: null })),
  preparePersistentMindContext: vi.fn(async () => ({ text: 'bounded context', chars: 15, summaryState: 'not-needed' })),
  recordPersistentMindRecallAccess: vi.fn(async () => {}),
}));
vi.mock('./persistentMindProfile.js', () => ({
  resolvePersistentMindProfile: vi.fn(async () => mock.profile),
  resolvePersistentMindThinkingSession: vi.fn(async () => ({ ok: false, error: 'unused' })),
}));
vi.mock('../provider/providers.js', () => ({ getProviderById: vi.fn(async () => mock.profile?.provider) }));
vi.mock('../provider/providerStatus.js', () => ({
  isProviderAvailable: () => mock.providerAvailable,
  getProviderStatus: () => ({ message: 'unused' }),
  markProviderUsageLimit: vi.fn(async () => { mock.providerAvailable = false; }),
}));
vi.mock('../updateChecker.js', () => ({ isUpdateInProgress: vi.fn(() => false) }));
vi.mock('../../lib/localProviderRuntime.js', () => ({
  localRuntimeForProvider: (provider) => (provider?.id === 'example-local'
    ? { kind: 'splash', label: 'Splash', manageUrl: '/models/llms-runtimes/splash', endpoint: provider.endpoint }
    : null),
}));
// The fake catalog: `GET /v1/models` only. Nothing here can start a runtime.
vi.mock('../../lib/openAiModelsProbe.js', () => ({
  probeOpenAiModels: vi.fn(async (...args) => mock.catalogProbe ? mock.catalogProbe(...args) : mock.catalog),
}));
vi.mock('./persistentMindMaintainerInference.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual,
    reserveMaintainerInference: (args) => actual.reserveMaintainerInference({ ...args,
      read: async () => mock.inferenceLedger,
      write: async (value) => { mock.inferenceLedger = structuredClone(value); } }) };
});

const { schedule } = await import('../eventScheduler.js');
const { probeOpenAiModels } = await import('../../lib/openAiModelsProbe.js');
const { localRuntimeReadyEvents } = await import('../localLlm/localRuntimeReadyEvents.js');
const supervisor = await import('./persistentMindSupervisor.js');

const OFFLINE = Object.freeze({ reachable: false, models: null, contextWindows: null, error: 'ECONNREFUSED' });
const SERVING = Object.freeze({ reachable: true, models: ['example-model'], contextWindows: { 'example-model': 32768 }, error: null });
const PROBE_ID = supervisor.PERSISTENT_MIND_LOCAL_RUNTIME_PROBE_EVENT_ID;
const WAKE_ID = supervisor.PERSISTENT_MIND_WAKE_EVENT_ID;

const providerCalls = vi.fn(async () => ({ text: '{}', runId: 'run-0' }));
const adapter = () => ({
  prepare: vi.fn(async ({ profile }) => ({ ok: true, provider: profile.provider })),
  run: vi.fn(async ({ callBoundary }) => {
    await callBoundary({ purpose: 'turn', round: 0, promptChars: 100, promptBytes: 100 }, providerCalls);
    return { output: 'Done.' };
  }),
});
const wakeSchedules = () => schedule.mock.calls.filter(([config]) => config.id === WAKE_ID).length;

async function parkOnStoppedRuntime() {
  await supervisor.registerPersistentMindTurnAdapter(adapter());
  await supervisor.startPersistentMind();
  await supervisor.enqueuePersistentMindMessage({ id: 'message-held', text: 'Summarize the queue.' });
  await supervisor.drainPersistentMind();
  return mock.root.persistentMind;
}

describe('persistent mind wake held on a stopped local runtime', () => {
  beforeEach(() => {
    mock.root = {
      paused: false,
      config: {
        domainAutonomy: { cos: 'execute' },
        maxConcurrentAgents: 3,
        persistentMindProfile: { enabled: true, providerId: 'example-local', model: 'example-model', effort: '', thinkingInterface: 'text' },
        persistentMindMaintainer: { enabled: true },
      },
      agents: {},
      persistentMind: createDefaultPersistentMindState(),
    };
    mock.inferenceLedger = null;
    mock.scheduled.clear();
    mock.daemonRunning = true;
    mock.providerAvailable = true;
    mock.catalog = OFFLINE;
    mock.catalogProbe = null;
    mock.profile = {
      ok: true,
      provider: { id: 'example-local', type: 'api', enabled: true, endpoint: 'http://127.0.0.1:65530/v1' },
      model: 'example-model',
      effort: null,
      thinkingInterface: 'text',
    };
    providerCalls.mockClear();
    probeOpenAiModels.mockClear();
    schedule.mockClear();
    __resetCosAdmissionReservations();
    supervisor.__resetPersistentMindSupervisorForTests();
  });

  it('holds the queued message through a restart and runs one admitted wake once the runtime serves the model', async () => {
    const held = await parkOnStoppedRuntime();
    expect(providerCalls).not.toHaveBeenCalled();
    expect(held).toMatchObject({ status: 'paused', failureCount: 0, nextEligibleWakeAt: null, activeTurn: null });
    expect(isLocalRuntimeWaitPauseReason(held.pauseReason)).toBe(true);
    expect(held.pauseReason).toContain('Start Splash');
    expect(held.queuedMessages.map(({ id }) => id)).toEqual(['message-held']);
    expect(held.localRuntimeWait).toMatchObject({ runtimeKind: 'splash', providerId: 'example-local', model: 'example-model' });
    // Visible while waiting: the stopped runtime and where to start it.
    expect(publicPersistentMindState(held)).toMatchObject({
      status: 'paused',
      pauseReason: expect.stringContaining('Start Splash'),
      localRuntimeWait: { runtime: 'Splash', manageUrl: '/models/llms-runtimes/splash' },
      lastError: null,
    });
    expect(mock.scheduled.has(WAKE_ID)).toBe(false);
    expect(mock.scheduled.get(PROBE_ID)).toMatchObject({ delayMs: 30_000 });

    // Supervisor restart: the hold survives and re-arms only the catalog probe.
    supervisor.__resetPersistentMindSupervisorForTests();
    await supervisor.registerPersistentMindTurnAdapter(adapter());
    await supervisor.initializePersistentMindSupervisor();
    expect(mock.root.persistentMind.status).toBe('paused');
    expect(mock.scheduled.has(WAKE_ID)).toBe(false);
    expect(mock.scheduled.has(PROBE_ID)).toBe(true);

    // Still offline: a bounded backoff, no turn, no provider call.
    await mock.scheduled.get(PROBE_ID).handler();
    expect(mock.scheduled.get(PROBE_ID)).toMatchObject({ delayMs: 60_000, metadata: expect.objectContaining({ attempt: 1 }) });
    expect(providerCalls).not.toHaveBeenCalled();
    expect(mock.root.persistentMind.status).toBe('paused');

    // The user starts the exact runtime; concurrent ready events and a probe share one recovery.
    mock.catalog = SERVING;
    const wakesBefore = wakeSchedules();
    localRuntimeReadyEvents.emit('ready', { kind: 'splash' });
    localRuntimeReadyEvents.emit('ready', { kind: 'splash' });
    await Promise.all([supervisor.checkPersistentMindLocalRuntimeRecovery(), supervisor.checkPersistentMindLocalRuntimeRecovery()]);
    await vi.waitFor(() => expect(mock.root.persistentMind.status).toBe('waiting'));
    await supervisor.checkPersistentMindLocalRuntimeRecovery();
    expect(wakeSchedules() - wakesBefore).toBe(1);
    expect(mock.scheduled.has(PROBE_ID)).toBe(false);
    expect(mock.root.persistentMind).toMatchObject({ pauseReason: null, localRuntimeWait: null });
    expect(mock.root.persistentMind.queuedMessages.map(({ id }) => id)).toEqual(['message-held']);
    expect(providerCalls).not.toHaveBeenCalled();

    // The existing wake runs once through normal admission.
    await supervisor.drainPersistentMind({ rearm: false });
    expect(providerCalls).toHaveBeenCalledTimes(1);
    expect(mock.root.persistentMind).toMatchObject({ status: 'idle', recentMessageIds: ['message-held'], queuedMessages: [] });
  });

  it('ignores a ready event for a different runtime', async () => {
    await parkOnStoppedRuntime();
    probeOpenAiModels.mockClear();
    mock.catalog = SERVING;
    localRuntimeReadyEvents.emit('ready', { kind: 'llama' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(probeOpenAiModels).not.toHaveBeenCalled();
    expect(mock.root.persistentMind.status).toBe('paused');
  });

  it('keeps a user pause that lands while the readiness probe is in flight', async () => {
    await parkOnStoppedRuntime();
    let answer;
    mock.catalogProbe = () => new Promise((resolve) => { answer = resolve; });
    const check = supervisor.checkPersistentMindLocalRuntimeRecovery();
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await supervisor.pausePersistentMind('Paused by user');
    answer(SERVING);
    await expect(check).resolves.toMatchObject({ recovered: false });
    expect(mock.root.persistentMind).toMatchObject({ status: 'paused', pauseReason: 'Paused by user', localRuntimeWait: null });
    expect(mock.scheduled.has(WAKE_ID)).toBe(false);
    expect(mock.scheduled.has(PROBE_ID)).toBe(false);
  });

  it('keeps waiting during a global pause and resumes only after it lifts', async () => {
    await parkOnStoppedRuntime();
    mock.catalog = SERVING;
    mock.root.paused = true;
    await expect(supervisor.checkPersistentMindLocalRuntimeRecovery()).resolves.toMatchObject({ recovered: false, waiting: true });
    expect(mock.root.persistentMind.status).toBe('paused');
    expect(mock.scheduled.has(PROBE_ID)).toBe(true);
    mock.root.paused = false;
    await supervisor.handlePersistentMindGlobalResume();
    await vi.waitFor(() => expect(mock.root.persistentMind.status).toBe('waiting'));
    expect(mock.scheduled.has(WAKE_ID)).toBe(true);
  });

  it.each([
    ['a changed route', () => { mock.root.config.persistentMindProfile.model = 'other-model'; }, /route/],
    ['revoked grants', () => { mock.root.config.persistentMindCapabilities = { manageMind: true }; }, /grants/],
    ['a changed maintainer role', () => { mock.root.config.persistentMindMaintainer = { enabled: false }; }, /maintainer role/],
    ['a refused profile', () => { mock.profile = { ok: false, error: 'Pinned provider is disabled' }; }, /Pinned provider is disabled/],
    ['a missing model', () => { mock.catalog = { ...SERVING, models: ['another-model'] }; }, /without the configured model/],
  ])('ends the hold without resuming on %s', async (_case, change, reason) => {
    await parkOnStoppedRuntime();
    mock.catalog = SERVING;
    change();
    await expect(supervisor.checkPersistentMindLocalRuntimeRecovery()).resolves.toMatchObject({ recovered: false, ended: true });
    expect(mock.root.persistentMind).toMatchObject({ status: 'paused', localRuntimeWait: null });
    expect(mock.root.persistentMind.pauseReason).toMatch(reason);
    expect(mock.root.persistentMind.queuedMessages.map(({ id }) => id)).toEqual(['message-held']);
    expect(mock.scheduled.has(PROBE_ID)).toBe(false);
    expect(mock.scheduled.has(WAKE_ID)).toBe(false);
    expect(providerCalls).not.toHaveBeenCalled();
  });

  it('drops the hold and its probe when the mind is stopped', async () => {
    await parkOnStoppedRuntime();
    await supervisor.stopPersistentMind();
    mock.catalog = SERVING;
    expect(mock.scheduled.has(PROBE_ID)).toBe(false);
    await expect(supervisor.checkPersistentMindLocalRuntimeRecovery()).resolves.toMatchObject({ ignored: true });
    expect(mock.root.persistentMind).toMatchObject({ started: false, localRuntimeWait: null });
  });

  it('leaves a usage-limit pause to its own recovery', async () => {
    mock.root.persistentMind = {
      ...createDefaultPersistentMindState(),
      enabled: true, started: true, status: 'paused', pauseReason: PROVIDER_USAGE_LIMIT_PAUSE_REASON,
      localRuntimeWait: { runtimeKind: 'splash', providerId: 'example-local', model: 'example-model', fingerprint: 'a'.repeat(64), since: new Date().toISOString() },
    };
    mock.catalog = SERVING;
    await supervisor.initializePersistentMindSupervisor();
    expect(mock.scheduled.has(supervisor.PERSISTENT_MIND_USAGE_LIMIT_PROBE_EVENT_ID)).toBe(true);
    expect(mock.scheduled.has(PROBE_ID)).toBe(false);
    await expect(supervisor.checkPersistentMindLocalRuntimeRecovery()).resolves.toMatchObject({ ignored: true });
    await expect(supervisor.checkPersistentMindUsageLimitRecovery()).resolves.toMatchObject({ recovered: true });
    expect(mock.root.persistentMind.status).toBe('waiting');
  });
});

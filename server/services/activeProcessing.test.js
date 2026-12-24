import { beforeEach, describe, expect, it, vi } from 'vitest';
import { manualUpdateBlockers } from '../lib/systemIdle.js';

const deps = vi.hoisted(() => ({
  appleSilicon: vi.fn(), capability: vi.fn(), utilization: vi.fn(), jobs: vi.fn(), running: vi.fn(), models: vi.fn(), loaded: vi.fn(), tasks: vi.fn(), status: vi.fn(), agents: vi.fn(),
  mind: vi.fn(), operations: vi.fn(), updating: vi.fn(), runCount: vi.fn(), backupRunning: vi.fn(),
  capacity: vi.fn(), modelCount: vi.fn(), mindRunning: vi.fn(), runnerAgents: vi.fn(), retiredTrainer: vi.fn(),
  runSummaries: vi.fn(), shellSession: vi.fn(),
}));
vi.mock('../lib/heavyJobClaim.js', () => ({ findSurvivingTrainer: deps.retiredTrainer }));
vi.mock('../lib/platform.js', async (importOriginal) => ({ ...(await importOriginal()), isAppleSilicon: deps.appleSilicon }));
vi.mock('../lib/cudaCapability.js', () => ({ getCudaCapability: deps.capability, getCudaUtilization: deps.utilization }));
vi.mock('./mediaJobQueue/index.js', () => ({ listJobs: deps.jobs, getRunningJob: deps.running, getQueueCapacity: deps.capacity }));
vi.mock('./mediaJobQueue/sanitizeJob.js', () => ({ sanitizeJobFor: (job) => ({ id: job.id, kind: job.kind, status: job.status, params: { musicStudio: job.params.musicStudio } }) }));
vi.mock('./imageTo3d/db.js', () => ({ listGeneratingModelSummaries: deps.models }));
vi.mock('./imageTo3d/operations.js', () => ({ getActiveModelOperationCount: deps.modelCount }));
vi.mock('./persistent/persistentMindSupervisor.js', () => ({ isPersistentMindTurnRunning: deps.mindRunning }));
vi.mock('./cos/cosRunnerClient.js', () => ({ getActiveAgentsFromRunner: deps.runnerAgents }));
vi.mock('./ollamaManager.js', () => ({ getLoadedModels: deps.loaded, getLastLoadedModelsError: () => null }));
vi.mock('./cos/cosTaskStore.js', () => ({ getPendingTaskIds: deps.tasks }));
vi.mock('./cos/cosStatusRead.js', () => ({ getStatus: deps.status }));
vi.mock('./cos/cosAgentLifecycle.js', () => ({ getAgents: deps.agents }));
vi.mock('./cos/cosState.js', () => ({ readPersistentMindStateForSafetyCheck: deps.mind }));
vi.mock('./appOperations.js', () => ({ listActiveAppOperations: deps.operations }));
vi.mock('./updateChecker.js', () => ({ isUpdateInProgress: deps.updating }));
vi.mock('./runner.js', () => ({ getActiveRunCount: deps.runCount, getActiveRunSummaries: async () => (await deps.runSummaries()) ?? [] }));
vi.mock('./shell.js', () => ({ getSessionActivity: deps.shellSession }));
vi.mock('./backup.js', () => ({ isBackupInProgress: deps.backupRunning }));

let getActiveProcessing;
beforeEach(async () => {
  vi.resetModules();
  ({ getActiveProcessing } = await import('./activeProcessing.js'));
});

describe('active processing snapshot', () => {
  beforeEach(() => {
    Object.values(deps).forEach((mock) => mock.mockReset());
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { enabled: true, started: true, status: 'idle', queuedMessages: [], activeTurn: null } });
    deps.operations.mockReturnValue([]);
    deps.updating.mockReturnValue(false);
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    deps.capacity.mockReturnValue({ byKind: {} }); deps.modelCount.mockReturnValue(0);
    deps.mindRunning.mockReturnValue(false); deps.runnerAgents.mockResolvedValue([]);
  });

  it('does not confuse saved running records or failed status reads with observed manual-update work', async () => {
    deps.jobs.mockReturnValue([{ id: 'lost', kind: 'image', status: 'running', params: {} }]);
    deps.models.mockResolvedValue([{ id: 'lost-model' }]); deps.tasks.mockResolvedValue([]);
    deps.agents.mockResolvedValue([{ id: 'lost-agent', status: 'running' }]);
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { activeTurn: { id: 'lost-turn' } } });
    deps.backupRunning.mockImplementation(() => { throw new Error('Status unavailable'); });
    const { getSystemActivity } = await import('./activeProcessing.js');
    const snapshot = await getSystemActivity({ includeUpdateOwnership: true });
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.backup.inProgress).toBe(true);
    expect(manualUpdateBlockers(snapshot)).toEqual([]);
  });

  it('warns about current execution handles, including a fresh runner and provider call', async () => {
    deps.capacity.mockReturnValue({ byKind: { image: { running: 1 } } });
    deps.modelCount.mockReturnValue(1); deps.mindRunning.mockReturnValue(true);
    deps.runnerAgents.mockResolvedValue([{ id: 'real-agent', processActive: true }, { id: 'lost-agent', processActive: false }]);
    deps.runCount.mockResolvedValue(1); deps.backupRunning.mockReturnValue(true);
    const { getObservedUpdateActivity } = await import('./activeProcessing.js');
    const kinds = manualUpdateBlockers(await getObservedUpdateActivity()).map(blocker => blocker.kind);
    expect(kinds).toEqual(['media-running:image', 'image-to-3d', 'agents-running', 'mind-thinking', 'llm-running', 'backup-running']);
  });

  it('blocks manual update when a tracked PID exists but signaling is denied', async () => {
    const { getObservedUpdateActivity } = await import('./activeProcessing.js');
    const { activeAgents } = await import('./agent/agentState.js');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('Permission denied'), { code: 'EPERM' });
    });
    activeAgents.set('protected-agent', { pid: 4321 });
    activeAgents.set('invalid-agent', { pid: -1 });
    try {
      expect(manualUpdateBlockers(await getObservedUpdateActivity())).toEqual([
        expect.objectContaining({ kind: 'agents-running', count: 1 }),
      ]);
      expect(kill.mock.calls).toEqual([[4321, 0]]);
    } finally {
      activeAgents.delete('protected-agent');
      activeAgents.delete('invalid-agent');
      kill.mockRestore();
    }
  });

  it('counts a verified legacy trainer as active without creating a media queue row', async () => {
    deps.jobs.mockReturnValue([]); deps.models.mockResolvedValue([]); deps.tasks.mockResolvedValue([]); deps.agents.mockResolvedValue([]);
    deps.retiredTrainer.mockResolvedValueOnce({ pid: 777, run: 'private-run-path' });
    const { getSystemActivity } = await import('./activeProcessing.js');
    const snapshot = await getSystemActivity({ includeUpdateOwnership: true });

    expect(snapshot.jobs).toEqual([]);
    expect(snapshot.renders).toEqual([{ kind: 'retired-lora-training', noun: 'legacy LoRA trainer', to: '/models/loras' }]);
    expect(snapshot.activity.idle).toBe(false);
    expect(manualUpdateBlockers(snapshot)).toEqual([{ kind: 'render:retired-lora-training', label: '1 legacy LoRA trainer running', count: 1 }]);
    expect(deps.retiredTrainer).toHaveBeenCalledTimes(1);

    expect((await getSystemActivity()).activity.idle).toBe(true);
  });

  it('counts a direct Codex subscription call outside the toolkit and rejects a new call behind the update fence', async () => {
    deps.jobs.mockReturnValue([]); deps.models.mockResolvedValue([]); deps.tasks.mockResolvedValue([]); deps.agents.mockResolvedValue([]);
    const codex = await import('./codexAppServer.js');
    let complete;
    const turn = vi.spyOn(codex, 'runCodexTextTurn').mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const { callProviderAISimple } = await import('./aiProvider.js');
    const { maintenance } = await import('../lib/maintenanceAdmission.js');
    const provider = { id: 'codex', type: 'cli', command: 'codex', textTransport: 'codex-app-server',
      textTransportEnabled: true, textTransportReadRiskAcknowledged: true };
    const call = callProviderAISimple(provider, 'example', 'Example text');
    let hold;
    try {
      await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
      const { getSystemActivity } = await import('./activeProcessing.js');
      const snapshot = await getSystemActivity();
      expect(await deps.runCount.mock.results.at(-1).value).toBe(0);
      expect(snapshot.llm).toMatchObject({ trusted: true, active: 1, directCallsTracked: true });
      expect(snapshot.activity.idle).toBe(false);
      expect(maintenance.operations()).toContainEqual(expect.objectContaining({ kind: 'api-run', pid: process.pid }));
      ({ hold } = maintenance.begin({ owner: 'manual-update', reason: 'Update' }));
      await expect(callProviderAISimple(provider, 'example', 'New text')).rejects.toMatchObject({ code: 'MAINTENANCE_HELD' });
      expect(turn).toHaveBeenCalledOnce();
      complete({ text: 'Done', usage: {} });
      await call;
      expect((await getSystemActivity()).llm.active).toBe(0);
    } finally {
      complete?.({ text: 'Done', usage: {} }); await call;
      if (hold) maintenance.resume({ id: hold.id, revision: hold.revision });
      turn.mockRestore();
    }
  });

  it('reports sanitized audio work, GPU utilization, and non-media extras', async () => {
    deps.capability.mockResolvedValue({ status: 'available', gpus: [{ name: 'Example GPU', vramMib: 24000 }] });
    deps.utilization.mockResolvedValue({ status: 'available', gpus: [{ name: 'Example GPU', utilizationPercent: 44, memoryUsedMib: 1000, memoryTotalMib: 24000 }] });
    deps.jobs.mockReturnValue([{ id: 'audio-1', kind: 'audio', status: 'running', params: { prompt: 'fake', musicStudio: { trackId: 'track-1' }, secretPath: '/private' } }]);
    deps.running.mockReturnValue({ kind: 'audio' });
    deps.models.mockResolvedValue([{ id: 'mesh-1', name: 'Fake mesh' }, { id: 'mesh-2', name: '' }]);
    deps.loaded.mockResolvedValue([{ id: 'model-1', name: 'Fake model' }]);
    deps.tasks.mockResolvedValue(['task-1']);
    deps.status.mockResolvedValue({ activeAgents: 99 });
    deps.agents.mockResolvedValue([
      { id: 'agent-1', status: 'running', taskId: 'task-a' },
      { id: 'agent-2', status: 'running', taskId: 'task-b' },
    ]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.jobs).toHaveLength(1);
    expect(snapshot.gpu).toMatchObject({ status: 'available', laneBusy: true, laneKind: 'audio' });
    expect(snapshot.gpu.gpus[0]).toMatchObject({ utilizationPercent: 44, memoryUsedMib: 1000 });
    expect(snapshot.extras.imageTo3d).toEqual([{ id: 'mesh-1', name: 'Fake mesh' }, { id: 'mesh-2', name: 'mesh-2' }]);
    expect(snapshot.extras.ollama).toEqual([{ id: 'model-1', name: 'Fake model' }]);
    expect(snapshot.agents).toEqual({ trusted: true, active: 2, queued: 1 });
    expect(deps.status).not.toHaveBeenCalled();
  });

  it('reports the Apple integrated GPU without CUDA probes or fabricated utilization', async () => {
    deps.appleSilicon.mockReturnValue(true);
    deps.running.mockReturnValue(null);
    deps.loaded.mockResolvedValue([]);
    const { getGpuTelemetry } = await import('./activeProcessing.js');
    const snapshot = await getGpuTelemetry();
    expect(snapshot.gpu).toMatchObject({
      status: 'available', memoryModel: 'unified', laneBusy: false, gpus: [
        { name: 'Apple integrated GPU', utilizationPercent: null, memoryUsedMib: null, memoryTotalMib: null },
      ],
    });
    expect(deps.capability).not.toHaveBeenCalled();
    expect(deps.utilization).not.toHaveBeenCalled();
  });

  it('preserves an absent GPU as a real negative state without probing utilization', async () => {
    deps.capability.mockResolvedValue({ status: 'absent', gpus: [] });
    deps.jobs.mockReturnValue([]);
    deps.running.mockReturnValue(null);
    deps.models.mockResolvedValue([]);
    deps.loaded.mockResolvedValue([]);
    deps.tasks.mockResolvedValue([]);
    deps.status.mockResolvedValue({ activeAgents: 0 });
    deps.agents.mockResolvedValue([]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.gpu).toMatchObject({ status: 'absent', laneBusy: false, laneKind: null, gpus: [] });
    expect(snapshot.extras.imageTo3d).toEqual([]);
    expect(snapshot.activity.idle).toBe(true);
    // A FAILED read is not an empty one: it degrades to `null`, and the idle
    // verdict refuses on it rather than letting an unreadable build list read
    // as an install with nothing running.
    deps.models.mockRejectedValueOnce(new Error('store unavailable'));
    const degraded = await getActiveProcessing();
    expect(degraded.extras.imageTo3d).toBeNull();
    expect(degraded.activity.idle).toBe(false);
    expect(degraded.activity.blockers).toContainEqual(expect.objectContaining({ kind: 'image-to-3d-unreadable' }));
    expect(deps.utilization).not.toHaveBeenCalled();
  });
});

// The snapshot is what the dashboard renders AND what the unattended updater
// refuses on, so the Persistent Mind slice must say whether the mind is busy
// without saying anything about what it is busy WITH.
describe('persistent mind and idle verdict', () => {
  beforeEach(() => {
    Object.values(deps).forEach((mock) => mock.mockReset());
    deps.operations.mockReturnValue([]);
    deps.updating.mockReturnValue(false);
    deps.capability.mockResolvedValue({ status: 'absent', gpus: [] });
    deps.jobs.mockReturnValue([]);
    deps.running.mockReturnValue(null);
    deps.models.mockResolvedValue([]);
    deps.loaded.mockResolvedValue([]);
    deps.tasks.mockResolvedValue([]);
    deps.agents.mockResolvedValue([]);
    deps.status.mockResolvedValue({ activeAgents: 0 });
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
  });

  it('reports an active turn as thinking, carrying counts but no message content', async () => {
    deps.mind.mockResolvedValue({
      trusted: true,
      persistentMind: {
        enabled: true, started: true, status: 'thinking',
        activeTurn: { id: 'turn-1', startedAt: '2026-01-01T00:00:00.000Z', wake: { kind: 'message', message: { id: 'm1', text: 'private thought' } } },
        queuedMessages: [{ id: 'm2', text: 'another private message' }],
      },
    });
    const snapshot = await getActiveProcessing();
    expect(snapshot.mind).toEqual({
      trusted: true, enabled: true, started: true, status: 'thinking',
      thinking: true, thinkingSince: '2026-01-01T00:00:00.000Z', queued: 1,
    });
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect(snapshot.activity.idle).toBe(false);
  });

  it('reports an idle install as idle, with no blockers', async () => {
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { enabled: true, started: true, status: 'waiting', activeTurn: null, queuedMessages: [] } });
    const snapshot = await getActiveProcessing();
    expect(snapshot.activity).toMatchObject({ idle: true, blockers: [] });
  });

  // An unreadable mind state must not read as an idle one — the update path
  // refuses on exactly that condition.
  it('does not read an unreadable mind state as idle', async () => {
    deps.mind.mockRejectedValue(new Error('state unreadable'));
    const snapshot = await getActiveProcessing();
    expect(snapshot.mind.trusted).toBe(false);
    expect(snapshot.activity.idle).toBe(false);
  });

  it('counts a live app operation as activity', async () => {
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { enabled: false, started: false, status: 'disabled', activeTurn: null, queuedMessages: [] } });
    deps.operations.mockReturnValue([{ appId: 'example', appName: 'Example App', type: 'update', startedAt: 1 }]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('app-operations');
  });
});

// The task record keeps its `pending` status until spawnAgentForTask flips it to
// `in_progress`, which the server does AFTER registering the agent as running.
// A snapshot taken inside that window used to report the one task as both
// queued AND active, so the widget read "1 active, 1 queued" for a single run.
describe('queued agent count', () => {
  beforeEach(() => {
    Object.values(deps).forEach((mock) => mock.mockReset());
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { enabled: true, started: true, status: 'idle', queuedMessages: [], activeTurn: null } });
    deps.operations.mockReturnValue([]);
    deps.updating.mockReturnValue(false);
    deps.capability.mockResolvedValue({ status: 'absent', gpus: [] });
    deps.jobs.mockReturnValue([]);
    deps.running.mockReturnValue(null);
    deps.models.mockResolvedValue([]);
    deps.loaded.mockResolvedValue([]);
    deps.status.mockResolvedValue({ activeAgents: 0 });
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
  });

  it('does not count a pending task a running agent already holds', async () => {
    deps.tasks.mockResolvedValue(['task-spawning', 'task-waiting']);
    // `startedAt` is what tells a live spawn from a zombie record — registerAgent
    // always stamps it (see lib/cos/cosSpawnWindow.js's grace window).
    deps.agents.mockResolvedValue([{ id: 'agent-1', status: 'running', taskId: 'task-spawning', startedAt: new Date().toISOString() }]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: true, active: 1, queued: 1 });
  });

  it('counts only agent work, app operations and an update as work a quiet start waits for', async () => {
    const { getAgentWorkActivity } = await import('./activeProcessing.js');
    deps.tasks.mockResolvedValue([]);
    deps.agents.mockResolvedValue([]);
    deps.jobs.mockReturnValue([{ id: 'render', kind: 'video', status: 'running', params: {} }]);
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { activeTurn: { id: 'turn' } } });
    deps.runCount.mockResolvedValue(1);
    expect(await getAgentWorkActivity()).toMatchObject({ idle: true, blockers: [] });
    expect(deps.tasks).toHaveBeenLastCalledWith({ awaitingApproval: false });

    deps.tasks.mockResolvedValue(['task-waiting']);
    deps.agents.mockResolvedValue([{ id: 'agent-1', status: 'running', startedAt: new Date().toISOString() }]);
    deps.operations.mockReturnValue([{ appId: 'example-app' }]);
    deps.updating.mockReturnValue(true);
    expect((await getAgentWorkActivity()).blockers.map(({ kind }) => kind))
      .toEqual(['agents-running', 'agents-queued', 'app-operations', 'update-in-progress']);

    deps.agents.mockRejectedValue(new Error('unreadable'));
    expect((await getAgentWorkActivity()).blockers.map(({ kind }) => kind)).toContain('agents-unreadable');
  });

  it('still counts a pending task whose agent already completed', async () => {
    deps.tasks.mockResolvedValue(['cos-task-1']);
    deps.agents.mockResolvedValue([{ id: 'agent-1', status: 'completed', taskId: 'cos-task-1' }]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: true, active: 0, queued: 1 });
  });

  // A failed agent read is not an empty one. Collapsing the two would report
  // zero active agents AND still count their tasks as queued — understating both
  // numbers at once — so the failure path falls back to getStatus()'s own tally.
  it('falls back to the status tally when the agent read fails, without dropping pending tasks', async () => {
    deps.status.mockResolvedValue({ activeAgents: 3 });
    deps.tasks.mockResolvedValue(['task-1']);
    deps.agents.mockRejectedValue(new Error('state unreadable'));
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: true, active: 3, queued: 1 });
    expect(deps.status).toHaveBeenCalledTimes(1);
  });

  // ...and a successful read of an EMPTY list still means zero, not the fallback.
  it('reports zero active from an empty agent list without waiting for status', async () => {
    deps.status.mockImplementation(() => new Promise(() => {}));
    deps.tasks.mockResolvedValue(['task-1']);
    deps.agents.mockResolvedValue([]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: true, active: 0, queued: 1 });
    expect(deps.status).not.toHaveBeenCalled();
  });

  // Both reads failing means "could not count", not "nothing is running" — and
  // zero active agents is exactly the value that unlocks an unattended restart.
  // The pending-task list is a separate read, so its count survives.
  it('marks the slice untrusted when both agent reads fail, and still blocks idle', async () => {
    deps.tasks.mockResolvedValue(['task-1']);
    deps.agents.mockRejectedValue(new Error('state unreadable'));
    deps.status.mockRejectedValue(new Error('status unavailable'));
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: false, active: 0, queued: 1 });
    expect(deps.status).toHaveBeenCalledTimes(1);
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('agents-unreadable');
  });

  // The pending-task list is its own read. An unreadable one yields zero queued
  // tasks, and zero queued is the other value that unlocks the restart — so it
  // carries the same untrusted sentinel a failed agent read does.
  it('marks the slice untrusted when the pending-task read fails, even with a readable agent list', async () => {
    deps.tasks.mockRejectedValue(new Error('task store unavailable'));
    deps.agents.mockResolvedValue([]);
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents).toEqual({ trusted: false, active: 0, queued: 0 });
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('agents-unreadable');
  });
});

// The gap this module shipped without: a promptRunner/stageRunner run holds a
// provider connection or a CLI/TUI child process — the most common form of
// live work on this install, and none of the other slices ever saw it.
describe('LLM run and backup snapshot activity', () => {
  beforeEach(() => {
    Object.values(deps).forEach((mock) => mock.mockReset());
    deps.mind.mockResolvedValue({ trusted: true, persistentMind: { enabled: true, started: true, status: 'idle', queuedMessages: [], activeTurn: null } });
    deps.operations.mockReturnValue([]);
    deps.updating.mockReturnValue(false);
    deps.capability.mockResolvedValue({ status: 'absent', gpus: [] });
    deps.jobs.mockReturnValue([]);
    deps.running.mockReturnValue(null);
    deps.models.mockResolvedValue([]);
    deps.loaded.mockResolvedValue([]);
    deps.tasks.mockResolvedValue([]);
    deps.agents.mockResolvedValue([]);
    deps.status.mockResolvedValue({ activeAgents: 0 });
  });

  // Contract test: a live run blocks the gate.
  it('blocks idle while an LLM/pipeline run is in flight', async () => {
    deps.runCount.mockResolvedValue(1);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    const snapshot = await getActiveProcessing();
    expect(snapshot.llm).toMatchObject({ trusted: true, active: 1 });
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('llm-running');
  });

  // Bypass probe: a FAILED read of the run count must not collapse into "zero
  // running" — that is exactly the value that would unlock the restart. This
  // guard is worthless unless it also fails without the fix in place.
  it('refuses to read a failed run-count read as an idle one', async () => {
    deps.runCount.mockRejectedValue(new Error('toolkit unavailable'));
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    const snapshot = await getActiveProcessing();
    expect(snapshot.llm).toMatchObject({ trusted: false, active: 0 });
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('llm-unreadable');
  });

  it('reports zero active runs and idle when nothing is tracked', async () => {
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    const snapshot = await getActiveProcessing();
    expect(snapshot.llm).toMatchObject({ trusted: true, active: 0 });
    expect(snapshot.activity.idle).toBe(true);
  });

  it('links run and render rows to the Shell session their harness runs in', async () => {
    deps.runCount.mockResolvedValue(1);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    deps.runSummaries.mockResolvedValue([{ runId: 'run-tui' }, { runId: 'run-api' }]);
    deps.shellSession.mockImplementation((id) => (id === 'run-tui' ? { sessionId: id, awaitingInput: true } : null));
    const { trackedRenderMap } = await import('./renderActivity.js');
    const slots = trackedRenderMap('test-harness', { noun: 'test run', link: () => '/test', shellSession: (_key, value) => value.runId });
    slots.set('job-1', { runId: 'run-tui' });
    slots.set('job-2', { runId: null });
    const snapshot = await getActiveProcessing();
    expect(snapshot.llm.runs).toEqual([
      { runId: 'run-tui', shell: { sessionId: 'run-tui', awaitingInput: true } },
      { runId: 'run-api' },
    ]);
    const rows = snapshot.renders.filter((render) => render.kind === 'test-harness');
    expect(rows).toEqual([
      expect.objectContaining({ to: '/test', shell: { sessionId: 'run-tui', awaitingInput: true } }),
      expect.not.objectContaining({ shell: expect.anything() }),
    ]);
    expect(rows[1]).not.toHaveProperty('shellSessionId');
  });

  it('lists running TUI agents with a live Shell session, by id only', async () => {
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(false);
    deps.retiredTrainer.mockResolvedValue(null);
    deps.agents.mockResolvedValue([
      { id: 'agent-1', status: 'running', taskId: 't1', metadata: { tuiSessionId: 'tui-1', taskDescription: 'private' } },
      { id: 'agent-2', status: 'running', taskId: 't2', metadata: { tuiSessionId: 'tui-gone' } },
      { id: 'agent-3', status: 'completed', taskId: 't3', metadata: { tuiSessionId: 'tui-1' } },
    ]);
    deps.shellSession.mockImplementation((id) => (id === 'tui-1' ? { sessionId: id, awaitingInput: false } : null));
    const snapshot = await getActiveProcessing();
    expect(snapshot.agents.sessions).toEqual([{ agentId: 'agent-1', shell: { sessionId: 'tui-1', awaitingInput: false } }]);
  });

  // Milder than the others: a killed backup wastes a snapshot rather than
  // losing work, but it still belongs in the same gate.
  it('blocks idle while a backup snapshot is running', async () => {
    deps.runCount.mockResolvedValue(0);
    deps.backupRunning.mockReturnValue(true);
    const snapshot = await getActiveProcessing();
    expect(snapshot.backup).toEqual({ inProgress: true });
    expect(snapshot.activity.idle).toBe(false);
    expect(snapshot.activity.blockers.map(b => b.kind)).toContain('backup-running');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeAgents,
  advanceAfterPlanStepSettled,
  advanceAfterSceneSettled,
  AGENT_RECORD_UNREADABLE,
  appendRunEvent,
  cleanupAgentWorktree,
  cleanupOrphanedAgents,
  completeAgentRun,
  completingAgents,
  getActiveAgentsFromRunner,
  getAgents,
  getProject,
  getTaskById,
  handleAgentCompletion,
  holdRecoveredRunnerOllamaWork,
  maintenance,
  markAgentComplete,
  pausedAgents,
  readAgentRecordOrUnreadable,
  readHostShutdownMarker,
  readRunnerCompletionReceipt,
  reconcileStaleAgentReservations,
  retireDeadAgent,
  runnerAgents,
  settleOrphanedCreativeDirectorRun,
  spawningTasks,
  updateRun,
  updateTask,
} from './agentManagement.testFixtures.js';

describe('cleanupOrphanedAgents — startup recovery coordination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
  });

  it('shares one in-flight sweep between concurrent startup callers', async () => {
    let releaseProbe;
    const probe = new Promise((resolve) => { releaseProbe = resolve; });
    getAgents.mockReturnValueOnce(probe);

    const first = cleanupOrphanedAgents();
    await Promise.resolve();
    const second = cleanupOrphanedAgents();

    expect(second).toBe(first);
    releaseProbe([]);
    await Promise.all([first, second]);
    expect(getAgents).toHaveBeenCalledTimes(1);
    expect(reconcileStaleAgentReservations).toHaveBeenCalledExactlyOnceWith({ agents: [] });
  });

  it('does not reap runner-owned agents while the runner probe is unavailable', async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-runner',
      status: 'running',
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner' },
    }]);
    getActiveAgentsFromRunner.mockRejectedValueOnce(new Error('runner is booting'));

    await cleanupOrphanedAgents();

    expect(markAgentComplete).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The sweep walks durable RECORDS, so it can never reach a `runnerAgents`
  // entry that has no record — and nothing else prunes that map. A phantom
  // adopted from the runner therefore survived until the process restarted,
  // over-protecting worktrees from the cleanup job and counting against the
  // update gate that blocks the very restart that would clear it.
  it('drops runner-agent tracking whose record is gone or finalized, keeping live and unknowable ones', async () => {
    // Dropped tracking must also release the in-flight Ollama hold (#17342).
    const ghostHold = vi.fn();
    const liveHold = vi.fn();
    runnerAgents.set('agent-ghost', { taskId: 'task-1', releaseOllamaWork: ghostHold });
    runnerAgents.set('agent-done', { taskId: 'task-1' });
    runnerAgents.set('agent-live', { taskId: 'task-1', releaseOllamaWork: liveHold });
    runnerAgents.set('agent-unreadable', { taskId: 'task-1' });
    readAgentRecordOrUnreadable.mockImplementation(async (id) => {
      if (id === 'agent-ghost') return null;
      if (id === 'agent-done') return { id, status: 'completed' };
      if (id === 'agent-unreadable') return AGENT_RECORD_UNREADABLE;
      return { id, status: 'running' };
    });

    try {
      await cleanupOrphanedAgents();
    } finally {
      // Back to the list-backed default the rest of the file relies on.
      readAgentRecordOrUnreadable.mockReset();
    }

    expect(runnerAgents.has('agent-ghost')).toBe(false);
    expect(runnerAgents.has('agent-done')).toBe(false);
    expect(runnerAgents.has('agent-live')).toBe(true);
    // A failed read proves nothing — dropping tracking on it would strand a run
    // whose completion event still has to land.
    expect(runnerAgents.has('agent-unreadable')).toBe(true);
    expect(ghostHold).toHaveBeenCalledTimes(1);
    expect(liveHold).not.toHaveBeenCalled();
    runnerAgents.clear();
  });

  it('treats a malformed runner probe as unavailable', async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-runner',
      status: 'running',
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner-tui' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce({ agents: [] });

    await cleanupOrphanedAgents();

    expect(markAgentComplete).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // A record is written before its spawn finishes. Retiring it then completes a
  // run that launches anyway, so its claim-ownership bind fails owner-not-running.
  it('does not reap a pid-less record that is still mid-spawn', async () => {
    getActiveAgentsFromRunner.mockResolvedValue([]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    const base = { status: 'running', taskId: 'task-1', metadata: {} };

    getAgents.mockResolvedValueOnce([{ ...base, id: 'agent-fresh', startedAt: new Date().toISOString() }]);
    await cleanupOrphanedAgents();
    expect(retireDeadAgent).not.toHaveBeenCalled();

    spawningTasks.add('task-1');
    getAgents.mockResolvedValueOnce([{ ...base, id: 'agent-spawning', startedAt: new Date(Date.now() - 120000).toISOString() }]);
    await cleanupOrphanedAgents();
    spawningTasks.delete('task-1');
    expect(retireDeadAgent).not.toHaveBeenCalled();

    getAgents.mockResolvedValueOnce([{ ...base, id: 'agent-old', startedAt: new Date(Date.now() - 120000).toISOString() }]);
    await cleanupOrphanedAgents();
    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({ agent: expect.objectContaining({ id: 'agent-old' }) }));
  });

  it('releases the maintenance reservation of every agent the sweep retires, task or not', async () => {
    getActiveAgentsFromRunner.mockResolvedValue([]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    const old = new Date(Date.now() - 120000).toISOString();
    getAgents.mockResolvedValueOnce([
      { id: 'agent-with-task', status: 'running', taskId: 'task-1', startedAt: old, metadata: {} },
      { id: 'agent-no-task', status: 'running', startedAt: old, metadata: {} },
    ]);
    maintenance.finishResource.mockClear();
    await cleanupOrphanedAgents();
    expect(retireDeadAgent).toHaveBeenCalledTimes(2);
    expect(maintenance.finishResource.mock.calls).toEqual([['agent', 'agent-with-task'], ['agent', 'agent-no-task']]);
    // Release follows the task settlement, as in a normal completion.
    expect(cleanupAgentWorktree.mock.invocationCallOrder[0]).toBeLessThan(maintenance.finishResource.mock.invocationCallOrder[0]);
  });

  it('finishes the sweep when a maintenance release fails', async () => {
    getActiveAgentsFromRunner.mockResolvedValue([]);
    const old = new Date(Date.now() - 120000).toISOString();
    getAgents.mockResolvedValueOnce([
      { id: 'agent-first', status: 'running', startedAt: old, metadata: {} },
      { id: 'agent-second', status: 'running', startedAt: old, metadata: {} },
    ]);
    maintenance.finishResource.mockClear();
    maintenance.finishResource.mockImplementationOnce(() => { throw new Error('Maintenance state needs recovery'); });
    await expect(cleanupOrphanedAgents()).resolves.toBe(2);
    // The failed release neither stops the next one nor the rest of the sweep.
    expect(maintenance.finishResource.mock.calls).toEqual([['agent', 'agent-first'], ['agent', 'agent-second']]);
  });

  it('reaps a durable running record whose runner listing is stale', async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-stale',
      status: 'running',
      pid: 2147483646,
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{
      id: 'agent-stale',
      pid: 2147483646,
      kind: 'cli',
      processActive: false,
      liveness: 'pid',
    }]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ id: 'agent-stale' }),
      success: false,
    }));
  });

  // The runner forgets an agent once it exits, so an exit inside a server
  // restart leaves only its on-disk receipt behind (#14261).
  describe('runner completion receipt', () => {
    const exitedRunnerAgent = {
      id: 'agent-exited',
      status: 'running',
      pid: 2147483646,
      taskId: 'task-1',
      startedAt: '2026-01-01T00:00:01.000Z',
      metadata: { useRunner: true, executionMode: 'runner' },
    };
    const sweep = async () => {
      getAgents.mockResolvedValueOnce([{ ...exitedRunnerAgent, metadata: { ...exitedRunnerAgent.metadata } }]);
      getActiveAgentsFromRunner.mockResolvedValueOnce([]);
      getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
      await cleanupOrphanedAgents();
    };
    const orphanCharges = () => updateTask.mock.calls.filter(([, update]) =>
      update?.metadata?.orphanRetryCount !== undefined || update?.metadata?.lastOrphanedAt !== undefined);

    it.each([
      [{ exitCode: 0, success: true, duration: 4200 }],
      [{ exitCode: 2, success: false, duration: 4200 }],
      [{ exitCode: 0, success: false, duration: 4200, fallbackAnalysis: { category: 'usage-limit' }, finalSummary: 'done', rawStreamTail: '{"type":"result"}' }],
    ])('finalizes through the normal completion path with the receipt verdict %o', async (receipt) => {
      readRunnerCompletionReceipt.mockResolvedValueOnce(receipt);

      await sweep();

      expect(readRunnerCompletionReceipt).toHaveBeenCalledWith('agent-exited', {
        taskId: 'task-1', startedAt: '2026-01-01T00:00:01.000Z',
      });
      expect(handleAgentCompletion).toHaveBeenCalledExactlyOnceWith('agent-exited', receipt.exitCode, receipt.success, 4200, receipt);
      expect(retireDeadAgent).not.toHaveBeenCalled();
      expect(orphanCharges()).toEqual([]);
      expect(appendRunEvent).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'run.orphan-recovered' }));
    });

    it('keeps orphan retirement when there is no usable receipt', async () => {
      readRunnerCompletionReceipt.mockResolvedValueOnce(null);

      await sweep();

      expect(handleAgentCompletion).not.toHaveBeenCalled();
      expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
        agent: expect.objectContaining({ id: 'agent-exited' }),
        success: false,
        exitCode: 1,
        category: 'orphaned',
      }));
    });

    it('never consults a receipt for a direct-mode record', async () => {
      getAgents.mockResolvedValueOnce([{ ...exitedRunnerAgent, metadata: {} }]);
      getActiveAgentsFromRunner.mockResolvedValueOnce([]);
      getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

      await cleanupOrphanedAgents();

      expect(readRunnerCompletionReceipt).not.toHaveBeenCalled();
      expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({ category: 'orphaned' }));
    });
  });

  // A hard kill (`pm2 restart`, SIGKILL, reboot) never reaches completion
  // cleanup, so this sweep is the path that retires the run — and a
  // worktree-less run executes in a REAL checkout (the PortOS repo or a managed
  // app's own), where a skipped sentinel is untracked dirt in the user's repo.
  //
  // Sentinel removal itself moved to the shared `retireDeadAgent` (#8440) and is
  // exercised for real (actual fs writes) in `agentCompletionCleanup.test.js` and
  // against the mocked leaf in `agentFinalization.retireDeadAgent.test.js`. This
  // suite's job is only to confirm the sweep hands `retireDeadAgent` the agent
  // whose metadata carries the workspace the sentinel lives in.
  it("hands the reaped agent's workspace to retireDeadAgent so its completion sentinel is removed", async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-stale',
      status: 'running',
      pid: 2147483646,
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner', workspacePath: '/example/workspace' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{
      id: 'agent-stale', pid: 2147483646, kind: 'cli', processActive: false, liveness: 'pid',
    }]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ id: 'agent-stale', metadata: expect.objectContaining({ workspacePath: '/example/workspace' }) }),
    }));
  });

  it('does not reap a live runner-owned TUI advertised via onExit liveness', async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-tui',
      status: 'running',
      pid: 0,
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner-tui' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{
      id: 'agent-tui',
      pid: 0,
      kind: 'tui',
      processActive: true,
      liveness: 'pty',
    }]);

    await cleanupOrphanedAgents();

    expect(markAgentComplete).not.toHaveBeenCalled();
  });

  // #17342: a still-live pid is re-synced, never left uncounted as Ollama work.
  describe('pid re-sync keeps the in-flight Ollama hold', () => {
    const liveRecord = () => ({
      id: 'agent-alive', status: 'running', pid: process.pid, taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner', providerId: 'claude-ollama' },
    });
    // Absent from the runner's listing, but this test process's own pid is alive.
    const staleListing = () => [];

    it('carries an existing hold over to the re-synced stub', async () => {
      const hold = vi.fn();
      runnerAgents.set('agent-alive', { taskId: 'task-1', releaseOllamaWork: hold });
      // The reverse pass keeps tracking that a live record backs.
      readAgentRecordOrUnreadable.mockResolvedValueOnce(liveRecord());
      getAgents.mockResolvedValueOnce([liveRecord()]);
      getActiveAgentsFromRunner.mockResolvedValueOnce(staleListing());

      await cleanupOrphanedAgents();

      expect(hold).not.toHaveBeenCalled();
      expect(holdRecoveredRunnerOllamaWork).not.toHaveBeenCalled();
      expect(runnerAgents.get('agent-alive')).toMatchObject({ pid: process.pid, releaseOllamaWork: hold });
      runnerAgents.clear();
    });

    it('returns its own hold when the entry gained one while it was being acquired', async () => {
      const ours = vi.fn();
      const theirs = vi.fn();
      runnerAgents.set('agent-alive', { taskId: 'task-1' });
      readAgentRecordOrUnreadable.mockResolvedValueOnce(liveRecord());
      holdRecoveredRunnerOllamaWork.mockImplementationOnce(async () => {
        runnerAgents.get('agent-alive').releaseOllamaWork = theirs;
        return ours;
      });
      getAgents.mockResolvedValueOnce([liveRecord()]);
      getActiveAgentsFromRunner.mockResolvedValueOnce(staleListing());

      await cleanupOrphanedAgents();

      expect(ours).toHaveBeenCalledTimes(1);
      expect(theirs).not.toHaveBeenCalled();
      expect(runnerAgents.get('agent-alive')?.releaseOllamaWork).toBe(theirs);
      runnerAgents.clear();
    });

    it('acquires a hold for an untracked live survivor', async () => {
      const hold = vi.fn();
      holdRecoveredRunnerOllamaWork.mockResolvedValueOnce(hold);
      getAgents.mockResolvedValueOnce([liveRecord()]);
      getActiveAgentsFromRunner.mockResolvedValueOnce(staleListing());

      await cleanupOrphanedAgents();

      expect(holdRecoveredRunnerOllamaWork).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-alive' }));
      expect(runnerAgents.get('agent-alive')?.releaseOllamaWork).toBe(hold);
      runnerAgents.clear();
    });
  });

  it('reaps a stale listing even if runnerAgents already adopted the id', async () => {
    const staleHold = vi.fn();
    runnerAgents.set('agent-stale', { taskId: 'task-1', releaseOllamaWork: staleHold });
    getAgents.mockResolvedValueOnce([{
      id: 'agent-stale',
      status: 'running',
      pid: 2147483646,
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{
      id: 'agent-stale',
      pid: 2147483646,
      kind: 'cli',
      processActive: false,
      liveness: 'pid',
    }]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ id: 'agent-stale' }),
      success: false,
    }));
    expect(runnerAgents.has('agent-stale')).toBe(false);
    expect(staleHold).toHaveBeenCalledTimes(1);
  });

  it('preserves the blocked task and worktree after retiring a run with a held outcome', async () => {
    getAgents.mockResolvedValueOnce([{ id: 'agent-held', status: 'running', pid: 2147483646,
      taskId: 'task-held', metadata: { useRunner: true, executionMode: 'runner' } }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{ id: 'agent-held', pid: 2147483646,
      kind: 'cli', processActive: false, liveness: 'pid' }]);
    getTaskById.mockResolvedValue({ id: 'task-held', taskType: 'user', status: 'in_progress', metadata: {} });
    retireDeadAgent.mockResolvedValueOnce({ success: false, deliveryHeld: true,
      taskOutcome: { status: 'blocked', reason: 'Invented prerequisite.' } });
    await cleanupOrphanedAgents();
    expect(retireDeadAgent).toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('does not reap a pre-fix Windows TUI whose processActive is a pid-0 artifact', async () => {
    getAgents.mockResolvedValueOnce([{
      id: 'agent-tui-old',
      status: 'running',
      pid: 0,
      taskId: 'task-1',
      metadata: { useRunner: true, executionMode: 'runner-tui' },
    }]);
    getActiveAgentsFromRunner.mockResolvedValueOnce([{
      id: 'agent-tui-old',
      pid: 0,
      kind: 'tui',
      processActive: false,
    }]);

    await cleanupOrphanedAgents();

    expect(markAgentComplete).not.toHaveBeenCalled();
  });
});

// The sweep is the only reaper (#18637): boot, the health check, every agent
// list read and "Run now" call it. Its liveness predicate is therefore the one
// thing standing between a live agent and a terminal record.
describe('cleanupOrphanedAgents — the one reaper judges live state (#18637)', () => {
  const DEAD_PID = 2147483646;
  const old = () => new Date(Date.now() - 120000).toISOString();
  const task = { id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} };
  const retiredIds = () => retireDeadAgent.mock.calls.map(([{ agent }]) => agent.id);

  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    spawningTasks.clear();
    completingAgents.clear();
    getActiveAgentsFromRunner.mockResolvedValue([]);
    getTaskById.mockResolvedValue(task);
  });
  afterEach(() => {
    activeAgents.clear();
    runnerAgents.clear();
    spawningTasks.clear();
    completingAgents.clear();
    readAgentRecordOrUnreadable.mockReset();
    retireDeadAgent.mockReset().mockResolvedValue({ success: false });
  });

  // One fixture per guard, each a record the sweep WOULD retire (dead or absent
  // pid, past the spawn grace) were its guard not held. The second sweep, with
  // every guard released, retires all of them: the bypass probe that keeps
  // these from passing on a sweep that retires nothing at all.
  it('retires nothing a guard still owns, then every one of them once the guards release', async () => {
    const records = [
      { id: 'agent-handle', status: 'running', pid: DEAD_PID, startedAt: old(), metadata: {} },
      { id: 'agent-spawning', status: 'running', taskId: 'task-spawning', startedAt: old(), metadata: {} },
      { id: 'agent-completing', status: 'running', pid: DEAD_PID, startedAt: old(), metadata: { useRunner: true, executionMode: 'runner' } },
      { id: 'agent-tui', status: 'running', pid: 0, startedAt: old(), metadata: { useRunner: true, executionMode: 'runner-tui' } },
      { id: 'agent-young', status: 'running', startedAt: new Date().toISOString(), metadata: {} },
    ];
    getAgents.mockResolvedValue(records);
    activeAgents.set('agent-handle', {});
    spawningTasks.add('task-spawning');
    completingAgents.add('agent-completing');
    getActiveAgentsFromRunner.mockResolvedValue([{ id: 'agent-tui', pid: 0, kind: 'tui', processActive: true, liveness: 'pty' }]);

    expect(await cleanupOrphanedAgents()).toBe(0);
    expect(retireDeadAgent).not.toHaveBeenCalled();
    expect(handleAgentCompletion).not.toHaveBeenCalled();
    expect(appendRunEvent).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'run.orphan-recovered' }));

    activeAgents.clear();
    spawningTasks.clear();
    completingAgents.clear();
    getActiveAgentsFromRunner.mockResolvedValue([]);
    getAgents.mockResolvedValue(records.map(record => record.id === 'agent-young' ? { ...record, startedAt: old() } : record));

    expect(await cleanupOrphanedAgents()).toBe(5);
    expect(retiredIds()).toEqual(['agent-handle', 'agent-spawning', 'agent-completing', 'agent-tui', 'agent-young']);
  });

  // The list is read once; each retirement then awaits forge, git and hooks. A
  // runner spawn that finishes in that time has left `spawningTasks` and is in
  // neither in-process map, so only its recorded pid says it is alive — and the
  // listed copy predates that pid.
  it('does not retire a record whose spawn recorded a live pid after the list was read', async () => {
    const listed = { id: 'agent-late', status: 'running', taskId: 'task-1', startedAt: old(), metadata: { useRunner: true, executionMode: 'runner' } };
    getAgents.mockResolvedValue([listed]);
    readAgentRecordOrUnreadable.mockResolvedValue({ ...listed, pid: process.pid });

    expect(await cleanupOrphanedAgents()).toBe(0);

    expect(retireDeadAgent).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    // The live pid is re-adopted, exactly as for a restart survivor.
    expect(runnerAgents.get('agent-late')).toMatchObject({ pid: process.pid, taskId: 'task-1' });

    // Bypass probe: the same listed copy, with no pid ever recorded, is dead.
    runnerAgents.clear();
    readAgentRecordOrUnreadable.mockResolvedValue(listed);
    expect(await cleanupOrphanedAgents()).toBe(1);
    expect(retiredIds()).toEqual(['agent-late']);
  });

  // A slow retirement ahead of it gives a second record time to finish for
  // real. Retiring it anyway re-runs its output hook, rewrites its run record
  // as a failure and charges its task an orphan retry.
  it('leaves a run that completed while an earlier record was being retired', async () => {
    const store = new Map([
      ['agent-dead', { id: 'agent-dead', status: 'running', pid: DEAD_PID, taskId: 'task-1', startedAt: old(), metadata: {} }],
      ['agent-finished', { id: 'agent-finished', status: 'running', pid: DEAD_PID, taskId: 'task-2', startedAt: old(), metadata: { isWorktree: true } }],
    ]);
    getAgents.mockResolvedValue([...store.values()]);
    readAgentRecordOrUnreadable.mockImplementation(async (id) => store.get(id) ?? null);
    retireDeadAgent.mockImplementation(async ({ agent }) => {
      store.set(agent.id, { ...agent, status: 'completed' });
      // Its own completion lands while this retirement is still awaiting.
      store.set('agent-finished', { ...store.get('agent-finished'), status: 'completed', result: { success: true } });
      return { success: false };
    });

    expect(await cleanupOrphanedAgents()).toBe(1);

    expect(retiredIds()).toEqual(['agent-dead']);
    expect(appendRunEvent.mock.calls.filter(([event]) => event.kind === 'run.orphan-recovered').map(([event]) => event.agentId)).toEqual(['agent-dead']);
    expect(cleanupAgentWorktree.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-dead']);
    expect(store.get('agent-finished').result).toEqual({ success: true });
  });

  it('retires a dead record exactly once across repeated sweeps', async () => {
    const store = new Map([['agent-dead', { id: 'agent-dead', status: 'running', pid: DEAD_PID, taskId: 'task-1', startedAt: old(), metadata: {} }]]);
    getAgents.mockImplementation(async () => [...store.values()]);
    retireDeadAgent.mockImplementation(async ({ agent }) => {
      store.set(agent.id, { ...agent, status: 'completed' });
      return { success: false };
    });

    expect(await cleanupOrphanedAgents()).toBe(1);
    expect(await cleanupOrphanedAgents()).toBe(0);
    expect(await cleanupOrphanedAgents()).toBe(0);

    expect(retiredIds()).toEqual(['agent-dead']);
  });

  it('leaves a record it cannot re-read, since a failed read proves nothing', async () => {
    getAgents.mockResolvedValue([{ id: 'agent-unreadable', status: 'running', pid: DEAD_PID, taskId: 'task-1', startedAt: old(), metadata: {} }]);
    readAgentRecordOrUnreadable.mockResolvedValue(AGENT_RECORD_UNREADABLE);

    expect(await cleanupOrphanedAgents()).toBe(0);

    expect(retireDeadAgent).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  // The pid is written only after a successful spawn. A recorded 0 is a Windows
  // ConPTY process that did start.
  it.each([
    ['no pid was ever recorded', {}, /^Agent never started — no process was ever launched/],
    ['the recorded pid is gone', { pid: DEAD_PID }, /^Agent process terminated unexpectedly$/],
    ['the recorded pid is an unusable 0', { pid: 0 }, /^Agent process terminated unexpectedly$/],
  ])('names the failure for what it was when %s', async (_label, pid, message) => {
    getAgents.mockResolvedValue([{ id: 'agent-dead', status: 'running', taskId: 'task-1', startedAt: old(), metadata: {}, ...pid }]);

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      errorMessage: expect.stringMatching(message), category: 'orphaned', exitCode: 1, success: false,
    }));
  });
});

describe('settleOrphanedCreativeDirectorRun — reap a dead CD agent run (#2705)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fails the run AND retires the task (so handleOrphanedTask skips it), then advances the plan', async () => {
    // Directive project → the deduped plan-advance loop re-dispatches.
    getProject.mockResolvedValueOnce({ id: 'cd-p1', status: 'planning', directive: { goal: 'x' } });
    const task = {
      id: 'cd-cd-p1-plan-abc',
      metadata: { creativeDirector: { projectId: 'cd-p1', runId: 'run-abc', kind: 'plan', sceneId: null } },
    };
    const settled = await settleOrphanedCreativeDirectorRun(task);
    expect(settled).toBe(true);
    // (1) run failed with an orphan reason
    expect(updateRun).toHaveBeenCalledWith(
      'cd-p1',
      'run-abc',
      expect.objectContaining({ status: 'failed', failureReason: expect.stringContaining('orphaned') }),
    );
    // (2) task retired to `completed` — the boot-race fix: handleOrphanedTask skips completed tasks
    expect(updateTask).toHaveBeenCalledWith(
      'cd-cd-p1-plan-abc',
      expect.objectContaining({ status: 'completed' }),
      'internal',
    );
    // (3) re-dispatch via the deduped advance loop, not raw task respawn
    expect(advanceAfterPlanStepSettled).toHaveBeenCalledWith('cd-p1');
    expect(advanceAfterSceneSettled).not.toHaveBeenCalled();
  });

  it('uses the scene-advance loop for a legacy (non-directive) project', async () => {
    getProject.mockResolvedValueOnce({ id: 'cd-p2', status: 'rendering', directive: null });
    await settleOrphanedCreativeDirectorRun({
      id: 'cd-cd-p2-evaluate-x',
      metadata: { creativeDirector: { projectId: 'cd-p2', runId: 'run-xyz', kind: 'evaluate', sceneId: 's1' } },
    });
    expect(advanceAfterSceneSettled).toHaveBeenCalledWith('cd-p2');
    expect(advanceAfterPlanStepSettled).not.toHaveBeenCalled();
  });

  it('does NOT re-dispatch a paused or failed project', async () => {
    getProject.mockResolvedValueOnce({ id: 'cd-p3', status: 'paused', directive: { goal: 'x' } });
    await settleOrphanedCreativeDirectorRun({
      id: 'cd-cd-p3-plan-z',
      metadata: { creativeDirector: { projectId: 'cd-p3', runId: 'run-z', kind: 'plan' } },
    });
    // still failed the run + retired the task, but no advance for a paused project
    expect(updateRun).toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('cd-cd-p3-plan-z', expect.objectContaining({ status: 'completed' }), 'internal');
    expect(advanceAfterPlanStepSettled).not.toHaveBeenCalled();
    expect(advanceAfterSceneSettled).not.toHaveBeenCalled();
  });

  it('is a no-op (no updateRun/updateTask) for a non-CD task or a CD task missing projectId/runId', async () => {
    expect(await settleOrphanedCreativeDirectorRun({ id: 't', metadata: {} })).toBe(false);
    expect(await settleOrphanedCreativeDirectorRun(null)).toBe(false);
    // metadata present but incomplete — must not settle a run it can't identify.
    expect(await settleOrphanedCreativeDirectorRun({ metadata: { creativeDirector: { projectId: 'cd-p1' } } })).toBe(false);
    expect(updateRun).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
});

// ─── Stranded paused records ──────────────────────────────────────────────────
//
// A pause is TWO halves: the agent record says `paused`, and its task holds the
// matching pause. Plenty of paths take the task half back without knowing about the
// agent — a dedupe revive, an autopilot re-dispatch, a cooldown expiry, a human
// unblocking it. Each left the record in `paused` forever, and because a stale pause
// reads as spent, the next resume click queued a duplicate task on a second agent.
describe('the sweep retires paused records whose task moved on', () => {
  const OLD_PAUSE = new Date('2026-08-10T00:00:00.000Z').toISOString();
  const pausedAgent = {
    id: 'agent-paused-9', status: 'paused', taskId: 'task-9', pausedAt: OLD_PAUSE, metadata: { runId: 'run-swept' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([pausedAgent]);
    readHostShutdownMarker.mockResolvedValue(null);
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
  });

  const livePause = {
    id: 'task-9', taskType: 'user', status: 'blocked',
    metadata: { blockedCategory: 'agent-paused', pausedAgentId: 'agent-paused-9' },
  };

  // Same staleness as the running pass: the list predates every retirement the
  // sweep awaited, and a resume in that time has already retired this record.
  it('leaves a pause that was resumed after the list was read', async () => {
    getTaskById.mockResolvedValue({ ...livePause, status: 'in_progress', metadata: {} });
    readAgentRecordOrUnreadable.mockResolvedValueOnce({ ...pausedAgent, status: 'completed' });
    await cleanupOrphanedAgents();
    expect(completeAgentRun).not.toHaveBeenCalled();
    expect(markAgentComplete).not.toHaveBeenCalled();
  });

  it('leaves a live pause alone — a user may resume it days later', async () => {
    getTaskById.mockResolvedValue(livePause);
    await cleanupOrphanedAgents();
    expect(markAgentComplete).not.toHaveBeenCalled();
  });

  it.each([
    ['the task is running again', { ...livePause, status: 'in_progress', metadata: {} }],
    ['a later agent owns the pause', { ...livePause, metadata: { blockedCategory: 'agent-paused', pausedAgentId: 'agent-other' } }],
    ['the task was deleted', null],
  ])('retires the record when %s', async (_label, task) => {
    getTaskById.mockResolvedValue(task);
    await cleanupOrphanedAgents();
    expect(completeAgentRun).toHaveBeenCalledWith('run-swept', '', 143, 0, expect.objectContaining({ category: 'interrupted' }), false, null, { endedAt: OLD_PAUSE });
    expect(completeAgentRun.mock.invocationCallOrder[0]).toBeLessThan(markAgentComplete.mock.invocationCallOrder[0]);
    // `resumed: true` for the same reason resumeAgent uses it — this run has no
    // verdict of its own, so charging it an error invents a failure.
    expect(markAgentComplete).toHaveBeenCalledWith('agent-paused-9', expect.objectContaining({
      success: false, resumed: true, error: expect.stringContaining('Pause retired'),
    }));
  });

  it('leaves a just-paused record alone — markAgentPaused writes the agent before the task', async () => {
    getAgents.mockResolvedValue([{ ...pausedAgent, pausedAt: new Date().toISOString() }]);
    getTaskById.mockResolvedValue({ id: 'task-9', taskType: 'user', status: 'in_progress', metadata: {} });
    await cleanupOrphanedAgents();
    expect(markAgentComplete).not.toHaveBeenCalled();
  });

  it('leaves a paused record with no task alone — nothing proves the pause is spent', async () => {
    getAgents.mockResolvedValue([{ ...pausedAgent, taskId: null }]);
    await cleanupOrphanedAgents();
    expect(getTaskById).not.toHaveBeenCalled();
    expect(markAgentComplete).not.toHaveBeenCalled();
  });
});

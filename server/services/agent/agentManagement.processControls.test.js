import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeAgents,
  addTask,
  completeAgentRun,
  appendRunEvent,
  ChildProcess,
  consumePausedAgentExit,
  emitLog,
  EventEmitter,
  execMock,
  fakeChildProcess,
  flushRunnerOutputBatcher,
  forceSpawnTask,
  getAgentProcessStats,
  getAgentRecord,
  getAgents,
  getTaskById,
  killAgent,
  killAgentViaRunner,
  maintenance,
  markAgentComplete,
  pauseAgent,
  pauseAgentViaRunner,
  pausedAgents,
  pinPlatform,
  relaunchAgent,
  reviveBlockedTask,
  runnerAgents,
  shellService,
  taskkillMock,
  updateAgent,
  updateTask,
  userTerminatedAgents,
} from './agentManagement.testFixtures.js';

describe('pauseAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
  });

  it('marks a direct agent paused, blocks the task as agent-paused, and signals SIGTERM', async () => {
    const kill = vi.fn();
    activeAgents.set('agent-1', {
      process: fakeChildProcess(kill),
      taskId: 'task-1',
      runId: 'run-1',
      pid: 123,
      workspacePath: '/repo/worktree'
    });
    getTaskById.mockResolvedValue({
      id: 'task-1',
      taskType: 'user',
      description: 'Do work',
      metadata: { openPR: true }
    });

    const result = await pauseAgent('agent-1', 'billing window');

    expect(result).toMatchObject({ success: true, agentId: 'agent-1', mode: 'direct' });
    expect(updateAgent).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      status: 'paused',
      metadata: expect.objectContaining({ phase: 'paused', pauseReason: 'billing window' })
    }));
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({
      status: 'blocked',
      metadata: expect.objectContaining({
        blockedCategory: 'agent-paused',
        pausedAgentId: 'agent-1',
        resumeWorkspacePath: '/repo/worktree',
        resumeRunId: 'run-1'
      })
    }), 'user');
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(pausedAgents.has('agent-1')).toBe(true);
    expect(emitLog).toHaveBeenCalledWith('info', '⏸️ Paused agent agent-1 (reason: 14 chars)', { agentId: 'agent-1', reasonLength: 14 });
    expect(JSON.stringify(emitLog.mock.calls)).not.toContain('billing window');
    clearTimeout(activeAgents.get('agent-1')?.killTimer);
  });

  it('omits reasonLength from emitLog when no pause reason is provided', async () => {
    const kill = vi.fn();
    activeAgents.set('agent-no-reason', {
      process: fakeChildProcess(kill),
      taskId: 'task-nr',
      runId: 'run-nr',
      pid: 456,
      workspacePath: '/repo/worktree'
    });
    getTaskById.mockResolvedValue({
      id: 'task-nr',
      taskType: 'user',
      description: 'Do work',
      metadata: {}
    });

    await pauseAgent('agent-no-reason');

    expect(emitLog).toHaveBeenCalledWith('info', '⏸️ Paused agent agent-no-reason', { agentId: 'agent-no-reason' });
    clearTimeout(activeAgents.get('agent-no-reason')?.killTimer);
  });
});

// ─── getAgentProcessStats — Windows tasklist telemetry ───────────────────────
// Drives the real exported function with a mocked `exec` (callback contract, so
// `promisify(exec)` resolves `{ stdout }`) and a temporary win32 platform.

describe('getAgentProcessStats — Windows tasklist parsing', () => {
  let restorePlatform;
  const statsFor = async (stdout, pid = 12345) => {
    execMock.mockImplementation((_cmd, cb) => cb(null, { stdout, stderr: '' }));
    activeAgents.set('agent-1', { pid });
    return getAgentProcessStats('agent-1');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    restorePlatform = pinPlatform('win32');
  });

  afterEach(() => {
    restorePlatform();
    activeAgents.clear();
  });

  it('extracts pid and memory from a typical tasklist row', async () => {
    const result = await statsFor('"node.exe","12345","Console","1","82,156 K"\r\n');
    expect(execMock.mock.calls[0][0]).toBe('tasklist /FI "PID eq 12345" /FO CSV /NH');
    expect(result).toEqual({
      active: true, agentId: 'agent-1', pid: 12345, cpu: 0,
      memoryKb: 82156, memoryMb: 80.2, state: 'running'
    });
  });

  it('keeps commas and spaces inside a quoted image name from shifting columns', async () => {
    const result = await statsFor('"My, App Service.exe","4321","Services","0","10,240 K"', 4321);
    expect(result).toMatchObject({ pid: 4321, memoryKb: 10240, memoryMb: 10, state: 'running' });
  });

  it('strips every thousands separator from large memory values', async () => {
    const result = await statsFor('"node.exe","55555","Console","1","1,024,768 K"', 55555);
    expect(result).toMatchObject({ pid: 55555, memoryKb: 1024768 });
  });

  it('falls back to unknown state when the row has fewer than 5 fields', async () => {
    const result = await statsFor('"node.exe","12345"');
    expect(result).toEqual({
      active: true, agentId: 'agent-1', pid: 12345, cpu: 0,
      memoryKb: 0, memoryMb: 0, state: 'unknown'
    });
  });

  it('reports a dead process when tasklist prints nothing', async () => {
    const result = await statsFor('');
    expect(result).toMatchObject({ active: false, pid: 12345, state: 'dead' });
  });
});

// ─── pauseAgent — runner branch ──────────────────────────────────────────────

describe('pauseAgent — runner branch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
  });

  it('success path: persists pause, removes agent from runnerAgents, returns mode=runner', async () => {
    runnerAgents.set('runner-agent-1', {
      taskId: 'task-r1',
      task: { id: 'task-r1', taskType: 'user', description: 'Runner task', metadata: {} },
      workspacePath: '/repo/worktree-r1',
      runId: 'run-r1'
    });
    getTaskById.mockResolvedValue({
      id: 'task-r1',
      taskType: 'user',
      description: 'Runner task',
      metadata: {}
    });
    pauseAgentViaRunner.mockImplementationOnce(async (agentId) => {
      expect(pausedAgents.has(agentId)).toBe(true);
      return { success: true };
    });

    const result = await pauseAgent('runner-agent-1', 'cost limit');

    expect(result).toMatchObject({ success: true, agentId: 'runner-agent-1', mode: 'runner' });
    expect(pauseAgentViaRunner).toHaveBeenCalledWith('runner-agent-1', 'cost limit');
    expect(runnerAgents.has('runner-agent-1')).toBe(false);
    expect(pausedAgents.has('runner-agent-1')).toBe(true);
    expect(updateAgent).toHaveBeenCalledWith('runner-agent-1', expect.objectContaining({
      status: 'paused',
      metadata: expect.objectContaining({ phase: 'paused', pauseReason: 'cost limit' })
    }));
    expect(updateTask).toHaveBeenCalledWith('task-r1', expect.objectContaining({
      status: 'blocked',
      metadata: expect.objectContaining({
        blockedCategory: 'agent-paused',
        pausedAgentId: 'runner-agent-1'
      })
    }), 'user');
    expect(emitLog).toHaveBeenCalledWith('info', '⏸️ Paused runner agent runner-agent-1 (reason: 10 chars)', { agentId: 'runner-agent-1', reasonLength: 10 });
    expect(JSON.stringify(emitLog.mock.calls)).not.toContain('cost limit');
  });

  it('failure path: pauseAgentViaRunner rejects → throws, pausedAgents rolled back, runnerAgents intact', async () => {
    runnerAgents.set('runner-agent-2', {
      taskId: 'task-r2',
      task: { id: 'task-r2', taskType: 'user', description: 'Runner task 2', metadata: {} },
      workspacePath: '/repo/worktree-r2'
    });
    pauseAgentViaRunner.mockResolvedValue({ success: false, error: 'runner unreachable' });

    await expect(pauseAgent('runner-agent-2', 'test-pause')).rejects.toMatchObject({
      message: 'runner unreachable',
      status: 500,
      code: 'AGENT_PAUSE_FAILED',
    });
    // pausedAgents must be rolled back when runner call fails
    expect(pausedAgents.has('runner-agent-2')).toBe(false);
    // runnerAgents must still contain the agent (not prematurely deleted)
    expect(runnerAgents.has('runner-agent-2')).toBe(true);
  });

  it('runner 404: a genuine runner-side 404 stays NOT_FOUND (not remapped to 500)', async () => {
    runnerAgents.set('runner-agent-3', {
      taskId: 'task-r3',
      task: { id: 'task-r3', taskType: 'user', description: 'Runner task 3', metadata: {} },
      workspacePath: '/repo/worktree-r3'
    });
    // pauseAgentViaRunner rejects with a status-carrying Error (runner restarted
    // out of sync with runnerAgents), which must be preserved as a 404.
    pauseAgentViaRunner.mockRejectedValue(
      Object.assign(new Error('Agent not found'), { status: 404 }),
    );

    await expect(pauseAgent('runner-agent-3', 'test-pause')).rejects.toMatchObject({
      message: 'Agent not found',
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(pausedAgents.has('runner-agent-3')).toBe(false);
    expect(runnerAgents.has('runner-agent-3')).toBe(true);
  });
});

// ─── pauseAgent — TUI branch ─────────────────────────────────────────────────

describe('pauseAgent — TUI branch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends ESC to the TUI session and schedules a delayed killSession', async () => {
    const sessionId = 'tui-session-99';
    activeAgents.set('tui-agent-1', {
      process: fakeChildProcess(),
      taskId: 'task-tui-1',
      tuiSessionId: sessionId,
      runId: 'run-tui-1',
      pid: 999,
      workspacePath: '/repo/worktree-tui'
    });
    getTaskById.mockResolvedValue({
      id: 'task-tui-1',
      taskType: 'user',
      description: 'TUI task',
      metadata: {}
    });

    const result = await pauseAgent('tui-agent-1', 'user request');

    expect(result).toMatchObject({ success: true, agentId: 'tui-agent-1', mode: 'tui' });
    // ESC written immediately
    expect(shellService.writeToSession).toHaveBeenCalledWith(sessionId, '\x1b');
    // killSession not yet called (scheduled with 250ms delay)
    expect(shellService.killSession).not.toHaveBeenCalled();

    // Advance past the 250ms delay; agent is still in activeAgents at this point
    vi.advanceTimersByTime(300);

    expect(shellService.killSession).toHaveBeenCalledWith(sessionId);
  });

  it('does NOT call process.kill (SIGTERM) for a TUI agent', async () => {
    const kill = vi.fn();
    activeAgents.set('tui-agent-2', {
      process: fakeChildProcess(kill),
      taskId: 'task-tui-2',
      tuiSessionId: 'tui-session-100',
      pid: 888,
      workspacePath: '/repo/worktree-tui2'
    });
    getTaskById.mockResolvedValue({
      id: 'task-tui-2',
      taskType: 'user',
      description: 'TUI task 2',
      metadata: {}
    });

    await pauseAgent('tui-agent-2');

    expect(kill).not.toHaveBeenCalled();
  });
});

// ─── pauseAgent — not found ───────────────────────────────────────────────────

describe('pauseAgent — agent not found', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
  });

  it('throws a 404 ServerError when agent is not in activeAgents or runnerAgents', async () => {
    await expect(pauseAgent('nonexistent-agent')).rejects.toMatchObject({
      message: 'Agent not found or not running',
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

// ─── relaunchAgent ────────────────────────────────────────────────────────────
//
// The stall this exists for: a RUNNING agent whose CLI is parked on a provider
// usage limit. Kill loses the worktree, Pause leaves the task parked — the
// recovery is "same task, different provider", which is a pause and a resume
// glued together. These lock the two things the gluing can get wrong: dropping
// the overrides, and resuming before the stopped process is actually gone.

describe('relaunchAgent — moves a running agent\'s task onto another provider', () => {
  const LIVE_AGENT = {
    id: 'agent-live-1',
    taskId: 'task-abc',
    metadata: { taskType: 'user', provider: 'claude', model: 'claude-opus-5' },
  };
  const PAUSED_TASK = {
    id: 'task-abc',
    taskType: 'user',
    description: 'Do the thing',
    status: 'blocked',
    metadata: {
      blockedCategory: 'agent-paused',
      pausedAgentId: 'agent-live-1',
      pausedAt: '2026-08-10T00:00:00.000Z',
      context: 'original context',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
    // The record flips through the same write production makes: markAgentPaused's
    // `updateAgent`. Hard-coding `paused` from the first read would let a relaunch
    // that never actually paused still pass.
    let paused = false;
    updateAgent.mockImplementation(async (_id, patch) => { if (patch?.status === 'paused') paused = true; });
    getAgentRecord.mockImplementation(async () => ({ ...LIVE_AGENT, status: paused ? 'paused' : 'running' }));
    getTaskById.mockResolvedValue(PAUSED_TASK);
    reviveBlockedTask.mockResolvedValue({ metadata: {} });
    forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-abc' });
    getAgents.mockResolvedValue([]);
  });

  it('requeues the SAME task with the new provider/model/effort — no second task', async () => {
    runnerAgents.set('agent-live-1', { taskId: 'task-abc', runId: 'run-1' });
    pauseAgentViaRunner.mockResolvedValue({ success: true });

    const result = await relaunchAgent('agent-live-1', {
      provider: 'codex', model: 'gpt-5', effort: 'high',
    });

    expect(result).toMatchObject({ success: true, taskId: 'task-abc', mode: 'requeued', relaunched: true });
    expect(addTask).not.toHaveBeenCalled();
    expect(reviveBlockedTask.mock.calls[0][1].metadata).toMatchObject({
      provider: 'codex', model: 'gpt-5', effort: 'high',
    });
  });

  it('waits for the stopped process to leave activeAgents before requeueing', async () => {
    // The close handler consumes the `pausedAgents` flag and drops the
    // `activeAgents` entry together. resumeAgent deletes that flag, so requeueing
    // before the exit lands leaves the close handler treating the exit as a
    // completion — which cleans up the worktree the relaunched task points at.
    activeAgents.set('agent-live-1', { process: fakeChildProcess(), taskId: 'task-abc' });
    let stillLiveAtRequeue = null;
    reviveBlockedTask.mockImplementation(async () => {
      stillLiveAtRequeue = activeAgents.has('agent-live-1');
      return { metadata: {} };
    });
    setTimeout(() => {
      // Through the real close-handler door, not a hand-rolled map delete: that
      // consumer is what releases the waiter, so a test that deleted the entries
      // itself would pass against a relaunch that never waited at all.
      consumePausedAgentExit('agent-live-1');
      activeAgents.delete('agent-live-1');
    }, 150);

    await relaunchAgent('agent-live-1', { provider: 'codex' });

    expect(stillLiveAtRequeue).toBe(false);
  });

  it('preserves the pause and worktree hold when process exit has not arrived', async () => {
    vi.useFakeTimers();
    try {
      activeAgents.set('agent-live-1', { process: fakeChildProcess(), taskId: 'task-abc' });
      const result = expect(relaunchAgent('agent-live-1', { provider: 'codex' }))
        .rejects.toMatchObject({ status: 409, code: 'AGENT_EXIT_PENDING' });
      await vi.advanceTimersByTimeAsync(25000);
      await result;
      expect(pausedAgents.has('agent-live-1')).toBe(true);
      expect(activeAgents.has('agent-live-1')).toBe(true);
      expect(reviveBlockedTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the model pinned to the provider it is moving off', async () => {
    // The whole point of a relaunch is leaving a provider that stopped answering.
    // `selectModelForTask` hands `metadata.model` to the CLI verbatim, so carrying
    // the old provider's model across would make the requeued run die on its first
    // spawn — the failure the relaunch was supposed to end.
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      metadata: { ...PAUSED_TASK.metadata, provider: 'claude', model: 'claude-opus-5', effort: 'high' },
    });
    runnerAgents.set('agent-live-1', { taskId: 'task-abc', runId: 'run-1' });
    pauseAgentViaRunner.mockResolvedValue({ success: true });

    await relaunchAgent('agent-live-1', { provider: 'codex' });

    const { metadata } = reviveBlockedTask.mock.calls[0][1];
    expect(metadata.provider).toBe('codex');
    expect(metadata.model).toBe('');
    expect(metadata.effort).toBe('');
  });

  it('leaves the model alone when the provider is unchanged — blank still means unchanged there', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      metadata: { ...PAUSED_TASK.metadata, provider: 'claude', model: 'claude-opus-5' },
    });
    runnerAgents.set('agent-live-1', { taskId: 'task-abc', runId: 'run-1' });
    pauseAgentViaRunner.mockResolvedValue({ success: true });

    await relaunchAgent('agent-live-1', { provider: 'claude', effort: 'max' });

    const { metadata } = reviveBlockedTask.mock.calls[0][1];
    expect(metadata).not.toHaveProperty('model');
    expect(metadata.effort).toBe('max');
  });

  // Relaunch is a pause plus a resume, so the immediate dispatch is inherited from
  // `resumeAgent` rather than repeated here (its own refusal/race handling is
  // covered in the resume suite above). This locks the inheritance: a relaunch that
  // stopped passing the dispatch outcome through would silently go back to leaving
  // the task pending for a user to run by hand.
  it('starts the requeued task and passes the dispatch outcome through', async () => {
    runnerAgents.set('agent-live-1', { taskId: 'task-abc', runId: 'run-1' });
    pauseAgentViaRunner.mockResolvedValue({ success: true });

    const result = await relaunchAgent('agent-live-1', { provider: 'codex' });

    expect(forceSpawnTask).toHaveBeenCalledWith('task-abc');
    expect(result).toMatchObject({ relaunched: true, spawned: true, spawnHold: null });
  });

  it('refuses an agent that is not running, and one that does not exist', async () => {
    getAgentRecord.mockResolvedValue({ ...LIVE_AGENT, status: 'completed' });
    await expect(relaunchAgent('agent-live-1')).rejects.toMatchObject({
      status: 409, code: 'AGENT_NOT_RUNNING',
    });
    expect(reviveBlockedTask).not.toHaveBeenCalled();

    getAgentRecord.mockResolvedValue(null);
    await expect(relaunchAgent('nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

// ─── Lifecycle ledger — pause / interruption boundaries (#4540) ──────────────

describe('lifecycle ledger — pause and interruption', () => {
  const ledgerCalls = (kind) => appendRunEvent.mock.calls.map(([e]) => e).filter((e) => e.kind === kind);

  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    runnerAgents.clear();
    pausedAgents.clear();
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', description: 'Do work', metadata: {} });
  });

  it('records a pause once, stamped with the same instant the agent record gets', async () => {
    // markAgentPaused is the single chokepoint both pause arms funnel through,
    // and `at: pausedAt` is what makes a retried persist file one paused event
    // instead of two.
    activeAgents.set('agent-1', { process: fakeChildProcess(), taskId: 'task-1', runId: 'run-1', pid: 123, workspacePath: '/repo/worktree' });

    await pauseAgent('agent-1', 'billing window');

    const [paused] = ledgerCalls('run.paused');
    expect(paused).toMatchObject({ runId: 'run-1', agentId: 'agent-1', taskId: 'task-1', data: { reason: 'billing window' } });
    const persisted = updateAgent.mock.calls.find(([id]) => id === 'agent-1')?.[1];
    expect(paused.at).toBe(persisted.pausedAt);
    clearTimeout(activeAgents.get('agent-1')?.killTimer);
  });

  it('writes no paused event when the persist that pause depends on failed', async () => {
    // Both pause arms roll their in-memory flag back when the persist throws.
    // An event written ahead of it would leave the projection reading `paused`
    // for a pause that never stuck — the exact class of lie the ledger exists
    // to catch.
    const kill = vi.fn();
    activeAgents.set('agent-1', { process: fakeChildProcess(kill), taskId: 'task-1', runId: 'run-1', pid: 123 });
    updateAgent.mockRejectedValueOnce(new Error('agent record unwritable'));

    await pauseAgent('agent-1', 'billing window').catch(() => null);

    expect(ledgerCalls('run.paused')).toHaveLength(0);
    clearTimeout(activeAgents.get('agent-1')?.killTimer);
  });

  it('records a kill REQUEST before either arm runs', async () => {
    activeAgents.set('agent-1', { process: fakeChildProcess(), taskId: 'task-1', runId: 'run-1', pid: 123 });

    await killAgent('agent-1');

    expect(ledgerCalls('run.interrupted')).toEqual([expect.objectContaining({
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      data: expect.objectContaining({ reason: 'killed-by-user', signal: 'SIGKILL', mode: 'direct' })
    })]);
    clearTimeout(activeAgents.get('agent-1')?.killTimer);
  });

  it('reads the ids out of the RUNNER map when that is where the agent lives', async () => {
    // A runner-spawned agent is absent from activeAgents entirely; a boundary
    // that consulted only that map would record the interrupt with no run id.
    const releaseOllamaWork = vi.fn();
    runnerAgents.set('runner-1', { taskId: 'task-1', runId: 'run-9', releaseOllamaWork });
    killAgentViaRunner.mockResolvedValue({ success: true });

    await killAgent('runner-1');

    expect(maintenance.finishResource).toHaveBeenCalledExactlyOnceWith('agent', 'runner-1');
    expect(ledgerCalls('run.interrupted')).toEqual([expect.objectContaining({
      runId: 'run-9', agentId: 'runner-1', data: expect.objectContaining({ mode: 'runner' })
    })]);
    // The terminate teardown drops the entry and its in-flight Ollama hold (#17342).
    expect(runnerAgents.has('runner-1')).toBe(false);
    expect(releaseOllamaWork).toHaveBeenCalledTimes(1);
  });

  it.each(['runner', 'direct'])('awaits the %s output flush before completing a killed agent', async mode => {
    const agentId = 'agent-flush';
    const flushed = vi.fn();
    const flush = async () => {
      await Promise.resolve();
      flushed();
    };
    if (mode === 'runner') {
      runnerAgents.set(agentId, {});
      killAgentViaRunner.mockResolvedValueOnce({ success: true });
      flushRunnerOutputBatcher.mockImplementationOnce(flush);
    } else {
      activeAgents.set(agentId, { process: fakeChildProcess(), flushOutput: flush });
    }

    await killAgent(agentId);

    expect(flushed).toHaveBeenCalledOnce();
    expect(markAgentComplete).toHaveBeenCalledWith(agentId, expect.objectContaining({ success: false }));
    expect(flushed.mock.invocationCallOrder[0]).toBeLessThan(markAgentComplete.mock.invocationCallOrder[0]);
  });

  it('finalizes the runner run record and merges into LIVE task metadata on kill', async () => {
    const startedAt = Date.now() - 5000;
    runnerAgents.set('runner-live', {
      taskId: 'task-1', runId: 'run-live', startedAt,
      task: { id: 'task-1', taskType: 'user', metadata: { stale: true } }
    });
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', metadata: { prUrl: 'https://example.test/pr/1' } });
    killAgentViaRunner.mockResolvedValue({ success: true });

    await killAgent('runner-live');

    expect(completeAgentRun).toHaveBeenCalledWith('run-live', '', 137, expect.any(Number),
      expect.objectContaining({ category: 'user-terminated' }), false);
    expect(completeAgentRun.mock.calls[0][3]).toBeGreaterThanOrEqual(5000);
    expect(completeAgentRun.mock.invocationCallOrder[0]).toBeLessThan(markAgentComplete.mock.invocationCallOrder[0]);
    const patch = updateTask.mock.calls.at(-1)[1];
    expect(patch.metadata).toMatchObject({ prUrl: 'https://example.test/pr/1', blockedCategory: 'user-terminated' });
    expect(patch.metadata.stale).toBeUndefined();
  });

  it('direct/TUI kill finalizes the run with real duration and releases every hold', async () => {
    const releaseOllamaWork = vi.fn();
    const killTimer = setTimeout(() => {}, 60_000);
    activeAgents.set('agent-tui', {
      process: fakeChildProcess(), taskId: 'task-1', runId: 'run-tui', pid: 321,
      startedAt: Date.now() - 4000, killTimer, releaseOllamaWork, tuiSessionId: 'sess-1'
    });

    await killAgent('agent-tui');

    expect(completeAgentRun).toHaveBeenCalledWith('run-tui', '', 137, expect.any(Number),
      expect.objectContaining({ category: 'user-terminated' }), false);
    expect(completeAgentRun.mock.calls[0][3]).toBeGreaterThanOrEqual(4000);
    expect(maintenance.finishResource).toHaveBeenCalledWith('agent', 'agent-tui');
    expect(releaseOllamaWork).toHaveBeenCalledTimes(1);
    expect(shellService.killSession).toHaveBeenCalledWith('sess-1');
    expect(activeAgents.has('agent-tui')).toBe(false);
    clearTimeout(killTimer);
  });

  it('writes nothing for a kill aimed at an agent that is already gone', async () => {
    // Nothing live to interrupt — minting an event here would create a
    // projection for a run that does not exist.
    await expect(killAgent('ghost')).rejects.toMatchObject({ status: 404 });
    expect(ledgerCalls('run.interrupted')).toHaveLength(0);
  });
});

describe('Windows force-kill in direct mode', () => {
  it('keeps ownership and task state on spawn failure and waits for taskkill on retry', async () => {
    const restorePlatform = pinPlatform('win32');
    const agentId = 'windows-direct';
    const process = Object.assign(fakeChildProcess(), { pid: 1234 });
    const agent = { process, pid: process.pid, taskId: 'task-1' };
    activeAgents.set(agentId, agent);
    const failed = new EventEmitter();
    const retry = new EventEmitter();
    vi.clearAllMocks();
    taskkillMock.mockReturnValueOnce(failed).mockReturnValueOnce(retry);
    try {
      const firstResult = killAgent(agentId);
      const rejection = expect(firstResult).rejects.toMatchObject({ code: 'AGENT_KILL_FAILED' });
      await vi.waitFor(() => expect(taskkillMock).toHaveBeenCalledTimes(1));
      failed.emit('error', new Error('taskkill unavailable'));
      await rejection;
      expect(activeAgents.get(agentId)).toBe(agent);
      expect(userTerminatedAgents.has(agentId)).toBe(false);
      expect(markAgentComplete).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();

      const succeeded = vi.fn();
      const retryResult = killAgent(agentId).then(succeeded);
      await vi.waitFor(() => expect(taskkillMock).toHaveBeenCalledTimes(2));
      expect(succeeded).not.toHaveBeenCalled();
      expect(markAgentComplete).not.toHaveBeenCalled();
      expect(activeAgents.get(agentId)).toBe(agent);
      retry.emit('close', 0);
      await retryResult;
      expect(succeeded).toHaveBeenCalledWith({ success: true, agentId, pid: process.pid, signal: 'SIGKILL' });
      expect(activeAgents.has(agentId)).toBe(false);
    } finally {
      activeAgents.delete(agentId);
      userTerminatedAgents.delete(agentId);
      taskkillMock.mockReset();
      restorePlatform();
    }
  });
});

// #7496. A credential-bootstrap provider's agent child is the user's bootstrap
// CLI supervising the harness, spawned into its own process group by
// `agentCliSpawning` and flagged `processGroup: true` on its activeAgents entry.
// These stop paths hold only that entry — they cannot re-derive the wrap — so
// the flag has to be honored here or a terminate/force-kill leaves the harness
// running (possibly with `--dangerously-skip-permissions` in a worktree,
// holding a freshly minted credential) after the run is finalized.
describe('credential-bootstrap process-group teardown', () => {
  let killSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    pausedAgents.clear();
    // Spy so a negative pid never reaches a real process group; returning
    // truthy makes killProcessTree treat the group signal as delivered.
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', description: 'Do work', metadata: {} });
  });

  afterEach(() => {
    killSpy.mockRestore();
  });

  const wrappedAgent = (kill = vi.fn()) => Object.assign(
    Object.create(ChildProcess.prototype), { kill, pid: 909090 },
  );

  it.skipIf(process.platform === 'win32')('killAgent SIGKILLs the whole group for a wrapped agent', async () => {
    const kill = vi.fn();
    activeAgents.set('agent-1', {
      process: wrappedAgent(kill), processGroup: true, taskId: 'task-1', runId: 'run-1', pid: 909090,
    });

    await killAgent('agent-1');

    expect(killSpy).toHaveBeenCalledWith(-909090, 'SIGKILL');
    expect(kill).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('pauseAgent signals the whole group for a wrapped agent', async () => {
    const kill = vi.fn();
    activeAgents.set('agent-1', {
      process: wrappedAgent(kill), processGroup: true, taskId: 'task-1', runId: 'run-1', pid: 909090,
    });

    await pauseAgent('agent-1', 'billing window');

    expect(killSpy).toHaveBeenCalledWith(-909090, 'SIGTERM');
    expect(kill).not.toHaveBeenCalled();
    clearTimeout(activeAgents.get('agent-1')?.killTimer);
  });
});

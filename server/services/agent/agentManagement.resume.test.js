import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeAgents,
  addTask,
  appendRunEvent,
  bindDispatchFixture,
  cleanupAgentWorktree,
  cleanupOrphanedAgents,
  committedDuringRun,
  completeAgentRun,
  completingAgents,
  fileUtils,
  forceSpawnTask,
  getAgentRecord,
  getAgents,
  getTaskById,
  handleOrphanedTask,
  handleProvenOrphan,
  hasPauseReleaseAdapter,
  join,
  markAgentComplete,
  mkdirSync,
  pausedAgents,
  prepareProvenSweep,
  resolvePausedTaskResume,
  resolveTaskResumePatch,
  resumeAgent,
  retireDeadAgent,
  retirePausedAgent,
  reviveBlockedTask,
  runnerAgents,
  updateTask,
  writeFileSync,
} from './agentManagement.testFixtures.js';
import { buildQueuedTask } from '../cos/cosTaskIntake.js';

// ─── resumeAgent ──────────────────────────────────────────────────────────────
//
// Resuming used to be a client-side illusion: the UI queued a brand-new
// `[Resume] <description>` task, so a SECOND agent spawned on a clean worktree,
// the paused agent's own task stayed `blocked` as `agent-paused` forever, and
// the paused record was never retired. These lock the real transition.

describe('resumeAgent — requeues the paused agent\'s own task', () => {
  const PAUSED_AGENT = {
    id: 'agent-paused-1',
    status: 'paused',
    taskId: 'task-abc',
    metadata: {
      isWorktree: true,
      worktreeBranch: 'cos/task-abc/agent-paused-1',
      workspacePath: '/tmp/worktrees/agent-paused-1',
      sourceWorkspace: '/tmp/repo',
      taskType: 'user',
    },
  };
  const PAUSED_TASK = {
    id: 'task-abc',
    taskType: 'user',
    description: 'Do the thing',
    status: 'blocked',
    metadata: {
      blockedCategory: 'agent-paused',
      pausedAgentId: 'agent-paused-1',
      pausedAt: '2026-08-10T00:00:00.000Z',
      resumeWorkspacePath: '/tmp/worktrees/agent-paused-1',
      resumeRunId: 'run-1',
      context: 'original context',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    pausedAgents.clear();
    getAgentRecord.mockResolvedValue(PAUSED_AGENT);
    getTaskById.mockResolvedValue(PAUSED_TASK);
    resolveTaskResumePatch.mockResolvedValue({
      existingBranch: 'cos/task-abc/agent-paused-1',
      resumedFromAgentId: 'agent-paused-1',
      resumeWorktreePath: '/tmp/worktrees/agent-paused-1',
    });
    forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-abc' });
    getAgents.mockResolvedValue([]);
  });

  it('closes the stopped run before the agent and continuation dispatch', async () => {
    const pausedAt = '2026-08-10T00:00:00.000Z';
    getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, pausedAt, metadata: { ...PAUSED_AGENT.metadata, runId: 'run-paused' } });
    const transcript = vi.spyOn(fileUtils, 'tryReadFile').mockResolvedValueOnce('partial synthetic output');
    await resumeAgent('agent-paused-1');
    expect(completeAgentRun).toHaveBeenCalledWith('run-paused', 'partial synthetic output', 143, 0,
      { category: 'interrupted', origin: 'operator', message: 'Paused execution retired for continuation' }, false, null, { endedAt: pausedAt });
    expect(completeAgentRun.mock.invocationCallOrder[0]).toBeLessThan(markAgentComplete.mock.invocationCallOrder[0]);
    expect(completeAgentRun.mock.invocationCallOrder[0]).toBeLessThan(forceSpawnTask.mock.invocationCallOrder[0]);
    transcript.mockRestore();
  });

  it('keeps private assessment output in its local archive', async () => {
    getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, metadata: { ...PAUSED_AGENT.metadata,
      runId: 'run-private', taskAnalysisType: 'private-security-assessment' } });
    const transcript = vi.spyOn(fileUtils, 'tryReadFile');
    await resumeAgent('agent-paused-1');
    expect(transcript).not.toHaveBeenCalled();
    expect(completeAgentRun.mock.calls[0][1]).toBe('Private security assessment interrupted; inspect its local assessment archive.');
    transcript.mockRestore();
  });

  it('flips the SAME task back to pending — no new task', async () => {
    const result = await resumeAgent('agent-paused-1');

    expect(result).toMatchObject({ success: true, taskId: 'task-abc', mode: 'requeued' });
    expect(addTask).not.toHaveBeenCalled();
    // ONLY the dialog's overrides (none here). Since #3730 the resume pointer and
    // the pause release are `updateTask`'s, so the Tasks-tab toggle and every other
    // door into this flip get them too — see the adapter suite below and
    // cosTaskStore.test.js for the transition itself.
    expect(reviveBlockedTask).toHaveBeenCalledWith('task-abc', { metadata: {} }, 'user');
    // Through reviveBlockedTask, NOT a raw updateTask: it also resets the
    // spawn/orphan budgets, so a task paused near MAX_TOTAL_SPAWNS doesn't resume
    // straight into `max-spawns`.
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('carries an explicit Standard resume override and clears stale options when switching providers', async () => {
    await resumeAgent('agent-paused-1', { executionOptions: { serviceTier: 'standard' } });
    expect(reviveBlockedTask).toHaveBeenCalledWith('task-abc', { metadata: { executionOptions: { serviceTier: 'standard' } } }, 'user');
    reviveBlockedTask.mockClear();
    await resumeAgent('agent-paused-1', { provider: 'claude' });
    expect(reviveBlockedTask).toHaveBeenCalledWith('task-abc', expect.objectContaining({ metadata: expect.objectContaining({ provider: 'claude', executionOptions: {} }) }), 'user');
  });

  it('reports the branch the shared transition resumed on', async () => {
    reviveBlockedTask.mockResolvedValueOnce({ metadata: { existingBranch: 'cos/task-abc/agent-paused-1' } });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({
      mode: 'requeued', branchName: 'cos/task-abc/agent-paused-1',
    });
  });

  it('reports a review-loop task’s canonical PR branch when no legacy duplicate exists', async () => {
    reviveBlockedTask.mockResolvedValueOnce({ metadata: {
      reviewLoopFollowUp: true,
      reviewLoopPRBranch: 'cos/task-abc/agent-pr',
    } });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({
      mode: 'requeued', branchName: 'cos/task-abc/agent-pr',
    });
  });

  it('retires the paused agent record so it stops showing as paused', async () => {
    await resumeAgent('agent-paused-1');
    expect(markAgentComplete).toHaveBeenCalledWith('agent-paused-1', expect.objectContaining({
      success: false,
      resumed: true,
      resumedTaskId: 'task-abc',
    }));
  });

  it('requeues BEFORE retiring the record — the dequeue completeAgent triggers must see a pointed task', async () => {
    const order = [];
    reviveBlockedTask.mockImplementationOnce(async () => { order.push('reviveBlockedTask'); return true; });
    markAgentComplete.mockImplementationOnce(async () => { order.push('completeAgent'); });
    await resumeAgent('agent-paused-1');
    expect(order).toEqual(['reviveBlockedTask', 'completeAgent']);
  });

  it('appends dialog context to the task\'s own and applies provider/model/effort overrides', async () => {
    await resumeAgent('agent-paused-1', {
      context: 'extra guidance', provider: 'claude', model: 'claude-opus-5', effort: 'high',
    });
    const { metadata } = reviveBlockedTask.mock.calls[0][1];
    expect(metadata.context).toBe('original context\n\nextra guidance');
    expect(metadata).toMatchObject({ provider: 'claude', model: 'claude-opus-5', effort: 'high' });
  });

  it('leaves unspecified run settings alone — a blank dialog field is absence, not a clear', async () => {
    await resumeAgent('agent-paused-1', { provider: '', model: undefined, context: '' });
    const { metadata } = reviveBlockedTask.mock.calls[0][1];
    expect(metadata).not.toHaveProperty('provider');
    expect(metadata).not.toHaveProperty('model');
    expect(metadata).not.toHaveProperty('context');
  });

  describe('an explicit null returns a pin to the default (#26025)', () => {
    const PINNED = { ...PAUSED_TASK.metadata, provider: 'claude', model: 'claude-opus-5', effort: 'high', executionOptions: { serviceTier: 'fast' } };
    const unpinned = metadata => ['provider', 'model', 'effort'].filter(key => !metadata[key]);

    it.each([
      ['the provider, and what was chosen for it', { provider: null }, ['provider', 'model', 'effort'], {}],
      ['only the model', { model: null }, ['model'], { serviceTier: 'fast' }],
      ['only the effort', { effort: null }, ['effort'], { serviceTier: 'fast' }],
    ])('clears %s', async (_label, overrides, cleared, executionOptions) => {
      getTaskById.mockResolvedValue({ ...PAUSED_TASK, metadata: PINNED });
      await resumeAgent('agent-paused-1', overrides);
      const requeued = { ...PINNED, ...reviveBlockedTask.mock.calls[0][1].metadata };
      expect(unpinned(requeued)).toEqual(cleared);
      expect(requeued.executionOptions).toEqual(executionOptions);

      getTaskById.mockResolvedValue({ ...PAUSED_TASK, status: 'completed', metadata: PINNED });
      await resumeAgent('agent-paused-1', overrides);
      const { metadata: replacement } = buildQueuedTask(...addTask.mock.calls[0]);
      expect(unpinned(replacement)).toEqual(cleared);
      expect(replacement.executionOptions).toEqual(executionOptions);
    });
  });

  it('still requeues (clean) when the paused run left nothing resumable behind', async () => {
    reviveBlockedTask.mockResolvedValueOnce({ metadata: {} });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'requeued', branchName: null });
  });

  it('throws 404 for an unknown agent and 409 for one that is not paused', async () => {
    getAgentRecord.mockResolvedValueOnce(null);
    await expect(resumeAgent('nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    getAgentRecord.mockResolvedValueOnce({ ...PAUSED_AGENT, status: 'running' });
    await expect(resumeAgent('agent-paused-1')).rejects.toMatchObject({ status: 409, code: 'AGENT_NOT_PAUSED' });
    expect(reviveBlockedTask).not.toHaveBeenCalled();
  });

  it('falls back to a fresh task when the pause is spent — and still retires the record', async () => {
    // The task was revived and completed while the agent sat paused; requeueing
    // it would stomp that outcome.
    getTaskById.mockResolvedValue({ ...PAUSED_TASK, status: 'completed' });
    const result = await resumeAgent('agent-paused-1', { description: '[Resume] Do the thing' });

    expect(result).toMatchObject({ mode: 'new-task', taskId: 'sys-mocked' });
    expect(reviveBlockedTask).not.toHaveBeenCalled();
    expect(addTask).toHaveBeenCalledWith(
      expect.objectContaining({ description: '[Resume] Do the thing' }),
      'user',
    );
    expect(markAgentComplete).toHaveBeenCalled();
  });

  it('inherits the replaced task\'s app and run settings — a bare description is not runnable', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      status: 'completed',
      metadata: { ...PAUSED_TASK.metadata, app: 'bookloom', provider: 'codex-tui', model: 'gpt-5.6-terra', effort: 'medium' },
    });
    await resumeAgent('agent-paused-1', { description: '[Resume] Do the thing', context: 'extra guidance' });
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      app: 'bookloom',
      provider: 'codex-tui',
      model: 'gpt-5.6-terra',
      effort: 'medium',
      context: 'original context\n\nextra guidance',
    }), 'user');
  });

  it('preserves the scheduled hook contract when replacing a spent task', async () => {
    const issueWatcher = {
      repoFullName: 'example/example',
      issueComments: [],
      pullRequests: [{ number: 7, headSha: 'a'.repeat(40) }],
    };
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      status: 'completed',
      metadata: {
        ...PAUSED_TASK.metadata,
        analysisType: 'pr-reviewer',
        issueWatcher,
        outputHookDispatchedAt: '2026-08-30T00:00:00.000Z',
        totalSpawnCount: 3,
        autoRetryCount: 2,
        autoRetriedByInvestigation: 'sys-investigation',
        autoRetriedAt: '2026-08-29T00:00:00.000Z',
        autoRetryExhaustedAt: '2026-08-29T01:00:00.000Z',
        resolution: 'auto-expired',
        autoExpiredReason: 'investigation-resolved',
        autoExpiredAt: '2026-08-29T02:00:00.000Z',
      },
    });

    await resumeAgent('agent-paused-1', { description: '[Resume] PR review' });

    const [replacement] = addTask.mock.calls[0];
    expect(replacement.metadata).toMatchObject({ analysisType: 'pr-reviewer', issueWatcher });
    expect(replacement.metadata).not.toHaveProperty('outputHookDispatchedAt');
    expect(replacement.metadata).not.toHaveProperty('totalSpawnCount');
    for (const key of [
      'autoRetryCount', 'autoRetriedByInvestigation', 'autoRetriedAt', 'autoRetryExhaustedAt',
      'resolution', 'autoExpiredReason', 'autoExpiredAt',
    ]) expect(replacement.metadata).not.toHaveProperty(key);
  });

  it('leaves a LATER agent\'s pause intact and creates nothing', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      metadata: { ...PAUSED_TASK.metadata, pausedAgentId: 'agent-someone-else' },
    });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'superseded', taskId: 'task-abc' });
    expect(reviveBlockedTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    // The stale record still retires — leaving it paused is what makes the NEXT
    // resume click read its own pause as spent and queue a duplicate.
    expect(markAgentComplete).toHaveBeenCalledWith('agent-paused-1', expect.objectContaining({ resumed: true }));
  });

  // The regression this whole mode exists for: something else (a dedupe revive, an
  // autopilot re-dispatch, a cooldown expiry, a human unblocking it) already put the
  // task back in flight. Queueing anything here is the "second agent" users saw.
  it.each(['pending', 'in_progress'])('creates nothing when the task is already %s', async (status) => {
    getTaskById.mockResolvedValue({ ...PAUSED_TASK, status, metadata: { context: 'original context' } });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'already-active', taskId: 'task-abc' });
    expect(addTask).not.toHaveBeenCalled();
    expect(reviveBlockedTask).not.toHaveBeenCalled();
    expect(markAgentComplete).toHaveBeenCalledWith('agent-paused-1', expect.objectContaining({ resumed: true }));
  });

  // The lifecycle ledger (#4540) records a RESUME, not a retirement. The two
  // non-continuing modes retire the paused record without queueing anything, so
  // recording them would show a run going back to `running` that nothing runs.
  it('records run.resumed only for the modes that actually continued the work', async () => {
    appendRunEvent.mockClear();
    await resumeAgent('agent-paused-1');
    expect(appendRunEvent.mock.calls.map(([e]) => e).filter((e) => e.kind === 'run.resumed')).toEqual([
      expect.objectContaining({ agentId: 'agent-paused-1', data: expect.objectContaining({ mode: 'requeued' }) })
    ]);

    appendRunEvent.mockClear();
    getTaskById.mockResolvedValue({ ...PAUSED_TASK, status: 'in_progress', metadata: { context: 'original context' } });
    await resumeAgent('agent-paused-1');
    expect(appendRunEvent.mock.calls.map(([e]) => e).filter((e) => e.kind === 'run.resumed')).toHaveLength(0);
  });

  // A user asking to resume is an explicit dispatch, and reviveBlockedTask resets the
  // spawn/orphan budgets — so a task that fell into a LATER failure block restarts in
  // place rather than being duplicated onto a fresh task.
  it('requeues a task re-blocked for a non-pause reason instead of duplicating it', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      metadata: { ...PAUSED_TASK.metadata, blockedCategory: 'pr-missing' },
    });
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'requeued', taskId: 'task-abc' });
    expect(addTask).not.toHaveBeenCalled();
  });

  it.each([false, 'false'])('keeps the missing-task fallback for generic posture %s', async configClaimFlow => {
    getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, metadata: { ...PAUSED_AGENT.metadata, configClaimFlow } });
    getTaskById.mockResolvedValue(null);
    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'new-task' });
    const [replacement, taskType] = addTask.mock.calls[0];
    expect(taskType).toBe('user');
    expect(replacement.metadata).not.toHaveProperty('featureAgentId');
    expect(replacement.metadata).not.toHaveProperty('featureAgentRun');
  });

  describe('an equivalent task is already queued', () => {
    beforeEach(() => {
      getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, metadata: { ...PAUSED_AGENT.metadata, configClaimFlow: false } });
      getTaskById.mockResolvedValue(null);
    });

    it.each([
      ['pending', {}],
      ['in_progress', { resumedFromAgentId: PAUSED_AGENT.id }],
      ['blocked', { resumedFromAgentId: PAUSED_AGENT.id }],
    ])('refuses a %s duplicate and keeps the run paused', async (status, metadata) => {
      addTask.mockResolvedValueOnce({ id: 'task-existing', status, metadata, duplicate: true });

      await expect(resumeAgent(PAUSED_AGENT.id, { context: 'synthetic note' })).rejects.toMatchObject({
        status: 409,
        code: 'AGENT_RESUME_TASK_CONFLICT',
        message: expect.stringContaining(`task-existing is already ${status}`),
      });
      expect(appendRunEvent).not.toHaveBeenCalled();
      expect(markAgentComplete).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });

    it('adopts the pending replacement an earlier attempt of this resume queued', async () => {
      // Store the first attempt's replacement as intake would, then lose the response.
      let stored;
      addTask.mockImplementationOnce(async (...args) => { stored = buildQueuedTask(...args); return stored; });
      appendRunEvent.mockRejectedValueOnce(new Error('synthetic ledger failure'));
      await expect(resumeAgent(PAUSED_AGENT.id)).rejects.toThrow('synthetic ledger failure');
      addTask.mockResolvedValueOnce({ ...stored, duplicate: true });

      await expect(resumeAgent(PAUSED_AGENT.id)).resolves.toMatchObject({ mode: 'new-task', taskId: stored.id });
      expect(markAgentComplete).toHaveBeenCalledTimes(1);
    });
  });

  describe('missing Feature Agent task', () => {
    const featureAgentId = 'fa-example';
    const ownership = { featureAgentId, featureAgentRun: true };
    const feature = { id: featureAgentId, status: 'active', currentAgentId: PAUSED_AGENT.id };
    const persisted = { id: 'sys-feature-replacement', status: 'pending', metadata: ownership };

    function seedFeatures(agents) {
      mkdirSync(fileUtils.PATHS.cos, { recursive: true });
      writeFileSync(join(fileUtils.PATHS.cos, 'feature-agents.json'), JSON.stringify({ version: 1, agents }));
    }

    beforeEach(() => {
      getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, metadata: {
        ...PAUSED_AGENT.metadata, ...ownership, taskType: 'internal', configClaimFlow: false,
      } });
      getTaskById.mockResolvedValue(null);
    });

    it('dispatches the replacement through the bound Feature Agent path', async () => {
      seedFeatures([feature]);
      const { withFeatureAgentDispatch } = await import('../featureAgents.js');
      addTask.mockResolvedValueOnce(persisted);
      forceSpawnTask.mockImplementationOnce(taskId =>
        withFeatureAgentDispatch({ ...persisted, id: taskId }, () => ({ success: true })));

      await expect(resumeAgent(PAUSED_AGENT.id)).resolves.toMatchObject({
        mode: 'new-task', spawned: true, taskId: persisted.id,
      });
      expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ ...ownership, resumedFromAgentId: PAUSED_AGENT.id }),
      }), 'internal', { suppressDequeue: true });
    });

    it.each([
      ['stopped', [{ ...feature, status: 'draft', currentAgentId: null }]],
      ['deleted', []],
      ['reassigned', [{ ...feature, currentAgentId: 'agent-another-run' }]],
    ])('refuses a %s feature before queuing or retiring the paused run', async (_state, agents) => {
      seedFeatures(agents);
      await expect(resumeAgent(PAUSED_AGENT.id)).rejects.toMatchObject({
        status: 409, code: 'AGENT_RESUME_FEATURE_RUN_UNAVAILABLE',
      });
      expect(addTask).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
      expect(markAgentComplete).not.toHaveBeenCalled();
    });

    it('refuses to bind a generic duplicate as the Feature Agent run', async () => {
      seedFeatures([feature]);
      addTask.mockResolvedValueOnce({ id: 'sys-unrelated', status: 'pending', duplicate: true });
      await expect(resumeAgent(PAUSED_AGENT.id)).rejects.toMatchObject({
        status: 409, code: 'AGENT_RESUME_FEATURE_TASK_CONFLICT',
      });
      const { getFeatureAgent } = await import('../featureAgents.js');
      await expect(getFeatureAgent(featureAgentId)).resolves.toMatchObject({ currentAgentId: PAUSED_AGENT.id });
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });
  });

  it('keeps a missing coordinator task a coordinator when the task record is gone', async () => {
    const assignment = {
      appId: 'app-example',
      repoPath: '/tmp/example-repo',
      origin: { host: 'example.com', fullName: 'example/example' },
      targets: [{ branch: 'claim/issue-1', merge: true, workspacePath: '/tmp/example-checkout' }],
    };
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        taskType: 'internal',
        taskDescription: 'Drain finished branches',
        taskApp: 'app-example',
        taskAnalysisType: 'branch-reconcile',
        worktreeChangesExpected: 'false',
        taskOnDemand: true,
        reconcileAssignment: assignment,
        pauseReason: 'Paused by cleanup policy',
        failureCount: '2',
      },
    });
    getTaskById.mockResolvedValue(null);

    await resumeAgent('agent-paused-1');

    const [replacement, taskType] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(replacement.app).toBe('app-example');
    expect(replacement.metadata).toMatchObject({
      analysisType: 'branch-reconcile',
      worktreeChangesExpected: 'false',
      onDemand: true,
      reconcileAssignment: assignment,
      resumedFromAgentId: 'agent-paused-1',
      taskDescription: 'Drain finished branches',
    });
    expect(replacement.metadata).not.toHaveProperty('pauseReason');
    expect(replacement.metadata).not.toHaveProperty('failureCount');
    expect(replacement.metadata).not.toHaveProperty('workspacePath');
  });

  it('inherits noCodeOutput and worktreeChangesExpected when replacing a missing report-only task (#26993)', async () => {
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        taskType: 'internal',
        taskDescription: 'Generate daily report',
        taskApp: 'app-example',
        worktreeChangesExpected: false,
        noCodeOutput: true,
      },
    });
    getTaskById.mockResolvedValue(null);

    await resumeAgent('agent-paused-1');

    const [replacement, taskType] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(replacement.metadata).toMatchObject({
      worktreeChangesExpected: false,
      noCodeOutput: true,
      resumedFromAgentId: 'agent-paused-1',
    });
  });

  it('does not overwrite an explicit task noCodeOutput or stamp it when agent metadata is unset/false (#26993)', async () => {
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        noCodeOutput: false,
      },
    });
    getTaskById.mockResolvedValue(null);

    await resumeAgent('agent-paused-1');
    expect(addTask.mock.calls[0][0].metadata).not.toHaveProperty('noCodeOutput');

    addTask.mockClear();
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        noCodeOutput: true,
      },
    });
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      status: 'completed',
      metadata: { ...PAUSED_TASK.metadata, noCodeOutput: false },
    });

    await resumeAgent('agent-paused-1');
    expect(addTask.mock.calls[0][0].metadata.noCodeOutput).toBe(false);
  });

  it('drops a reconcile assignment when the resume points at a different app', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      status: 'completed',
      taskType: 'internal',
      metadata: { ...PAUSED_TASK.metadata, analysisType: 'branch-reconcile', app: 'app-example' },
    });
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        taskType: 'internal',
        taskApp: 'app-example',
        taskAnalysisType: 'branch-reconcile',
        reconcileAssignment: {
          appId: 'app-example',
          repoPath: '/tmp/example-repo',
          origin: { host: 'example.com', fullName: 'example/example' },
          targets: [{ branch: 'claim/issue-1', merge: true, workspacePath: '/tmp/example-checkout' }],
        },
      },
    });

    await resumeAgent('agent-paused-1', { app: 'app-other' });

    const [replacement] = addTask.mock.calls[0];
    expect(replacement.app).toBe('app-other');
    expect(replacement.metadata.analysisType).toBe('branch-reconcile');
    expect(replacement.metadata).not.toHaveProperty('reconcileAssignment');
  });

  it('does not attach an assignment the snapshot no longer validates', async () => {
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        taskType: 'internal',
        taskDescription: 'Drain finished branches',
        taskApp: 'app-example',
        taskAnalysisType: 'branch-reconcile',
        taskOnDemand: 'true',
        reconcileAssignment: {
          appId: 'app-example',
          repoPath: 'relative/repo',
          origin: { host: 'example.com', fullName: 'example/example' },
          targets: [{ branch: 'claim/issue-1', merge: true, workspacePath: '/tmp/example-checkout' }],
        },
      },
    });
    getTaskById.mockResolvedValue(null);

    await resumeAgent('agent-paused-1');

    const [replacement] = addTask.mock.calls[0];
    expect(replacement.metadata.analysisType).toBe('branch-reconcile');
    expect(replacement.metadata).not.toHaveProperty('reconcileAssignment');
    expect(replacement.metadata).not.toHaveProperty('onDemand');
  });

  it('keeps the task record type when it still names one', async () => {
    getTaskById.mockResolvedValue({
      ...PAUSED_TASK,
      status: 'completed',
      taskType: 'internal',
      metadata: { ...PAUSED_TASK.metadata, analysisType: 'pr-reviewer', app: 'app-example' },
    });
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        taskType: 'internal',
        taskAnalysisType: 'branch-reconcile',
        taskApp: 'app-example',
        reconcileAssignment: {
          appId: 'app-example',
          repoPath: '/tmp/example-repo',
          origin: { host: 'example.com', fullName: 'example/example' },
          targets: [{ branch: 'claim/issue-1', merge: true, workspacePath: null }],
        },
      },
    });

    await resumeAgent('agent-paused-1');

    const [replacement, taskType] = addTask.mock.calls[0];
    expect(taskType).toBe('internal');
    expect(replacement.metadata.analysisType).toBe('pr-reviewer');
    expect(replacement.metadata).not.toHaveProperty('reconcileAssignment');
  });

  it('falls back to agent metadata when the original task is missing', async () => {
    getAgentRecord.mockResolvedValue({
      ...PAUSED_AGENT,
      metadata: {
        ...PAUSED_AGENT.metadata,
        configClaimFlow: false,
        taskDescription: 'Original autonomous task',
        prompt: 'Do original thing',
        taskApp: 'portos-default',
      },
    });
    getTaskById.mockResolvedValue(null);
    await resumeAgent('agent-paused-1');
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      description: 'Original autonomous task',
      prompt: 'Do original thing',
      app: 'portos-default',
      metadata: expect.objectContaining({
        resumedFromAgentId: 'agent-paused-1',
        taskDescription: 'Original autonomous task',
      }),
    }), 'user');
  });

  // The requeue only makes the task ELIGIBLE, and the automatic dequeue admits
  // system tasks only under CoS auto-run — so without an explicit dispatch a
  // resumed task sits `pending` until the user opens the task list and presses
  // Run, which is the two-step both Resume and Relaunch exist to avoid.
  it('force-spawns the requeued task instead of leaving it pending', async () => {
    const result = await resumeAgent('agent-paused-1');

    expect(forceSpawnTask).toHaveBeenCalledWith('task-abc');
    expect(result).toMatchObject({ spawned: true, spawnHold: null });
  });

  it('reports the refusal instead of claiming a resume that never started', async () => {
    // A full pool / paused daemon / unreachable runner all mean "stays queued".
    // Reporting `spawned: true` there is what would send the user to a task list
    // showing a pending task after a toast that said it was running.
    forceSpawnTask.mockResolvedValue({ error: 'No available agent slots (3/3)' });

    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({
      mode: 'requeued', spawned: false, spawnHold: 'No available agent slots (3/3)',
    });
  });

  it('treats a task the racing dequeue already claimed as started, not as held', async () => {
    // `completeAgent` schedules a dequeue that can claim the task first; the
    // force-spawn then refuses because it is no longer `pending`. That is the
    // resume working, so the result must not report a hold.
    forceSpawnTask.mockImplementation(async () => {
      getTaskById.mockResolvedValue({ ...PAUSED_TASK, status: 'in_progress' });
      return { error: 'Task is in_progress, not pending' };
    });

    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ spawned: true, spawnHold: null });
  });

  // A spawn registers its agent as `running` BEFORE it flips the task off
  // `pending`, and the refusal that lands in that window is forceSpawnTask's own
  // holder guard. Reading the task status alone still sees `pending` there, so
  // the resume would report a hold for a run that is already under way — the
  // exact mis-report this dispatch exists to avoid.
  it('treats a task claimed mid-spawn as started, even while it still reads pending', async () => {
    forceSpawnTask.mockImplementation(async () => {
      getAgents.mockResolvedValue([{ id: 'agent-new-1', status: 'running', taskId: 'task-abc' }]);
      return { error: 'Agent agent-new-1 is already running this task' };
    });

    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ spawned: true, spawnHold: null });
  });

  it('does not dispatch a mode that deliberately queued nothing', async () => {
    // `already-active` means some other path already put the work in flight —
    // force-spawning here is the duplicate agent classifyResume exists to prevent.
    getTaskById.mockResolvedValue({ ...PAUSED_TASK, status: 'in_progress', metadata: { context: 'original context' } });

    await expect(resumeAgent('agent-paused-1')).resolves.toMatchObject({ mode: 'already-active', spawned: false });
    expect(forceSpawnTask).not.toHaveBeenCalled();
  });
});

// ─── Pause-release adapter (#3730) ────────────────────────────────────────────
//
// The agent-addressed half `cosTaskStore.updateTask` calls through, registered at
// this module's load. Exercised via the lib accessors — the same address the task
// store uses — so a registration that silently stops happening fails here. It is
// what makes an unblock from ANY door resume on the preserved worktree, not just
// the Resume dialog.

describe('pause-release adapter registration', () => {
  const PAUSED_AGENT = {
    id: 'agent-paused-9',
    status: 'paused',
    taskId: 'task-xyz',
    metadata: { isWorktree: true, worktreeBranch: 'cos/task-xyz/agent-paused-9', workspacePath: '/tmp/worktrees/agent-paused-9' },
  };
  const PAUSED_TASK = {
    id: 'task-xyz',
    status: 'blocked',
    metadata: { blockedCategory: 'agent-paused', pausedAgentId: 'agent-paused-9' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    pausedAgents.clear();
    getAgentRecord.mockResolvedValue(PAUSED_AGENT);
  });

  it('is wired at module load', () => {
    expect(hasPauseReleaseAdapter()).toBe(true);
  });

  it('resolves the pointer from the agent the task names', async () => {
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/task-xyz/agent-paused-9' });
    await expect(resolvePausedTaskResume(PAUSED_TASK)).resolves.toMatchObject({ existingBranch: 'cos/task-xyz/agent-paused-9' });
    expect(resolveTaskResumePatch).toHaveBeenCalledWith({
      task: PAUSED_TASK, agentId: 'agent-paused-9', agentMetadata: PAUSED_AGENT.metadata,
    });
  });

  it('resolves empty when the task names no paused agent', async () => {
    await expect(resolvePausedTaskResume({ id: 't', metadata: {} })).resolves.toEqual({});
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('retires the paused record immediately, with the verdict resumeAgent would write', async () => {
    getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, metadata: { ...PAUSED_AGENT.metadata, runId: 'run-adapter', pausedAt: '2026-08-10T00:00:00.000Z' } });
    pausedAgents.set('agent-paused-9', { pausedAt: 'now' });
    await retirePausedAgent('agent-paused-9', 'task-xyz', 'cos/task-xyz/agent-paused-9');
    expect(completeAgentRun).toHaveBeenCalledWith('run-adapter', '', 143, 0, expect.objectContaining({ category: 'interrupted' }), false, null, { endedAt: '2026-08-10T00:00:00.000Z' });
    expect(completeAgentRun.mock.invocationCallOrder[0]).toBeLessThan(markAgentComplete.mock.invocationCallOrder[0]);
    expect(pausedAgents.has('agent-paused-9')).toBe(false);
    expect(markAgentComplete).toHaveBeenCalledWith('agent-paused-9', {
      success: false,
      resumed: true,
      resumedTaskId: 'task-xyz',
      error: 'Resumed agent agent-paused-9 — task task-xyz requeued on cos/task-xyz/agent-paused-9',
    });
  });

  it('is a no-op when the record is no longer paused — the second retire must not re-complete it', async () => {
    getAgentRecord.mockResolvedValue({ ...PAUSED_AGENT, status: 'completed' });
    await retirePausedAgent('agent-paused-9', 'task-xyz', null);
    expect(markAgentComplete).not.toHaveBeenCalled();
  });
});

// A server restart kills every agent PTY without running a completion hook, so
// the ONLY thing that retires those runs is this sweep. Before its retry carried a
// resume pointer, every restart-killed task was re-dispatched to a fresh agent
// with a fresh worktree, which redid work still sitting on disk.
describe('orphan retries resume what the dead run left behind', () => {
  const deadMetadata = { isWorktree: true, sourceWorkspace: '/repo', worktreeBranch: 'cos/task-1/agent-dead' };
  const deadAgent = { id: 'agent-dead', status: 'running', pid: null, taskId: 'task-1', metadata: deadMetadata };
  const pointer = { branchName: 'cos/task-1/agent-dead', worktreePath: '/w/agent-dead' };

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([deadAgent]);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    resolveTaskResumePatch.mockResolvedValue({});
    committedDuringRun.mockReset().mockResolvedValue(false);
    activeAgents.clear();
    runnerAgents.clear();
  });

  // The sweep is the only place that knows an agent DIED rather than exited, so
  // it is the only place that can put that distinction in the ledger (#4540).
  it('does not retire or retry an exited runner while completion owns its outcome', async () => {
    completingAgents.add(deadAgent.id);
    try {
      await cleanupOrphanedAgents();
      expect(retireDeadAgent).not.toHaveBeenCalled();
      expect(resolveTaskResumePatch).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalled();
    } finally {
      completingAgents.delete(deadAgent.id);
    }
  });

  it('records the reap in the lifecycle ledger, keyed by agent when no run id survived', async () => {
    await cleanupOrphanedAgents();

    expect(appendRunEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'run.orphan-recovered',
      agentId: 'agent-dead',
      taskId: 'task-1',
      runId: undefined,
      data: expect.objectContaining({ hasRunId: false, interruptedByRestart: false })
    }));
  });

  // The sweep re-runs every 15 minutes and can re-observe the same dead agent if
  // the completeAgent write never landed. The ledger's default id covers the
  // wall-clock timestamp, so without an explicit natural key a retry would file
  // a second "this agent died" fact for one death.
  it('keys the reap on the agent life, so a repeated sweep dedupes', async () => {
    await cleanupOrphanedAgents();
    await cleanupOrphanedAgents();

    const ids = appendRunEvent.mock.calls
      .filter(([e]) => e.kind === 'run.orphan-recovered')
      .map(([e]) => e.eventId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toContain('agent-dead');
  });

  it('hands the dead agent’s worktree metadata from the sweep to the retry handler', async () => {
    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(resolveTaskResumePatch).toHaveBeenCalledWith({
      task: expect.objectContaining({ id: 'task-1' }),
      agentId: 'agent-dead',
      agentMetadata: expect.objectContaining(deadMetadata)
    });
  });

  // Ordering is the whole contract: the pointer must reflect what SURVIVED
  // cleanup, and must land in the SAME write that flips the task to pending —
  // that flip emits tasks:changed, which can spawn the retry immediately.
  it('resolves the pointer after worktree cleanup and writes it with the requeue', async () => {
    const order = [];
    cleanupAgentWorktree.mockImplementation(() => { order.push('cleanup'); });
    resolveTaskResumePatch.mockImplementation(() => {
      order.push('resolve');
      return Promise.resolve({ existingBranch: pointer.branchName, resumedFromAgentId: 'agent-dead', resumeWorktreePath: pointer.worktreePath });
    });
    updateTask.mockImplementation(() => { order.push('requeue'); return Promise.resolve(true); });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(order).toEqual(['cleanup', 'resolve', 'requeue']);
    expect(updateTask).toHaveBeenCalledWith('task-1', {
      status: 'pending',
      metadata: expect.objectContaining({
        existingBranch: pointer.branchName,
        resumedFromAgentId: 'agent-dead',
        resumeWorktreePath: pointer.worktreePath
      })
    }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
  });

  it('skips the resume entirely when the dead agent had no task', async () => {
    getAgents.mockResolvedValue([{ ...deadAgent, taskId: null }]);

    await cleanupOrphanedAgents();

    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  // The run-record-before-agent-record ordering, and the runId-gated skip, are now
  // `retireDeadAgent`'s own contract — pinned for real (mocked leaves, real function)
  // in `agentFinalization.retireDeadAgent.test.js`. This suite only confirms the sweep
  // hands it the per-caller facts (the interrupted/orphaned exit code, the elapsed
  // duration, the error message and category) it needs to close that run correctly.
  it('hands retireDeadAgent the orphaned exit code, duration and category for the dead run', async () => {
    getAgents.mockResolvedValue([{
      ...deadAgent,
      pid: 2147483646,
      startedAt: new Date(Date.now() - 60000).toISOString(),
      metadata: { ...deadMetadata, runId: 'run-orphan' },
      output: [{ line: 'last buffered line' }],
    }]);

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      exitCode: 1,
      duration: expect.any(Number),
      errorMessage: 'Agent process terminated unexpectedly',
      category: 'orphaned',
    }));
  });

  // An archived owner with no receipt cannot prove this retry episode.
  it('holds the task when no agent metadata is available', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await handleOrphanedTask('task-1', 'unknown-reset', getTaskById);

    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('checks for completed work in the orphaned agent’s actual workspace', async () => {
    committedDuringRun.mockResolvedValueOnce(true);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { workspacePath: '/example-app' },
      agentStartedAt: '2026-08-09T00:00:00.000Z',
    });

    expect(committedDuringRun).toHaveBeenCalledWith('/example-app', Date.parse('2026-08-09T00:00:00.000Z'));
    expect(updateTask).toHaveBeenCalledWith('task-1', { status: 'completed' }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
  });

  it('requeues an orphaned PR-delivery worktree task with its resume pointer instead of completing on a local commit', async () => {
    const task = { id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 0, totalSpawnCount: 1 } };
    committedDuringRun.mockResolvedValue(true);
    resolveTaskResumePatch.mockResolvedValueOnce({ resumedFromAgentId: 'agent-dead', existingBranch: 'claim/issue-1' });
    try {
      await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
        agentMetadata: { workspacePath: '/example-app/claim-checkout', isWorktree: true, worktreeBranch: 'claim/issue-1' },
        agentStartedAt: '2026-08-09T00:00:00.000Z',
      });
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalledWith(task.id, { status: 'completed' }, expect.anything(), expect.anything());
      expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending',
        metadata: expect.objectContaining({ resumedFromAgentId: 'agent-dead', existingBranch: 'claim/issue-1' }) }), 'user', expect.any(Object));
    } finally {
      committedDuringRun.mockResolvedValue(false);
    }
  });

  it.each([
    ['a bound claim branch', { claimBranch: 'claim/issue-1', claimBranches: ['claim/issue-1'] }],
    ['a pinned claim before its branch binds', { claimBranch: 'claim/issue-1', claimPicksOwnBranch: false, claimSelectionPending: true, configClaimFlow: true }],
    ['a claim that picks its own branch', { claimPicksOwnBranch: true }],
  ])('requeues an orphaned server-provisioned claim run (%s) instead of completing on a local commit', async (_label, bindings) => {
    const task = { id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 0, totalSpawnCount: 1 } };
    committedDuringRun.mockResolvedValue(true);
    resolveTaskResumePatch.mockResolvedValueOnce({ resumedFromAgentId: 'agent-dead', existingBranch: 'claim/issue-1' });
    try {
      await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
        agentMetadata: { workspacePath: '/example-app/claim-checkout', isWorktree: false, ...bindings },
        agentStartedAt: '2026-08-09T00:00:00.000Z',
      });
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(updateTask).not.toHaveBeenCalledWith(task.id, { status: 'completed' }, expect.anything(), expect.anything());
      expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending',
        metadata: expect.objectContaining({ resumedFromAgentId: 'agent-dead' }) }), 'user', expect.any(Object));
    } finally {
      committedDuringRun.mockResolvedValue(false);
    }
  });

  it('does not treat a shared-checkout commit as proof an orphaned release finished', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'do-release', orphanRetryCount: 0, totalSpawnCount: 1 } };
    committedDuringRun.mockResolvedValue(true);
    resolveTaskResumePatch.mockResolvedValueOnce({ resumedFromAgentId: 'agent-dead' });
    try {
      await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
        agentMetadata: { taskAnalysisType: 'do-release', workspacePath: '/example-app', isWorktree: false },
        agentStartedAt: '2026-08-09T00:00:00.000Z',
      });
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending',
        metadata: expect.objectContaining({ resumedFromAgentId: 'agent-dead' }) }), 'internal', expect.any(Object));
      expect(addTask).not.toHaveBeenCalled();
    } finally {
      committedDuringRun.mockResolvedValue(false);
    }
  });

  it('requeues an interrupted release without a historical lineage hold', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'do-release', orphanRetryCount: 1, totalSpawnCount: 2 } };
    resolveTaskResumePatch.mockRejectedValueOnce(new Error('candidate-terminal-receipt-unverified'));
    await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
      agentMetadata: { taskAnalysisType: 'do-release', isWorktree: false }, interrupted: true,
    });
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending',
      metadata: expect.objectContaining({ orphanRetryCount: 1, totalSpawnCount: 1 }) }), 'internal', expect.any(Object));
    const update = updateTask.mock.calls.find(([id]) => id === task.id)[1];
    expect(update.metadata.blockedCategory).not.toBe('release-candidate-recovery');
  });

  it('retains the captured predecessor on an unpublished orphan requeue without resetting retry budget', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'do-release', orphanRetryCount: 0, totalSpawnCount: 2 } };
    resolveTaskResumePatch.mockResolvedValueOnce({ resumedFromAgentId: 'agent-dead' });
    await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
      agentMetadata: { taskAnalysisType: 'do-release', isWorktree: false },
    });
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending',
      metadata: expect.objectContaining({ resumedFromAgentId: 'agent-dead', orphanRetryCount: 1, totalSpawnCount: 2 }) }),
    'internal', expect.objectContaining({ recoveryOwner: expect.objectContaining({ id: 'agent-dead' }) }));
  });

  // A dead swarm picker's bound claims have no pinned-target pointer. Without a
  // delivery reference the relaunch reads them as other runs' work, reports the
  // queue exhausted, and the claim verifier refuses that on every retry.
  it('points the relaunch of a dead swarm picker at its retained claims', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'claim-issue', orphanRetryCount: 0, totalSpawnCount: 1 } };
    await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
      agentMetadata: { taskAnalysisType: 'claim-issue', isWorktree: false, claimPicksOwnBranch: true,
        claimBranches: ['claim/issue-11', 'claim/issue-12', 'claim/issue-13'], claimReleasedBranches: ['claim/issue-12'] },
    });
    const update = updateTask.mock.calls.find(([id]) => id === task.id)[1];
    expect(update.status).toBe('pending');
    expect(update.metadata).toMatchObject({ deliveryDecisionAgentId: 'agent-dead', lastOrphanedAgentId: 'agent-dead',
      taskOutcome: { status: 'incomplete' } });
    expect(update.metadata.taskOutcome.reason).toContain('claim/issue-11, claim/issue-13.');
    expect(update.metadata.taskOutcome.reason).not.toContain('claim/issue-12');
  });

  it('leaves the delivery reference alone when the dead claim picker bound nothing', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'claim-issue', orphanRetryCount: 0, totalSpawnCount: 1 } };
    await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
      agentMetadata: { taskAnalysisType: 'claim-issue', isWorktree: false, claimPicksOwnBranch: true, claimBranches: [] },
    });
    const update = updateTask.mock.calls.find(([id]) => id === task.id)[1];
    expect(update.status).toBe('pending');
    expect(update.metadata.deliveryDecisionAgentId).toBeUndefined();
    expect(update.metadata.taskOutcome).toBeUndefined();
  });

  it('keeps an unpublished release with exhausted orphan budget blocked before lineage lookup', async () => {
    const task = { id: 'task-1', taskType: 'internal', status: 'in_progress', description: 'Release fixture',
      metadata: { analysisType: 'do-release', orphanRetryCount: 2, totalSpawnCount: 3 } };
    await handleProvenOrphan(task.id, 'agent-dead', vi.fn().mockResolvedValue(task), {
      agentMetadata: { taskAnalysisType: 'do-release', isWorktree: false },
    });
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'blocked',
      metadata: expect.objectContaining({ blockedCategory: 'max-retries', orphanRetryCount: 3, totalSpawnCount: 3 }) }),
    'internal', expect.any(Object));
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  // `Date.parse(1754696324000)` stringifies its argument and returns NaN, which
  // would silently skip the probe for any caller holding an epoch-ms start time.
  it('accepts a raw epoch-ms start time, not just the persisted ISO string', async () => {
    committedDuringRun.mockResolvedValueOnce(true);
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { workspacePath: '/example-app' },
      agentStartedAt: 1754696324000,
    });

    expect(committedDuringRun).toHaveBeenCalledWith('/example-app', 1754696324000);
    expect(updateTask).toHaveBeenCalledWith('task-1', { status: 'completed' }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
  });

  // Without a run window there is nothing to attribute a commit to — probing an
  // unbounded `git log` would credit this task with any commit already in the
  // repo, including another agent's, and complete a task that did nothing (#3637).
  it('holds before the commit probe when the dead run has no start time', async () => {
    const task = { id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} };
    const agentMetadata = bindDispatchFixture(task, { workspacePath: '/example-app' });
    getTaskById.mockResolvedValue(task);

    await handleOrphanedTask('task-1', 'agent-dead', getTaskById, {
      agentMetadata,
    });

    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });
});

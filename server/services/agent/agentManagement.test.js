/**
 * Tests for handleOrphanedTask — guards that prevent duplicate investigation
 * tasks when the same underlying task is orphaned by multiple agents in the
 * same cleanup sweep.
 *
 * The bug: cleanupOrphanedAgents iterates over all stale "running" agents and
 * calls handleOrphanedTask once per agent. If two agents shared a taskId, the
 * first call would block the task with 'max-retries' and spawn an investigation
 * task; the second call would see the (now-blocked) task, increment
 * orphanRetryCount again, and spawn ANOTHER investigation task. The addTask
 * dedup at cos.js:2194 doesn't catch it because the description body embeds
 * per-agent retryCount/agentId, so the strings differ.
 *
 * The guard added at agentManagement.js:381 short-circuits handleOrphanedTask
 * when the task is already blocked with 'max-retries' or 'orphan-cooldown'.
 *
 * Also covers the Windows tasklist CSV handling in getAgentProcessStats,
 * driven through the real exported function with a mocked `exec`.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { ChildProcess } from '../../lib/childProcess.js';
import { pinPlatform } from '../../lib/testHelper.js';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-agent-management-'),
}));
afterAll(cleanupTempDataRoots);

// The lifecycle ledger is a real file writer (data/cos/run-events.jsonl). Mocked
// so the sweep's telemetry lands in a spy instead of the developing install's
// ledger — and so the orphan-boundary assertion below can read the envelope.
const { appendRunEvent } = vi.hoisted(() => ({ appendRunEvent: vi.fn(async () => ({ appended: true })) }));
vi.mock('./agentRunEventLog.js', () => ({ appendRunEvent }));

vi.mock('../cos/cosTaskStore.js', () => ({
  updateTask: vi.fn().mockResolvedValue(true),
  addTask: vi.fn().mockResolvedValue({ id: 'sys-mocked' }),
  getTaskById: vi.fn(),
  getAllTasks: vi.fn(),
  reviveBlockedTask: vi.fn().mockResolvedValue(true)
}));
vi.mock('../cos/cosTaskGenerator.js', () => ({
  evaluateTasks: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('../cos/cos.js', () => ({
  forceSpawnTask: vi.fn().mockResolvedValue({ success: true })
}));

const { execMock, taskkillMock } = vi.hoisted(() => ({ execMock: vi.fn(), taskkillMock: vi.fn() }));
vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    exec: execMock,
    spawn: (command, ...args) => command === 'taskkill' ? taskkillMock(...args) : actual.spawn(command, ...args),
  };
});

vi.mock('../cos/cosEvents.js', () => ({
  cosEvents: new EventEmitter(),
  emitLog: vi.fn()
}));

vi.mock('../../lib/gitCommitProbe.js', async (importOriginal) => ({
  ...(await importOriginal()),
  committedDuringRun: vi.fn().mockResolvedValue(false),
}));
vi.mock('./agentRunTracking.js', () => ({
  completeAgentRun: vi.fn().mockResolvedValue(undefined),
}));

// Stub other transitive imports we don't exercise in handleOrphanedTask.
// The DEFINING module, not the `cosAgentLifecycle.js` module — mirrors the production
// import (#3450). Mocking the barrel here would silently stop applying and let
// the real state layer load.
// `isLiveAgentRecord` and the sentinel come from the real module — the reverse
// prune turns on that predicate, so a re-implemented copy here would keep
// passing while the real one changed underneath it.
vi.mock('../cos/cosAgentLifecycle.js', async (importOriginal) => {
  const getAgents = vi.fn().mockResolvedValue([]);
  return {
    ...(await importOriginal()),
    completeAgent: vi.fn().mockResolvedValue(undefined),
    updateAgent: vi.fn().mockResolvedValue(undefined),
    getAgents,
    getAgentRecord: vi.fn().mockResolvedValue(null),
    // The sweep re-reads every listed record before judging it. One store backs
    // both reads, so the default answers with the record the last list held; a
    // test that stages a change between the two reads overrides this.
    readAgentRecordOrUnreadable: vi.fn(async (id) =>
      (await getAgents.mock.results.at(-1)?.value)?.find(agent => agent.id === id) ?? null),
  };
});
vi.mock('../cos/cosRunnerClient.js', () => ({
  killAgentViaRunner: vi.fn(),
  pauseAgentViaRunner: vi.fn(),
  getAgentStatsFromRunner: vi.fn(),
  getActiveAgentsFromRunner: vi.fn().mockResolvedValue([])
}));
vi.mock('../shell.js', () => ({ writeToSession: vi.fn(), killSession: vi.fn() }));
vi.mock('./agentWorktreeCleanup.js', () => ({
  cleanupAgentWorktree: vi.fn(),
  resolveTaskResumePatch: vi.fn().mockResolvedValue({})
}));
// `retireDeadAgent`'s own step-order/private-security/argument-shaping behavior has its
// own suite (`agentFinalization.retireDeadAgent.test.js`) against the real function — this
// file only asserts that the sweep WIRES it with the right facts. Mocked here as a plain
// stub (not `importOriginal`) to keep this suite from dragging in agentFinalization.js's
// whole provider/codeReview/agentCompletion closure, same reason the rest of this file
// mocks its neighbors.
vi.mock('./agentFinalization.js', () => ({
  retireDeadAgent: vi.fn().mockResolvedValue({ success: false }),
  stampLiExecutionVerdict: vi.fn(async (taskUpdate) => taskUpdate),
}));
// Only the two I/O functions are stubbed — HOST_SHUTDOWN_REASON stays real so
// the breadcrumb value the tests assert can't drift from the one production writes.
vi.mock('../../lib/hostShutdown.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readHostShutdownMarker: vi.fn().mockResolvedValue(null),
  clearHostShutdownMarker: vi.fn().mockResolvedValue(undefined),
}));
// Real admission over a per-file temp directory with only the settlement
// release observable via spy. Isolated from the live install's maintenance state.
// The sweep also reconciles dead-owner reservations. This file's maintenance
// proxy forwards every other method to the test journal, so the reconcile must
// stay stubbed or a test would stamp publication residue.
const { maintenanceTestDir } = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return { maintenanceTestDir: mkdtempSync(join(tmpdir(), 'agent-management-maintenance-')) };
});
afterAll(() => {
  rmSync(maintenanceTestDir, { recursive: true, force: true });
});

vi.mock('./agentMaintenanceReservations.js', { spy: true });
vi.mock('../deadOwnerReservations.js', () => ({
  reconcileDeadOwnerReservations: vi.fn(() => ({ marked: 0, released: 0 })),
}));
vi.mock('../../lib/maintenanceAdmission.js', async (importOriginal) => {
  const actual = await importOriginal();
  const finishResource = vi.fn().mockResolvedValue([]);
  const admission = actual.createMaintenanceAdmission(maintenanceTestDir, { assertWrite: () => {} });
  return { ...actual, maintenance: new Proxy(admission, { get: (target, key) => key === 'finishResource' ? finishResource : target[key] }) };
});
vi.mock('./agentRunnerSync.js', () => ({ syncRunnerAgents: vi.fn().mockResolvedValue(0), readRunnerCompletionReceipt: vi.fn().mockResolvedValue(null), holdRecoveredRunnerOllamaWork: vi.fn().mockResolvedValue(() => {}) }));
// The sweep defers this import for a receipt-backed completion (#14261).
vi.mock('./agentLifecycle.js', () => ({ handleAgentCompletion: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./agentRunnerOutputBatchers.js', () => ({ flushRunnerOutputBatcher: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../worktreeManager.js', () => ({ cleanupOrphanedWorktrees: vi.fn() }));
vi.mock('../creativeDirector/local.js', () => ({
  updateRun: vi.fn().mockResolvedValue(undefined),
  getProject: vi.fn().mockResolvedValue(null),
}));
vi.mock('../creativeDirector/planAdvance.js', () => ({ advanceAfterPlanStepSettled: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../creativeDirector/completionHook.js', () => ({ advanceAfterSceneSettled: vi.fn().mockResolvedValue(undefined) }));

import { handleOrphanedTask, pauseAgent, resumeAgent, relaunchAgent, settleOrphanedCreativeDirectorRun, cleanupOrphanedAgents, killAgent, getAgentProcessStats } from './agentManagement.js';
import { flushRunnerOutputBatcher } from './agentRunnerOutputBatchers.js';
import { completeAgentRun } from './agentRunTracking.js';
import * as fileUtils from '../../lib/fileUtils.js';
import { retireDeadAgent, stampLiExecutionVerdict } from './agentFinalization.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { reconcileStaleAgentReservations } from './agentMaintenanceReservations.js';
import { cleanupAgentWorktree, resolveTaskResumePatch } from './agentWorktreeCleanup.js';
import { getAgents, updateAgent, getAgentRecord, readAgentRecordOrUnreadable, AGENT_RECORD_UNREADABLE, completeAgent as markAgentComplete } from '../cos/cosAgentLifecycle.js';
import { updateRun, getProject } from '../creativeDirector/local.js';
import { advanceAfterPlanStepSettled } from '../creativeDirector/planAdvance.js';
import { advanceAfterSceneSettled } from '../creativeDirector/completionHook.js';
import { updateTask, addTask, getTaskById, getAllTasks, reviveBlockedTask } from '../cos/cosTaskStore.js';
import { forceSpawnTask } from '../cos/cos.js';
import { pauseAgentViaRunner, killAgentViaRunner, getActiveAgentsFromRunner } from '../cos/cosRunnerClient.js';
import { emitLog } from '../cos/cosEvents.js';
import * as shellService from '../shell.js';
import { readHostShutdownMarker, clearHostShutdownMarker } from '../../lib/hostShutdown.js';
import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { holdRecoveredRunnerOllamaWork, readRunnerCompletionReceipt } from './agentRunnerSync.js';
import { handleAgentCompletion } from './agentLifecycle.js';
import { activeAgents, runnerAgents, completingAgents, spawningTasks, pausedAgents, consumePausedAgentExit, userTerminatedAgents } from './agentState.js';

// Stamp the task as a real dispatch does and return agent metadata carrying the
// receipt that dispatch binds. Legacy fixtures deliberately omit this helper
// when testing fail-closed recovery.
function bindDispatchFixture(task, metadata = {}) {
  const at = task.metadata?.lastSpawnedAt || '2026-01-01T00:00:00.000Z';
  const count = Number(task.metadata?.totalSpawnCount) || 1;
  task.metadata = { ...task.metadata, lastSpawnedAt: at, totalSpawnCount: count };
  return { ...metadata, completionTaskDispatch: { taskId: task.id, taskType: task.taskType || 'user',
    expected: [['claimedBy', 'fixture-instance'], ['claimedAt', at], ['lastSpawnedAt', at], ['totalSpawnCount', count]] } };
}

async function handleProvenOrphan(taskId, agentId, getTask, options = {}) {
  const task = await getTask(taskId);
  const startedAt = options.agentStartedAt || '2026-01-01T00:00:01.000Z';
  const agentMetadata = bindDispatchFixture(task, options.agentMetadata || {});
  return handleOrphanedTask(taskId, agentId, vi.fn().mockResolvedValue(task), {
    ...options, agentMetadata, agentStartedAt: startedAt,
  });
}

async function prepareProvenSweep() {
  const task = await getTaskById('task-1');
  const agents = (await getAgents()).map(agent => ({ ...agent, metadata: { ...agent.metadata } }));
  const agent = agents.find(entry => entry.taskId === task?.id);
  if (!task || !agent) return;
  agent.startedAt ||= '2026-01-01T00:00:01.000Z';
  agent.metadata = bindDispatchFixture(task, agent.metadata);
  getTaskById.mockResolvedValue(task);
  getAgents.mockResolvedValue(agents);
}

/**
 * A direct-mode agent's spawned handle. Its prototype is ChildProcess so it
 * takes killProcessTree's spawned-child branch (Windows `taskkill` tree / POSIX
 * signal) rather than the node-pty branch, exactly as a real `spawn()` result
 * would — mirroring `makeFakeChild` in `lib/bufferedSpawn.test.js`.
 */
const fakeChildProcess = (kill = vi.fn()) =>
  Object.assign(Object.create(ChildProcess.prototype), { kill });
import { hasPauseReleaseAdapter, resolvePausedTaskResume, retirePausedAgent } from '../../lib/taskPauseHold.js';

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

describe('handleOrphanedTask — duplicate-investigation guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeAgents.clear();
    pausedAgents.clear();
  });

  it.each(['content-refusal', 'content-filtered'])('keeps persisted %s terminal after a restart', category => {
    const task = { id: 'task-refused', taskType: 'internal', status: 'in_progress', metadata: {} };
    const executionInterruption = { category, source: 'provider', at: '2026-01-01T00:00:00Z' };
    return handleOrphanedTask(task.id, 'agent-refused', vi.fn().mockResolvedValue(task), {
      interrupted: true, agentMetadata: { executionInterruption },
    }).then(() => {
      expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'blocked',
        metadata: expect.objectContaining({ blockedCategory: category, executionInterruption }),
      }), 'internal');
      expect(addTask).not.toHaveBeenCalled();
      expect(resolveTaskResumePatch).not.toHaveBeenCalled();
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(forceSpawnTask).not.toHaveBeenCalled();
    });
  });

  it('does not revive a refused task when a later sweep lacks the agent record', async () => {
    const task = { id: 'task-refused', status: 'blocked', metadata: { blockedCategory: 'content-refusal' } };
    await handleOrphanedTask(task.id, 'agent-refused', vi.fn().mockResolvedValue(task), { interrupted: true });
    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('blocks an interrupted private assessment without retrying or investigating its transcript', async () => {
    const task = { id: 'task-private', taskType: 'internal', status: 'in_progress',
      metadata: { analysisType: 'private-security-assessment', orphanRetryCount: 4 } };
    await handleOrphanedTask(task.id, 'agent-private', vi.fn().mockResolvedValue(task), { interrupted: true });
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'blocked',
      metadata: expect.objectContaining({ blockedCategory: 'private-security-assessment-failed' }),
    }), 'internal');
    expect(addTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('skips tasks already blocked with blockedCategory=max-retries (no new investigation task)', async () => {
    const blockedTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: {
        blockedCategory: 'max-retries',
        blockedReason: 'orphan retries exceeded (3/3)',
        orphanRetryCount: 3,
        totalSpawnCount: 3
      }
    };
    const getTaskById = vi.fn().mockResolvedValue(blockedTask);

    await handleOrphanedTask('task-foo', 'agent-second', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('skips tasks already blocked with blockedCategory=orphan-cooldown', async () => {
    const cooldownTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: {
        blockedCategory: 'orphan-cooldown',
        cooldownUntil: new Date(Date.now() + 60000).toISOString(),
        orphanRetryCount: 1
      }
    };
    const getTaskById = vi.fn().mockResolvedValue(cooldownTask);

    await handleOrphanedTask('task-foo', 'agent-second', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('still skips user-terminated tasks (preserves prior behavior)', async () => {
    const terminatedTask = {
      id: 'task-foo',
      status: 'blocked',
      taskType: 'user',
      description: 'Original work',
      metadata: { blockedCategory: 'user-terminated' }
    };
    const getTaskById = vi.fn().mockResolvedValue(terminatedTask);

    await handleOrphanedTask('task-foo', 'agent-x', getTaskById);

    expect(updateTask).not.toHaveBeenCalled();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('still processes a fresh in_progress task (resets to pending for retry)', async () => {
    const inProgressTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 0, totalSpawnCount: 1 }
    };
    const getTaskById = vi.fn().mockResolvedValue(inProgressTask);

    await handleProvenOrphan('task-foo', 'agent-orphaned', getTaskById);

    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask).toHaveBeenCalledWith(
      'task-foo',
      expect.objectContaining({
        status: 'pending',
        metadata: expect.objectContaining({
          orphanRetryCount: 1,
          lastOrphanedAgentId: 'agent-orphaned'
        })
      }),
      'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) })
    );
    expect(addTask).not.toHaveBeenCalled();
  });

  it('files the investigation unattended and links it back to the orphaned task for auto-retry', async () => {
    // orphanRetryCount: 2 -> retryCount 3 hits MAX_ORPHAN_RETRIES, tripping the
    // "else" branch that blocks the task and spawns an investigation task.
    const exhaustedTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 2, totalSpawnCount: 2 }
    };
    const getTaskById = vi.fn().mockResolvedValue(exhaustedTask);
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

    await handleProvenOrphan('task-foo', 'agent-orphaned', getTaskById);

    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0]).toMatchObject({
      description: expect.stringContaining('[Auto-Fix] Investigate repeated agent orphaning'),
      approvalRequired: false,
      // The link the auto-retry reads: completing this investigation revives
      // `task-foo` instead of leaving it blocked for a human.
      isInvestigation: true,
      affectedTasks: ['task-foo'],
      // And the key the loop policy reads — without it stamped here, a repeat of
      // this same cause could never be recognized as a loop.
      investigationFingerprint: 'max-retries:user:none',
    });
  });

  it('holds the orphan investigation for a human when the same cause was already investigated today', async () => {
    const exhaustedTask = {
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { orphanRetryCount: 2, totalSpawnCount: 2 }
    };
    getAllTasks.mockResolvedValue({
      user: { tasks: [] },
      cos: {
        tasks: [{
          id: 'sys-prior',
          status: 'completed',
          metadata: {
            isInvestigation: true,
            investigationFingerprint: 'max-retries:user:none',
            updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          }
        }]
      }
    });

    await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(exhaustedTask));

    expect(addTask.mock.calls[0][0]).toMatchObject({
      approvalRequired: true,
      approvalReason: 'investigation-loop:repeat-fingerprint',
    });
    expect(addTask.mock.calls[0][0].description).toContain('Why this is held for you');
  });

  // #8440: before this fix, only the post-restart recovery path
  // (`completeUntrackedAgentFromCosState`) stamped the LI hand-off verdict — a
  // task orphaned by the boot/health-check sweep (this function) reached a
  // terminal state with NO verdict, so the originating peer never learned
  // whether its proposal worked. These three pin every terminal settlement
  // `handleOrphanedTask` itself makes. `stampLiExecutionVerdict` is mocked to an
  // identity passthrough in this file (see the `./agentFinalization.js` mock
  // above) — its own no-op/build behavior is covered for real in
  // `agentFinalization.stampLiExecutionVerdict.test.js` — so these assert on the
  // WIRING: is it called, with the task and the right success flag, before the
  // task is persisted terminal.
  describe('stamps the LI execution verdict on every terminal settlement (#8440)', () => {
    const liTask = (overrides) => ({
      id: 'task-foo',
      status: 'in_progress',
      taskType: 'user',
      description: 'Original work',
      metadata: { liProposal: { appId: 'app-example', slug: 'example-slug' }, ...overrides },
    });

    it('stamps success:false when the retry budget is exhausted (blocked, max-retries)', async () => {
      const exhaustedTask = liTask({ orphanRetryCount: 2, totalSpawnCount: 2 });
      getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(exhaustedTask));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked' }),
        exhaustedTask,
        { success: false }
      );
      expect(updateTask).toHaveBeenCalledWith('task-foo', expect.objectContaining({ status: 'blocked' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    });

    it('stamps success:false when the orphan retry is in cooldown (blocked, orphan-cooldown)', async () => {
      const cooldownTask = liTask({ orphanRetryCount: 1, lastOrphanedAt: new Date().toISOString() });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(cooldownTask));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked' }),
        cooldownTask,
        { success: false }
      );
    });

    it('stamps success:true when the commit probe finds the dead run actually finished (completed)', async () => {
      const task = liTask({});
      committedDuringRun.mockResolvedValueOnce(true);

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(task), {
        agentStartedAt: new Date().toISOString(),
      });

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(
        { status: 'completed' },
        task,
        { success: true }
      );
      expect(updateTask).toHaveBeenCalledWith('task-foo', expect.objectContaining({ status: 'completed' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    });

    it('still calls the stamp (a no-op for it) for a task with no liProposal', async () => {
      const task = { id: 'task-foo', status: 'in_progress', taskType: 'user',
        description: 'Original work', metadata: { orphanRetryCount: 2, totalSpawnCount: 2 } };
      getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

      await handleProvenOrphan('task-foo', 'agent-orphaned', vi.fn().mockResolvedValue(task));

      expect(stampLiExecutionVerdict).toHaveBeenCalledWith(expect.anything(), task, { success: false });
    });
  });
});

// Pins the exact metadata handleOrphanedTask persists for each recovery outcome and
// the precedence between its guards (#12945). The retry budget is a documented
// contract (#3202 refund rules): a drift here retries a task forever or blocks it early.
describe('handleOrphanedTask — persisted outcome shapes and guard precedence (#12945)', () => {
  const NOW = Date.parse('2026-06-01T12:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const MIN = 60 * 1000;
  const taskWith = (metadata, status = 'in_progress') =>
    ({ id: 'task-foo', status, taskType: 'user', description: 'Original work', metadata });
  const run = (task, options) => handleProvenOrphan('task-foo', 'agent-dead', vi.fn().mockResolvedValue(task), options);
  const persisted = () => {
    const call = updateTask.mock.calls[0];
    expect(call[3]).toMatchObject({ expectedStatus: 'in_progress', expectedTask: { metadata: expect.any(Object) },
      recoveryOwner: { id: 'agent-dead', startedAt: '2026-01-01T00:00:01.000Z' } });
    const { lastSpawnedAt, ...outcome } = call[1].metadata;
    expect(lastSpawnedAt).toBe('2026-01-01T00:00:00.000Z');
    return [call[0], { ...call[1], metadata: outcome }, call[2]];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not rescue commits or requeue a task owned by repository cleanup after restart', async () => {
    await run(taskWith({ deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: 'agent-dead' }));
    expect(updateTask).not.toHaveBeenCalled();
    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  // Only the run that is still the task's latest dispatch may grant its retry.
  // Every other orphan keeps its breadcrumb and checkout for an explicit decision.
  it.each([
    ['whose receipt charged more spawns than the task retained', (task, agentMetadata) => {
      agentMetadata.completionTaskDispatch.expected = agentMetadata.completionTaskDispatch.expected
        .map(([key, value]) => [key, key === 'totalSpawnCount' ? 2 : value]);
    }],
    ['superseded by a later dispatch', task => { task.metadata.lastSpawnedAt = 'later-spawn'; task.metadata.totalSpawnCount = 2; }],
    ['dispatched before a budget reset', task => { delete task.metadata.totalSpawnCount; }],
    ['whose receipt names another task', (task, agentMetadata) => { agentMetadata.completionTaskDispatch.taskId = 'task-other'; }],
  ])('holds an orphan %s, retaining the restart breadcrumb and checkout', async (_label, drift) => {
    const task = taskWith({ claimedBy: 'fixture', claimedAt: 'claim', lastSpawnedAt: 'spawn', totalSpawnCount: '1' });
    const agentMetadata = bindDispatchFixture(task, { interruptedBy: 'host-shutdown' });
    drift(task, agentMetadata);
    await handleOrphanedTask(task.id, 'agent-dead', vi.fn().mockResolvedValue(task),
      { agentMetadata, agentStartedAt: iso(NOW - MIN), interrupted: true });
    expect(updateTask).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
    expect(committedDuringRun).not.toHaveBeenCalled();
  });

  it('holds an orphan with a missing dispatch receipt', async () => {
    const task = taskWith({ totalSpawnCount: 1 });
    const agentMetadata = bindDispatchFixture(task);
    delete agentMetadata.completionTaskDispatch;
    await handleOrphanedTask(task.id, 'agent-dead', vi.fn().mockResolvedValue(task),
      { agentMetadata, agentStartedAt: iso(NOW - MIN) });
    expect(updateTask).not.toHaveBeenCalled();
    expect(resolveTaskResumePatch).not.toHaveBeenCalled();
  });

  it('does not file an investigation when the fenced orphan update loses a race', async () => {
    updateTask.mockResolvedValueOnce({ statusChanged: true });
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3 }));
    expect(updateTask).toHaveBeenCalledOnce();
    expect(addTask).not.toHaveBeenCalled();
  });

  it('requeues a genuine orphan: charges a retry, stamps the orphan breadcrumb, clears interruptedByRestart', async () => {
    resolveTaskResumePatch.mockResolvedValueOnce({ resumeBranch: 'branch-a' });
    await run(taskWith({ keep: 'x', orphanRetryCount: 1, totalSpawnCount: 2, interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'pending',
      metadata: {
        keep: 'x', orphanRetryCount: 2, totalSpawnCount: 2, interruptedByRestart: false,
        lastOrphanedAt: iso(NOW), lastOrphanedAgentId: 'agent-dead',
        resumeBranch: 'branch-a',
      },
    }, 'user']);
  });

  it('requeues a restart-interrupted run without charging a retry, refunding the spawn and leaving lastOrphanedAt alone', async () => {
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3, lastOrphanedAt: iso(NOW - MIN) }), { interrupted: true });

    expect(persisted()).toEqual(['task-foo', {
      status: 'pending',
      metadata: {
        orphanRetryCount: 2, totalSpawnCount: 2, lastOrphanedAt: iso(NOW - MIN),
        lastInterruptedAt: iso(NOW), lastInterruptedAgentId: 'agent-dead', interruptedByRestart: true,
      },
    }, 'user']);
  });

  it('blocks a second genuine orphan inside the cooldown, with the remaining time and a cleared interruptedByRestart', async () => {
    await run(taskWith({ orphanRetryCount: 1, totalSpawnCount: 2, lastOrphanedAt: iso(NOW - 10 * MIN), interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 2, totalSpawnCount: 2, lastOrphanedAt: iso(NOW), interruptedByRestart: false,
        lastOrphanedAgentId: 'agent-dead',
        blockedReason: 'Orphan retry cooldown (20m remaining)', blockedCategory: 'orphan-cooldown',
        blockedAt: iso(NOW), cooldownUntil: iso(NOW + 20 * MIN),
      },
    }, 'user']);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('blocks as max-retries and files an investigation once the orphan retries are spent', async () => {
    await run(taskWith({ orphanRetryCount: 2, totalSpawnCount: 3, interruptedByRestart: true }));

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 3, totalSpawnCount: 3, interruptedByRestart: false,
        blockedReason: 'orphan retries exceeded (3/3)', blockedCategory: 'max-retries', blockedAt: iso(NOW),
      },
    }, 'user']);
    expect(addTask).toHaveBeenCalledTimes(1);
    expect(addTask.mock.calls[0][0].description).toContain('**Orphan Retries**: 3\n**Total Spawns**: 3');
  });

  it('blocks as max-retries on the spawn ceiling even for a restart-interrupted run, without charging a retry', async () => {
    // 6 spawns minus the refunded one is still at the MAX_TOTAL_SPAWNS ceiling of 5.
    await run(taskWith({ orphanRetryCount: 0, totalSpawnCount: 6 }), { interrupted: true });

    expect(persisted()).toEqual(['task-foo', {
      status: 'blocked',
      metadata: {
        orphanRetryCount: 0, totalSpawnCount: 6, interruptedByRestart: false,
        blockedReason: 'total spawns exceeded (5/5)', blockedCategory: 'max-retries', blockedAt: iso(NOW),
      },
    }, 'user']);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  describe('guard precedence', () => {
    const refusal = { executionInterruption: { category: 'content-refusal' } };

    it('terminal user-terminated outranks the private-security failure write', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment', blockedCategory: 'user-terminated' }, 'blocked'));
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the private-security failure write outranks the already-handled skip', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment', blockedCategory: 'max-retries' }, 'blocked'));
      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask.mock.calls[0][1].metadata.blockedCategory).toBe('private-security-assessment-failed');
    });

    it('a completed private-security task is left alone', async () => {
      await run(taskWith({ analysisType: 'private-security-assessment' }, 'completed'));
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the already-handled skip outranks the content-refusal write', async () => {
      await run(taskWith({ blockedCategory: 'orphan-cooldown' }, 'blocked'), { agentMetadata: refusal });
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the completed skip outranks the content-refusal write', async () => {
      await run(taskWith({}, 'completed'), { agentMetadata: refusal });
      expect(updateTask).not.toHaveBeenCalled();
    });

    it('the content-refusal write outranks the retry-hold transition', async () => {
      await run(taskWith({ retryPendingCleanup: 'agent-dead' }), { agentMetadata: refusal });
      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(updateTask.mock.calls[0][1].metadata.blockedCategory).toBe('content-refusal');
    });

    it('a retry-held task finishes its transition instead of being completed by a commit found in the run window', async () => {
      committedDuringRun.mockResolvedValueOnce(true);
      await run(taskWith({ retryPendingCleanup: 'agent-dead' }), { agentStartedAt: iso(NOW - MIN) });
      expect(committedDuringRun).not.toHaveBeenCalled();
      expect(updateTask.mock.calls[0][1].status).toBe('pending');
    });
  });
});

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
        analysisType: 'issue-watcher',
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

    await resumeAgent('agent-paused-1', { description: '[Resume] Issue watcher' });

    const [replacement] = addTask.mock.calls[0];
    expect(replacement.metadata).toMatchObject({ analysisType: 'issue-watcher', issueWatcher });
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
      metadata: { ...PAUSED_TASK.metadata, analysisType: 'issue-watcher', app: 'app-example' },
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
    expect(replacement.metadata.analysisType).toBe('issue-watcher');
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

// The crash-recovery half of the retry hold (#3373). finalizeAgent left the task
// `in_progress` + held so nothing could dequeue its retry before the resume pointer
// landed; if the process dies before `releaseRetryHold` runs, the marker on disk is
// what stops the task being stranded non-spawnable forever.
describe('the orphan sweep finishes an interrupted retry transition (#3373)', () => {
  const heldTask = () => ({
    id: 'task-1',
    taskType: 'user',
    status: 'in_progress',
    metadata: { retryPendingCleanup: 'agent-dead', retryPendingSince: new Date().toISOString(), failureCount: 1 },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([]);
    resolveTaskResumePatch.mockResolvedValue({});
    committedDuringRun.mockResolvedValue(false);
    activeAgents.clear();
    runnerAgents.clear();
  });

  // `clearAllMocks` keeps implementations, so hand the commit check back in the
  // state the suites after this one expect (no queued verdict).
  afterEach(() => {
    committedDuringRun.mockReset();
  });

  it('recovers interrupted Deep cleanup as an explicit checkpoint, preserving the branch and refusing a stale owner', async () => {
    const selected = heldTask(); selected.metadata.auditDepth = 'deep';
    getTaskById.mockResolvedValue(selected);
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/deep', resumedFromAgentId: 'agent-dead' });
    await handleOrphanedTask(selected.id, 'agent-dead', getTaskById);
    expect(updateTask).toHaveBeenCalledWith(selected.id, expect.objectContaining({ status: 'blocked', metadata: expect.objectContaining({
      existingBranch: 'cos/deep', blockedCategory: 'deep-audit-partial', retryPendingCleanup: undefined,
    }) }), 'user', { expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' } });
    expect(committedDuringRun).not.toHaveBeenCalled();
    updateTask.mockClear();
    await handleOrphanedTask(selected.id, 'agent-old', getTaskById);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('binds no-hold Deep orphan recovery to its spawn stamp and refuses an older attempt', async () => {
    const selected = { id: 'task-1', taskType: 'user', status: 'in_progress', metadata: { auditDepth: 'deep', lastSpawnedAt: '2026-01-02T00:00:00.000Z' } };
    getTaskById.mockResolvedValue(selected);
    await handleOrphanedTask(selected.id, 'agent-old', getTaskById, { agentStartedAt: '2026-01-01T00:00:00.000Z' });
    expect(updateTask).not.toHaveBeenCalled();
    await handleOrphanedTask(selected.id, 'agent-current', getTaskById, { agentStartedAt: '2026-01-02T00:00:01.000Z' });
    expect(updateTask).toHaveBeenCalledWith(selected.id, expect.objectContaining({ status: 'blocked' }), 'user', {
      expectedStatus: 'in_progress', expectedMetadata: { lastSpawnedAt: selected.metadata.lastSpawnedAt },
    });
  });

  it('flips the held task to pending with the resume pointer and drops the marker', async () => {
    getTaskById.mockResolvedValue(heldTask());
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/task-1/agent-dead', resumedFromAgentId: 'agent-dead', resumeWorktreePath: null });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { isWorktree: true, sourceWorkspace: '/repo', worktreeBranch: 'cos/task-1/agent-dead' },
    });

    expect(updateTask).toHaveBeenCalledWith('task-1', {
      status: 'pending',
      metadata: {
        existingBranch: 'cos/task-1/agent-dead',
        resumedFromAgentId: 'agent-dead',
        resumeWorktreePath: null,
        retryPendingCleanup: undefined,
        retryPendingSince: undefined,
      },
    }, 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object) }));
  });

  it('recovers extended Deep with an owned hold release and reports rejected writes', async () => {
    const task = heldTask();
    task.metadata = { ...task.metadata, auditDepth: 'deep', auditWorkflow: 'extended-v1' };
    getTaskById.mockResolvedValue(task);
    updateTask.mockResolvedValueOnce({ error: 'Write rejected' });
    const { emitLog } = await import('../cos/cosEvents.js');
    await handleProvenOrphan(task.id, 'agent-dead', getTaskById);
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({
      expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object),
    }));
    expect(emitLog).toHaveBeenCalledWith('error', expect.stringContaining('Write rejected'), expect.anything());
    expect(emitLog).not.toHaveBeenCalledWith('info', expect.stringContaining('Completed interrupted retry'), expect.anything());
  });

  // The verdict was already reached and already budgeted a retry — this is not a
  // fresh orphan, so it costs no orphan-retry budget and arms no cooldown.
  it('charges no orphan-retry budget for finishing the transition', async () => {
    getTaskById.mockResolvedValue(heldTask());

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    const [, update] = updateTask.mock.calls[0];
    expect(update.metadata.orphanRetryCount).toBeUndefined();
    expect(update.metadata.lastOrphanedAt).toBeUndefined();
  });

  // A failed run that committed is exactly what the resume pointer is FOR —
  // completing the task on that evidence would discard the granted retry.
  it('does not let the commit check complete a held task', async () => {
    getTaskById.mockResolvedValue(heldTask());
    committedDuringRun.mockResolvedValue(true);

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    expect(committedDuringRun).not.toHaveBeenCalled();
    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedMetadata: { retryPendingCleanup: 'agent-dead' }, expectedTask: expect.any(Object) }));
  });

  // A retry hold alone cannot identify the dispatch owner after a restart.
  it('holds a transition when its agent receipt is missing', async () => {
    getTaskById.mockResolvedValue({ ...heldTask(), metadata: { retryPendingCleanup: 'agent-someone-else' } });

    await handleOrphanedTask('task-1', 'unknown-reset', getTaskById, { agentMetadata: null });

    expect(updateTask).not.toHaveBeenCalled();
  });

  // A user-terminated (or budget-exhausted) task is blocked and never held, so the
  // pre-existing guards still win over the hold branch.
  it('still skips a user-terminated task', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'blocked', metadata: { blockedCategory: 'user-terminated', retryPendingCleanup: 'agent-dead' } });

    await handleOrphanedTask('task-1', 'agent-dead', getTaskById, { agentMetadata: null });

    expect(updateTask).not.toHaveBeenCalled();
  });
});

// A PortOS restart kills every server-owned agent. Charging those runs the same
// retry budget as a self-inflicted crash meant three routine restarts blocked the
// task outright — and the second restart in the reported reproduction landed it in
// the 30-minute orphan cooldown instead of resuming it (#3202).
describe('host-restart interruptions are not charged orphan-retry budget (#3202)', () => {
  const deadMetadata = { isWorktree: true, sourceWorkspace: '/repo', worktreeBranch: 'cos/task-1/agent-dead' };
  const deadAgent = { id: 'agent-dead', status: 'running', pid: null, taskId: 'task-1', metadata: deadMetadata };

  beforeEach(() => {
    vi.clearAllMocks();
    getAgents.mockResolvedValue([deadAgent]);
    resolveTaskResumePatch.mockResolvedValue({ existingBranch: 'cos/task-1/agent-dead', resumedFromAgentId: 'agent-dead' });
    readHostShutdownMarker.mockResolvedValue(null);
    activeAgents.clear();
    runnerAgents.clear();
  });

  const requeuedMetadata = () => updateTask.mock.calls.at(-1)[1].metadata;

  it('recovers a shutdown-marked dispatch during startup grace without charging either retry budget', async () => {
    getAgents.mockResolvedValue([{
      ...deadAgent,
      startedAt: new Date().toISOString(),
      metadata: { ...deadMetadata, phase: 'initializing', useRunner: true },
    }]);
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, totalSpawnCount: 2 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: new Date().toISOString(), signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(requeuedMetadata()).toMatchObject({ orphanRetryCount: 1, totalSpawnCount: 1, interruptedByRestart: true });
    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({ category: 'interrupted', exitCode: 143 }));
    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('requeues an interrupted run without incrementing orphanRetryCount or stamping lastOrphanedAt', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, lastOrphanedAt: '2020-01-01T00:00:00.000Z' },
    });
    readHostShutdownMarker.mockResolvedValue({ at: '2026-07-29T00:00:00.000Z', signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    const metadata = requeuedMetadata();
    // Budget untouched: same count, and the cooldown clock is NOT re-armed —
    // a later genuine orphan still measures its cooldown from the last genuine one.
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.lastOrphanedAt).toBe('2020-01-01T00:00:00.000Z');
    // ...but the interruption IS recorded, and the run stays resumable.
    expect(metadata.interruptedByRestart).toBe(true);
    expect(metadata.lastInterruptedAgentId).toBe('agent-dead');
    expect(metadata.existingBranch).toBe('cos/task-1/agent-dead');
  });

  it('resumes an interrupted run even at the orphan-retry ceiling', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 3, totalSpawnCount: 3 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGINT', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(addTask).not.toHaveBeenCalled();
  });

  it('bypasses the orphan cooldown for an interrupted run', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      // Orphaned a minute ago — an ordinary orphan would be blocked on cooldown.
      metadata: { orphanRetryCount: 1, lastOrphanedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(updateTask).toHaveBeenCalledWith('task-1', expect.objectContaining({ status: 'pending' }), 'user', expect.objectContaining({ expectedStatus: 'in_progress', expectedTask: expect.any(Object) }));
    expect(requeuedMetadata().blockedCategory).toBeUndefined();
  });

  it('still charges an agent NOT named in the marker (a genuine orphan alongside an interrupted one)', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1 },
    });
    // Marker names a DIFFERENT agent — this one really did die on its own.
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-other'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(2);
    expect(metadata.lastOrphanedAt).toEqual(expect.any(String));
    expect(metadata.interruptedByRestart).toBe(false);
  });

  // The metadata spread carries every prior key forward, so a task interrupted
  // once would otherwise read as restart-interrupted forever.
  it('clears a stale interruptedByRestart flag when the next orphan is genuine', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { interruptedByRestart: true, lastInterruptedAt: '2026-07-29T00:00:00.000Z' },
    });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(requeuedMetadata().interruptedByRestart).toBe(false);
  });

  // Callers that didn't watch the agent die (resetOrphanedTasks, post-restart
  // completion recovery) pass no verdict — the breadcrumb the abandon path
  // stamped on the agent supplies it, so correctness no longer rests on
  // cleanupOrphanedAgents happening to run first in cos.js's boot sequence.
  it('derives the interruption from the agent breadcrumb when the caller passes no verdict', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1 },
    });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { ...deadMetadata, interruptedBy: 'host-shutdown' },
    });

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.interruptedByRestart).toBe(true);
  });

  // The marker is best-effort — a stalled disk can blow the 1.5s shutdown grace.
  // The sweep must therefore pass a null verdict (not a bare `false`, which would
  // hard-override the `??` fallback) so the breadcrumb can still be honored. This
  // is the SWEEP path, not a direct handleOrphanedTask call: without it the
  // fallback is dead exactly where nearly all boot recovery happens.
  it('falls back to the breadcrumb through the sweep when the marker did not survive', async () => {
    getAgents.mockResolvedValue([
      { ...deadAgent, metadata: { ...deadMetadata, interruptedBy: 'host-shutdown' } },
    ]);
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { orphanRetryCount: 1, totalSpawnCount: 2 },
    });
    readHostShutdownMarker.mockResolvedValue(null); // marker lost

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    const metadata = requeuedMetadata();
    expect(metadata.orphanRetryCount).toBe(1);
    expect(metadata.interruptedByRestart).toBe(true);
  });

  // The breadcrumb is consumed on use, like the marker. Left in place, a respawn
  // that dies before creating its own agent record would keep re-deriving
  // "interrupted" from it — and, because an interrupted run bypasses the
  // cooldown, respawn on every 15-minute sweep instead of once per 30 minutes.
  it('clears the breadcrumb once it has been honored', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await handleProvenOrphan('task-1', 'agent-dead', getTaskById, {
      agentMetadata: { ...deadMetadata, interruptedBy: 'host-shutdown' },
    });

    expect(updateAgent).toHaveBeenCalledWith('agent-dead', { metadata: { interruptedBy: null } });
  });

  // totalSpawnCount is charged when the task goes in_progress, so the destroyed
  // run already consumed a spawn. Without the refund the fix only moves the
  // ceiling: the task still ends up blocked `max-retries` with a bogus
  // "investigate repeated agent orphaning" task filed against a healthy agent.
  it('refunds the spawn a restart destroyed so MAX_TOTAL_SPAWNS is not charged', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { totalSpawnCount: 3 },
    });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    expect(requeuedMetadata().totalSpawnCount).toBe(2);
  });

  it('does not refund a spawn for a genuine orphan', async () => {
    getTaskById.mockResolvedValue({
      id: 'task-1', taskType: 'user', status: 'in_progress',
      metadata: { totalSpawnCount: 3 },
    });

    await prepareProvenSweep();
    await cleanupOrphanedAgents();

    // Carried through the metadata spread unchanged — a genuine failure keeps
    // costing a spawn; only a restart is refunded.
    expect(requeuedMetadata().totalSpawnCount).toBe(3);
  });

  // A truncated/malformed marker parses to zero ids. Gating the clear on the id
  // count would leave that file on disk to be re-read on every boot and every
  // 15-minute sweep, forever.
  it('clears a marker that parsed to no agents at all', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: null, agentIds: [] });

    await cleanupOrphanedAgents();

    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('flags the interruption on the agent record and consumes the marker', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });
    getAgents.mockResolvedValue([{
      ...deadAgent,
      metadata: { ...deadMetadata, runId: 'run-interrupted' },
    }]);
    readHostShutdownMarker.mockResolvedValue({ at: null, signal: 'SIGTERM', agentIds: ['agent-dead'] });

    await cleanupOrphanedAgents();

    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ id: 'agent-dead' }),
      success: false,
      exitCode: 143,
      duration: 0,
      errorMessage: expect.stringContaining('restart'),
      category: 'interrupted',
      agentResultExtra: { interruptedByRestart: true },
    }));
    expect(clearHostShutdownMarker).toHaveBeenCalled();
  });

  it('leaves the marker alone when it names nobody (nothing to reclassify)', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', taskType: 'user', status: 'in_progress', metadata: {} });

    await cleanupOrphanedAgents();

    expect(clearHostShutdownMarker).not.toHaveBeenCalled();
    expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentResultExtra: { interruptedByRestart: false },
    }));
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

// Shared mocks, dispatch fixtures, and isolated storage for agent management tests.

import { vi, afterAll } from 'vitest';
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
vi.mock('./agentSentinelSweep.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkoutDirsOf: vi.fn().mockResolvedValue([]),
  sweepStaleDoneSentinels: vi.fn().mockResolvedValue(0),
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

export {
  activeAgents,
  addTask,
  advanceAfterPlanStepSettled,
  advanceAfterSceneSettled,
  AGENT_RECORD_UNREADABLE,
  appendRunEvent,
  bindDispatchFixture,
  ChildProcess,
  cleanupAgentWorktree,
  cleanupOrphanedAgents,
  clearHostShutdownMarker,
  committedDuringRun,
  completeAgentRun,
  completingAgents,
  consumePausedAgentExit,
  emitLog,
  EventEmitter,
  execMock,
  fakeChildProcess,
  fileUtils,
  flushRunnerOutputBatcher,
  forceSpawnTask,
  getActiveAgentsFromRunner,
  getAgentProcessStats,
  getAgentRecord,
  getAgents,
  getAllTasks,
  getProject,
  getTaskById,
  handleAgentCompletion,
  handleOrphanedTask,
  handleProvenOrphan,
  hasPauseReleaseAdapter,
  holdRecoveredRunnerOllamaWork,
  join,
  killAgent,
  killAgentViaRunner,
  maintenance,
  markAgentComplete,
  mkdirSync,
  pauseAgent,
  pauseAgentViaRunner,
  pausedAgents,
  pinPlatform,
  prepareProvenSweep,
  readAgentRecordOrUnreadable,
  readHostShutdownMarker,
  readRunnerCompletionReceipt,
  reconcileStaleAgentReservations,
  relaunchAgent,
  resolvePausedTaskResume,
  resolveTaskResumePatch,
  resumeAgent,
  retireDeadAgent,
  retirePausedAgent,
  reviveBlockedTask,
  runnerAgents,
  settleOrphanedCreativeDirectorRun,
  shellService,
  spawningTasks,
  stampLiExecutionVerdict,
  taskkillMock,
  updateAgent,
  updateRun,
  updateTask,
  userTerminatedAgents,
  writeFileSync,
};

import { beforeEach, vi } from 'vitest';
import { removeByMetadata } from '../notifications.js';
import * as repository from './cosTaskRepository.js';
const actualRepository = await vi.importActual('./cosTaskRepository.js');
import { resolveReviewerConfig, buildReviewerEffortNote } from '../../lib/reviewerConfig.js';
import { planListSave } from '../../lib/cos/cosTaskRows.js';
import { normalizeCodeReviewVerdict } from '../../lib/codeReviewVerdict.js';
import { classifyRecheckOutcome } from './cosChallenge.js';

vi.mock('../notifications.js', () => ({ removeByMetadata: vi.fn().mockResolvedValue(1) }));

const mock = vi.hoisted(() => ({
  // When set, the next repository write rejects with it (a save that dies before commit).
  writeFailure: null,
  // Called with the source after each committed write; a truthy return clears it.
  afterWrite: null,
  beforeLock: null,
  // Counts real working-set loads so the cache tests can prove a hit did no work.
  loads: 0,
  state: null,
  events: [],
  // Controls the mocked codeReview.js for resolveTaskChallengeWithRecheck (#2471).
  review: { ok: true, findings: 'No findings.' },
  reviewDefaults: { lmstudioModel: 'default-lmstudio', ollamaModel: 'default-ollama' },
  reviewCalls: [],
}));

// The real in-memory repository, wrapped so tests can count loads, fail a save,
// or run a hook right after a committed write (the old file-write seams).
vi.mock('./cosTaskRepository.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadTaskWorkingSet: vi.fn(async (...args) => { mock.loads += 1; return actual.loadTaskWorkingSet(...args); }),
    applyTaskListSave: vi.fn(async (source, plan) => {
      if (mock.writeFailure) throw mock.writeFailure;
      const version = await actual.applyTaskListSave(source, plan);
      if (mock.afterWrite && await mock.afterWrite(source)) mock.afterWrite = null;
      return version;
    }),
  };
});

vi.mock('./cosState.js', async () => {
  const withStateLock = (await import('../../lib/fileWriteQueue.js')).createFileWriteQueue();
  return {
    loadState: vi.fn(async () => mock.state),
    readAgentsStateForSafetyCheck: vi.fn(async () => ({ trusted: true, agents: mock.state.agents })),
    withStateLock: async (callback) => {
      const beforeLock = mock.beforeLock;
      mock.beforeLock = null;
      if (beforeLock) await withStateLock(beforeLock);
      return withStateLock(callback);
    },
  };
});

vi.mock('./cos.js', () => ({
  isRunning: vi.fn(() => false),
}));
vi.mock('./cosAgentLifecycle.js', () => ({
  getAgentRecord: vi.fn(),
}));

vi.mock('./cosEvents.js', async () => {
  const { EventEmitter } = await import('node:events');
  const events = new EventEmitter();
  const emit = events.emit.bind(events);
  events.emit = (name, payload) => { mock.events.push({ name, payload }); return emit(name, payload); };
  return { emitLog: vi.fn(), cosEvents: events };
});

vi.mock('../codeReview.js', () => ({
  runLocalCodeReview: vi.fn(async (opts) => { mock.reviewCalls.push(opts); return mock.review; }),
  getCodeReviewDefaults: vi.fn(async () => mock.reviewDefaults)
}));

import {
  firstLine,
  getUserTasks,
  getCosTasks,
  getAllTasks,
  getTaskView,
  getPendingTaskIds,
  getCosApprovalView,
  getRecentInternalTaskSummaries,
  getQuickSummaryTaskCounts,
  getActionableInsightTasks,
  getTaskDiagnostics,
  getTaskById,
  addTask,
  updateTask,
  reviveBlockedTask,
  deleteTask,
  reorderTasks,
  approveTask,
  mergePeerTasks,
  challengeTask,
  resolveTaskChallenge,
  resolveTaskChallengeWithRecheck,
  queueChallengeInvestigation,
  blockedFailureAgeMs,
  isReapableBlockedFailure,
  isReapableInvestigation,
  sweepResolvedFailureTasks,
  findTaskWithSource,
  reconcileLegacyForgeMaintenanceTasks,
  __resetTaskCache
} from './cosTaskStore.js';
import { aggregateAutoFixDiagnostics, getAutoFixMetrics } from '../autoFixMetrics.js';
import { getTaskPrompt } from '../../lib/cos/cosTaskPrompt.js';
import { AGENT_PAUSED_CATEGORY, PAUSE_METADATA_KEYS, registerPauseReleaseAdapter, __resetPauseReleaseAdapter } from '../../lib/taskPauseHold.js';
import { activeAgents, runnerAgents } from '../agent/agentState.js';

const baseState = () => ({ agents: {} });

// Test-side access to what is stored, bypassing the store's cache and the
// failure/after-write hooks above (they wrap only the store's own saves).
const seed = async (source, tasks) => {
  const { rows, version } = await actualRepository.loadTaskWorkingSet(source);
  const plan = planListSave({ previous: rows, next: tasks, source });
  await actualRepository.applyTaskListSave(source, { ...plan, expectedVersions: { [source]: version } });
  __resetTaskCache();
};
const stored = async (source) => (await actualRepository.loadTaskWorkingSet(source)).rows.map((row) => row.task);

beforeEach(() => {
  mock.writeFailure = null;
  mock.afterWrite = null;
  mock.beforeLock = null;
  mock.loads = 0;
  // Both the repository's backend and the store's cache are module-level state;
  // a leftover entry from the previous test would answer for tasks it never created.
  actualRepository.__resetCosTaskRepository();
  __resetTaskCache();
  mock.state = baseState();
  mock.events = [];
  mock.review = { ok: true, findings: 'No findings.' };
  mock.reviewDefaults = { lmstudioModel: 'default-lmstudio', ollamaModel: 'default-ollama' };
  mock.reviewCalls = [];
});

export {
  mock,
  firstLine,
  getUserTasks,
  getCosTasks,
  getTaskById,
  addTask,
  updateTask,
  reviveBlockedTask,
  getTaskPrompt,
  stored,
  removeByMetadata,
  deleteTask,
  reorderTasks,
  approveTask,
  mergePeerTasks,
  isReapableBlockedFailure,
  __resetTaskCache,
  AGENT_PAUSED_CATEGORY,
  PAUSE_METADATA_KEYS,
  registerPauseReleaseAdapter,
  __resetPauseReleaseAdapter,
  seed,
  repository,
  actualRepository,
  resolveReviewerConfig,
  buildReviewerEffortNote,
  getAllTasks,
  getTaskView,
  getPendingTaskIds,
  getCosApprovalView,
  getRecentInternalTaskSummaries,
  getQuickSummaryTaskCounts,
  getActionableInsightTasks,
  getTaskDiagnostics,
  findTaskWithSource,
  aggregateAutoFixDiagnostics,
  getAutoFixMetrics,
  blockedFailureAgeMs,
  isReapableInvestigation,
  sweepResolvedFailureTasks,
  reconcileLegacyForgeMaintenanceTasks,
  activeAgents,
  runnerAgents,
  normalizeCodeReviewVerdict,
  classifyRecheckOutcome,
  challengeTask,
  resolveTaskChallenge,
  resolveTaskChallengeWithRecheck,
  queueChallengeInvestigation,
};

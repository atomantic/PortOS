/**
 * Shared `vi.mock` preamble for the `agentFinalization.*.test.js` suites (#21629).
 *
 * Every finalization suite doubles the same finalize-path collaborators (agent
 * lifecycle, task store, run tracking, forge lookups, provider status, ...).
 * They are declared once here with the defaults most suites use, and the mock
 * handles are exported so a suite imports a handle, then sets per-test return
 * values in its own `beforeEach`. Only a mock that is specific to one suite's
 * topic stays in that suite.
 *
 * Usage rule (same as agentTuiSpawning.test.fixture.js): import this module
 * BEFORE `./agentFinalization.js`. Its `vi.mock` calls are hoisted above its own
 * imports, and the factories run lazily when the finalizer is first loaded, so
 * the handles below exist by then. A suite must not re-`vi.mock` one of these
 * modules in its own file: the fixture's registration would replace it. Set a
 * different default on the handle in `beforeEach` instead. Vitest clears mock
 * history between tests but keeps implementations, so a suite that changes a
 * default in one test restores it in `beforeEach`.
 */

import { vi } from 'vitest';

const handles = vi.hoisted(() => ({
  emitLog: vi.fn(),
  cosEvents: { emit: vi.fn(), on: vi.fn() },
  getAgent: vi.fn(async () => null),
  getAgentRecord: vi.fn(async () => null),
  getAgents: vi.fn(async () => []),
  updateAgent: vi.fn(async () => null),
  // undefined (not null): the finalizer destructures the result with a default, which null bypasses.
  completeAgent: vi.fn(async () => undefined),
  updateTask: vi.fn(async () => ({})),
  getTaskById: vi.fn(async () => null),
  getAllTasks: vi.fn(async () => ({ user: { tasks: [] }, cos: { tasks: [] } })),
  addTask: vi.fn(async () => ({ id: 'investigation-test' })),
  createAgentRun: vi.fn(),
  completeAgentRun: vi.fn(async () => null),
  processAgentCompletion: vi.fn(async () => null),
  extractFinalSummary: vi.fn(() => null),
  appendRunEvent: vi.fn(async () => ({ appended: true })),
  committedDuringRun: vi.fn(async () => false),
  runWindowDiff: vi.fn(async () => ({ diff: '', base: null, truncated: false, reason: null })),
  getActiveProvider: vi.fn(async () => null),
  markProviderUsageLimit: vi.fn(async () => null),
  markProviderUnavailable: vi.fn(async () => null),
  resolveFailedTaskUpdate: vi.fn(async () => ({ status: 'pending', metadata: {} })),
  resolveTypeFailureSignal: vi.fn(() => ({ record: 'skip' })),
  resolveUndeliveredTaskUpdate: vi.fn(),
  resolveFailedTaskDecision: vi.fn(),
  getGoalFidelityConfig: vi.fn(async () => null),
  runLocalGoalFidelityReview: vi.fn(),
  reportReviewerFailure: vi.fn(),
  reportReviewerSuccess: vi.fn(),
  execGit: vi.fn(async () => ({ stdout: 'main\n', stderr: '', exitCode: 0 })),
  execGh: vi.fn(),
  execGlab: vi.fn(),
  findPullRequestForBranch: vi.fn(async () => ({ status: 'found', number: 7, url: 'https://example.com/pr/7' })),
  ensureForgeReachable: vi.fn(async () => ({ ok: true, status: 'ok' })),
  getPullRequestState: vi.fn(async () => ({ status: 'known', state: 'MERGED', detail: null })),
  findMergeRequestForBranch: vi.fn(),
  getMergeRequestState: vi.fn(),
  resolveForgeForRepo: vi.fn(async () => ({ cli: 'gh' })),
  detectPrimaryCheckoutDrift: vi.fn(async () => ({ drifted: false })),
  isClaimFlowDispatch: vi.fn(),
  isProgrammaticIoTaskType: vi.fn(() => false),
  resolveTaskHookType: vi.fn(() => null),
  declaresNoCommitCriterion: vi.fn(() => false),
  getTaskOutputHook: vi.fn(async () => null),
  getTaskOutputPayloadPredicate: vi.fn(async () => null),
}));

export const {
  emitLog, cosEvents, getAgent, getAgentRecord, getAgents, updateAgent, completeAgent,
  updateTask, getTaskById, getAllTasks, addTask, createAgentRun, completeAgentRun,
  processAgentCompletion, extractFinalSummary, appendRunEvent, committedDuringRun, runWindowDiff,
  getActiveProvider, markProviderUsageLimit, markProviderUnavailable,
  resolveFailedTaskUpdate, resolveTypeFailureSignal, resolveUndeliveredTaskUpdate, resolveFailedTaskDecision,
  getGoalFidelityConfig, runLocalGoalFidelityReview, reportReviewerFailure, reportReviewerSuccess, execGit, execGh, execGlab, findPullRequestForBranch, ensureForgeReachable,
  getPullRequestState, findMergeRequestForBranch, getMergeRequestState, resolveForgeForRepo,
  detectPrimaryCheckoutDrift, isClaimFlowDispatch, isProgrammaticIoTaskType, resolveTaskHookType, declaresNoCommitCriterion,
  getTaskOutputHook, getTaskOutputPayloadPredicate,
} = handles;

vi.mock('../cos/cosEvents.js', () => ({ emitLog: handles.emitLog, cosEvents: handles.cosEvents }));
vi.mock('../cos/cosAgentLifecycle.js', () => ({
  getAgent: handles.getAgent,
  getAgentRecord: handles.getAgentRecord,
  getAgents: handles.getAgents,
  updateAgent: handles.updateAgent,
  completeAgent: handles.completeAgent,
}));
vi.mock('../cos/cosTaskStore.js', () => ({
  updateTask: handles.updateTask,
  getTaskById: handles.getTaskById,
  getAllTasks: handles.getAllTasks,
  addTask: handles.addTask,
}));
vi.mock('./agentRunTracking.js', () => ({ createAgentRun: handles.createAgentRun, completeAgentRun: handles.completeAgentRun }));
vi.mock('./agentCompletion.js', () => ({ processAgentCompletion: handles.processAgentCompletion }));
vi.mock('./agentSummaryExtraction.js', () => ({ extractFinalSummary: handles.extractFinalSummary }));
vi.mock('./agentRunEventLog.js', () => ({ appendRunEvent: handles.appendRunEvent }));
vi.mock('../../lib/gitCommitProbe.js', () => ({ committedDuringRun: handles.committedDuringRun, runWindowDiff: handles.runWindowDiff }));
vi.mock('../provider/providers.js', () => ({ getActiveProvider: handles.getActiveProvider }));
vi.mock('../provider/providerStatus.js', () => ({
  markProviderUsageLimit: handles.markProviderUsageLimit,
  markProviderUnavailable: handles.markProviderUnavailable,
}));
// Partial: the real failure classifier stays for suites that run real transcripts through it.
// The undelivered/decision resolvers default to the real ones; a suite that stubs them sets the handle.
vi.mock('./agentErrorAnalysis.js', async (importOriginal) => {
  const actual = await importOriginal();
  handles.resolveUndeliveredTaskUpdate.mockImplementation(actual.resolveUndeliveredTaskUpdate);
  handles.resolveFailedTaskDecision.mockImplementation(actual.resolveFailedTaskDecision);
  return {
    ...actual,
    resolveFailedTaskUpdate: handles.resolveFailedTaskUpdate,
    resolveTypeFailureSignal: handles.resolveTypeFailureSignal,
    resolveUndeliveredTaskUpdate: handles.resolveUndeliveredTaskUpdate,
    resolveFailedTaskDecision: handles.resolveFailedTaskDecision,
  };
});
// Partial: the goal-fidelity gate reaches a local model, so its config is pinned off by default.
// The review/report functions default to the real ones; the goal-fidelity suite stubs them.
vi.mock('../codeReview.js', async (importOriginal) => {
  const actual = await importOriginal();
  handles.runLocalGoalFidelityReview.mockImplementation(actual.runLocalGoalFidelityReview);
  handles.reportReviewerFailure.mockImplementation(actual.reportReviewerFailure);
  handles.reportReviewerSuccess.mockImplementation(actual.reportReviewerSuccess);
  return {
    ...actual,
    getGoalFidelityConfig: handles.getGoalFidelityConfig,
    runLocalGoalFidelityReview: handles.runLocalGoalFidelityReview,
    reportReviewerFailure: handles.reportReviewerFailure,
    reportReviewerSuccess: handles.reportReviewerSuccess,
  };
});
vi.mock('../../lib/execGit.js', async importOriginal => ({ ...await importOriginal(), execGit: handles.execGit }));
vi.mock('../github/github.js', () => ({
  execGh: handles.execGh,
  findPullRequestForBranch: handles.findPullRequestForBranch,
  ensureForgeReachable: handles.ensureForgeReachable,
  getPullRequestState: handles.getPullRequestState,
}));
vi.mock('../gitlab.js', () => ({
  execGlab: handles.execGlab,
  findMergeRequestForBranch: handles.findMergeRequestForBranch,
  getMergeRequestState: handles.getMergeRequestState,
}));
vi.mock('../forgeAuth.js', () => ({ resolveForgeForRepo: handles.resolveForgeForRepo, resolveForgeTokenEnv: vi.fn(async () => ({})), resolveForgeTokenState: vi.fn(async () => ({ overlay: {}, pinned: false })) }));
vi.mock('../../lib/primaryCheckoutGuard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  detectPrimaryCheckoutDrift: handles.detectPrimaryCheckoutDrift,
}));
// Only the hook-routing functions are stubbed. `isClaimFlowDispatch` defaults to the real
// resolver; a suite that needs it off overrides the handle.
vi.mock('../taskTypeHooks.js', async (importOriginal) => {
  const actual = await importOriginal();
  handles.isClaimFlowDispatch.mockImplementation(actual.isClaimFlowDispatch);
  return {
    isClaimFlowDispatch: handles.isClaimFlowDispatch,
    isProgrammaticIoTaskType: handles.isProgrammaticIoTaskType,
    resolveTaskHookType: handles.resolveTaskHookType,
    declaresNoCommitCriterion: handles.declaresNoCommitCriterion,
    getTaskOutputHook: handles.getTaskOutputHook,
    getTaskOutputPayloadPredicate: handles.getTaskOutputPayloadPredicate,
  };
});

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const state = vi.hoisted(() => ({
  interval: { perpetual: true, taskMetadata: { issueAuthorFilter: 'self' } },
  appOverrides: {},
  detection: {
    actionable: true,
    count: 1,
    total: 1,
    signature: '[42]',
    candidates: [{ number: 42, title: 'Fix crash', epic: false, author: 'alice' }],
    items: [{ ref: '42', title: 'Fix crash' }],
  },
  preflight: {
    epic: false,
    issueContext: { number: 42, title: 'Fix crash', body: 'Crash on boot', url: 'https://github.com/acme/widget/issues/42' },
    issueAuthor: 'alice',
    forgeContext: { repo: 'acme/widget', host: 'github.com', me: 'alice' },
    commentsClear: true,
    linkedWorkClear: true,
    linkedItems: [],
  },
}));

const prepareAppIssueClaimMock = vi.hoisted(() => vi.fn());
const detectActionableWorkMock = vi.hoisted(() => vi.fn());

// Measurement only, covered by cosPublicActionSignal.test.js. Doubled so this suite never reads the machine's engine state.
vi.mock('./cosPublicActionSignal.js', () => ({ observePublicActionSignal: vi.fn() }));
vi.mock('../apps.js', () => ({
  getAppTaskTypeOverrides: vi.fn(async () => state.appOverrides),
  getActiveApps: vi.fn(async () => []),
  getAppById: vi.fn(async () => null),
}));
vi.mock('../appActivity.js', async original => ({
  ...await original(), updateAppActivity: vi.fn(async () => {}), loadAppActivity: vi.fn(async () => ({ apps: {} })),
}));
vi.mock('../../lib/planIds.js', async original => ({
  ...await original(), findInProgressIds: vi.fn(async () => new Set()),
}));
vi.mock('../appTaskProviderPin.js', () => ({ resolveAgentProviderPin: vi.fn(async () => ({ providerId: null, model: null })) }));
vi.mock('../../lib/workTracker.js', async (importActual) => ({
  ...(await importActual()),
  resolveAppWorkTracker: vi.fn(async () => ({ resolved: 'github', source: 'origin' })),
  resolveTrackerFilingBlock: vi.fn(async (app, ...args) => app.contributionMode === 'upstream'
    ? (await importActual()).resolveTrackerFilingBlock(app, ...args)
    : ({ trackerInstructions: '', workTracker: 'github', worktreeChangesExpected: false })),
}));
const qualityTarget = vi.hoisted(() => ({
  origin: { repositoryId: 10, repoSpec: 'github.com/fork/widget', branch: 'runtime' },
  upstream: { repositoryId: 20, repoSpec: 'github.com/upstream/widget', branch: 'main', forge: 'github', apiHost: 'github.com' },
}));
vi.mock('../managedAppRepositories.js', () => ({ resolveAppContributionTarget: vi.fn(async () => qualityTarget) }));
vi.mock('../perpetualWork.js', async (importActual) => ({
  ...(await importActual()),
  detectActionableWork: (...args) => detectActionableWorkMock(...args),
}));
vi.mock('../appIssues.js', () => ({
  prepareAppIssueClaim: (...args) => prepareAppIssueClaimMock(...args),
}));
vi.mock('../taskSchedule.js', async (importActual) => ({
  ...(await importActual()),
  getTaskInterval: vi.fn(async () => state.interval),
  getDueTasks: vi.fn(async () => []),
  loadSchedule: vi.fn(async () => ({ tasks: {}, executions: {} })),
  recordExecution: vi.fn(async () => {}),
  getPerpetualDrainState: vi.fn(async () => ({ signature: null, dispatchCount: 0 })),
  recordPerpetualStall: vi.fn(async () => {}),
  recordPerpetualDispatch: vi.fn(async () => {}),
  parkPerpetual: vi.fn(async () => {}),
}));
vi.mock('../codeReview.js', async (importActual) => ({
  ...(await importActual()),
  getCodeReviewDefaults: vi.fn(async () => ({ reviewers: ['codex'] })),
}));
vi.mock('../claimReviewerPreflight.js', () => ({ preflightClaimReviewers: vi.fn(async () => '') }));
vi.mock('../provider/providers.js', () => ({ listProviders: vi.fn(() => []) }));
vi.mock('../taskTypeHooks.js', async (importActual) => ({
  ...(await importActual()),
  getTaskInputHook: vi.fn(() => null),
}));
const preloadExec = vi.hoisted(() => vi.fn());
// Exercise the real preload and lane calculation at the dispatch boundary,
// substituting only forge I/O and the regenerable cache.
vi.mock('../appLaneHealthStore.js', () => ({
  laneHealthFile: vi.fn(() => 'synthetic-lane-cache'), loadLaneHealth: vi.fn(async () => null), saveLaneHealth: vi.fn(async () => {}),
}));
vi.mock('../taskDataInputs.js', async original => {
  const actual = await original();
  return {
    ...actual,
    resolveTaskDataInputs: vi.fn((ids, options) => actual.resolveTaskDataInputs(ids, {
      ...options, dependencies: {
        resolveTokenEnv: async () => ({}),
        listIssues: options => actual.listForgeOpenIssues({ ...options, exec: preloadExec }),
        listPullRequests: options => actual.listForgePullRequests({ ...options, exec: preloadExec }),
        exec: preloadExec,
      },
    })),
  };
});
vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));
vi.mock('../preflightTaskCard.js', () => ({
  recordPreflightOutcome: vi.fn(async () => {}),
  preflightReporter: vi.fn(() => () => {}),
}));

import { findInProgressIds } from '../../lib/planIds.js';
import { resolveAppWorkTracker } from '../../lib/workTracker.js';
import { updateAppActivity, loadAppActivity } from '../appActivity.js';
import { getActiveApps } from '../apps.js';
import { getTaskInputHook } from '../taskTypeHooks.js';
import { getDueTasks, getPerpetualDrainState, recordPerpetualDispatch, recordPerpetualStall } from '../taskSchedule.js';
import { emitLog } from './cosEvents.js';
import { DEFAULT_TASK_PROMPTS } from '../taskPromptDefaults.js';
import { storedForm } from '../../lib/cos/cosTaskRows.js';
import { STITCH_EVALUATION_DELIVERY, applyStitchEvaluationDelivery } from '../../lib/stitchEvaluationTypes.js';
import { prepareManagedAppImprovementTask, resolveTaskInputHook } from './cosManagedAppPreparation.js';
import { PERPETUAL_TRANSIENT_ESCALATION_THRESHOLD, queueEligibleImprovementTasks } from './cosImprovementTasks.js';

const APP = { id: 'app-1', name: 'Widget', repoPath: '/repo' };
const COS_STATE = { config: {} };

beforeEach(() => {
  vi.clearAllMocks();
  state.interval = { perpetual: true, taskMetadata: { issueAuthorFilter: 'self' } };
  state.appOverrides = {};
  state.detection = {
    actionable: true,
    count: 1,
    total: 1,
    signature: '[42]',
    candidates: [{ number: 42, title: 'Fix crash', epic: false, author: 'alice' }],
    items: [{ ref: '42', title: 'Fix crash' }],
  };
  state.preflight = {
    epic: false,
    issueContext: { number: 42, title: 'Fix crash', body: 'Crash on boot', url: 'https://github.com/acme/widget/issues/42' },
    issueAuthor: 'alice',
    forgeContext: { repo: 'acme/widget', host: 'github.com', me: 'alice' },
    commentsClear: true,
    linkedWorkClear: true,
    linkedItems: [],
  };
  detectActionableWorkMock.mockImplementation(async () => state.detection);
  prepareAppIssueClaimMock.mockImplementation(async () => state.preflight);
});

it('persists the immutable Stitch delivery at genuine managed-app generation even when schedule sanitization or stale overrides omit it', async () => {
  state.interval = { type: 'on-demand', enabled: true, taskMetadata: { useWorktree: true, openPR: true, fileIssues: true } };
  state.appOverrides = { 'stitch-evaluation': { taskMetadata: { useWorktree: true, simplify: true } } };
  const hook = vi.fn(async () => ({ prompt: 'Prepared whole app cohort', hookMetadata: { stitchEvaluationId: 'evaluation-receipt' } }));
  getTaskInputHook.mockResolvedValueOnce(hook);
  const result = await prepareManagedAppImprovementTask('stitch-evaluation', APP, COS_STATE, { skipPreconditions: true, onDemand: true });
  expect(result.skip).toBeNull();
  expect(result.task).toMatchObject({ taskType: 'internal', status: 'pending',
    metadata: { app: APP.id, analysisType: 'stitch-evaluation', stitchEvaluationId: 'evaluation-receipt', ...STITCH_EVALUATION_DELIVERY } });
  expect(result.task.metadata).not.toHaveProperty('pipeline');
  const persisted = storedForm(result.task, 'internal');
  expect(persisted.metadata).toMatchObject(STITCH_EVALUATION_DELIVERY);
  const dispatchMetadata = structuredClone(persisted.metadata);
  applyStitchEvaluationDelivery(dispatchMetadata);
  expect(dispatchMetadata).toEqual(persisted.metadata);
});
it('defers automatic Stitch input checks without recording a fake execution, while only human Run Now bypasses the cooldown', async () => {
  const recordExecution = vi.fn();
  const hook = vi.fn(async ({ scheduled }) => scheduled
    ? { skip: { reason: 'stitch-evaluation-cooldown', recordExecution: false } }
    : { prompt: 'Manual evaluation' });
  const schedule = { recordExecution };
  for (const request of [{}, { onDemand: true, onDemandOrigin: 'agents-done' }, { onDemand: true, onDemandOrigin: 'refill' }]) {
    getTaskInputHook.mockResolvedValueOnce(hook);
    expect(await resolveTaskInputHook(APP, 'stitch-evaluation', schedule, request)).toEqual({ skip: true, deferred: true, reason: 'stitch-evaluation-cooldown', detail: null });
    expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ scheduled: true }));
  }
  expect(recordExecution).not.toHaveBeenCalled();
  for (const onDemandOrigin of [null, 'user']) {
    getTaskInputHook.mockResolvedValueOnce(hook);
    expect(await resolveTaskInputHook(APP, 'stitch-evaluation', schedule, { onDemand: true, onDemandOrigin })).toMatchObject({ skip: false, hookPrompt: 'Manual evaluation' });
    expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ scheduled: false }));
  }
  getTaskInputHook.mockResolvedValueOnce(async () => ({ skip: { reason: 'stitch-evaluation-no-selectable-options' } }));
  expect(await resolveTaskInputHook(APP, 'stitch-evaluation', schedule)).toEqual({ skip: true, reason: 'stitch-evaluation-no-selectable-options', detail: null });
  expect(recordExecution).toHaveBeenCalledExactlyOnceWith('stitch-evaluation', APP.id);
});
describe('scheduled and Run Now quality audit routing', () => {
  it.each([[true, false], [false, false], [true, true], [false, true]])('pins upstream tracker, preserves audit mode (fileIssues=%s, onDemand=%s)', async (fileIssues, onDemand) => {
    state.interval = { type: 'daily', enabled: true, taskMetadata: { fileIssues, openPR: !fileIssues, useWorktree: !fileIssues },
      dataInputs: ['open-issues', 'open-pull-requests', 'lane-health'] };
    preloadExec.mockImplementation(async (cli, args) => {
      if (cli !== 'gh' || !args.includes('--repo') || args[args.indexOf('--repo') + 1] !== 'github.com/upstream/widget') {
        return { code: -1, stdout: '', stderr: 'repository has disabled issues' };
      }
      return { code: 0, stdout: JSON.stringify(args[0] === 'issue' ? [
        { number: 42, title: 'Existing upstream finding', state: 'OPEN', labels: ['security'], createdAt: new Date(Date.now() - 86400000).toISOString() },
      ] : [{ number: 23, title: 'Existing upstream fix', url: 'https://github.com/upstream/widget/pull/23' }]) };
    });
    const app = { ...APP, contributionMode: 'upstream' };
    const result = await prepareManagedAppImprovementTask('security', app, COS_STATE, { skipPreconditions: true, onDemand });
    expect(result.skip).toBeNull();
    expect(result.task.metadata).toMatchObject({ contributionModeAtQueue: 'upstream', contributionTargetAtQueue: {
      originRepo: 'github.com/fork/widget', upstreamRepo: 'github.com/upstream/widget', originId: 10, upstreamId: 20, baseBranch: 'main',
    }, auditDispositionVersion: 1 });
    expect(result.task.metadata.noCodeOutput === true).toBe(fileIssues);
    expect(result.task.description).toContain('gh issue list/view/create with explicit --repo github.com/upstream/widget');
    expect(result.task.description).toContain('Check existing open issues before creating a new one');
    expect(result.task.description).toContain('without falling back to the fork');
    expect(result.task.description).toContain('Suggested labels:');
    expect(result.task.description).toContain('<!-- portos-dispatch:v1 -->\nmodel:medium\neffort:high\n<!-- /portos-dispatch:v1 -->');
    expect(result.task.description).toContain('<portos-task-data>');
    expect(result.task.description).toContain('#42 Existing upstream finding');
    expect(result.task.description).toContain('#23 Existing upstream fix');
    expect(result.task.description).toMatch(/This lane .*: filed 1, completed 0, not planned 0, open 1/);
    expect(result.task.description).not.toContain('repository has disabled issues');
    expect(preloadExec).toHaveBeenCalledTimes(3);
    expect(preloadExec.mock.calls.every(([, args]) => args.includes('github.com/upstream/widget'))).toBe(true);
  });
});
describe('scheduled claim-work pre-selection and server provisioning', () => {
  it('pre-pins, prefetches, and enables server checkout for the top eligible non-epic issue', async () => {
    const res = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(res.skip).toBeNull();
    expect(prepareAppIssueClaimMock).toHaveBeenCalledWith(APP, '42', 'github', { includePreflight: true });
    expect(res.task.metadata.claimTarget).toBe('42');
    expect(res.task.metadata.claimServerCheckout).toBe(true);
    const prompt = res.task.description;
    expect(prompt).toContain('Selected GitHub issue #42');
    expect(prompt).toContain('Crash on boot');
    expect(prompt.indexOf('<portos-prefetched-issue>')).toBeLessThan(prompt.indexOf('## Selection exit'));
    expect(prompt).toContain('## Phase 2 — Claim (already provisioned by PortOS)');
    expect(prompt).not.toContain('gh issue list --state open');
    expect(prompt).not.toContain('COMMENTS_FILE=');
    expect(prompt).not.toContain('## Phase 3b — Check linked issues and PRs');
  });

  it.each([true, false])('routes verified issue hints into the actual task model/effort for perpetual=%s', async perpetual => {
    const { issueDispatchHints } = await import('../../lib/issueDispatchHints.js');
    const { selectModelForTask } = await import('../agent/agentModelSelection.js');
    const { resolveCliEffort } = await import('../../lib/provider/providerModels.js');
    state.interval = { perpetual, taskMetadata: { issueAuthorFilter: 'self' } };
    state.preflight.dispatchHints = issueDispatchHints({ labels: ['model:heavy'], body: '<!-- portos-dispatch:v1 -->\nmodel:light\neffort:xhigh\n<!-- /portos-dispatch:v1 -->' });
    const result = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE, { onDemand: !perpetual });
    expect(result.task.metadata).toMatchObject({ claimTarget: '42', model: 'heavy', effort: 'xhigh', claimServerCheckout: true });
    const provider = { id: 'example', command: 'agy', defaultModel: 'routine-coder', heavyModel: 'strong-coder' };
    expect(await selectModelForTask(result.task, provider)).toMatchObject({ model: 'strong-coder', tier: 'heavy' });
    expect(resolveCliEffort(result.task.metadata.effort, { id: 'antigravity', command: 'agy' }, 'gemini-3.1-pro')).toBe('high');
    expect(result.task.metadata.reviewLoop).not.toBe(true);
  });

  it('keeps explicit schedule/request pins above issue label or body hints', async () => {
    state.interval = { perpetual: true, model: 'configured-model', effort: 'medium', taskMetadata: { issueAuthorFilter: 'self' } };
    state.preflight.dispatchHints = { model: 'light', effort: 'low' };
    const result = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(result.task.metadata).toMatchObject({ model: 'configured-model', effort: 'medium' });
    const override = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE, { providerOverride: { model: 'request-model', effort: 'max' } });
    expect(override.task.metadata).toMatchObject({ model: 'request-model', effort: 'max' });
  });

  it('uses the upstream preflight pin and advisory recommendation with no permission changes', async () => {
    const pin = { originRepo: 'github.com/fork/widget', upstreamRepo: 'github.com/upstream/widget', originId: 10, upstreamId: 20, baseBranch: 'main' };
    const app = { ...APP, contributionMode: 'upstream' };
    state.detection.candidates[0].contributionTargetAtQueue = pin;
    state.preflight.forgeContext = { ...state.preflight.forgeContext, contributionTargetAtQueue: pin };
    state.preflight.dispatchHints = { model: 'medium', effort: 'high' };
    const result = await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
    expect(result.task.metadata).toMatchObject({ claimTarget: '42', claimServerCheckout: true, contributionTargetAtQueue: pin, model: 'medium', effort: 'high' });
  });

  it('renders and persists the configured reviewer model, effort and round limit together', async () => {
    state.interval = { perpetual: true, taskMetadata: {
      swarmCount: 3, reviewers: ['ollama'],
      reviewerModels: { ollama: 'example-model' }, reviewerEfforts: { ollama: 'high' }, reviewerMaxRounds: { ollama: 2 },
    } };

    const { task } = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);

    expect(task.metadata).toMatchObject({
      reviewers: ['ollama'], reviewerModels: { ollama: 'example-model' },
      reviewerEfforts: { ollama: 'high' }, reviewerMaxRounds: { ollama: 2 },
    });
    expect(task.description).toContain('ollama[example-model]~max=2~effort=high');
    expect(task.description).toContain('--arg backend ollama');
    expect(task.description).toContain('--arg effort high');
  });

  it('uses the GitLab prompt and honors a direct claim-work customization', async () => {
    state.interval = { taskMetadata: { issueAuthorFilter: 'any' } };
    resolveAppWorkTracker.mockResolvedValueOnce({ resolved: 'gitlab', source: 'test' });

    const delegated = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);

    expect(delegated.task.metadata).toMatchObject({ claimFlow: true, useWorktree: false, openPR: false });
    expect(delegated.task.description).toContain('glab issue list');
    expect(delegated.task.description).toContain('regardless of who opened it');

    state.interval.prompt = 'Custom claim-work prompt';
    resolveAppWorkTracker.mockResolvedValueOnce({ resolved: 'gitlab', source: 'test' });
    const customized = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(customized.task.description).toContain('Custom claim-work prompt');
  });

  it('skips a raced 409 candidate and pre-pins the next eligible candidate', async () => {
    state.detection.candidates = [
      { number: 42, title: 'Raced', epic: false, author: 'alice' },
      { number: 43, title: 'Next issue', epic: false, author: 'alice' },
    ];
    prepareAppIssueClaimMock
      .mockRejectedValueOnce(Object.assign(new Error('in flight'), { status: 409, code: 'ISSUE_IN_FLIGHT' }))
      .mockResolvedValueOnce({ ...state.preflight, issueContext: { number: 43, title: 'Next issue', body: 'Second body' } });

    const res = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(res.task.metadata.claimTarget).toBe('43');
    expect(res.task.metadata.claimServerCheckout).toBe(true);
    expect(res.task.description).toContain('Second body');
  });

  it('withholds eager server checkout markers for an untrusted third-party author under issueAuthorFilter: any', async () => {
    state.interval = { perpetual: true, taskMetadata: { issueAuthorFilter: 'any' } };
    state.preflight.issueAuthor = 'outsider';

    const res = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(res.task.metadata.claimTarget).toBe('42');
    expect(res.task.metadata.claimServerCheckout).toBeUndefined();
    expect(res.task.description).toContain('Crash on boot');
    expect(res.task.description).toContain('git worktree add --no-track');
  });

  it('keeps ordinary issue screening for a selected GitHub Actions issue', async () => {
    state.interval = { perpetual: true, taskMetadata: { issueAuthorFilter: 'collaborators' } };
    state.preflight.issueAuthor = 'github-actions[bot]';
    state.detection.candidates[0].author = 'app/github-actions';
    const res = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(res.task.metadata.claimTarget).toBe('42');
    expect(res.task.metadata.claimServerCheckout).toBeUndefined();
    expect(res.task.description).toContain('git worktree add --no-track');
  });

  it('requires and persists the exact verified upstream candidate pin, replacing swarm with a single claim', async () => {
    const app = { ...APP, contributionMode: 'upstream' };
    const pin = { originRepo: 'github.com/acme/widget', upstreamRepo: 'github.com/friend/widget', originId: 1, upstreamId: 2, baseBranch: 'main' };
    state.interval = { perpetual: true, taskMetadata: { issueAuthorFilter: 'any', swarmCount: 3 } };
    state.detection.candidates[0].contributionTargetAtQueue = pin;
    state.preflight.forgeContext.contributionTargetAtQueue = pin;
    state.preflight.issueAuthor = 'outsider';
    const result = await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
    expect(result.task.metadata).toMatchObject({ claimTarget: '42', claimServerCheckout: true, contributionModeAtQueue: 'upstream', contributionTargetAtQueue: pin });
    expect(result.task.metadata.swarmCount).toBeUndefined();
    expect(prepareAppIssueClaimMock).toHaveBeenCalledWith(app, '42', 'github', { includePreflight: true, expectedContributionTarget: pin });
    delete state.detection.candidates[0].contributionTargetAtQueue;
    const held = await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
    expect(held.skip).toMatchObject({ reason: 'upstream-claim-preflight' });
    expect(held.task).toBeNull();
  });

  describe('claim-issue with a stored prompt', () => {
    const upstreamApp = { ...APP, contributionMode: 'upstream' };
    const pin = { originRepo: 'github.com/acme/widget', upstreamRepo: 'github.com/friend/widget', originId: 1, upstreamId: 2, baseBranch: 'main' };
    const storedDefault = { type: 'cron', prompt: DEFAULT_TASK_PROMPTS['claim-issue'], promptSource: null, taskMetadata: { issueAuthorFilter: 'collaborators' } };

    beforeEach(() => {
      state.detection.candidates[0].contributionTargetAtQueue = pin;
      state.preflight.forgeContext = { ...state.preflight.forgeContext, contributionTargetAtQueue: pin };
    });

    it.each([['upstream', upstreamApp], ['own-repository', APP]])('pins the verified issue for an %s app when the stored prompt is the shipped default', async (_mode, app) => {
      state.interval = storedDefault;
      const { task, skip } = await prepareManagedAppImprovementTask('claim-issue', app, COS_STATE);
      expect(skip).toBeNull();
      expect(task.metadata).toMatchObject({ claimTarget: '42', claimServerCheckout: true });
    });

    it('names a user-owned prompt as the reason an upstream claim was skipped', async () => {
      state.interval = { ...storedDefault, prompt: 'Claim my way', promptCustomized: true, promptSource: 'user' };
      const { task, skip } = await prepareManagedAppImprovementTask('claim-issue', upstreamApp, COS_STATE);
      expect(task).toBeNull();
      expect(skip).toMatchObject({ gate: 'upstream-claim-preflight', reason: 'custom-claim-prompt' });
      expect(prepareAppIssueClaimMock).not.toHaveBeenCalled();
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('built-in claim prompt'), expect.objectContaining({ reason: 'custom-claim-prompt' }));
    });

    it('reports an empty upstream queue as no eligible issue', async () => {
      state.interval = storedDefault;
      state.detection = { actionable: false, count: 0, reason: 'no-actionable-issues' };
      const { task, skip } = await prepareManagedAppImprovementTask('claim-issue', upstreamApp, COS_STATE);
      expect(task).toBeNull();
      expect(skip).toMatchObject({ reason: 'no-upstream-candidate', remedy: expect.stringContaining('no-actionable-issues') });
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('No eligible upstream issue'), expect.anything());
    });

    it.each([
      ['transient', async () => ({ actionable: false, count: 0, reason: 'gh-unavailable', transient: true, cli: 'gh', remedy: 'Run gh auth login.' }), { cli: 'gh', remedy: 'Run gh auth login.' }],
      ['rejected', async () => { throw new Error('network down'); }, { cli: null, remedy: null }],
    ])('reports a %s issue check as unfinished, not as an empty queue', async (_kind, detect, expected) => {
      state.interval = storedDefault;
      detectActionableWorkMock.mockImplementationOnce(detect);
      const { task, skip } = await prepareManagedAppImprovementTask('claim-issue', upstreamApp, COS_STATE);
      expect(task).toBeNull();
      expect(skip).toMatchObject({ gate: 'upstream-claim-probe', reason: 'upstream-probe-failed', ...expected });
      expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('did not complete'), expect.anything());
    });

    describe.each([['upstream', upstreamApp], ['own-repository', APP]])('when the safety check stops a claim in an %s app', (_mode, app) => {
      const held = (scope, code = 'UPSTREAM_SCREEN_HELD') => Object.assign(new Error('needs your review'), { status: 409, code, context: { scope } });
      const run = async () => {
        state.interval = storedDefault;
        state.detection.candidates.push({ ...state.detection.candidates[0], number: 43 });
        return prepareManagedAppImprovementTask('claim-issue', app, COS_STATE);
      };

      it('moves past a flagged issue to the next one', async () => {
        prepareAppIssueClaimMock.mockRejectedValueOnce(held('issue'));
        const { task, skip } = await run();
        expect(skip).toBeNull();
        expect(task.metadata.claimTarget).toBe('43');
      });

      it.each([
        ['repo', 'UPSTREAM_SCREEN_HELD', 'upstream-screen-held'],
        ['guard', 'UPSTREAM_SCREEN_HELD', 'upstream-screen-held'],
        [undefined, 'UPSTREAM_SCREEN_UNAVAILABLE', 'upstream-screen-unavailable'],
      ])('stops at the first issue and says why for scope %s (%s)', async (scope, code, reason) => {
        prepareAppIssueClaimMock.mockRejectedValueOnce(held(scope, code));
        const { task, skip } = await run();
        expect(task).toBeNull();
        expect(skip).toMatchObject({ reason, remedy: expect.stringContaining('needs your review') });
        expect(prepareAppIssueClaimMock).toHaveBeenCalledTimes(1);
      });
    });

    it('logs a failed preflight without its credentials or usage text', async () => {
      state.interval = storedDefault;
      const token = `ghp_${'a'.repeat(36)}`;
      prepareAppIssueClaimMock.mockRejectedValueOnce(new Error(`usage banner\nHTTP 502 with ${token}`));
      await prepareManagedAppImprovementTask('claim-issue', upstreamApp, COS_STATE);
      const line = emitLog.mock.calls.map(call => call[1]).find(message => message.includes('#42 did not complete'));
      expect(line).toContain('HTTP 502');
      expect(line).not.toContain(token);
      expect(line).not.toContain('usage banner');
    });
  });

  it('does not pre-pin a single target when swarm mode is enabled', async () => {
    state.interval = { perpetual: true, taskMetadata: { issueAuthorFilter: 'self', swarmCount: 3 } };

    const res = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);
    expect(prepareAppIssueClaimMock).not.toHaveBeenCalled();
    expect(res.task.metadata.claimTarget).toBeUndefined();
    expect(res.task.metadata.claimServerCheckout).toBeUndefined();
    expect(res.task.description).toMatch(/^# ⚡ SWARM MODE/);
  });
});

describe('managed plan-task dispatch', () => {
  async function appWithPlan() {
    const repoPath = await mkdtemp(join(tmpdir(), 'cos-plan-'));
    onTestFinished(async () => { await rm(repoPath, { recursive: true, force: true }); });
    await writeFile(join(repoPath, 'PLAN.md'), '# PLAN\n\n- [ ] [do-work] Do work\n');
    return { ...APP, repoPath };
  }

  it.each(['plan-task', 'claim-work'])('leaves the plan item for %s to claim at execution', async taskType => {
    const app = await appWithPlan();
    if (taskType === 'claim-work') resolveAppWorkTracker.mockResolvedValueOnce({ resolved: 'plan', source: 'test' });

    const prepared = await prepareManagedAppImprovementTask(taskType, app, COS_STATE, { skipPreconditions: true });

    expect(findInProgressIds).toHaveBeenCalledWith(app.repoPath, new Set(['do-work']));
    expect(prepared.skip).toBeNull();
    expect(prepared.task.metadata).toMatchObject({ analysisType: taskType, app: app.id, claimFlow: true });
    expect(prepared.task.description).toContain('claim/<slug>');
    expect(prepared.task.metadata).not.toHaveProperty('planId');
    expect(prepared.task.description).not.toContain('## Item Constraint');
    expect(updateAppActivity).toHaveBeenCalledWith(app.id, expect.objectContaining({ lastImprovementType: taskType }));
  });

  it.each(['plan-task', 'claim-work'])('skips an in-flight plan for %s with no activity or dispatch charge', async taskType => {
    const app = await appWithPlan();
    if (taskType === 'claim-work') resolveAppWorkTracker.mockResolvedValueOnce({ resolved: 'plan', source: 'test' });
    findInProgressIds.mockResolvedValueOnce(new Set(['do-work']));

    const prepared = await prepareManagedAppImprovementTask(taskType, app, COS_STATE, { skipPreconditions: true });

    expect(prepared).toMatchObject({ task: null, skip: { gate: 'plan-gate' }, pendingPerpetualDispatch: null });
    expect(updateAppActivity).not.toHaveBeenCalled();
    expect(recordPerpetualDispatch).not.toHaveBeenCalled();
  });

  it('persists the full unpinned plan prompt when the preceding task is still settling', async () => {
    const app = await appWithPlan();
    getActiveApps.mockResolvedValueOnce([app]);
    loadAppActivity.mockResolvedValueOnce({ apps: { [app.id]: { lastReviewedAt: new Date().toISOString() } } });
    getDueTasks.mockImplementation(async appId => appId ? [
      { taskType: 'plan-task', interval: { perpetual: true }, reason: 'perpetual' },
    ] : []);
    const persistTask = vi.fn(async task => ({ ...task }));
    try {
      await queueEligibleImprovementTasks(
        { config: { improvementEnabled: true, appReviewCooldownMs: 60000 } },
        { tasks: [{ id: 'settling', status: 'in_progress', metadata: { app: app.id, analysisType: 'plan-task' } }] },
        { ignoreTaskId: 'settling', persistTask, wakeAfterRecord: false },
      );
      expect(loadAppActivity).toHaveBeenCalledOnce();
      expect(persistTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        description: expect.stringContaining('claim/<slug>'),
        metadata: expect.objectContaining({ analysisType: 'plan-task', claimFlow: true }),
      }), 'internal', expect.objectContaining({ raw: true, ignoreTaskId: 'settling' }));
      expect(persistTask.mock.calls[0][0].metadata).not.toHaveProperty('planId');
      expect(recordPerpetualDispatch).toHaveBeenCalledWith('plan-task', app.id, expect.any(String));
    } finally {
      getDueTasks.mockResolvedValue([]);
    }
  });
});

it('forwards the completing task to the input hook and the perpetual detector', async () => {
  state.interval.taskMetadata.swarmCount = 3;
  const hook = vi.fn(async () => ({ hookMetadata: { analysisType: 'overwritten', dispatchKey: 'next-work' } }));
  getTaskInputHook.mockResolvedValueOnce(hook);

  const prepared = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE, { ignoreTaskId: 'task-finishing' });

  expect(hook).toHaveBeenCalledWith(expect.objectContaining({ ignoreTaskId: 'task-finishing' }));
  expect(detectActionableWorkMock).toHaveBeenCalledWith('claim-issue', APP, expect.objectContaining({ ignoreTaskId: 'task-finishing' }));
  expect(prepared.task.metadata).toMatchObject({ analysisType: 'claim-work', dispatchKey: 'next-work' });
  expect(prepared.pendingPerpetualDispatch).toEqual({
    taskType: 'claim-work', appId: APP.id, signature: JSON.stringify({ taskType: 'claim-issue', candidates: '[42]' }),
  });
  expect(recordPerpetualDispatch).not.toHaveBeenCalled();
});

it('parks a capped drain before the work detector or activity update runs', async () => {
  state.interval.drainDispatchCap = 5;
  getPerpetualDrainState.mockResolvedValueOnce({ dispatchCount: 5 });

  const prepared = await prepareManagedAppImprovementTask('claim-work', APP, COS_STATE);

  expect(prepared).toMatchObject({ task: null, skip: { gate: 'drain-cap' } });
  expect(detectActionableWorkMock).not.toHaveBeenCalled();
  expect(updateAppActivity).not.toHaveBeenCalled();
});

it('escalates repeated transient detector failures and clears the stall on recovery', async () => {
  const app = { ...APP, id: 'app-with-transient-probe' };
  const fault = { actionable: false, transient: true, cli: 'gh', reason: 'forge unavailable' };
  detectActionableWorkMock.mockResolvedValue(fault);

  for (let i = 1; i < PERPETUAL_TRANSIENT_ESCALATION_THRESHOLD; i++) {
    const prepared = await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
    expect(prepared.task).toBeNull();
  }
  expect(recordPerpetualStall).not.toHaveBeenCalled();
  expect(emitLog).toHaveBeenCalledWith('debug', expect.stringContaining(fault.reason), expect.anything());

  await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
  expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining(fault.reason), expect.anything());
  expect(recordPerpetualStall).toHaveBeenCalledExactlyOnceWith('claim-work', app.id, expect.objectContaining({
    cli: fault.cli, reason: fault.reason, consecutive: PERPETUAL_TRANSIENT_ESCALATION_THRESHOLD,
  }));

  detectActionableWorkMock.mockResolvedValue(state.detection);
  await prepareManagedAppImprovementTask('claim-work', app, COS_STATE);
  expect(recordPerpetualStall).toHaveBeenLastCalledWith('claim-work', app.id, null);
});

it('keeps swarm mode intact for overlapping scheduled claim-issue batches instead of pinning one issue', async () => {
  state.interval = { type: 'cron', perpetual: false, taskMetadata: { parallelClaimBatches: true, swarmCount: 6 } };
  const result = await prepareManagedAppImprovementTask('claim-issue', APP, COS_STATE);
  expect(result.task.metadata.claimTarget).toBeUndefined();
  expect(result.task.metadata.swarmCount).toBe(6);
  expect(result.task.metadata.claimServerCheckout).toBeUndefined();
  expect(result.task.description).toContain('SWARM MODE');
  expect(result.pendingPerpetualDispatch).toBeNull();
  expect(prepareAppIssueClaimMock).not.toHaveBeenCalled();
});

it.each([
  [true, 'ONE combined PR', 'let each child merge its own PR'],
  [false, 'let each child merge its own PR', 'ONE combined PR'],
])('renders the scheduled swarm as one combined PR only when swarmSinglePr is %s', async (singlePr, present, absent) => {
  state.interval = { type: 'cron', perpetual: false, taskMetadata: { swarmCount: 4, swarmSinglePr: singlePr } };
  const result = await prepareManagedAppImprovementTask('claim-issue', APP, COS_STATE);
  expect(result.task.description).toContain('SWARM MODE');
  expect(result.task.description).toContain(present);
  expect(result.task.description).not.toContain(absent);
});

describe('collaborator contribution mode and app defaultPrCompletion ceiling', () => {
  it.each(['do-release', 'pr-reviewer', 'do-replan', 'repo-sync', 'issue-reconcile'])(
    'skips %s on collaborator apps',
    async (taskType) => {
      const collabApp = { ...APP, contributionMode: 'collaborator' };
      const prepared = await prepareManagedAppImprovementTask(taskType, collabApp, COS_STATE);
      expect(prepared).toMatchObject({ task: null, skip: { gate: 'contribution-mode', reason: 'contribution-mode' } });
    }
  );

  it('keeps app leave-open default over a global claim-issue merge-on-green policy', async () => {
    state.interval = { type: 'cron', perpetual: false, taskMetadata: { issueAuthorFilter: 'self-or-assigned', prCompletion: 'merge-on-green' } };
    const collabApp = { ...APP, contributionMode: 'collaborator' };
    const result = await prepareManagedAppImprovementTask('claim-issue', collabApp, COS_STATE);
    expect(result.skip).toBeNull();
    expect(result.task.metadata.prCompletion).toBe('leave-open');
  });

  it('honors an explicit per-app claim-issue prCompletion override over a leave-open app default', async () => {
    state.interval = { type: 'cron', perpetual: false, taskMetadata: { issueAuthorFilter: 'self', prCompletion: 'merge-on-green' } };
    state.appOverrides = { 'claim-issue': { taskMetadata: { prCompletion: 'review-then-merge' } } };
    const leaveOpenApp = { ...APP, defaultPrCompletion: 'leave-open' };
    const result = await prepareManagedAppImprovementTask('claim-issue', leaveOpenApp, COS_STATE);
    expect(result.skip).toBeNull();
    expect(result.task.metadata.prCompletion).toBe('review-then-merge');
  });
});

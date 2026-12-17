import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./agentErrorAnalysis.js', () => ({ resolveUndeliveredTaskUpdate: vi.fn(() => ({ status: 'undelivered' })) }));
vi.mock('../githubCiWait.js', () => ({ prepareGithubCiWait: vi.fn() }));
vi.mock('../investigationDependencyWait.js', () => ({ resolveInvestigationDependencyUpdate: vi.fn(async () => ({ status: 'dependency' })) }));
vi.mock('../runtimeVerification.js', () => ({ resolveRuntimeVerificationUpdate: vi.fn(async () => ({ status: 'runtime' })) }));

import { completionTaskFence, resolveDeliveryRecoveryUpdate, runtimeRecoveryFence } from './agentDeliveryRecovery.js';
import { resolveUndeliveredTaskUpdate } from './agentErrorAnalysis.js';
import { prepareGithubCiWait } from '../githubCiWait.js';
import { resolveInvestigationDependencyUpdate } from '../investigationDependencyWait.js';
import { resolveRuntimeVerificationUpdate } from '../runtimeVerification.js';

const task = { id: 'task-1' };
const outcomeFor = mode => ({ status: 'incomplete', recovery: mode && { mode } });

beforeEach(() => vi.clearAllMocks());

describe('resolveDeliveryRecoveryUpdate', () => {
  it('returns the prepared GitHub CI wait', async () => {
    prepareGithubCiWait.mockResolvedValue({ status: 'waiting' });
    const outcome = outcomeFor('github-ci');
    expect(await resolveDeliveryRecoveryUpdate(task, outcome, 'agent-1')).toEqual({ status: 'waiting' });
    expect(prepareGithubCiWait).toHaveBeenCalledWith(task, outcome, 'agent-1');
    expect(resolveUndeliveredTaskUpdate).not.toHaveBeenCalled();
  });

  it('drops the recovery request when no CI wait can be prepared', async () => {
    prepareGithubCiWait.mockResolvedValue(null);
    expect(await resolveDeliveryRecoveryUpdate(task, outcomeFor('github-ci'), 'agent-1')).toEqual({ status: 'undelivered' });
    expect(resolveUndeliveredTaskUpdate).toHaveBeenCalledWith(task, { status: 'incomplete', recovery: undefined }, 'agent-1');
  });

  it.each([
    ['dependency-wait', resolveInvestigationDependencyUpdate, 'dependency'],
    ['runtime', resolveRuntimeVerificationUpdate, 'runtime'],
  ])('routes %s to its own resolver', async (mode, resolver, status) => {
    const outcome = outcomeFor(mode);
    expect(await resolveDeliveryRecoveryUpdate(task, outcome, 'agent-1')).toEqual({ status });
    expect(resolver).toHaveBeenCalledWith(task, outcome, 'agent-1');
    expect(resolveUndeliveredTaskUpdate).not.toHaveBeenCalled();
  });

  it.each([null, outcomeFor(), outcomeFor('cleanup')])('falls back to the undelivered handling for %j', async outcome => {
    expect(await resolveDeliveryRecoveryUpdate(task, outcome, 'agent-1')).toEqual({ status: 'undelivered' });
    expect(resolveUndeliveredTaskUpdate).toHaveBeenCalledWith(task, outcome, 'agent-1');
  });
});

const dispatch = { claimedBy: 'host-a', claimedAt: 'c1', lastSpawnedAt: 's1', totalSpawnCount: 2 };
const runtimeUpdate = dispatchStatus => ({
  runtimeRecoveryContext: { taskId: 'task-1', expectedStatus: 'stale', expectedMetadata: { stale: true } },
  metadata: { blockedCategory: 'runtime-verification', runtimeVerificationId: 'task-1:agent-1',
    runtimeVerification: { dispatchStatus, dispatch: { ...dispatch, extra: 'ignored' } } },
});

describe('runtimeRecoveryFence', () => {
  it('prefers the dependency wait context over everything else', () => {
    expect(runtimeRecoveryFence({ ...runtimeUpdate('blocked'), dependencyWaitContext: { id: 'dep' } })).toEqual([{ id: 'dep' }]);
  });

  it('passes through a non-verification context, or nothing', () => {
    expect(runtimeRecoveryFence({ runtimeRecoveryContext: { id: 'ctx' } })).toEqual([{ id: 'ctx' }]);
    expect(runtimeRecoveryFence({ metadata: { blockedCategory: 'other' } })).toEqual([]);
  });

  it.each([
    ['blocked', { runtimeVerificationId: 'task-1:agent-1', ...dispatch }],
    ['in_progress', dispatch],
  ])('rebuilds the expected claim for a %s dispatch', (status, expectedMetadata) => {
    expect(runtimeRecoveryFence(runtimeUpdate(status))).toEqual([{ taskId: 'task-1', expectedStatus: status, expectedMetadata }]);
  });
});

describe('completionTaskFence', () => {
  const agent = { id: 'agent-1', startedAt: 'start', metadata: { completionTaskDispatch: { expected: Object.entries(dispatch) } } };
  const dispatchFence = { expectedStatus: 'in_progress', expectedMetadata: { lastSpawnedAt: 's1' },
    recoveryOwner: { id: 'agent-1', startedAt: 'start' } };

  it('uses the recovery fence alone when the run has no dispatch binding', () => {
    expect(completionTaskFence({ runtimeRecoveryContext: { id: 'ctx' } }, {})).toEqual([{ id: 'ctx' }]);
    expect(completionTaskFence({}, {})).toEqual([]);
  });

  it('uses the dispatch fence alone when there is no recovery fence', () => {
    expect(completionTaskFence({}, agent)).toEqual([dispatchFence]);
  });

  it('lets recovery win field by field while keeping unrelated dispatch expectations', () => {
    const update = { runtimeRecoveryContext: { expectedStatus: 'blocked', expectedMetadata: { runtimeVerificationId: 'v1' } } };
    expect(completionTaskFence(update, agent)).toEqual([{ ...dispatchFence, expectedStatus: 'blocked',
      expectedMetadata: { lastSpawnedAt: 's1', runtimeVerificationId: 'v1' } }]);
    const override = { runtimeRecoveryContext: { expectedMetadata: { lastSpawnedAt: 's0' } } };
    expect(completionTaskFence(override, agent)[0].expectedMetadata).toEqual({ lastSpawnedAt: 's0' });
  });
});

/**
 * Route-level tests for the CoS task create/update endpoints, focused on the
 * federated instance pin (#4520): the pin must survive to the store on create,
 * be re-settable and CLEARABLE on update, and be refused when it names an
 * instance this install doesn't know — a pin nothing matches would leave the
 * task pending on every peer forever.
 *
 * Also the operator-action ledger hooks (#5594): these routes are the ONLY CoS
 * task writes that are a human pressing a button, so they are where the ledger
 * rows are produced. Those cases run against the real `services/userActions.js`
 * on its file backend (with `PATHS.data` re-rooted at a temp dir below) so they
 * assert a PERSISTED row rather than a mock call.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Re-root PATHS.data so the ledger writes land in a temp dir instead of the
// developer's live `data/` tree (#3683/#3687). Everything else in fileUtils
// stays real.
//
// `vi.hoisted` + an in-factory import, rather than the shorter
// `mockPathsDataRoot()` destructure: this file imports the router STATICALLY, so
// the mock factory runs during module linking — before any module-body const is
// initialized.
const tempRoot = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return mkdtempSync(joinPath(tmpdir(), 'portos-cos-task-routes-'));
});
vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  const { makePathsProxy } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

vi.mock('../services/cos/cosTaskStore.js', () => ({
  addTask: vi.fn(),
  updateTask: vi.fn(),
  getAllTasks: vi.fn(),
  getTaskView: vi.fn(),
  getTaskById: vi.fn(),
  findTaskWithSource: vi.fn(),
  deleteTask: vi.fn(),
  reorderTasks: vi.fn(),
  approveTask: vi.fn(),
  challengeTask: vi.fn(),
  resolveTaskChallenge: vi.fn(),
  resolveTaskChallengeWithRecheck: vi.fn(),
  queueChallengeInvestigation: vi.fn(),
  reviveBlockedTask: vi.fn(),
}));
vi.mock('../services/cos/cosAgentLifecycle.js', () => ({
  getAgents: vi.fn(),
}));
vi.mock('../services/cos/cosTaskGenerator.js', () => ({
  evaluateTasks: vi.fn(),
}));
vi.mock('../services/cos/cos.js', () => ({
  forceSpawnTask: vi.fn(),
}));
vi.mock('../services/taskEnhancer.js', () => ({ enhanceTaskPrompt: vi.fn() }));
vi.mock('../services/cos/manualClaimTask.js', () => ({ buildManualClaimTask: vi.fn() }));
vi.mock('../services/cos/cosTaskClaimWork.js', () => ({
  buildClaimWorkTask: vi.fn(),
  buildJiraTicketTask: vi.fn(),
}));
vi.mock('../services/apps.js', () => ({ getAppById: vi.fn(), getAppWorkTracker: vi.fn(), PORTOS_APP_ID: 'portos-default' }));
vi.mock('../services/appProcessTypes.js', () => ({ NON_PM2_TYPES: new Set() }));
vi.mock('../services/instances.js', () => ({ getAssignableInstances: vi.fn() }));
vi.mock('../services/managedAppRepositories.js', () => ({ resolveManagedAppIssueTarget: vi.fn(), resolveAppContributionTarget: vi.fn(), pinAppForkOperation: vi.fn(), resolvePinnedForkOperationApp: vi.fn() }));

import { buildManualClaimTask } from '../services/cos/manualClaimTask.js';
import { buildTaskMetadata } from '../services/cos/cosTaskIntake.js';
import { addTask, approveTask, challengeTask, deleteTask, findTaskWithSource, getAllTasks, getTaskById, getTaskView, resolveTaskChallenge, resolveTaskChallengeWithRecheck, queueChallengeInvestigation, updateTask } from '../services/cos/cosTaskStore.js';
import { applyTaskListSave } from '../services/cos/cosTaskRepository.js';
import { getTaskView as readTaskView } from '../services/cos/cosTaskViews.js';
import { forceSpawnTask } from '../services/cos/cos.js';
import { getAgents } from '../services/cos/cosAgentLifecycle.js';
import { getAssignableInstances } from '../services/instances.js';
import { getAppById, getAppWorkTracker } from '../services/apps.js';
import { resolveManagedAppIssueTarget, resolveAppContributionTarget } from '../services/managedAppRepositories.js';
import cosTaskRoutes from './cosTaskRoutes.js';
import { enhanceTaskPrompt } from '../services/taskEnhancer.js';
import { createRunnerService } from '../lib/aiToolkit/runner.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { listUserActions } from '../services/userActions.js';
import { __resetInvestigationCircuit } from '../services/investigationTaskProducer.js';
import { clientInvestigationFingerprint } from '../lib/investigationTasks.js';

const SELF = 'self-instance-id';
const PEER = 'peer-instance-id';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cos', cosTaskRoutes);
  app.use(errorMiddleware);
  return app;
};

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(join(tempRoot, 'user-action-events.json'), { force: true });
  getAssignableInstances.mockResolvedValue([
    { instanceId: SELF, name: 'workstation', isSelf: true },
    { instanceId: PEER, name: 'render-box', isSelf: false },
  ]);
  addTask.mockImplementation(async (taskData) => ({ id: 'task-1', ...taskData }));
  getAllTasks.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });
  getAgents.mockResolvedValue([]);
  // The producer's storm counter is module state shared across this file's cases.
  __resetInvestigationCircuit();
  updateTask.mockResolvedValue({ id: 'task-1' });
  getAppById.mockResolvedValue({ id: 'portos-default', name: 'PortOS', repoPath: '/example/portos' });
  resolveManagedAppIssueTarget.mockResolvedValue({
    role: 'upstream',
    forge: 'github',
    fullName: 'example-org/example-app',
    repoSpec: 'github.com/example-org/example-app',
  });
});

describe('POST /api/cos/tasks/enhance — paused provider', () => {
  it.each([
    ['fallback is disabled', { noProviderFallback: true }, 'fallback is disabled'],
    ['no fallback exists', {}, 'no fallback is available. Recovery in: 5m'],
  ])('answers 503 without a stderr stack when %s', async (_, record, tail) => {
    const provider = { id: 'primary', name: 'Primary', type: 'api', enabled: true, ...record };
    const runner = createRunnerService({
      dataDir: tempRoot,
      providerService: { getProviderById: async () => provider, getAllProviders: async () => ({ providers: [provider] }) },
      providerStatusService: {
        isAvailable: () => false,
        getFallbackProvider: () => null,
        getStatus: () => ({ reason: 'usage-limit' }),
        getTimeUntilRecovery: () => '5m',
      },
    });
    enhanceTaskPrompt.mockImplementationOnce((prompt) => runner.createRun({ providerId: 'primary', prompt }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(buildApp()).post('/api/cos/tasks/enhance').send({ description: 'Fix it' });

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      error: `Provider primary is unavailable (usage-limit) and ${tail}`,
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe('CoS task collection selectors', () => {
  it.each([
    ['post', '/api/cos/tasks', { description: 'Example task', type: 'cos' }],
    ['put', '/api/cos/tasks/sys-example', { description: 'Changed task', type: 'cos' }],
    ['delete', '/api/cos/tasks/sys-example?type=cos', undefined],
    ['delete', '/api/cos/tasks/sys-example?type=user&type=internal', undefined],
  ])('rejects an invalid selector on %s %s before mutation', async (method, url, body) => {
    const res = await request(buildApp())[method](url).send(body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(addTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(deleteTask).not.toHaveBeenCalled();
    expect(getTaskById).not.toHaveBeenCalled();
    expect(await listUserActions()).toEqual([]);
  });

  it('deletes from the explicitly selected internal collection', async () => {
    getTaskById.mockResolvedValue({ id: 'sys-example', description: 'Example task' });
    deleteTask.mockResolvedValue({ success: true, taskId: 'sys-example' });

    const res = await request(buildApp()).delete('/api/cos/tasks/sys-example?type=internal');

    expect(res.status).toBe(200);
    expect(deleteTask).toHaveBeenCalledWith('sys-example', 'internal');
  });

  it('returns 404 when the delete names another queue', async () => {
    getTaskById.mockResolvedValue({ id: 'task-example', taskType: 'internal' });
    deleteTask.mockResolvedValue({ error: 'Task not found' });

    const res = await request(buildApp()).delete('/api/cos/tasks/task-example');

    expect(res.status).toBe(404);
    expect(deleteTask).toHaveBeenCalledWith('task-example', 'user');
  });
});

describe('GET /api/cos/tasks/:id', () => {
  it('returns the task as stored with its source queue', async () => {
    const task = { id: 'task-old', description: 'Example archived task', status: 'completed', taskType: 'documentation' };
    findTaskWithSource.mockResolvedValue({ task, source: 'user' });

    const res = await request(buildApp()).get('/api/cos/tasks/task-old');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ task, source: 'user' });
    expect(findTaskWithSource).toHaveBeenCalledWith('task-old');
  });

  it('is a 404 for an unknown id and never shadows the literal list routes', async () => {
    findTaskWithSource.mockResolvedValue(null);
    getTaskView.mockResolvedValue({ user: { tasks: [] }, cos: { tasks: [] } });

    const missing = await request(buildApp()).get('/api/cos/tasks/no-such-task');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('NOT_FOUND');

    const list = await request(buildApp()).get('/api/cos/tasks/user');
    expect(list.status).toBe(200);
    expect(findTaskWithSource).toHaveBeenCalledTimes(1);
  });
});

describe('Compact task routes', () => {
  it('returns every open task and at most ten recent completions from each source', async () => {
    const metadata = {
      app: 'example-app',
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-02T00:00:00.000Z',
      prompt: 'x'.repeat(36_000),
    };
    const app = buildApp();
    for (const type of ['user', 'internal']) {
      const open = ['pending', 'in_progress', 'challenged', 'blocked'].map(status => ({
        id: `task-${type}-${status}`, status, priority: 'MEDIUM', description: `Example ${status} task`, section: status,
      }));
      // Completion order deliberately differs from task ID and insertion order.
      const completed = Array.from({ length: 25 }, (_, index) => ({
        id: `task-${type}-${25 - index}`,
        status: 'completed',
        description: `Example completed task ${index}`,
        completedAt: new Date(Date.UTC(2025, 0, index + 3)).toISOString(),
      }));
      const rows = [
        ...open.map(task => ({ ...task, metadata })),
        ...completed.map(({ completedAt, ...task }) => ({ ...task, metadata: { ...metadata, completedAt } })),
      ];
      await applyTaskListSave(type, {
        expectedVersions: { [type]: 0 },
        upserts: rows.map((task, position) => ({ task, position })),
        deletes: [],
      });
      getTaskView.mockImplementationOnce(readTaskView);
      const res = await request(app).get(`/api/cos/tasks/${type}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        type,
        tasks: open.map(task => ({
          ...task, app: metadata.app, createdAt: metadata.createdAt, updatedAt: metadata.updatedAt,
        })),
        completedCount: 25,
        recentCompleted: completed.slice(-10).reverse().map(({ status, ...task }) => task),
      });
      expect(Buffer.byteLength(JSON.stringify(res.body))).toBeLessThan(20_000);
      expect(getTaskView).toHaveBeenLastCalledWith({ kind: 'compact', source: type });
    }
  });
});

describe('CoS task responses after action-ledger failures', () => {
  it.each(['post', 'delete'])('keeps a committed %s successful when the ledger cannot write', async (method) => {
    const ledgerPath = join(tempRoot, 'user-action-events.json');
    mkdirSync(ledgerPath);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    getTaskById.mockResolvedValue({ id: 'task-1', description: 'Example task' });
    deleteTask.mockResolvedValue({ success: true, taskId: 'task-1' });

    try {
      const url = method === 'post' ? '/api/cos/tasks' : '/api/cos/tasks/task-1';
      const res = await request(buildApp())[method](url).send(method === 'post' ? { description: 'Example task' } : undefined);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(method === 'post' ? { id: 'task-1', description: 'Example task' } : { success: true, taskId: 'task-1' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`Failed to record cos.task.${method === 'post' ? 'create' : 'delete'}`));
    } finally {
      rmSync(ledgerPath, { recursive: true, force: true });
      log.mockRestore();
    }
  });
});

describe('POST /api/cos/tasks — managed app completion defaults', () => {
  it.each([undefined, 'draft', 'leave-open', 'merge-on-green'])('inherits %s for a newly queued PR task', async policy => {
    getAppById.mockResolvedValue({ id: 'example-app', defaultPrCompletion: policy });
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'Example fix', app: 'example-app', useWorktree: true });
    expect(res.status).toBe(200);
    expect(addTask.mock.calls[0][0].prCompletion).toBe(policy ?? 'review-then-merge');
  });

  it.each(['draft', 'leave-open'])('preserves explicit %s over app automatic merge', async policy => {
    getAppById.mockResolvedValue({ id: 'example-app', defaultPrCompletion: 'review-then-merge' });
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'Example fix', app: 'example-app', openPR: true, prCompletion: policy });
    expect(res.status).toBe(200);
    expect(addTask.mock.calls[0][0].prCompletion).toBe(policy);
  });

  it('does not add a PR completion policy when the caller explicitly disables PR creation', async () => {
    getAppById.mockResolvedValue({ id: 'example-app', defaultPrCompletion: 'review-then-merge' });
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'Example fix', app: 'example-app', useWorktree: true, openPR: false });
    expect(res.status).toBe(200);
    expect(addTask.mock.calls[0][0]).not.toHaveProperty('prCompletion');
  });
});

describe('POST /api/cos/tasks — targetInstanceId (#4520)', () => {
  it('passes a registry-known pin through to addTask', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'render the shot', targetInstanceId: PEER });
    expect(res.status).toBe(200);
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({ targetInstanceId: PEER }), 'user');
  });

  it('rejects a pin naming an instance this install does not know', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'render the shot', targetInstanceId: 'ghost-instance-id' });
    expect(res.status).toBe(400);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('creates an unpinned task without consulting the registry', async () => {
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'anywhere' });
    expect(res.status).toBe(200);
    expect(getAssignableInstances).not.toHaveBeenCalled();
    expect(addTask.mock.calls[0][0].targetInstanceId).toBeUndefined();
  });
});

describe('CoS task routes — orchestration profiles (#5992)', () => {
  const PROFILE = { architect: { provider: 'claude-code', model: 'opus', effort: 'xhigh' }, implementer: { model: 'haiku' } };

  it('passes the mode + profile through to addTask', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'refactor the resolver', orchestrationMode: 'orchestrated', orchestrationProfile: PROFILE });
    expect(res.status).toBe(200);
    expect(addTask).toHaveBeenCalledWith(
      expect.objectContaining({ orchestrationMode: 'orchestrated', orchestrationProfile: PROFILE }),
      'user'
    );
  });

  it('rejects an unknown role rather than persisting an assignment nothing reads', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'x', orchestrationProfile: { saboteur: { model: 'evil' } } });
    expect(res.status).toBe(400);
    expect(addTask).not.toHaveBeenCalled();
  });

  it('rejects an effort rung outside the supported ladder', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'x', orchestrationProfile: { architect: { effort: 'galaxy-brain' } } });
    expect(res.status).toBe(400);
  });

  it('re-pins and clears the mode on update', async () => {
    const app = buildApp();
    const flip = await request(app).put('/api/cos/tasks/task-1').send({ orchestrationMode: 'orchestrated' });
    expect(flip.status).toBe(200);
    expect(updateTask.mock.calls[0][1]).toHaveProperty('orchestrationMode', 'orchestrated');

    updateTask.mockClear();
    const clear = await request(app).put('/api/cos/tasks/task-1').send({ orchestrationMode: '' });
    expect(clear.status).toBe(200);
    expect(updateTask.mock.calls[0][1]).toHaveProperty('orchestrationMode', null);
  });

  it('leaves the pins untouched when the patch omits them', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ description: 'new title' });
    expect(res.status).toBe(200);
    expect(updateTask.mock.calls[0][1]).not.toHaveProperty('orchestrationMode');
    expect(updateTask.mock.calls[0][1]).not.toHaveProperty('orchestrationProfile');
  });
});

describe('POST /api/cos/tasks — client-queued investigations (#6043)', () => {
  const INSTALL_FAILURE = 'Fix Example Runtime installer failure at the download stage';

  it('files through the investigation producer with the markers the shared machinery reads', async () => {
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: INSTALL_FAILURE, isInvestigation: true });

    expect(res.status).toBe(200);
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      description: INSTALL_FAILURE,
      // Recognized by isInvestigationTask() — which is also the meta-cascade
      // guard, so a failure of THIS task cannot file an investigation of itself.
      isInvestigation: true,
      // Server-derived: the request named no fingerprint.
      investigationFingerprint: clientInvestigationFingerprint({ description: INSTALL_FAILURE }),
    }), 'user');
  });

  it('applies the review-then-merge delivery posture rather than the unattended merge-on-green', async () => {
    await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: INSTALL_FAILURE, isInvestigation: true });

    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({
      useWorktree: true,
      openPR: true,
      prCompletion: 'review-then-merge',
      noChangeSuccess: true,
    }), 'user');
  });

  it('ignores a client-supplied fingerprint, so a client cannot collide with an auto-filed investigation', async () => {
    await request(buildApp())
      .post('/api/cos/tasks')
      .send({
        description: INSTALL_FAILURE,
        isInvestigation: true,
        investigationFingerprint: 'auth-error:provider-failure:Example CLI',
      });

    const filed = addTask.mock.calls[0][0];
    expect(filed.investigationFingerprint).toBe(clientInvestigationFingerprint({ description: INSTALL_FAILURE }));
    expect(filed.investigationFingerprint).not.toBe('auth-error:provider-failure:Example CLI');
  });

  it('gives two different install failures different dedup keys, and the same failure one key', async () => {
    const app = buildApp();
    await request(app).post('/api/cos/tasks').send({ description: INSTALL_FAILURE, isInvestigation: true });
    await request(app).post('/api/cos/tasks').send({ description: 'Fix Other Runtime installer failure', isInvestigation: true });

    const [first, second] = addTask.mock.calls.map(call => call[0].investigationFingerprint);
    expect(first).not.toBe(second);
    expect(clientInvestigationFingerprint({ description: INSTALL_FAILURE })).toBe(first);
  });

  it('refuses a worktree/PR task for an app whose directory is not a git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-nongit-'));
    getAppById.mockResolvedValue({ id: 'app-1', name: 'Example App', repoPath: dir });
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'Do a thing', app: 'app-1', useWorktree: true, openPR: true });
    rmSync(dir, { recursive: true, force: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('NOT_A_GIT_REPO');
    expect(res.body.error).toContain('Example App is not a git repository');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('leaves an ordinary task untouched by the investigation path', async () => {
    await request(buildApp()).post('/api/cos/tasks').send({ description: 'Render the opening shot' });
    const filed = addTask.mock.calls[0][0];
    expect(filed).not.toHaveProperty('isInvestigation');
    expect(filed).not.toHaveProperty('investigationFingerprint');
  });

  it('records the posture it actually filed with in the operator ledger, not just the submitted fields', async () => {
    await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: INSTALL_FAILURE, isInvestigation: true });

    const [event] = await listUserActions({ type: 'cos.task.create' });
    expect(event.payload).toMatchObject({
      isInvestigation: true,
      useWorktree: true,
      openPR: true,
      prCompletion: 'review-then-merge',
      noChangeSuccess: true,
    });
  });

  it('still reports the store duplicate as a 409 so the button can say the task already exists', async () => {
    addTask.mockResolvedValue({ id: 'task-1', status: 'pending', duplicate: true });
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: INSTALL_FAILURE, isInvestigation: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DUPLICATE_TASK');
  });
});

describe('POST /api/cos/tasks — plan-only tracker gate', () => {
  it('rejects issue-only planning for a non-issue tracker', async () => {
    getAppWorkTracker.mockResolvedValue({ resolved: 'jira' });

    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'plan the change', app: 'jira-app', planOnly: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('UNSUPPORTED_PLAN_ONLY_TRACKER');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('allows issue-only planning for a GitLab tracker', async () => {
    getAppWorkTracker.mockResolvedValue({ resolved: 'gitlab' });

    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'plan the change', app: 'gitlab-app', planOnly: true });

    expect(res.status).toBe(200);
    expect(addTask).toHaveBeenCalledWith(expect.objectContaining({ planOnly: true }), 'user');
  });

  it('pins plan-only GitHub commands to the detected upstream repository', async () => {
    getAppWorkTracker.mockResolvedValue({ resolved: 'github' });

    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'plan the change', app: 'forked-app', planOnly: true });

    expect(res.status).toBe(200);
    expect(resolveManagedAppIssueTarget).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: '/example/portos' }),
      'upstream',
    );
    expect(addTask.mock.calls[0][0].prompt).toContain('github.com/example-org/example-app');
    expect(addTask.mock.calls[0][0].prompt).toContain('canonical upstream');
  });

  it('honors a deliberate origin target for a plan-only task', async () => {
    getAppWorkTracker.mockResolvedValue({ resolved: 'github' });
    resolveManagedAppIssueTarget.mockResolvedValue({
      role: 'origin', fullName: 'example-owner/example-app', repoSpec: 'github.com/example-owner/example-app',
    });

    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({ description: 'plan the change', app: 'forked-app', planOnly: true, issueTarget: 'origin' });

    expect(res.status).toBe(200);
    expect(resolveManagedAppIssueTarget).toHaveBeenCalledWith(expect.anything(), 'origin');
    expect(addTask.mock.calls[0][0].prompt).toContain('configured origin');
  });
});

describe('PUT /api/cos/tasks/:id — targetInstanceId (#4520)', () => {
  const metadataOf = () => updateTask.mock.calls[0][1].metadata;

  it('re-pins a task to a known instance', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ targetInstanceId: PEER });
    expect(res.status).toBe(200);
    expect(metadataOf()).toEqual({ targetInstanceId: PEER });
  });

  it('clears the pin on an explicit null — the metadata key is dropped by the store', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ targetInstanceId: null });
    expect(res.status).toBe(200);
    expect(metadataOf()).toHaveProperty('targetInstanceId', undefined);
  });

  it('treats the picker\'s empty value as the same explicit clear', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ targetInstanceId: '' });
    expect(res.status).toBe(200);
    expect(metadataOf()).toHaveProperty('targetInstanceId', undefined);
  });

  it('leaves the pin untouched when the field is absent from the patch', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ description: 'new title' });
    expect(res.status).toBe(200);
    expect(updateTask.mock.calls[0][1].metadata).toBeUndefined();
  });

  it('rejects a re-pin to an unknown instance without writing anything', async () => {
    const res = await request(buildApp()).put('/api/cos/tasks/task-1').send({ targetInstanceId: 'ghost-instance-id' });
    expect(res.status).toBe(400);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('keeps the blocked reason alongside a pin change rather than overwriting it', async () => {
    const res = await request(buildApp())
      .put('/api/cos/tasks/task-1')
      .send({ status: 'blocked', blockedReason: 'waiting on hardware', targetInstanceId: PEER });
    expect(res.status).toBe(200);
    expect(metadataOf()).toEqual({ targetInstanceId: PEER, blocker: 'waiting on hardware' });
  });
});


// ── Operator-action ledger (#5594) ──────────────────────────────────────────
describe('CoS task routes write operator-action rows (#5594)', () => {
  const onlyType = async (type) => (await listUserActions({ type }));

  it('records cos.task.create with the run settings, a truncated prompt, and no secret value', async () => {
    const prompt = `render the shot ${'x'.repeat(5000)}`;
    const res = await request(buildApp())
      .post('/api/cos/tasks')
      .send({
        description: 'Render the opening shot',
        prompt,
        provider: 'claude',
        model: 'opus',
        effort: 'high',
        app: 'portos-default',
        useWorktree: true,
        openPR: true,
        // `diagnostics` is the one create field with an open shape
        // (cosTaskDiagnosticsSchema passthrough), so a credential-shaped key
        // genuinely survives validation and reaches the recorder here.
        diagnostics: { category: 'render', apiKey: 'sk-EXAMPLE-not-a-real-key' },
      });

    expect(res.status).toBe(200);
    const [event] = await onlyType('cos.task.create');
    expect(event).toMatchObject({
      actor: 'user',
      target: 'task-1',
      success: true,
      dedupeKey: 'cos.task.create:task-1',
      source: { route: '/api/cos/tasks', method: 'POST' },
    });
    expect(event.payload).toMatchObject({
      taskId: 'task-1',
      provider: 'claude',
      model: 'opus',
      effort: 'high',
      app: 'portos-default',
      useWorktree: true,
      openPR: true,
    });
    expect(event.payload.prompt.length).toBeLessThan(prompt.length);
    expect(event.payload.truncated).toBe(true);
    expect(event.payload.redactedKeys).toEqual(['diagnostics.apiKey']);
    expect(JSON.stringify(event)).not.toContain('sk-EXAMPLE-not-a-real-key');
  });

  it('records nothing when the create is refused as a duplicate', async () => {
    addTask.mockResolvedValueOnce({ id: 'task-1', duplicate: true, status: 'pending' });
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'Render the opening shot' });
    expect(res.status).toBe(409);
    expect(await listUserActions()).toEqual([]);
  });

  it('records cos.task.update with only the fields that changed', async () => {
    const res = await request(buildApp())
      .put('/api/cos/tasks/task-1')
      .send({ priority: 'HIGH', model: 'sonnet' });

    expect(res.status).toBe(200);
    const [event] = await onlyType('cos.task.update');
    expect(event).toMatchObject({ actor: 'user', target: 'task-1' });
    expect(event.payload).toEqual({ taskId: 'task-1', priority: 'HIGH', model: 'sonnet' });
    // Updates are not idempotent retries — the key carries the timestamp.
    expect(event.dedupeKey).toBe(`cos.task.update:task-1:${event.happenedAt}`);
  });

  it('records cos.task.delete with the description the task had before it was removed', async () => {
    getTaskById.mockResolvedValue({ id: 'task-1', description: 'Render the opening shot' });
    deleteTask.mockResolvedValue({ success: true, taskId: 'task-1' });

    const res = await request(buildApp()).delete('/api/cos/tasks/task-1');

    expect(res.status).toBe(200);
    const [event] = await onlyType('cos.task.delete');
    expect(event.payload).toEqual({ taskId: 'task-1', description: 'Render the opening shot' });
    expect(event.dedupeKey).toBe('cos.task.delete:task-1');
  });

  it('records cos.task.approve and cos.task.spawn', async () => {
    approveTask.mockResolvedValue({ id: 'sys-1', description: 'Nightly sweep' });
    forceSpawnTask.mockResolvedValue({ success: true });

    expect((await request(buildApp()).post('/api/cos/tasks/sys-1/approve')).status).toBe(200);
    expect((await request(buildApp()).post('/api/cos/tasks/sys-1/spawn')).status).toBe(200);

    const [approve] = await onlyType('cos.task.approve');
    expect(approve).toMatchObject({ target: 'sys-1', dedupeKey: 'cos.task.approve:sys-1' });
    const [spawn] = await onlyType('cos.task.spawn');
    expect(spawn.dedupeKey).toBe(`cos.task.spawn:sys-1:${spawn.happenedAt}`);
  });

  it('answers a Run now held by a surviving task owner with 409 and records nothing (#14039)', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'Agent agent-1 still owns this task', code: 'TASK_OWNER_HELD' });

    const res = await request(buildApp()).post('/api/cos/tasks/task-1/spawn');

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'TASK_OWNER_HELD', error: 'Agent agent-1 still owns this task' });
    expect(await onlyType('cos.task.spawn')).toEqual([]);
  });

  // The client offers "Reset spawn budget and run" on this code, not on the message.
  // The status follows the code, never the words: a refusal the route does not
  // special-case still answers 409 with its own code, whatever its message says.
  it.each([
    ['the daemon is stopped', { error: 'Chief of Staff is stopped — start it before force-spawning tasks', code: 'COS_NOT_RUNNING' }, 409, 'COS_NOT_RUNNING'],
    ['the daemon is paused', { error: 'Chief of Staff is paused — resume it before force-spawning tasks', code: 'COS_PAUSED' }, 409, 'COS_PAUSED'],
    ['the runner is unreachable', { error: 'Chief of Staff Runner is not reachable — start the portos-cos app before force-spawning tasks', code: 'RUNNER_UNREACHABLE' }, 409, 'RUNNER_UNREACHABLE'],
    ['the task is not pending', { error: 'Task is in_progress, not pending', code: 'TASK_NOT_PENDING' }, 409, 'TASK_NOT_PENDING'],
    ['the task is missing', { error: 'Task not found', code: 'NOT_FOUND' }, 404, 'NOT_FOUND'],
    ['no agent slot is free', { error: 'No available agent slots (3/3)', code: 'NO_CAPACITY' }, 429, 'NO_CAPACITY'],
    ['a refusal carries no code', { error: 'Something new went wrong' }, 409, 'SPAWN_REFUSED'],
  ])('answers a Run now refused because %s with %i and the code, recording nothing', async (_label, result, status, code) => {
    forceSpawnTask.mockResolvedValue(result);

    const res = await request(buildApp()).post('/api/cos/tasks/task-1/spawn');

    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code, error: result.error });
    expect(await onlyType('cos.task.spawn')).toEqual([]);
  });

  it('answers a Run now at the spawn cap with 409 SPAWN_BUDGET_EXHAUSTED and records nothing', async () => {
    forceSpawnTask.mockResolvedValue({ error: 'Spawn budget exhausted (5/5) — reset the spawn budget to run this task again', code: 'SPAWN_BUDGET_EXHAUSTED' });

    const res = await request(buildApp()).post('/api/cos/tasks/task-1/spawn');

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'SPAWN_BUDGET_EXHAUSTED', error: expect.stringContaining('Spawn budget exhausted') });
    expect(await onlyType('cos.task.spawn')).toEqual([]);
  });

  it('tells a missing task (404) from a refused update (409), and records nothing for either', async () => {
    updateTask.mockResolvedValueOnce({ error: 'Task not found', code: 'NOT_FOUND' });
    const missing = await request(buildApp()).put('/api/cos/tasks/ghost').send({ priority: 'HIGH' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('NOT_FOUND');

    updateTask.mockResolvedValueOnce({ error: 'Deep checkpoint cleanup is still pending', code: 'TASK_UPDATE_REFUSED' });
    const refused = await request(buildApp()).put('/api/cos/tasks/task-1').send({ status: 'pending' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'TASK_UPDATE_REFUSED', error: 'Deep checkpoint cleanup is still pending' });

    expect(await listUserActions()).toEqual([]);
  });

  it('returns 404 for a missing task and 409 for a non-approval task on POST /tasks/:id/approve', async () => {
    approveTask.mockResolvedValueOnce({ error: 'Task not found', code: 'NOT_FOUND' });
    const missing = await request(buildApp()).post('/api/cos/tasks/ghost/approve');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('NOT_FOUND');

    approveTask.mockResolvedValueOnce({ error: 'Task does not require approval', code: 'APPROVAL_NOT_REQUIRED' });
    const notRequired = await request(buildApp()).post('/api/cos/tasks/task-1/approve');
    expect(notRequired.status).toBe(409);
    expect(notRequired.body.code).toBe('APPROVAL_NOT_REQUIRED');

    expect(await listUserActions()).toEqual([]);
  });
});

// An agent registers as `running` a beat before `spawnAgentForTask` flips its
// task off `pending`, so every consumer that counted `grouped.pending` raw
// reported the one task already being worked as queued too — "1 pending and 1
// active" for a queue of one. The route settles that once, here, so no consumer
// has to know the window exists.
describe('GET /api/cos/tasks — the spawn window (lib/cos/cosSpawnWindow.js)', () => {
  const live = (taskId) => ({ id: `agent-${taskId}`, taskId, status: 'running', startedAt: new Date().toISOString() });
  const source = () => ({
    tasks: [{ id: 'user/42', status: 'pending' }, { id: 'user/43', status: 'pending' }],
    grouped: { pending: [{ id: 'user/42', status: 'pending' }, { id: 'user/43', status: 'pending' }], in_progress: [] },
  });

  const store = () => ({ user: source(), cos: { tasks: [], grouped: { pending: [], in_progress: [] } } });
  beforeEach(() => {
    getAllTasks.mockResolvedValue(store());
    getTaskView.mockResolvedValue(store());
  });

  it('regroups a task its agent already holds and stamps it spawning', async () => {
    getAgents.mockResolvedValue([live('user/42')]);

    const res = await request(buildApp()).get('/api/cos/tasks');

    expect(res.status).toBe(200);
    expect(res.body.user.grouped.pending.map((t) => t.id)).toEqual(['user/43']);
    expect(res.body.user.grouped.in_progress.map((t) => t.id)).toEqual(['user/42']);
    // `status` stays the persisted truth — a client may PATCH against it, and the
    // row renders its mid-spawn state from `spawning`.
    expect(res.body.user.tasks.find((t) => t.id === 'user/42')).toMatchObject({ status: 'pending', spawning: true });
  });

  it('leaves the queue alone when the agent list cannot be read', async () => {
    // Over-reporting the queue is the safe direction: a failed probe may not be
    // what hides a task the user is waiting on.
    getAgents.mockRejectedValue(new Error('state unreadable'));

    const res = await request(buildApp()).get('/api/cos/tasks');

    expect(res.status).toBe(200);
    expect(res.body.user.grouped.pending.map((t) => t.id)).toEqual(['user/42', 'user/43']);
  });

  it('projects process-local preflight activity and clears it when preparation ends', async () => {
    const { beginPreflightActivity } = await import('../services/preflightActivity.js');
    const task = { id: 'preflight-demand-1', status: 'in_progress', metadata: { preflight: { requestId: 'demand-1' } } };
    getTaskView.mockResolvedValue({ user: { tasks: [], grouped: {} }, cos: { tasks: [task], grouped: { in_progress: [task] } } });
    getAgents.mockResolvedValue([]);
    const getQueue = () => new Promise((resolve, reject) => {
      const req = { method: 'GET', url: '/tasks', query: { view: 'queue' }, headers: {} };
      const res = { json: resolve };
      cosTaskRoutes.handle(req, res, reject);
    });
    const end = beginPreflightActivity(task.id);
    try {
      expect((await getQueue()).cos.tasks[0].preflightActive).toBe(true);
    } finally { end(); }
    expect((await getQueue()).cos.tasks[0].preflightActive).toBe(false);
    expect(task).not.toHaveProperty('preflightActive');
  });
});

// The bounded views select inside the store (#9677): the route only picks the
// reader, settles the spawn window on what came back, and shapes the response.
// The real selection/cursor contracts are pinned against the store's own reader
// in services/cos/cosTaskStore.test.js.
describe('GET /api/cos/tasks — bounded view routing (#9677)', () => {
  const live = (taskId) => ({ id: `agent-${taskId}`, taskId, status: 'running', startedAt: new Date().toISOString() });
  const open = () => ({ tasks: [{ id: 'user/1', status: 'pending' }],
    grouped: { pending: [{ id: 'user/1', status: 'pending' }], in_progress: [], completed: [] },
    file: 'TASKS.md', exists: true, type: 'user' });
  const empty = { tasks: [], grouped: {}, exists: false };

  it('bare view reads the bounded reader, never the raw store, and settles the selection', async () => {
    getTaskView.mockResolvedValue({ user: { ...open(), completedCount: 40, completedNextCursor: 'user/09' }, cos: empty });
    getAgents.mockResolvedValue([live('user/1')]);
    const res = await request(buildApp()).get('/api/cos/tasks');
    expect(getTaskView).toHaveBeenCalledWith({ kind: 'bare' });
    expect(getAllTasks).not.toHaveBeenCalled();
    expect(res.body.user).toMatchObject({ completedCount: 40, completedNextCursor: 'user/09' });
    expect(res.body.user.grouped.in_progress.map(t => t.id)).toEqual(['user/1']);
  });

  it('queue view summarizes the derived lists and forwards the selected id', async () => {
    getTaskView.mockResolvedValue({ user: { ...open(), completedCount: 9,
      grouped: { pending: [{ id: 'user/1', status: 'pending', description: 'x' }], completed: [{ id: 'user/old', status: 'completed', description: 'y' }] } }, cos: empty });
    getAgents.mockResolvedValue([live('user/1')]);
    const res = await request(buildApp()).get('/api/cos/tasks?view=queue&selected=user/old');
    expect(getTaskView).toHaveBeenCalledWith({ kind: 'queue', selected: 'user/old' });
    expect(res.body.user.completedCount).toBe(9);
    expect(res.body.user.grouped).toEqual({
      pending: [], in_progress: [{ id: 'user/1', status: 'pending', spawning: true }],
      completed: [{ id: 'user/old', status: 'completed' }],
    });
  });

  it('projects the deadline only for currently paused improvement queues', async () => {
    const now = Date.now();
    const blocked = { id: 'sys-audit', status: 'blocked', metadata: {
      app: 'example-app', analysisType: 'better-test-quality', blockedAt: new Date(now - 60_000).toISOString(),
    } };
    getTaskView.mockResolvedValue({ user: empty, cos: { ...empty, tasks: [
      blocked,
      { ...blocked, id: 'sys-expired', metadata: { ...blocked.metadata, blockedAt: new Date(now - 3 * 60 * 60_000).toISOString() } },
      { ...blocked, id: 'sys-coordinator', metadata: { ...blocked.metadata, analysisType: 'stash-cleanup' } },
    ] } });
    const res = await request(buildApp()).get('/api/cos/tasks?view=queue');
    expect(res.status).toBe(200);
    expect(res.body.cos.tasks[0].improvementQueuePauseUntil).toBe(new Date(now + 119 * 60_000).toISOString());
    expect(res.body.cos.tasks[1]).not.toHaveProperty('improvementQueuePauseUntil');
    expect(res.body.cos.tasks[2]).not.toHaveProperty('improvementQueuePauseUntil');
  });

  it('completed view validates the page size and passes source/cursor through', async () => {
    getTaskView.mockResolvedValue({ items: [], total: 0, nextCursor: null });
    const res = await request(buildApp()).get('/api/cos/tasks?view=completed&source=internal&cursor=c9&limit=10');
    expect(res.body).toEqual({ items: [], total: 0, nextCursor: null });
    expect(getTaskView).toHaveBeenCalledWith({ kind: 'completed', source: 'internal', cursor: 'c9', limit: 10 });
    expect((await request(buildApp()).get('/api/cos/tasks?view=completed&limit=101')).status).toBe(400);
  });

  it('limit/offset keeps the legacy shape with true totals and settles the window', async () => {
    getTaskView.mockResolvedValue({ user: { file: 'TASKS.md', exists: true, type: 'user', tasks: [{ id: 'user/1', status: 'pending' }] },
      cos: { file: 'COS.md', exists: true, type: 'internal', tasks: [] }, totals: { user: 7, cos: 3 } });
    getAgents.mockResolvedValue([live('user/1')]);
    const res = await request(buildApp()).get('/api/cos/tasks?limit=1&offset=2');
    expect(getTaskView).toHaveBeenCalledWith({ kind: 'window', offset: 2, limit: 1 });
    expect(res.body.pagination).toEqual({ limit: 1, offset: 2, userTotal: 7, cosTotal: 3, total: 10 });
    expect(res.body.user.tasks[0]).toMatchObject({ id: 'user/1', spawning: true });
    expect(res.body.user.grouped).toBeUndefined();
  });

  it('rejects repeated array limit/offset query params with 400 VALIDATION_ERROR', async () => {
    for (const query of ['limit=10&limit=20', 'offset=0&offset=10']) {
      const res = await request(buildApp()).get(`/api/cos/tasks?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    expect(getTaskView).not.toHaveBeenCalled();
    expect(getAllTasks).not.toHaveBeenCalled();
  });

  it('view=full stays the raw store, settled', async () => {
    getAllTasks.mockResolvedValue({ user: open(), cos: empty });
    getAgents.mockResolvedValue([live('user/1')]);
    const res = await request(buildApp()).get('/api/cos/tasks?view=full');
    expect(getTaskView).not.toHaveBeenCalled();
    expect(res.body.user.tasks[0]).toMatchObject({ id: 'user/1', spawning: true });
  });
});

describe('host-control gate on CoS task queueing (#8716)', () => {
  // The real authGate over the temp data root: no password until a case sets one.
  const buildGatedApp = (remoteAddress) => {
    const app = express();
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
      next();
    });
    app.use(authGate);
    app.use(hostControlRouteGate);
    app.use(express.json());
    app.use('/api/cos', cosTaskRoutes);
    app.use(errorMiddleware);
    return app;
  };

  afterEach(async () => {
    rmSync(join(tempRoot, 'settings.json'), { force: true });
    rmSync(join(tempRoot, 'auth-sessions.json'), { force: true });
  });

  it('refuses a remote password-free caller without queueing or spawning a task', async () => {
    const remote = buildGatedApp('192.0.2.10');
    for (const [path, body] of [['/api/cos/tasks', { description: 'run a shell command' }], ['/api/cos/tasks/task-1/spawn', {}], ['/api/cos/tasks/task-1/spawn', { resetSpawnBudget: true }], ['/api/cos/tasks/task-1/approve', {}]]) {
      const res = await request(remote).post(path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    }
    expect(addTask).not.toHaveBeenCalled();
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect(approveTask).not.toHaveBeenCalled();
  });

  it('keeps a local password-free caller able to queue a task', async () => {
    const res = await request(buildGatedApp('127.0.0.1')).post('/api/cos/tasks').send({ description: 'local work' });
    expect(res.status).toBe(200);
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  it('admits an explicit reset-and-run for a local operator and validates its intent', async () => {
    forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });
    const app = buildGatedApp('127.0.0.1');
    expect((await request(app).post('/api/cos/tasks/task-1/spawn').send({ resetSpawnBudget: 'true' })).status).toBe(400);
    expect(forceSpawnTask).not.toHaveBeenCalled();
    expect((await request(app).post('/api/cos/tasks/task-1/spawn').send({ resetSpawnBudget: true })).status).toBe(200);
    expect(forceSpawnTask).toHaveBeenCalledWith('task-1', { resetSpawnBudget: true });
  });

  it('with a password set, Basic credentials are refused and an operator session is not', async () => {
    const auth = await import('../services/auth.js');
    const { token } = await auth.setPassword({ newPassword: 'example-instance-password' });
    const remote = buildGatedApp('192.0.2.10');
    const basic = await request(remote).post('/api/cos/tasks')
      .set('Authorization', `Basic ${Buffer.from(':example-instance-password').toString('base64')}`)
      .send({ description: 'peer work' });
    expect(basic.status).toBe(403);
    expect(basic.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(addTask).not.toHaveBeenCalled();

    const session = await request(remote).post('/api/cos/tasks')
      .set('Authorization', `Bearer ${token}`)
      .send({ description: 'operator work' });
    expect(session.status).toBe(200);
    expect(addTask).toHaveBeenCalledTimes(1);
    forceSpawnTask.mockResolvedValue({ success: true, taskId: 'task-1' });
    const agentSession = await auth.createSession({ label: 'agent' });
    const agentReset = await request(remote).post('/api/cos/tasks/task-1/spawn')
      .set('Authorization', `Bearer ${agentSession.token}`).send({ resetSpawnBudget: true });
    expect(agentReset.status).toBe(200);
    expect(forceSpawnTask).toHaveBeenCalledWith('task-1', { resetSpawnBudget: true });
  });
});

describe('POST /api/cos/tasks/slashdo — verified claim dispatch hints', () => {
  it.each([
    [{}, { model: 'heavy', effort: 'high' }],
    [{ model: 'operator-model' }, { model: 'operator-model', effort: 'high' }],
    [{ effort: 'low' }, { model: 'heavy', effort: 'low' }],
  ])('preserves server recommendations through intake unless overridden explicitly', async (overrides, expected) => {
    getAppById.mockResolvedValue({ id: 'example-app', name: 'Example App', repoPath: '/example/app' });
    buildManualClaimTask.mockResolvedValue({ description: 'Claim issue 42', prompt: 'Verified issue data', taskMetadata: {
      claimFlow: true, claimTarget: '42', model: 'heavy', effort: 'high',
    } });
    const res = await request(buildApp()).post('/api/cos/tasks/slashdo').send({ command: 'next', app: 'example-app', target: '42', ...overrides });
    expect(res.status).toBe(200);
    const [taskData] = addTask.mock.calls.at(-1);
    expect(buildTaskMetadata(taskData, 'user')).toMatchObject({ ...expected, claimTarget: '42', claimFlow: true, reviewLoop: false });
  });
});

describe('POST /api/cos/tasks/slashdo — push forwards caller guidance (#17930)', () => {
  const overrideContext = 'Create or update a pull request against the default branch. Do not discard work or push directly to the protected default branch.';

  it('persists prCompletion and overrideContext on the created push task', async () => {
    getAppById.mockResolvedValue({ id: 'example-app', name: 'ExampleApp', repoPath: '/example/app' });

    const res = await request(buildApp())
      .post('/api/cos/tasks/slashdo')
      .send({ command: 'push', app: 'example-app', prCompletion: 'review-then-merge', overrideContext });

    expect(res.status).toBe(200);
    const [taskData] = addTask.mock.calls.at(-1);
    expect(taskData.slashdoCommand).toBe('push');
    expect(taskData.prCompletion).toBe('review-then-merge');
    expect(taskData.prompt).toBe(overrideContext);
    expect(taskData.metadata.prompt).toBe(overrideContext);
  });

  it('adds neither field when the caller sends neither', async () => {
    getAppById.mockResolvedValue({ id: 'example-app', name: 'ExampleApp', repoPath: '/example/app' });

    await request(buildApp()).post('/api/cos/tasks/slashdo').send({ command: 'push', app: 'example-app' });

    const [taskData] = addTask.mock.calls.at(-1);
    expect(taskData.prompt).toBeUndefined();
    expect(taskData.metadata).toEqual({ contributionModeAtQueue: 'origin' });
  });
});

describe('POST /api/cos/tasks/slashdo — plan-task overrideContext (#21386)', () => {
  it('preserves overrideContext before issue-repository instructions and logs the same prompt', async () => {
    getAppById.mockResolvedValue({ id: 'example-app', name: 'ExampleApp', repoPath: '/example/app' });
    getAppWorkTracker.mockResolvedValue({ resolved: 'github' });

    const res = await request(buildApp())
      .post('/api/cos/tasks/slashdo')
      .send({ command: 'plan-task', app: 'example-app', overrideContext: 'Focus on auth' });

    expect(res.status).toBe(200);
    const [taskData] = addTask.mock.calls.at(-1);
    expect(taskData.slashdoCommand).toBe('plan-task');
    expect(taskData.prompt).toContain('Focus on auth');
    expect(taskData.prompt).toContain('## Issue repository');
    expect(taskData.prompt.indexOf('Focus on auth')).toBeLessThan(taskData.prompt.indexOf('## Issue repository'));
    expect(taskData.metadata.prompt).toBe(taskData.prompt);

    const [event] = await listUserActions({ type: 'cos.task.create' });
    expect(event.payload.prompt).toBe(taskData.prompt);
  });

  it('logs the appended issue-repository prompt when overrideContext is omitted', async () => {
    getAppById.mockResolvedValue({ id: 'example-app', name: 'ExampleApp', repoPath: '/example/app' });
    getAppWorkTracker.mockResolvedValue({ resolved: 'github' });

    const res = await request(buildApp())
      .post('/api/cos/tasks/slashdo')
      .send({ command: 'plan-task', app: 'example-app' });

    expect(res.status).toBe(200);
    const [taskData] = addTask.mock.calls.at(-1);
    expect(taskData.prompt).toContain('## Issue repository');
    expect(taskData.metadata.prompt).toBe(taskData.prompt);

    const [event] = await listUserActions({ type: 'cos.task.create' });
    expect(event.payload.prompt).toBe(taskData.prompt);
  });
});


describe('CoS task challenge routes', () => {
  const challengePath = '/api/cos/tasks/task-1/challenge';
  const resolvePath = `${challengePath}/resolve`;
  const dispute = { reason: 'The test covers the reported behavior', evidence: 'See the regression case', reviewer: 'codex' };
  const verdict = { outcome: 'upheld', note: 'Confirmed by inspection', resolvedBy: 'operator' };
  const recheck = { backend: 'ollama', diff: '+ test case' };

  it('starts the existing arbitration agent with the exact dispute and feedback', async () => {
    const result = { taskId: 'sys-arbitrator', status: 'pending', alreadyQueued: false };
    const input = { challengedAt: '2026-01-01T00:00:00Z', feedback: 'Check current PR before editing' };
    queueChallengeInvestigation.mockResolvedValueOnce(result);
    const res = await request(buildApp()).post(`${challengePath}/investigate`).send(input);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(queueChallengeInvestigation).toHaveBeenCalledExactlyOnceWith('task-1', input);
  });

  it('rejects investigation of a stale challenge', async () => {
    queueChallengeInvestigation.mockResolvedValueOnce({ error: 'Dispute changed', code: 'NOT_CHALLENGED' });
    const res = await request(buildApp()).post(`${challengePath}/investigate`).send({ challengedAt: '2026-01-01T00:00:00Z' });
    expect(res.status).toBe(409);
  });

  it('parks a task challenge with its evidence and reviewer', async () => {
    const task = { id: 'task-1', status: 'challenged' };
    challengeTask.mockResolvedValueOnce(task);
    const res = await request(buildApp()).post(challengePath).send(dispute);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(task);
    expect(challengeTask).toHaveBeenCalledExactlyOnceWith('task-1', dispute);
  });

  it('rejects an empty challenge reason before calling the store', async () => {
    const res = await request(buildApp()).post(challengePath).send({ ...dispute, reason: ' ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(challengeTask).not.toHaveBeenCalled();
  });

  it.each([
    ['CHALLENGE_EXHAUSTED', 409],
    ['CHALLENGE_BUDGET_EXHAUSTED', 409],
    ['CANNOT_CHALLENGE_COMPLETED', 409],
    ['NOT_FOUND', 404],
    [undefined, 400],
  ])('maps challenge error %s to HTTP %i', async (code, status) => {
    challengeTask.mockResolvedValueOnce({ error: 'Challenge refused', code });
    const res = await request(buildApp()).post(challengePath).send(dispute);
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code ?? 'CHALLENGE_FAILED');
  });

  it('resolves a challenge with an explicit verdict', async () => {
    const task = { id: 'task-1', status: 'pending' };
    resolveTaskChallenge.mockResolvedValueOnce(task);
    const res = await request(buildApp()).post(resolvePath).send(verdict);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(task);
    expect(resolveTaskChallenge).toHaveBeenCalledExactlyOnceWith('task-1', verdict);
    expect(resolveTaskChallengeWithRecheck).not.toHaveBeenCalled();
  });

  it('routes an automatic recheck to the reviewer-backed resolver', async () => {
    const result = { id: 'task-1', status: 'blocked' };
    resolveTaskChallengeWithRecheck.mockResolvedValueOnce(result);
    const payload = { recheck, resolvedBy: 'operator' };
    const res = await request(buildApp()).post(resolvePath).send(payload);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(resolveTaskChallengeWithRecheck).toHaveBeenCalledExactlyOnceWith('task-1', payload);
    expect(resolveTaskChallenge).not.toHaveBeenCalled();
  });

  it.each([
    ['neither decision', {}],
    ['both decisions', { ...verdict, recheck }],
    ['a CLI reviewer', { recheck: { ...recheck, backend: 'codex' } }],
  ])('rejects %s before resolving a challenge', async (_name, body) => {
    const res = await request(buildApp()).post(resolvePath).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(resolveTaskChallenge).not.toHaveBeenCalled();
    expect(resolveTaskChallengeWithRecheck).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_FOUND', 404],
    ['NOT_CHALLENGED', 409],
    [undefined, 400],
  ])('maps manual resolution error %s to HTTP %i', async (code, status) => {
    resolveTaskChallenge.mockResolvedValueOnce({ error: 'Could not resolve challenge', code });
    const res = await request(buildApp()).post(resolvePath).send(verdict);
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code ?? 'RESOLVE_FAILED');
  });

  it('returns 502 when the reviewer recheck fails', async () => {
    resolveTaskChallengeWithRecheck.mockResolvedValueOnce({ error: 'Reviewer unavailable', code: 'RECHECK_FAILED' });
    const res = await request(buildApp()).post(resolvePath).send({ recheck });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('RECHECK_FAILED');
  });
});

describe('managed-app contribution queue pin', () => {
  it.each([{}, { repositoryScope: 'upstream' }, { expectedIssueUrl: 'https://github.com/upstream/repo/issues/42' }])('requires both row scope and URL for any targeted contribution issue claim (%j)', async patch => {
    getAppById.mockResolvedValue({ id: 'fixture-app', name: 'Fixture', repoPath: '/fixture/app', contributionMode: 'upstream' });
    const res = await request(buildApp()).post('/api/cos/tasks/slashdo').send({
      command: 'next', app: 'fixture-app', target: '42', ...patch,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONTRIBUTION_TARGET_CHANGED');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('rejects a same-number upstream issue URL when the requested scope is fork, before queueing', async () => {
    getAppById.mockResolvedValue({ id: 'fixture-app', name: 'Fixture', repoPath: '/fixture/app', contributionMode: 'upstream' });
    resolveAppContributionTarget.mockResolvedValue({ origin: { repoSpec: 'github.com/fork/repo', repositoryId: 1 }, upstream: { repoSpec: 'github.com/upstream/repo', repositoryId: 2, branch: 'main' } });
    const res = await request(buildApp()).post('/api/cos/tasks/slashdo').send({
      command: 'next', app: 'fixture-app', target: '42', repositoryScope: 'origin',
      expectedIssueUrl: 'https://github.com/upstream/repo/issues/42',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONTRIBUTION_TARGET_CHANGED');
    expect(addTask).not.toHaveBeenCalled();
  });

  it('captures upstream even when the user omits worktree and PR defaults', async () => {
    getAppById.mockResolvedValue({ id: 'fixture-app', name: 'Fixture', repoPath: '/fixture/app', contributionMode: 'upstream' });
    resolveAppContributionTarget.mockResolvedValue({ origin: { repoSpec: 'github.com/fork/repo', repositoryId: 1 }, upstream: { repoSpec: 'github.com/upstream/repo', repositoryId: 2, branch: 'main' } });
    const res = await request(buildApp()).post('/api/cos/tasks').send({ description: 'Fix a bug', app: 'fixture-app' });
    expect(res.status).toBe(200);
    const [task] = addTask.mock.calls.at(-1);
    expect(task.metadata).toMatchObject({ contributionModeAtQueue: 'upstream', contributionTargetAtQueue: { originRepo: 'github.com/fork/repo', upstreamRepo: 'github.com/upstream/repo', originId: 1, upstreamId: 2, baseBranch: 'main' } });
  });
});

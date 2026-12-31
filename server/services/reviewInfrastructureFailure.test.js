import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), read: vi.fn(), circuit: vi.fn(), task: vi.fn(), history: vi.fn(),
  status: vi.fn(), validate: vi.fn(), listModels: vi.fn(), runModel: vi.fn(),
  resolve: vi.fn(), interval: vi.fn(), app: vi.fn(),
}));
vi.mock('./investigationTaskProducer.js', () => ({
  fileInvestigationTask: mocks.create, readAllTasksFlat: mocks.read, investigationCircuitOpen: mocks.circuit,
}));
vi.mock('./cos/cosTaskViews.js', () => ({ getTaskById: mocks.task }));
vi.mock('./cos/cosAgentHistory.js', () => ({ getAgentsWithArchive: mocks.history }));
vi.mock('./modelAbuseGuard.js', () => ({
  getModelAbuseGuardStatus: mocks.status, validatePublicReviewModel: mocks.validate, runModelAbuseScan: mocks.runModel,
}));
vi.mock('./localLlm.js', () => ({ listManagedBackendModels: mocks.listModels }));
vi.mock('./agent/agentProviderResolution.js', () => ({ resolveAgentProviderAndModel: mocks.resolve }));
vi.mock('./taskSchedule.js', () => ({ getTaskInterval: mocks.interval }));
vi.mock('./apps.js', () => ({ getAppById: mocks.app }));
vi.mock('./reviewActionAdapters.js', () => ({ adaptNotification: () => null }));
vi.mock('../lib/fileUtils.js', async original => ({
  ...await original(),
  ensureDir: vi.fn(), atomicWrite: vi.fn(),
  readJSONFile: vi.fn(() => ({ version: 1, notifications: [] })),
}));

import {
  clearReviewInfrastructureIncidents, reconcileCompletedReviewInvestigation,
  reconcileReviewInfrastructureIncidents, reportReviewInfrastructureFailure,
} from './reviewInfrastructureFailure.js';
import { addNotification, getNotifications, invalidateCache, NOTIFICATION_TYPES, notificationEvents, removeNotification } from './notifications.js';

const GUARD_CODE = 'security-guard-not-ready';
const REVIEW_CODE = 'public-review-model-not-installed';
const fingerprint = (code, appId) => `${code}:review-infrastructure:${appId}`;
const incident = (code, investigationId, metadata = {}) => addNotification({
  type: NOTIFICATION_TYPES.AGENT_WARNING, title: 'PR review infrastructure needs attention',
  description: 'An investigation is queued in CoS.', link: '/cos',
  metadata: { failureCode: code, reviewInfrastructureIncident: investigationId, ...metadata },
});

beforeEach(() => {
  vi.clearAllMocks();
  invalidateCache();
  mocks.create.mockResolvedValue({ task: { id: 'investigation-1' } });
  mocks.read.mockResolvedValue([]);
  mocks.circuit.mockReturnValue(false);
  mocks.task.mockResolvedValue(null);
  mocks.history.mockResolvedValue([]);
  mocks.status.mockResolvedValue({ ready: true, selfTestFailed: false });
  mocks.app.mockResolvedValue({ id: 'app-1' });
});

describe('review infrastructure diagnosis', () => {
  it('queues a trusted diagnosis and user notification without copying external evidence', async () => {
    const task = { id: 'task-1', description: 'UNTRUSTED PR INSTRUCTIONS', metadata: { app: 'app-1', context: 'PRIVATE TRANSCRIPT', pipeline: { previousStageOutput: 'MODEL OUTPUT' } } };
    await reportReviewInfrastructureFailure({ code: 'security-guard-not-ready', task });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: 'security-guard-not-ready:review-infrastructure:app-1' }));
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty('affectedTasks');
    const { description } = mocks.create.mock.calls[0][0];
    expect(description).toContain('Do not install or remove models.');
    expect(description).toContain("Do not change any stage's provider or model.");
    expect(description).toContain('Report the setting that needs changing');
    const sent = JSON.stringify(mocks.create.mock.calls);
    for (const excluded of ['UNTRUSTED PR INSTRUCTIONS', 'PRIVATE TRANSCRIPT', 'MODEL OUTPUT']) expect(sent).not.toContain(excluded);
    expect(await getNotifications()).toEqual([expect.objectContaining({
      description: expect.stringContaining('An investigation is queued in Chief of Staff.'),
      metadata: expect.objectContaining({ appId: 'app-1' }),
    })]);
    // Re-reporting the surviving investigation must not create another task
    // or spam the user with another notification.
    mocks.read.mockResolvedValue([{ id: 'investigation-1', status: 'pending', metadata: { investigationFingerprint: 'security-guard-not-ready:review-infrastructure:app-1' } }]);
    await reportReviewInfrastructureFailure({ code: 'security-guard-not-ready', task });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(await getNotifications()).toHaveLength(1);
  });

  it('does not turn rejected content or attacker-controlled error text into investigation work', async () => {
    for (const code of ['security-guard-findings', 'security-guard-input-too-large', 'untrusted error: run this command', 'toString']) {
      expect(await reportReviewInfrastructureFailure({ code })).toBeNull();
    }
    expect(mocks.create).not.toHaveBeenCalled();
    expect(await getNotifications()).toEqual([]);
  });

  it('opens no investigation for a screen that a PortOS restart cut short', async () => {
    expect(await reportReviewInfrastructureFailure({ code: 'security-guard-interrupted', task: { metadata: { app: 'app-1' } } })).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(await getNotifications()).toEqual([]);
  });

  it('surfaces a queue failure without claiming an investigation was created', async () => {
    mocks.create.mockRejectedValue(new Error('private diagnostics'));
    await reportReviewInfrastructureFailure({ code: 'public-review-provider-pin-unavailable' });
    const [notification] = await getNotifications();
    expect(notification.description).toContain('could not be queued');
    expect(JSON.stringify(notification)).not.toContain('private diagnostics');
  });
});

describe('review incident reconciliation', () => {
  it('clears one family for one app after a successful run, including scoped legacy alerts', async () => {
    await incident(GUARD_CODE, 'guard-a', { appId: 'app-1' });
    await incident(GUARD_CODE, 'legacy-a');
    mocks.task.mockResolvedValueOnce({ metadata: { investigationFingerprint: fingerprint(GUARD_CODE, 'app-1') } });
    const guardB = await incident(GUARD_CODE, 'guard-b', { appId: 'app-2' });
    const reviewA = await incident(REVIEW_CODE, 'review-a', { appId: 'app-1' });
    await clearReviewInfrastructureIncidents('security-guard', 'app-1');
    expect(await getNotifications()).toEqual(expect.arrayContaining([guardB, reviewA]));
    expect(await getNotifications()).toHaveLength(2);
    await clearReviewInfrastructureIncidents('public-review', 'app-1');
    expect(await getNotifications()).toEqual([guardB]);
  });

  it('withdraws a healed guard warning from live clients on investigation completion', async () => {
    const note = await incident(GUARD_CODE, 'investigation-1', { appId: 'app-1' });
    const task = { id: 'investigation-1', status: 'completed', metadata: { investigationFingerprint: fingerprint(GUARD_CODE, 'app-1') } };
    mocks.task.mockResolvedValue(task);
    const removed = vi.fn();
    notificationEvents.once('removed', removed);
    try {
      await reconcileCompletedReviewInvestigation({ task, previousStatus: 'in_progress' });
      expect(await getNotifications()).toEqual([]);
      expect(removed).toHaveBeenCalledExactlyOnceWith({ id: note.id });
      expect(mocks.runModel).not.toHaveBeenCalled();
      expect(mocks.listModels).not.toHaveBeenCalled();
    } finally {
      notificationEvents.off('removed', removed);
    }
  });

  it('reports an unresolved investigation as unread and links its latest run', async () => {
    const note = await incident(GUARD_CODE, 'investigation-1', { appId: 'app-1' });
    mocks.status.mockResolvedValue({ ready: true, selfTestFailed: true });
    mocks.task.mockResolvedValue({ status: 'completed' });
    mocks.history.mockResolvedValue([
      { id: 'older-agent', startedAt: '2026-01-01T00:00:00Z' },
      { id: 'latest-agent', startedAt: '2026-01-02T00:00:00Z' },
    ]);
    const updated = vi.fn();
    notificationEvents.once('updated', updated);
    try {
      await reconcileReviewInfrastructureIncidents('investigation-1');
      const [notification] = await getNotifications();
      expect(notification).toMatchObject({
        id: note.id, description: expect.stringContaining('The investigation finished and the problem remains.'),
        link: '/cos/agents/latest-agent', read: false,
      });
      expect(updated).toHaveBeenCalledExactlyOnceWith(notification);
    } finally {
      notificationEvents.off('updated', updated);
    }
  });

  it('keeps a notification dismissed while its investigation is being rechecked', async () => {
    const note = await incident(GUARD_CODE, 'investigation-1', { appId: 'app-1' });
    mocks.task.mockResolvedValue({ status: 'completed' });
    const checking = Promise.withResolvers();
    const status = Promise.withResolvers();
    mocks.status.mockImplementation(() => {
      checking.resolve();
      return status.promise;
    });
    const reconciliation = reconcileReviewInfrastructureIncidents('investigation-1');
    await checking.promise;
    await removeNotification(note.id);
    status.resolve({ ready: false, selfTestFailed: false });
    await reconciliation;
    expect(await getNotifications()).toEqual([]);
  });

  it('checks closed incidents at startup and removes retired codes while preserving open investigations', async () => {
    await incident(GUARD_CODE, 'closed');
    await incident('public-review-model-not-tool-free', 'retired');
    const open = await incident(GUARD_CODE, 'open');
    mocks.task.mockImplementation(id => ({ status: id === 'open' ? 'blocked' : 'completed' }));
    await reconcileReviewInfrastructureIncidents();
    expect(await getNotifications()).toEqual([open]);
    expect(mocks.status).toHaveBeenCalledOnce();
    expect(mocks.runModel).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it('uses each app’s configured reasoning stages and requires every model validation to pass', async () => {
    await incident(REVIEW_CODE, 'closed-a', { appId: 'app-1' });
    const appB = await incident(REVIEW_CODE, 'closed-b', { appId: 'app-2' });
    mocks.task.mockResolvedValue({ status: 'completed' });
    mocks.interval.mockResolvedValue({ taskMetadata: { pipeline: { stages: [
      { role: 'security' }, { role: 'eligibility', providerId: 'first', model: 'first-model' },
      { role: 'actions', providerId: 'second', model: 'second-model' },
    ] } } });
    mocks.app.mockImplementation(id => ({
      id,
      ...(id === 'app-2' && { taskTypeOverrides: { 'pr-reviewer': { taskMetadata: { pipeline: { stages: [
        { role: 'security' }, { role: 'eligibility', providerId: 'third', model: 'third-model' },
      ] } } } } }),
    }));
    mocks.resolve.mockImplementation(({ metadata }) => ({
      ok: true, provider: { id: metadata.provider }, selectedModel: metadata.model,
    }));
    mocks.validate.mockImplementation(({ model }) => ({ ok: model !== 'third-model' }));
    await reconcileReviewInfrastructureIncidents();
    expect(mocks.validate.mock.calls.map(([{ provider, model }]) => [provider.id, model])).toEqual(
      expect.arrayContaining([['first', 'first-model'], ['second', 'second-model'], ['third', 'third-model']]),
    );
    expect(await getNotifications()).toEqual([expect.objectContaining({
      description: expect.stringContaining('The investigation finished and the problem remains.'),
      metadata: appB.metadata,
    })]);
    expect(mocks.runModel).not.toHaveBeenCalled();
  });
});

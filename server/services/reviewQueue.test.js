import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { NOTIFICATION_ACTION_POLICY } from '../lib/notificationTypes.js';
import { request } from '../lib/testHelper.js';

// Mock every producer service the aggregator pulls from, so the test exercises
// only the normalization / sort / bounded-read / snapshot / degrade-on-failure logic.
const apps = { getAllApps: vi.fn(), getAppById: vi.fn() };
vi.mock('./apps.js', () => apps);
const brain = { markInboxDone: vi.fn() };
const ideasFeed = { readNewSketches: vi.fn() };
const brainStorage = { getInboxLog: vi.fn(), getThreadListRows: vi.fn(), getThreadById: vi.fn(), updateWith: vi.fn() };
const brainQuestion = { getDailyQuestion: vi.fn(), answerQuestion: vi.fn() };
const askConversations = { listConversations: vi.fn() };
const cosTaskStore = { getCosApprovalView: vi.fn(), approveTask: vi.fn(), getTaskById: vi.fn() };
const messageDrafts = { listDrafts: vi.fn(), approveDraft: vi.fn() };
const proactiveAlerts = { generateNonProductAlerts: vi.fn(), resolveHealthAlert: vi.fn() };
const productMetrics = { getProductEngagement: vi.fn() };
const backup = { getState: vi.fn() };
const settingsMock = { getSettings: vi.fn() };
const storedItems = vi.fn();
const reviewService = { reviewEvents: { emit: vi.fn() }, getItems: vi.fn(), dismissByReferenceId: vi.fn(), dismissItem: vi.fn(), resolveStoredItem: vi.fn(), completeItem: vi.fn(), reopenItem: vi.fn() };
const notifications = { completeNotificationActions: vi.fn(), markAsRead: vi.fn(), getNotifications: vi.fn(), removeNotification: vi.fn(), removeByMetadata: vi.fn() };
const memoryService = { approveMemory: vi.fn(), rejectMemory: vi.fn() };
vi.mock('./memory/memoryBackend.js', () => memoryService);
// Mocked so the meta-field / buildQueue cases don't pull the brain/cos/identity
// stack in transitively (askPromote imports all three). The promoteAskQueueItem
// suite drives this mock directly.
const askPromote = { promoteLatestAssistantTurn: vi.fn() };
// getGoals feeds the Ask row's inline goal picker (goalOptions); default to no
// active goals so existing cases see the brain/task-only target list.
const identity = { getGoals: vi.fn() };
const stackerNews = { listPendingReviewActions: vi.fn() };
const x = { listPendingReviewActions: vi.fn() };
const githubNotifications = { listActionableNotifications: vi.fn() };
const userTimezone = { getUserTimezone: vi.fn() };
const sourceWatches = { listSourceWatchAlerts: vi.fn(), dismissSourceWatchAlert: vi.fn() };
const sharingWatcher = { getWatcherStates: vi.fn() };
const sharingBuckets = { listBuckets: vi.fn() };
const scheduleStatus = { getScheduleStatus: vi.fn() };
const runtimeUpdateReview = { getRuntimeUpdateReviewSnapshot: vi.fn() };
const reviewQueueTriageStore = {
  listReviewQueueTriage: vi.fn(),
  upsertReviewQueueTriage: vi.fn(),
  removeReviewQueueTriage: vi.fn(),
  normalizeReviewQueueTriage: (value = {}) => ({
    actionKey: String(value.actionKey || '').trim(),
    occurrence: value.occurrence == null ? '' : String(value.occurrence),
    revision: value.revision == null ? '' : String(value.revision),
    snoozedUntil: value.snoozedUntil || null,
    dismissed: value.dismissed === true,
    deliveryGeneration: value.deliveryGeneration || 0,
  }),
  triageIdentityKey: (value = {}) => JSON.stringify([
    String(value.actionKey || ''),
    value.occurrence == null ? '' : String(value.occurrence),
    value.revision == null ? '' : String(value.revision),
  ]),
};

vi.mock('./brain/brain.js', () => brain);
vi.mock('./creativeSketches/store.js', () => ideasFeed);
vi.mock('./brain/brainStorage.js', () => brainStorage);
vi.mock('./brain/brainQuestion.js', () => brainQuestion);
vi.mock('./askConversations.js', () => askConversations);
vi.mock('./cos/cosTaskStore.js', () => cosTaskStore);
vi.mock('./messageDrafts.js', () => messageDrafts);
vi.mock('./proactiveAlertSources.js', () => proactiveAlerts);
vi.mock('./portosProductMetrics.js', () => productMetrics);
vi.mock('./backup.js', () => backup);
vi.mock('./settings.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: (...args) => settingsMock.getSettings(...args) }));
vi.mock('./review.js', () => reviewService);
vi.mock('./notifications.js', () => notifications);
vi.mock('./identity.js', () => identity);
vi.mock('./askPromote.js', () => askPromote);
vi.mock('./stackerNews.js', () => stackerNews);
vi.mock('./x.js', () => x);
vi.mock('./github/githubNotifications.js', () => githubNotifications);
vi.mock('./userTimezone.js', () => userTimezone);
vi.mock('./sourceWatches.js', () => sourceWatches);
vi.mock('./taskScheduleStatus.js', () => scheduleStatus);
vi.mock('./runtimeUpdateReview.js', () => runtimeUpdateReview);
vi.mock('./sharing/watcher.js', () => sharingWatcher);
vi.mock('./sharing/buckets.js', () => sharingBuckets);
vi.mock('./reviewQueueTriageStore.js', () => reviewQueueTriageStore);

const {
  buildQueue,
  resolveQueueItem,
  triageQueueItem,
  applyQueueTriage,
  queueActionIdentity,
  promoteAskQueueItem,
  __resetAlertsCache,
  __resetQueueSnapshots,
  REVIEW_QUEUE_SOURCE_READ_LIMIT,
} = await import('./reviewQueue.js');

const { default: reviewRoutes } = await import('../routes/review.js');
const app = express();
app.use(express.json());
app.use('/api/review', reviewRoutes);

async function readQueueResponse() {
  const response = await request(app).get('/api/review/queue?view=today');
  expect(response.status).toBe(200);
  return response.body;
}

// Default: every producer returns "nothing needs attention".
function resetEmpty() {
  brainQuestion.getDailyQuestion.mockResolvedValue(null);
  ideasFeed.readNewSketches.mockResolvedValue({ count: 0, newest_at: null });
  scheduleStatus.getScheduleStatus.mockResolvedValue({ tasks: {} });
  sharingWatcher.getWatcherStates.mockReturnValue(new Map());
  sharingBuckets.listBuckets.mockResolvedValue([]);
  apps.getAllApps.mockResolvedValue([]);
  apps.getAppById.mockResolvedValue(null);
  cosTaskStore.getTaskById.mockResolvedValue(null);
  brainStorage.getInboxLog.mockResolvedValue([]);
  brainStorage.getThreadListRows.mockResolvedValue([]);
  brainStorage.getThreadById.mockResolvedValue(null);
  brainStorage.updateWith.mockResolvedValue(null);
  askConversations.listConversations.mockResolvedValue([]);
  cosTaskStore.getCosApprovalView.mockResolvedValue({ awaitingApproval: [] });
  messageDrafts.listDrafts.mockResolvedValue([]);
  proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
  productMetrics.getProductEngagement.mockResolvedValue({ actions: [] });
  backup.getState.mockResolvedValue({ status: 'ok', error: null });
  storedItems.mockReturnValue([]);
  reviewService.getItems.mockImplementation(async ({ status, type, matches, limit } = {}) => {
    const items = storedItems().filter(item =>
      (!status || item.status === status) && (!type || item.type === type) && (!matches || matches(item)));
    return limit === undefined ? items : { items: items.slice(0, limit), total: items.length };
  });
  reviewService.dismissByReferenceId.mockResolvedValue([]);
  reviewService.completeItem.mockResolvedValue({ id: 'todo-1', status: 'completed' });
  reviewService.reopenItem.mockResolvedValue({ id: 'todo-1', status: 'pending' });
  notifications.getNotifications.mockResolvedValue([]);
  notifications.removeNotification.mockResolvedValue({ success: true });
  notifications.completeNotificationActions.mockImplementation(async (matches) =>
    (await notifications.getNotifications()).filter(matches));
  identity.getGoals.mockResolvedValue({ goals: [] });
  stackerNews.listPendingReviewActions.mockResolvedValue([]);
  x.listPendingReviewActions.mockResolvedValue([]);
  githubNotifications.listActionableNotifications.mockResolvedValue([]);
  userTimezone.getUserTimezone.mockResolvedValue('UTC');
  sourceWatches.listSourceWatchAlerts.mockResolvedValue([]);
  runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [], incomplete: false });
  reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([]);
  reviewQueueTriageStore.upsertReviewQueueTriage.mockResolvedValue(undefined);
  reviewQueueTriageStore.removeReviewQueueTriage.mockResolvedValue(undefined);
}

describe('reviewQueue.buildQueue', () => {
  beforeEach(() => {
    settingsMock.getSettings.mockResolvedValue({});
    vi.clearAllMocks();
    resetEmpty();
    // The alerts sweep is cached with a TTL; clear it so each case sees its
    // own generateNonProductAlerts mock rather than a prior case's cached result.
    __resetAlertsCache();
    __resetQueueSnapshots();
  });

  it('serves one Music Video action per waiting run, including read and hidden notices', async () => {
    const runs = [
      ['awaiting-approval', 'autonomous', 'setup#mv-auto-edit'],
      ['needs-human', 'autonomous', 'produce'],
      ['failed', 'autonomous', 'produce'],
      ['blocked', 'production', 'produce'],
      ['limit-reached', 'auto-review', 'review'],
      ['completed', 'autonomous', 'review'],
    ];
    const notices = runs.map(([status, source, stage], i) => ({
      id: `notice-${i}`,
      type: 'music_video_attention',
      title: 'Example video needs you',
      priority: 'high',
      read: true,
      historyHidden: true,
      link: `/music-video/project-${i}/${stage}`,
      metadata: { projectId: `project-${i}`, runId: 'run-1', status, source },
    }));
    notifications.getNotifications.mockResolvedValue(notices);

    const queue = await readQueueResponse();
    expect(queue.items).toMatchObject(notices.slice(0, -1).map(({ link }, i) => ({
      id: `music-video:project-${i}:run-1`,
      source: 'music-video',
      sourceLabel: 'Music Video',
      actionKind: 'music-video.attention',
      required: true,
      severity: 'high',
      drillTo: link,
      operations: [],
    })));
    expect(queue.sources['music-video']).toMatchObject({ total: 5, available: true });
    expect(queue.totalsBySource).toMatchObject({ 'music-video': 5, notifications: 0 });
    expect(notifications.getNotifications).toHaveBeenCalledExactlyOnceWith({ includeHidden: true });

    notifications.getNotifications.mockResolvedValue(notices.slice(-1));
    expect((await readQueueResponse()).totalsBySource['music-video']).toBe(0);
  });

  it('marks a music-video alert done without approving the run, then shows a later alert', async () => {
    const notice = {
      id: 'notice-1',
      type: 'music_video_attention',
      title: 'Music video needs you',
      timestamp: '2026-09-20T10:00:00.000Z',
      link: '/music-video/example/produce',
      metadata: { projectId: 'example', runId: 'run-1', status: 'blocked', source: 'production' },
    };
    notifications.getNotifications.mockResolvedValue([notice]);
    const [item] = (await readQueueResponse()).items;
    expect(item.triageOperations).toContainEqual({ id: 'mark-done', label: 'Mark done', available: true });

    const decide = observed => request(app).post('/api/review/queue/triage')
      .send({ id: item.id, operation: 'mark-done', observed });

    expect((await decide({ occurrence: null, revision: 'stale' })).status).toBe(409);
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).not.toHaveBeenCalled();
    expect(notifications.markAsRead).not.toHaveBeenCalled();

    reviewQueueTriageStore.upsertReviewQueueTriage.mockImplementationOnce(async (entry) => {
      reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([entry]);
    });
    expect((await decide({ occurrence: item.occurrence, revision: item.revision })).status).toBe(200);
    expect(notifications.markAsRead).toHaveBeenCalledWith('notice-1');
    expect(notifications.removeNotification).not.toHaveBeenCalled();
    expect(reviewService.resolveStoredItem).not.toHaveBeenCalled();
    expect((await readQueueResponse()).items).toEqual([]);

    notifications.getNotifications.mockResolvedValue([
      { ...notice, id: 'notice-2', timestamp: '2026-09-20T11:00:00.000Z' },
    ]);
    expect((await readQueueResponse()).items).toHaveLength(1);
  });

  it('serves global and app-scoped parks and isolates a failed schedule read', async () => {
    const parkedAt = '2026-09-20T10:00:00.000Z';
    const globalPark = { appId: null, appName: null, parkedAt, reason: 'timeout', consecutiveFailures: 5 };
    const appPark = { appId: 'app-1', appName: 'Example App', parkedAt, reason: 'task-blocked', consecutiveFailures: 6 };
    scheduleStatus.getScheduleStatus.mockResolvedValue({ tasks: {
      'repo-sync': { displayName: 'Repository sync', failureParks: [globalPark, appPark] },
      'other-task': { displayName: 'Another task', failureParks: [] },
    } });

    const queue = await readQueueResponse();
    const common = {
      source: 'schedule',
      sourceLabel: 'Scheduled tasks',
      actionKind: 'schedule.retry',
      required: true,
      severity: 'high',
      timestamp: parkedAt,
      occurrence: parkedAt,
      drillTo: '/cos/schedule?filter=parked',
      drillLabel: 'Retry on the Schedule page',
      operations: [],
    };
    expect(queue.items).toMatchObject([
      {
        ...common,
        id: 'schedule:repo-sync',
        title: 'Scheduled task parked: Repository sync',
        summary: 'Stopped after 5 failures (timeout). It will not run again until it is retried.',
      },
      {
        ...common,
        id: 'schedule:repo-sync:app-1',
        title: 'Scheduled task parked: Repository sync (Example App)',
        summary: 'Stopped after 6 failures (task-blocked). It will not run again until it is retried.',
      },
    ]);
    expect(queue.sources.schedule).toMatchObject({ total: 2, available: true });
    expect(queue.totalsBySource.schedule).toBe(2);
    expect(scheduleStatus.getScheduleStatus).toHaveBeenCalledExactlyOnceWith({ failureParksOnly: true });

    scheduleStatus.getScheduleStatus.mockResolvedValueOnce({ tasks: {
      'repo-sync': { displayName: 'Repository sync', failureParks: [] },
    } });
    expect((await readQueueResponse()).totalsBySource.schedule).toBe(0);

    scheduleStatus.getScheduleStatus.mockRejectedValueOnce(new Error('Schedule unreadable'));
    const degraded = await readQueueResponse();
    expect(degraded.partial).toBe(true);
    expect(degraded.sources.schedule).toMatchObject({ available: false, error: 'Schedule unreadable' });
    expect(degraded.totalsBySource.schedule).toBeNull();
    expect(Object.entries(degraded.sources).filter(([, source]) => !source.available).map(([source]) => source)).toEqual(['schedule']);
  });

  it('projects one required card per failed registered watcher until it recovers or is removed', async () => {
    const failedAt = '2026-01-01T00:00:00.000Z';
    const failed = { status: 'failed', code: 'MACOS_ACCESS_DENIED', failedAt };
    const watches = new Map([
      ['bucket-i', failed],
      ['bucket-l', { status: 'attached' }],
      ['removed', failed],
    ]);
    sharingWatcher.getWatcherStates.mockReturnValue(watches);
    sharingBuckets.listBuckets.mockResolvedValue([
      { id: 'bucket-i', name: 'Example', path: '/example/private' },
      { id: 'bucket-l', name: 'Example', path: '/example/other' },
    ]);
    const rows = async () => (await buildQueue({ view: 'today' })).items.filter(item => item.source === 'sharing');
    const [first] = await rows();
    expect(first).toMatchObject({
      id: 'sharing:bucket-i', required: true, actionKind: 'sharing.watch', occurrence: failedAt,
      drillTo: '/sharing/buckets/bucket-i?tab=settings', drillLabel: 'Fix or remove sharing location',
    });
    expect(JSON.stringify(first)).not.toContain('/example/private');
    watches.set('bucket-i', { ...failed, nextRetryAt: '2026-01-01T00:05:00.000Z' });
    expect(await rows()).toEqual([first]);
    watches.set('bucket-i', { status: 'attached' });
    expect(await rows()).toEqual([]);
    watches.set('bucket-i', failed);
    sharingBuckets.listBuckets.mockResolvedValue([{ id: 'bucket-l', name: 'Example' }]);
    expect(await rows()).toEqual([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetQueueSnapshots();
  });

  it('returns an empty queue when nothing needs attention', async () => {
    const queue = await buildQueue();
    expect(queue.items).toEqual([]);
    expect(queue.counts.total).toBe(0);
    expect(queue.sources.brain.total).toBe(0);
  });

  it('publishes required update actions and a newer security revision escapes an older snooze', async () => {
    const alert = {
      id: 'node', title: 'Node.js security update needed', summary: 'Running v26.0.0; target v26.12.1.',
      revision: 'security:v26.12.1', severity: 'high', priority: 'HIGH', required: true,
      drillTo: '/apps/portos-default/update', operations: [],
    };
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [alert], incomplete: false });
    const first = (await buildQueue()).items.find((item) => item.source === 'updates');
    expect(first).toMatchObject({ id: 'updates:node', actionKind: 'software.update', sourceRef: 'node', required: true, severity: 'high', drillTo: alert.drillTo });
    const snooze = { ...queueActionIdentity(first), snoozedUntil: '2030-01-01T00:00:00Z' };
    expect(applyQueueTriage([first], [snooze], new Date('2026-10-31')).length).toBe(0);
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [{ ...alert, revision: 'security:v26.14.0' }], incomplete: false });
    const newer = (await buildQueue()).items.find((item) => item.source === 'updates');
    expect(applyQueueTriage([newer], [snooze], new Date('2026-10-31'))).toHaveLength(1);
    expect(newer.triageOperations.map((operation) => operation.id)).toEqual(['snooze', 'mark-done']);
  });

  it('allows dismissing a harness update without claiming installation and resurfaces a new version', async () => {
    const alert = { id: 'harness:example', title: 'Example CLI update', revision: '1.0.0:1.1.0', required: false, operations: [] };
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [alert], incomplete: false });
    const first = (await buildQueue()).items.find(item => item.source === 'updates');
    expect(first.triageOperations.map(operation => operation.id)).toEqual(['snooze', 'dismiss']);
    const dismissal = { ...queueActionIdentity(first), dismissed: true };
    expect(applyQueueTriage([first], [dismissal])).toEqual([]);
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [{ ...alert, revision: '1.0.0:1.2.0' }], incomplete: false });
    const newer = (await buildQueue()).items.find(item => item.source === 'updates');
    expect(applyQueueTriage([newer], [dismissal])).toHaveLength(1);
  });

  it('counts only actionable runtime updates when checks are unverified', async () => {
    const { __testing: { createRuntimeUpdateReviewMonitor } } = await vi.importActual('./runtimeUpdateReview.js');
    const monitor = createRuntimeUpdateReviewMonitor({
      readRuntime: async () => null,
      readHarnesses: async () => [
        { id: 'unknown', label: 'Unknown CLI', installed: true, probeState: 'available', package: 'example', version: '1.0.0', latestVersion: null },
        { id: 'outdated', label: 'Outdated CLI', installed: true, probeState: 'available', package: 'example', version: '1.0.0', latestVersion: '2.0.0' },
      ],
      notify: vi.fn(), save: vi.fn().mockResolvedValue(undefined),
    });
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockImplementation(monitor.snapshot);
    const pending = await buildQueue();
    expect(pending.items).toEqual([]);
    expect(pending.sources.updates).toMatchObject({ availability: 'partial', incomplete: true, total: null });
    expect(pending.partial).toBe(true);
    await monitor.refresh();
    const queue = await buildQueue();
    expect(queue.items.map((item) => item.id)).toEqual(['updates:harness:outdated']);
    expect(queue.sources.updates).toMatchObject({ availability: 'partial', incomplete: true, total: null });
    expect(queue.counts.total).toBe(1);
  });

  it('normalizes each producer into the common row shape', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify me', capturedAt: '2026-06-03T10:00:00.000Z' }]);
    const queue = await buildQueue();
    const row = queue.items.find(i => i.source === 'brain');
    expect(row).toMatchObject({
      id: 'brain:b1',
      source: 'brain',
      sourceLabel: 'Brain inbox',
      title: 'Inbox item needs classification',
      summary: 'classify me',
      drillTo: '/brain/inbox',
      sourceRef: 'b1',
      actionKind: 'brain.classify',
      reason: 'classify me',
      nextAction: 'Done',
      priority: null,
      dueAt: null,
      revision: '2026-06-03T10:00:00.000Z',
      occurrence: null,
      required: true,
      isRecommendation: false,
      operations: [{ id: 'resolve', label: 'Done', available: true }],
      availability: 'available',
      available: true,
    });
  });

  it('projects account-scoped GitHub alerts with the full inbox card payload and renewed activity', async () => {
    const notification = {
      accountId: 'example-account', threadId: '123', accountLabel: 'Example account',
      title: 'Review the example change', repoFullName: 'acme/app', reason: 'review_requested',
      state: 'open', unread: true, updatedAt: '2026-10-20T10:00:00.000Z',
      pullRequest: { number: 42, reviewEligible: true }, agent: { refused: null, pin: null },
    };
    githubNotifications.listActionableNotifications.mockResolvedValue([
      notification,
      { ...notification, accountId: 'other-account', suspect: true },
    ]);
    const queue = await buildQueue({ query: { view: 'today' } });
    const row = queue.items.find((item) => item.id === 'github:example-account/123');
    expect(row).toMatchObject({
      source: 'github', sourceRef: 'example-account/123', sourceLabel: 'GitHub alerts',
      actionKind: 'github.notification', required: true, operations: [],
      revision: notification.updatedAt, githubNotification: notification,
      drillTo: '/devtools/github/inbox/example-account/123',
    });
    expect(queue.sources.github.total).toBe(2);
    expect(queue.items.find((item) => item.id === 'github:other-account/123').severity).toBe('high');
    const snoozed = applyQueueTriage(queue.items, [{
      ...queueActionIdentity(row), snoozedUntil: '2026-10-25T10:00:00.000Z',
    }], new Date('2026-10-23T10:00:00.000Z'));
    expect(snoozed.map((item) => item.id)).not.toContain(row.id);
    githubNotifications.listActionableNotifications.mockResolvedValue([{ ...notification, updatedAt: '2026-10-23T11:00:00.000Z' }]);
    const renewed = await buildQueue();
    expect(applyQueueTriage(renewed.items, [{
      ...queueActionIdentity(row), snoozedUntil: '2026-10-25T10:00:00.000Z',
    }], new Date('2026-10-23T12:00:00.000Z')).map((item) => item.id)).toContain(row.id);
  });

  it('reports a failed or capped GitHub read without claiming the central inbox is clear', async () => {
    githubNotifications.listActionableNotifications.mockRejectedValueOnce(new Error('read unavailable'));
    expect(await buildQueue()).toMatchObject({
      partial: true, total: null, sources: { github: { total: null, available: false } },
    });
    githubNotifications.listActionableNotifications.mockResolvedValue(Array.from({ length: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1 }, (_, index) => ({
      accountId: 'example', threadId: String(index), title: 'Example alert',
    })));
    expect(await buildQueue()).toMatchObject({
      partial: true, sources: { github: { total: null, truncation: true, lowerBound: REVIEW_QUEUE_SOURCE_READ_LIMIT } },
    });
  });

  it('admits product recommendations once per occurrence below required work', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'required-1', capturedText: 'required work' }]);
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [
        {
          id: 'daily-post',
          type: 'post_engagement',
          severity: 'high',
          title: 'Daily POST',
          detail: 'A short brain exercise.',
          link: '/post/launcher',
          occurrence: '2026-09-20',
        },
      ],
      post: { status: 'ok' },
      creativeCommissions: { status: 'ok' },
    });

    const queue = await buildQueue();
    const productRows = queue.items.filter((item) => item.source === 'product');

    expect(queue.items[0].id).toBe('brain:required-1');
    expect(productRows).toHaveLength(1);
    expect(productRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'product:daily-post',
        sourceRef: 'daily-post',
        actionKind: 'product.recommendation',
        required: false,
        isRecommendation: true,
        occurrence: '2026-09-20',
        drillTo: '/post/launcher?start=one&from=review',
        drillLabel: 'One drill, about a minute',
        benchmarkDue: false,
        triageOperations: [
          { id: 'snooze', label: 'Snooze', available: true },
          { id: 'dismiss', label: 'Dismiss', available: true },
        ],
      }),
    ]));
  });

  it('forwards benchmarkDue on product:daily-post while keeping the primary one-drill link unchanged', async () => {
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [
        {
          id: 'daily-post',
          type: 'post_engagement',
          severity: 'normal',
          title: 'Daily POST',
          detail: 'A short brain exercise.',
          link: '/post/launcher',
          occurrence: '2026-09-20',
          benchmarkDue: true,
          metadata: { benchmarkDue: true },
        },
      ],
      post: { status: 'ok', benchmarkDue: true },
      creativeCommissions: { status: 'ok' },
    });

    const dueQueue = await buildQueue();
    const dueRow = dueQueue.items.find((item) => item.id === 'product:daily-post');
    expect(dueRow).toMatchObject({
      id: 'product:daily-post',
      drillTo: '/post/launcher?start=one&from=review',
      drillLabel: 'One drill, about a minute',
      benchmarkDue: true,
    });

    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [
        {
          id: 'daily-post',
          type: 'post_engagement',
          severity: 'normal',
          title: 'Daily POST',
          detail: 'A short brain exercise.',
          link: '/post/launcher',
          occurrence: '2026-09-20',
          benchmarkDue: false,
          metadata: { benchmarkDue: false },
        },
      ],
      post: { status: 'ok', benchmarkDue: false },
      creativeCommissions: { status: 'ok' },
    });

    const nonDueQueue = await buildQueue();
    const nonDueRow = nonDueQueue.items.find((item) => item.id === 'product:daily-post');
    expect(nonDueRow).toMatchObject({
      id: 'product:daily-post',
      drillTo: '/post/launcher?start=one&from=review',
      drillLabel: 'One drill, about a minute',
      benchmarkDue: false,
    });
  });

  it('reports product-source truncation instead of claiming every recommendation was read', async () => {
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: Array.from({ length: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1 }, (_, index) => ({
        id: `suggestion-${index}`,
        type: 'post_engagement',
        title: `Suggestion ${index}`,
        detail: 'Optional.',
        occurrence: `run-${index}`,
      })),
      post: { status: 'disabled' },
      creativeCommissions: { status: 'ok' },
    });

    const queue = await buildQueue({ limit: 10 });

    expect(queue.sources.product).toMatchObject({
      total: null,
      lowerBound: REVIEW_QUEUE_SOURCE_READ_LIMIT,
      truncation: true,
      availability: 'available',
      error: null,
    });
    expect(queue.partial).toBe(true);
  });

  it('keeps a product triage marker through a disabled source and reapplies it after re-enable', async () => {
    const action = {
      id: 'daily-post',
      type: 'post_engagement',
      title: 'Daily POST',
      detail: 'A short brain exercise.',
      occurrence: '2026-09-20',
    };
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [action],
      post: { status: 'ok' },
      creativeCommissions: { status: 'ok' },
    });

    await expect(triageQueueItem('product:daily-post', 'dismiss')).resolves.toMatchObject({
      id: 'product:daily-post',
      operation: 'dismiss',
      triaged: true,
    });
    const marker = {
      actionKey: 'product.recommendation:daily-post',
      occurrence: '2026-09-20',
      revision: null,
      dismissed: true,
      deliveryGeneration: 0,
    };
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining(marker));

    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([marker]);
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [],
      post: { status: 'disabled' },
      creativeCommissions: { status: 'ok' },
    });
    const disabled = await buildQueue();
    expect(disabled.items.find((item) => item.id === 'product:daily-post')).toBeUndefined();
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalledWith(marker);

    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [action],
      post: { status: 'ok' },
      creativeCommissions: { status: 'ok' },
    });
    const reenabled = await buildQueue();
    expect(reenabled.items.find((item) => item.id === 'product:daily-post')).toBeUndefined();
  });

  it('surfaces product metric read failures as an unavailable source', async () => {
    productMetrics.getProductEngagement.mockResolvedValue({
      actions: [],
      post: { status: 'unavailable', reason: 'post-read-failed' },
      creativeCommissions: { status: 'ok' },
    });

    const queue = await buildQueue();

    expect(queue.sources.product).toMatchObject({
      availability: 'unavailable',
      available: false,
      total: null,
      error: 'Product metrics unavailable: post-read-failed',
    });
  });

  it('projects active Brain commitments and manual todos into the all view', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([
      {
        id: 'thread-1',
        title: 'Ship the example follow-up',
        status: 'open',
        priority: 'high',
        nextAction: 'Write the acceptance test',
        externalState: 'open',
        source: 'github',
        updatedAt: '2026-09-20T10:00:00.000Z',
      },
      { id: 'thread-local', title: 'Local commitment', status: 'open' },
      { id: 'thread-done', title: 'Finished loop', status: 'done' },
    ]);
    storedItems.mockReturnValue([
      { id: 'todo-1', type: 'todo', title: 'Call the example office', status: 'pending', createdAt: '2026-09-20T09:00:00.000Z' },
    ]);

    const queue = await buildQueue({ query: { view: 'all' } });

    expect(queue.items.find((item) => item.id === 'threads:thread-1')).toMatchObject({
      source: 'threads',
      actionKind: 'brain.thread',
      priority: 'HIGH',
      summary: 'Write the acceptance test',
      operations: [{ id: 'complete', label: 'Complete', available: true }],
      meta: { localStatus: 'open', externalState: 'open', externalSource: 'github' },
    });
    expect(queue.items.find((item) => item.id === 'todo:todo-1')).toMatchObject({
      source: 'todo',
      actionKind: 'review.todo',
      operations: [{ id: 'complete', label: 'Complete', available: true }],
      meta: { description: '' },
    });
    expect(queue.items.find((item) => item.id === 'threads:thread-local').meta)
      .not.toHaveProperty('externalState');
    expect(queue.items.some((item) => item.id === 'threads:thread-done')).toBe(false);
  });

  it('shows the live blocker, managed app, task state, and PR link on a blocked follow-up commitment', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([{
      id: 'pr-follow-up',
      title: 'PR follow-up needs attention',
      status: 'open',
      source: 'cos',
      refs: [{ kind: 'cos.task', id: 'sys-follow-up' }],
      nextAction: 'Fix the blocker or merge the PR manually.',
    }]);
    cosTaskStore.getTaskById.mockResolvedValue({
      id: 'sys-follow-up',
      status: 'blocked',
      metadata: {
        app: 'app-id',
        blockedCategory: 'app-unresolved',
        blockedReason: 'Repository path is unavailable.',
        reviewLoopPRUrl: 'https://github.com/example-org/example-repo/pull/9',
      },
    });
    apps.getAppById.mockResolvedValue({ id: 'app-id', name: 'Example Repo' });

    const queue = await buildQueue();

    expect(queue.items.find((item) => item.id === 'threads:pr-follow-up')).toMatchObject({
      summary: 'Fix the blocker or merge the PR manually. Still blocked: Repository path is unavailable.',
      meta: {
        localStatus: 'open',
        taskStatus: 'blocked',
        blockedCategory: 'app-unresolved',
        appLabel: 'Example Repo',
        reviewLoopPRUrl: 'https://github.com/example-org/example-repo/pull/9',
      },
    });
    expect(apps.getAppById).toHaveBeenCalledWith('app-id');
  });

  it('hides a task-owned commitment as soon as its CoS task is completed', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([{
      id: 'resolved-follow-up',
      title: 'PR follow-up needs attention',
      status: 'open',
      source: 'cos',
      refs: [{ kind: 'cos.task', id: 'sys-completed' }],
    }]);
    cosTaskStore.getTaskById.mockResolvedValue({ id: 'sys-completed', status: 'completed', metadata: {} });

    const queue = await buildQueue();

    expect(queue.items.some((item) => item.id === 'threads:resolved-follow-up')).toBe(false);
  });

  it('keeps waiting and someday commitments out of Today unless their follow-up is due', async () => {
    userTimezone.getUserTimezone.mockResolvedValue('America/Los_Angeles');
    brainStorage.getThreadListRows.mockResolvedValue([
      { id: 'waiting-future', title: 'Waiting future', status: 'waiting', dueAt: '2026-09-22T12:00:00.000Z' },
      { id: 'waiting-due', title: 'Waiting due', status: 'waiting', dueAt: '2026-09-20T12:00:00.000Z' },
      { id: 'someday-undated', title: 'Someday undated', status: 'someday' },
      { id: 'open-undated', title: 'Open undated', status: 'open' },
    ]);

    vi.useFakeTimers({ now: new Date('2026-09-20T20:00:00.000Z') });
    const today = await buildQueue({ query: { view: 'today' } });
    expect(today.items.map((item) => item.id)).toEqual([
      'threads:waiting-due',
      'threads:open-undated',
    ]);

    const waiting = await buildQueue({ query: { view: 'waiting' } });
    expect(waiting.items.map((item) => item.id)).toEqual(['threads:waiting-due', 'threads:waiting-future']);
  });

  it('keeps terminal Brain commitments and completed manual todos in History', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([
      { id: 'thread-done', title: 'Finished loop', status: 'done', updatedAt: '2026-09-20T10:00:00.000Z' },
      { id: 'thread-open', title: 'Open loop', status: 'open' },
    ]);
    storedItems.mockReturnValue([
      { id: 'todo-done', type: 'todo', title: 'Completed personal item', status: 'completed', updatedAt: '2026-09-20T09:00:00.000Z' },
      { id: 'alert-done', type: 'alert', title: 'Past alert', status: 'dismissed', updatedAt: '2026-09-20T08:00:00.000Z' },
    ]);

    const history = await buildQueue({ query: { view: 'history' } });
    expect(history.items.map((item) => item.id).sort()).toEqual([
      'history:alert-done',
      'threads:thread-done',
      'todo:todo-done',
    ]);
    expect(history.items.find((item) => item.id === 'todo:todo-done').operations)
      .toEqual([{ id: 'reopen', label: 'Reopen', available: true }]);
  });

  it('lists History newest first across sources, with undated rows last, whatever the ids say', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([
      { id: 'mmm', title: 'Finished loop', status: 'done', updatedAt: '2026-09-10T10:00:00.000Z' },
    ]);
    storedItems.mockReturnValue([
      { id: 'zzz', type: 'alert', title: 'Newest alert', status: 'dismissed', updatedAt: '2026-09-20T10:00:00.000Z' },
      { id: 'aaa', type: 'alert', title: 'Oldest alert', status: 'dismissed', updatedAt: '2026-09-01T10:00:00.000Z' },
      { id: 'bbb', type: 'todo', title: 'Undated todo', status: 'completed' },
      { id: 'qqq', type: 'todo', title: 'Done todo', status: 'completed', updatedAt: '2026-09-15T10:00:00.000Z' },
      { id: 'aab', type: 'alert', title: 'Undated alert', status: 'dismissed' },
    ]);

    const history = await buildQueue({ query: { view: 'history' } });
    expect(history.items.map((item) => item.id)).toEqual([
      'history:zzz',
      'todo:qqq',
      'threads:mmm',
      'history:aaa',
      'history:aab',
      'todo:bbb',
    ]);
  });

  it('bounds stored history after excluding pending rows and manual todos', async () => {
    const historyRows = Array.from({ length: REVIEW_QUEUE_SOURCE_READ_LIMIT + 2 }, (_, index) => ({
      id: `alert-${index}`, type: 'alert', title: 'Past alert', status: 'completed',
    }));
    storedItems.mockReturnValue([
      { id: 'pending', type: 'alert', status: 'pending' },
      { id: 'manual', type: 'todo', status: 'completed' },
      ...historyRows,
    ]);

    const queue = await buildQueue({ query: { view: 'history' } });

    expect(reviewService.getItems).toHaveBeenCalledWith({
      matches: expect.any(Function),
      limit: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1,
    });
    expect(queue.sources.history).toMatchObject({
      total: null,
      truncation: true,
      lowerBound: REVIEW_QUEUE_SOURCE_READ_LIMIT,
    });
    expect(queue.items.filter(item => item.source === 'history').map(item => item.id).sort())
      .toEqual(historyRows.slice(0, REVIEW_QUEUE_SOURCE_READ_LIMIT).map(item => `history:${item.id}`).sort());
  });

  it('shares a single merged history snapshot across todo and history producers on view=history', async () => {
    const sharedSnapshot = { entries: [], hasInvalidCreatedAt: false };
    reviewService.getHistorySnapshot = vi.fn().mockResolvedValue(sharedSnapshot);
    storedItems.mockReturnValue([
      { id: 'todo-done', type: 'todo', title: 'Done todo', status: 'completed', updatedAt: '2026-09-20T09:00:00.000Z' },
      { id: 'alert-done', type: 'alert', title: 'Done alert', status: 'dismissed', updatedAt: '2026-09-20T08:00:00.000Z' },
    ]);

    try {
      const queue = await buildQueue({ query: { view: 'history' } });
      expect(reviewService.getHistorySnapshot).toHaveBeenCalledTimes(1);
      expect(reviewService.getItems).toHaveBeenCalledWith({
        type: 'todo',
        matches: expect.any(Function),
        limit: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1,
        snapshot: sharedSnapshot,
      });
      expect(reviewService.getItems).toHaveBeenCalledWith({
        matches: expect.any(Function),
        limit: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1,
        snapshot: sharedSnapshot,
      });
      expect(queue.items.map(item => item.id).sort()).toEqual(['history:alert-done', 'todo:todo-done']);
    } finally {
      delete reviewService.getHistorySnapshot;
    }
  });

  it('surfaces pending Stacker News approvals with an account-specific drill-down', async () => {
    stackerNews.listPendingReviewActions.mockResolvedValue([{ id: 's1', accountId: 'a1', accountLabel: 'Example account', kind: 'publish_comment', payload: { body: 'Thoughtful reply' }, createdAt: '2026-06-03T10:00:00.000Z' }]);
    const queue = await buildQueue();
    expect(queue.items.find((item) => item.source === 'stacker')).toMatchObject({
      id: 'stacker:s1',
      drillTo: '/stacker-news/a1/review',
      sourceLabel: 'Stacker News approvals',
    });
  });

  it('surfaces X drafts with an account-specific drill-down', async () => {
    x.listPendingReviewActions.mockResolvedValue([{ id: 'x1', accountId: 'a1', accountLabel: 'Example X account', username: 'example_user', payload: { body: 'A thoughtful draft' }, createdAt: '2026-06-03T11:00:00.000Z' }]);
    const queue = await buildQueue();
    expect(queue.items.find((item) => item.source === 'x')).toMatchObject({
      id: 'x:x1',
      drillTo: '/x/a1/drafts',
      sourceLabel: 'X drafts',
    });
  });

  it('only surfaces unpromoted ask conversations that have an assistant answer', async () => {
    askConversations.listConversations.mockResolvedValue([
      { id: 'a1', title: 'has content', promoted: false, turnCount: 2, assistantTurnCount: 1, updatedAt: '2026-06-03T10:00:00.000Z' },
      { id: 'a2', title: 'already promoted', promoted: true, turnCount: 3, assistantTurnCount: 2 },
      { id: 'a3', title: 'no turns', promoted: false, turnCount: 0, assistantTurnCount: 0 },
      // turnCount > 0 but NO assistant turn (stream errored / client disconnected
      // before the answer persisted). Promoting it would fail NO_ASSISTANT_TURN,
      // so it must NOT be surfaced as a promotable row.
      { id: 'a4', title: 'user turn only', promoted: false, turnCount: 1, assistantTurnCount: 0 }
    ]);
    const queue = await buildQueue();
    const askRows = queue.items.filter(i => i.source === 'ask');
    expect(askRows).toHaveLength(1);
    expect(askRows[0].id).toBe('ask:a1');
    expect(askRows[0].drillTo).toBe('/ask/a1');
    expect(askRows[0]).toMatchObject({ required: false, isRecommendation: true });
  });

  it('surfaces drafts and Chief of Staff approvals from their producers', async () => {
    cosTaskStore.getCosApprovalView.mockResolvedValue({ awaitingApproval: [{ id: 'sys-1', description: 'approve me', priority: 'HIGH', createdAt: '2026-06-03T09:00:00.000Z' }] });
    // The producer pushes a multi-status filter down to listDrafts, so the mock
    // honors it the way the real implementation does (drops the 'sent' draft).
    const allDrafts = [
      { id: 'd1', status: 'draft', subject: 'unsent', updatedAt: '2026-06-03T08:00:00.000Z' },
      { id: 'd2', status: 'sent', subject: 'gone' }
    ];
    messageDrafts.listDrafts.mockImplementation(({ status } = {}) => {
      const wanted = Array.isArray(status) ? status : status ? [status] : null;
      return Promise.resolve(wanted ? allDrafts.filter(d => wanted.includes(d.status)) : allDrafts);
    });
    const queue = await buildQueue();
    expect(messageDrafts.listDrafts).toHaveBeenCalledWith({ status: ['draft', 'pending_review'] });
    expect(queue.items.find(i => i.id === 'cos:sys-1')).toMatchObject({
      sourceLabel: 'Chief of Staff approvals',
      title: 'Chief of Staff task pending approval',
      severity: 'high',
      drillTo: '/cos/tasks'
    });
    const draftRows = queue.items.filter(i => i.source === 'drafts');
    expect(draftRows).toHaveLength(1);
    expect(draftRows[0].id).toBe('drafts:d1');
    expect(draftRows[0]).toMatchObject({ required: false, isRecommendation: true, nextAction: 'Open draft' });
  });

  it('only surfaces task-owned commitments when automation needs user action', async () => {
    const tasks = [
      { id: 'running', status: 'in_progress' },
      { id: 'queued', status: 'pending' },
      { id: 'approval', status: 'pending', approvalRequired: true },
      { id: 'finished', status: 'completed' },
      { id: 'retry', status: 'blocked', metadata: { blockedCategory: 'worktree-busy' } },
      { id: 'agent-wait', status: 'blocked', metadata: { blockedCategory: 'task-blocked-wait' } },
      { id: 'blocked', status: 'blocked', metadata: { blockedCategory: 'provider-config' } },
    ];
    cosTaskStore.getTaskById.mockImplementation(async id => tasks.find(task => task.id === id));
    brainStorage.getThreadListRows.mockResolvedValue([...tasks, { id: 'missing' }].map(task => ({
      id: task.id, title: 'Example recovery', status: 'open', source: 'cos',
      refs: [{ kind: 'cos.task', id: task.id }]
    })).concat({ id: 'personal', title: 'My commitment', status: 'open' }));
    const queue = await buildQueue();
    expect(queue.items.filter(item => item.source === 'threads').map(item => item.id).sort())
      .toEqual(['threads:approval', 'threads:blocked', 'threads:missing', 'threads:personal']);

    tasks.find(task => task.id === 'blocked').status = 'completed';
    const resolved = await buildQueue();
    expect(resolved.items.some(item => item.id === 'threads:blocked')).toBe(false);
  });

  it('reports unavailable task state instead of hiding unverified commitments', async () => {
    brainStorage.getThreadListRows.mockResolvedValue([{
      id: 'recovery', title: 'Example recovery', status: 'open', source: 'cos',
      refs: [{ kind: 'cos.task', id: 'unreadable' }]
    }]);
    cosTaskStore.getTaskById.mockRejectedValue(new Error('Task store unavailable'));
    const queue = await buildQueue();
    expect(queue.sources.threads).toMatchObject({ availability: 'unavailable', available: false, total: null });
  });

  it('projects unmatched pending items once and keeps their terminal records in History', async () => {
    const items = [
      { id: 'resolve', type: 'briefing', title: 'Older briefing', status: 'pending', metadata: { link: '/reports/example' } },
      { id: 'dismiss', type: 'cos', title: 'Uncorrelated CoS item', status: 'pending' },
      { id: 'todo', type: 'todo', title: 'Stored commitment', status: 'pending' },
    ];
    storedItems.mockReturnValue(items);
    const persistStatus = (status) => async id => {
      const item = items.find(candidate => candidate.id === id);
      item.status = status;
      return item;
    };
    reviewService.resolveStoredItem.mockImplementationOnce(persistStatus('completed'));
    reviewService.dismissItem.mockImplementationOnce(persistStatus('dismissed'));

    const queue = await readQueueResponse();
    expect(queue.items.map(item => item.id).sort()).toEqual(['review:dismiss', 'review:resolve', 'todo:todo']);
    expect(queue.items.find(item => item.id === 'review:resolve')).toMatchObject({
      required: false, isRecommendation: false, drillTo: '/reports/example',
    });

    const resolve = (id, operation) => request(app).post('/api/review/queue/resolve').send({ id, operation });
    expect((await resolve('review:resolve', 'complete')).body).toMatchObject({ resolved: true });
    expect((await resolve('review:dismiss', 'dismiss')).body).toMatchObject({ resolved: true });
    expect((await readQueueResponse()).items.map(item => item.id)).toEqual(['todo:todo']);

    const history = await request(app).get('/api/review/queue?view=history');
    expect(history.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'history:resolve', meta: expect.objectContaining({ status: 'completed' }) }),
      expect.objectContaining({ id: 'history:dismiss', meta: expect.objectContaining({ status: 'dismissed' }) }),
    ]));
  });

  it('adapts stored obligations and notifications, deduplicating only proven references', async () => {
    storedItems.mockReturnValue([
      {
        id: 'review-memory',
        type: 'alert',
        title: 'Memory approval',
        description: 'Approve a memory',
        status: 'pending',
        createdAt: '2026-09-20T00:00:00.000Z',
        metadata: { referenceId: 'memory-1', category: 'memory-approval' },
      },
      {
        id: 'legacy-alert',
        type: 'alert',
        title: 'Legacy review alert',
        description: 'Needs triage',
        status: 'pending',
        createdAt: '2026-09-20T00:00:00.000Z',
        metadata: {},
      },
    ]);
    notifications.getNotifications.mockResolvedValue([
      {
        id: 'plan-notification',
        type: 'plan_question',
        historyHidden: true,
        title: 'Plan question',
        message: 'Choose a direction',
        timestamp: '2026-09-20T00:00:00.000Z',
        link: '/apps/example/documents',
        metadata: { agentId: 'agent-1' },
      },
      {
        id: 'post-notification',
        type: 'daily_post_reminder',
        title: 'Reminder',
        timestamp: '2026-09-20T00:00:00.000Z',
        metadata: {},
      },
    ]);

    const queue = await buildQueue();

    expect(notifications.getNotifications).toHaveBeenCalledWith({ includeHidden: true });
    expect(queue.items.filter(item => item.id === 'memory:memory-1')).toHaveLength(1);
    expect(queue.items.find(item => item.id === 'review:legacy-alert')).toMatchObject({
      actionKind: 'review.triage',
      triageOnly: true,
    });
    expect(queue.items.find(item => item.id === 'plan:agent-1')).toMatchObject({
      source: 'notifications',
      actionKind: 'plan.question',
      summary: 'Choose a direction',
      operations: [{ id: 'complete', label: 'Mark resolved', available: true }],
    });
    expect(queue.items.filter(item => item.title === 'Reminder')).toEqual([]);
  });

  it('only surfaces critical/high health alerts and a failed backup', async () => {
    // Real non-product alert shape: { id, type, severity, title, detail, link }.
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      { id: 'system_resource:memory', type: 'system_resource', severity: 'critical', title: 'High memory usage', detail: '95% used', link: '/apps' },
      { id: 'goal_stall:example-goal', type: 'goal_stall', severity: 'medium', title: 'meh', detail: 'low' },
      { id: 'success_drop:example', type: 'success_drop', severity: 'medium', title: 'Low success rate: example', detail: 'Historical outcomes', link: '/cos/learning' }
    ]);
    // Real backup failure shape: status 'error' with an `error` field.
    backup.getState.mockResolvedValue({ status: 'error', error: 'disk full', lastRun: '2026-06-03T07:00:00.000Z' });
    const queue = await buildQueue();
    const healthRows = queue.items.filter(i => i.source === 'health');
    expect(healthRows).toHaveLength(1);
    expect(healthRows[0]).toMatchObject({ severity: 'critical', summary: '95% used', drillTo: '/system-resources/overview', drillLabel: 'Open system resources' });
    expect(queue.items.find(i => i.source === 'backup')).toMatchObject({ title: 'Backup failed', summary: 'disk full' });
  });

  it('supplies drillLabel Open Learning when health alert links to /cos/learning', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      { id: 'learning_storage:unavailable', type: 'learning_storage', severity: 'high', title: 'Learning storage unavailable', detail: 'Cannot read learning history', link: '/cos/learning' }
    ]);
    const queue = await buildQueue();
    const row = queue.items.find(i => i.id === 'health:learning_storage:unavailable');
    expect(row).toMatchObject({
      drillTo: '/cos/learning',
      drillLabel: 'Open Learning',
    });
  });

  it('offers a PortOS-scoped resolve-with-agent task on non-process health alerts', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      { id: 'learning_skipped:all', type: 'learning_health', severity: 'high', title: '1 task type being skipped: auto-fix', detail: 'Very low success rates', link: '/cos/learning' }
    ]);
    const queue = await buildQueue();
    const row = queue.items.find(i => i.id === 'health:learning_skipped:all');
    expect(row.investigation).toMatchObject({ app: 'portos-default', label: 'Resolve with agent' });
    expect(row.investigation.prompt).toContain('health:learning_skipped:all');
    expect(row.investigation.prompt).toContain('FALSE ALARM');
    expect(row.investigation.prompt).toContain('/api/review/queue/resolve');
  });

  it('never offers an agent task on an alert about a person', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      { id: 'tribe_unanswered:example', type: 'tribe_unanswered', severity: 'high', title: 'Unanswered: Example Person', detail: 'You never replied to “Example message” (8 days ago)', link: '/tribe?tab=care&outreach=example', metadata: { handle: 'person@example.com' } },
      { id: 'tribe_cadence:all', type: 'tribe_cadence', severity: 'high', title: '3 people are overdue for contact', detail: 'Reach out to Example Person', link: '/tribe' },
    ]);
    const rows = (await buildQueue()).items.filter((item) => item.source === 'health');
    expect(rows.map((row) => row.drillTo).sort()).toEqual(['/tribe', '/tribe?tab=care&outreach=example']);
    for (const row of rows) {
      expect(row).not.toHaveProperty('investigation');
      expect(row).toMatchObject({ nextAction: 'Reply or mark resolved', operations: [{ id: 'complete', label: 'Mark resolved', available: true }] });
    }
  });

  it('offers a process investigation in the registered owning app with full evidence', async () => {
    apps.getAllApps.mockResolvedValue([{ id: 'example-app', name: 'Example App', repoPath: '/repos/example', pm2ProcessNames: ['example-worker'] }]);
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{
      id: 'process_crash_loop:7', type: 'process_error', severity: 'high',
      title: 'Process in crash loop', detail: '3 unstable restarts',
      metadata: { processId: 7, processName: 'example-worker' },
      evidence: { unstableRestarts: 3 },
    }]);
    const row = (await buildQueue()).items.find(item => item.source === 'health');
    expect(row.investigation.app).toBe('example-app');
    expect(row.investigation.prompt).toContain('example-worker');
    expect(row.investigation.prompt).toContain('"unstableRestarts":3');
    expect(row.investigation.prompt).toContain('health:process_crash_loop:7');
    expect(row.investigation.prompt).toContain('Work only in the selected app repository');
    expect(row.operations).toContainEqual({ id: 'complete', label: 'Mark resolved', available: true });
  });

  it.each(['unknown', 'ambiguous', 'custom-home', 'registry-error'])('keeps %s process ownership from defaulting an investigation to PortOS', async (scenario) => {
    const app = { id: 'example-app', name: 'Example App', repoPath: '/repos/example', pm2ProcessNames: ['example-worker'] };
    apps.getAllApps.mockResolvedValue(scenario === 'ambiguous' ? [app, { ...app, id: 'other-app' }]
      : scenario === 'custom-home' ? [{ ...app, pm2Home: '/example/pm2' }] : []);
    if (scenario === 'registry-error') apps.getAllApps.mockRejectedValue(new Error('Unavailable'));
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{
      id: 'process_errored:7', type: 'process_error', severity: 'high',
      title: 'Errored process', metadata: { processId: 7, processName: 'example-worker' },
    }]);
    const row = (await buildQueue()).items.find(item => item.source === 'health');
    expect(row.investigation).toBeUndefined();
    expect(row.investigationUnavailable).toContain('link this process');
    expect(row.operations).toContainEqual({ id: 'complete', label: 'Mark resolved', available: true });
  });

  it('offers health resolution, clears cached alerts, and preserves durable baselines', async () => {
    const alert = { id: 'success_drop:example', type: 'success_drop', severity: 'high', title: 'Low success rate' };
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([alert]);
    const queue = await buildQueue();
    expect(queue.items.find(item => item.source === 'health').operations)
      .toContainEqual({ id: 'complete', label: 'Mark resolved', available: true });
    const baseline = { actionKey: 'health.resolved:success_drop:example', occurrence: '2026-01-01T00:00:00.000Z', revision: 'fingerprint', dismissed: true };
    proactiveAlerts.resolveHealthAlert.mockImplementation(async () => {
      reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([baseline]);
      proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
      return { resolved: true };
    });
    await expect(resolveQueueItem('health:success_drop:example', 'complete')).resolves.toMatchObject({ resolved: true });
    expect(proactiveAlerts.resolveHealthAlert).toHaveBeenCalledWith('success_drop:example');
    expect((await buildQueue()).items.some(item => item.source === 'health')).toBe(false);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalledWith(baseline);
  });

  it('hides a backup failure once backups are disabled', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
    backup.getState.mockResolvedValue({ status: 'error', error: 'disk full', lastSnapshotId: 's1' });
    settingsMock.getSettings.mockResolvedValue({ backup: { enabled: false } });
    expect((await buildQueue()).items.find(i => i.source === 'backup')).toBeUndefined();
  });

  it.each(['error', 'degraded'])('Mark done hides a %s backup row without changing the backup state, and the next failed run brings it back', async (status) => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
    const failed = { status, error: 'disk full', lastSnapshotId: 's1', lastRun: '2026-06-03T07:00:00.000Z' };
    backup.getState.mockResolvedValue(failed);
    const [row] = (await buildQueue()).items.filter(i => i.source === 'backup');
    expect(row).toMatchObject({ id: 'backup:last-run', revision: failed.lastRun });
    expect(row.action).toBeUndefined();
    expect(row.triageOperations).toEqual(expect.arrayContaining([
      { id: 'snooze', label: 'Snooze', available: true },
      { id: 'mark-done', label: 'Mark done', available: true },
    ]));
    // The backup row has no resolver, so the generic Actions path is the only way to clear it.
    await expect(resolveQueueItem('backup:last-run')).rejects.toThrow();

    reviewQueueTriageStore.upsertReviewQueueTriage.mockImplementationOnce(async (entry) => {
      reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([entry]);
    });
    await expect(triageQueueItem(row.id, 'mark-done', {
      observed: { occurrence: row.occurrence, revision: row.revision },
    })).resolves.toMatchObject({ triaged: true, triage: { dismissed: true } });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenLastCalledWith(expect.objectContaining({
      actionKey: 'backup.retry:last-run',
      revision: failed.lastRun,
      dismissed: true,
    }));
    // Marking done never rewrites the recorded backup result.
    expect(await backup.getState()).toEqual(failed);
    expect((await buildQueue()).items.find(i => i.source === 'backup')).toBeUndefined();

    const nextFailure = { ...failed, lastRun: '2026-06-04T07:00:00.000Z' };
    backup.getState.mockResolvedValue(nextFailure);
    expect((await buildQueue()).items.find(i => i.source === 'backup')).toMatchObject({ revision: nextFailure.lastRun });
  });

  it('surfaces a degraded backup as a normal-severity warning, not a high-severity failure', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
    // Degraded shape: files saved (status 'degraded') but the DB dump failed,
    // so an `error` string is also present. Must NOT read as a full failure.
    backup.getState.mockResolvedValue({ status: 'degraded', error: 'DB dump dump_error', lastRun: '2026-06-03T07:00:00.000Z' });
    const queue = await buildQueue();
    const row = queue.items.find(i => i.source === 'backup');
    expect(row).toMatchObject({ title: 'Backup degraded (DB dump failed)', severity: 'normal' });
  });

  it('uses singleton source timestamps so a later backup failure is a new revision', async () => {
    backup.getState.mockResolvedValue({ status: 'error', error: 'disk full', lastRun: 'revision-1' });
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'backup.retry:last-run',
      revision: 'revision-1',
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    }]);

    const first = await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });
    expect(first.items.find((item) => item.id === 'backup:last-run')).toBeUndefined();

    backup.getState.mockResolvedValue({ status: 'error', error: 'disk full', lastRun: 'revision-2' });
    const second = await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });
    expect(second.items.find((item) => item.id === 'backup:last-run')).toMatchObject({ revision: 'revision-2' });
  });

  it('clears live health markers when the condition disappears', async () => {
    const alert = { id: 'system_resource:memory', type: 'system_resource', severity: 'critical', title: 'High memory' };
    const marker = {
      actionKey: 'health.investigate:system_resource:memory',
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    };
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([alert]);
    reviewQueueTriageStore.listReviewQueueTriage
      .mockResolvedValueOnce([marker])
      .mockResolvedValueOnce([marker])
      .mockResolvedValueOnce([]);
    await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });

    __resetAlertsCache();
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
    const clear = await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });
    expect(clear.items.find((item) => item.id === 'health:system_resource:memory')).toBeUndefined();
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'health.investigate:system_resource:memory',
    }));

    __resetAlertsCache();
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([alert]);
    const reappeared = await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });
    expect(reappeared.items.find((item) => item.id === 'health:system_resource:memory')).toBeTruthy();
  });

  it('prunes other sources while preserving markers for incomplete update checks', async () => {
    const health = { actionKey: 'health.investigate:system_resource:memory', snoozedUntil: '2030-01-01T00:00:00.000Z' };
    const update = { actionKey: 'software.update:harness:example', revision: '1.0.0:2.0.0', snoozedUntil: '2030-01-01T00:00:00.000Z' };
    const delivery = { actionKey: 'delivery:updates:harness:example', delivery: { severity: 1, channels: { toast: 0 } } };
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([health, update, delivery]);
    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [], incomplete: true });

    await buildQueue({ query: { view: 'all' } });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(health);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalledWith(update);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalledWith(delivery);

    runtimeUpdateReview.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [], incomplete: false });
    await buildQueue({ query: { view: 'all' } });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(update);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(delivery);
  });

  it('preserves condition identity through reorder, wording changes and severity escalation', async () => {
    const memory = { id: 'system_resource:memory', type: 'system_resource', severity: 'high', title: 'High memory', detail: 'mem', link: '/apps' };
    const cpu = { id: 'system_resource:cpu', type: 'system_resource', severity: 'high', title: 'High CPU', detail: 'cpu', link: '/apps' };
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([memory, cpu]);
    const first = await buildQueue();
    expect(first.items.map(i => i.id).sort()).toEqual(['health:system_resource:cpu', 'health:system_resource:memory']);

    __resetAlertsCache();
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      cpu, { ...memory, title: 'Memory pressure', severity: 'critical' },
      { id: 'goal_stall:example', type: 'goal_stall', severity: 'high', title: 'Check goal' }
    ]);
    const next = await buildQueue();
    expect(next.items.find(i => i.title === 'Memory pressure')).toMatchObject({
      id: 'health:system_resource:memory', severity: 'critical'
    });
    expect(next.items.find(i => i.title === 'High CPU').id).toBe('health:system_resource:cpu');

    __resetAlertsCache();
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([cpu]);
    expect((await buildQueue()).items.map(i => i.id)).toEqual(['health:system_resource:cpu']);
  });

  it('deduplicates before caps and counts while retaining severity escalation', async () => {
    const memory = { id: 'system_resource:memory', type: 'system_resource', severity: 'high' };
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([
      ...Array.from({ length: 30 }, () => memory),
      { ...memory, severity: 'critical' },
      { id: 'system_resource:cpu', type: 'system_resource', severity: 'high' }
    ]);
    const queue = await buildQueue();
    expect(queue.items.map(i => i.id)).toEqual(['health:system_resource:memory', 'health:system_resource:cpu']);
    expect(queue.sources.health).toMatchObject({ total: 2, shown: 2, error: null });
    expect(queue.counts).toEqual({ total: 2, critical: 1, high: 1 });
  });

  it('reports missing health identity without hiding healthy sources', async () => {
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{ type: 'system_resource', severity: 'critical' }]);
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify' }]);
    const queue = await buildQueue();
    expect(queue.sources.health.error).toBe('Health alert identity is unavailable');
    expect(queue.items.map(i => i.id)).toEqual(['brain:b1']);
  });

  it('sorts required work by severity, then due time, priority, and stable ID', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'normal', capturedAt: '2026-06-03T12:00:00.000Z' }]);
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{ id: 'disk:primary', type: 'disk', severity: 'critical', title: 'crit', detail: 'full', link: '/apps', timestamp: '2026-06-03T01:00:00.000Z' }]);
    const queue = await buildQueue();
    // critical alert sorts ahead of the normal brain item.
    expect(queue.items[0].severity).toBe('critical');
    expect(queue.counts.critical).toBe(1);

    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([]);
    brainStorage.getInboxLog.mockResolvedValue([
      { id: 'optional', capturedText: 'optional', required: false, dueAt: past },
      { id: 'required-low', capturedText: 'low', required: true, dueAt: future, priority: 'LOW' },
      { id: 'required-high-b', capturedText: 'high b', required: true, dueAt: future, priority: 'HIGH' },
      { id: 'required-overdue', capturedText: 'overdue', required: true, dueAt: past, priority: 'LOW' },
      { id: 'required-high-a', capturedText: 'high a', required: true, dueAt: future, priority: 'HIGH' },
    ]);
    __resetAlertsCache();
    const ordered = await buildQueue();
    expect(ordered.items.map((item) => item.id)).toEqual([
      'brain:required-overdue',
      'brain:required-high-a',
      'brain:required-high-b',
      'brain:required-low',
      'brain:optional',
    ]);
  });

  it('treats a producer returning null/non-array as empty', async () => {
    brainStorage.getInboxLog.mockResolvedValue(null);
    askConversations.listConversations.mockResolvedValue(undefined);
    const queue = await buildQueue();
    expect(queue.items).toEqual([]);
    expect(queue.sources.brain.total).toBe(0);
    expect(queue.sources.brain.error).toBeNull();
  });

  it('degrades a failing producer to empty without sinking the queue', async () => {
    brainStorage.getInboxLog.mockRejectedValue(new Error('inbox boom'));
    messageDrafts.listDrafts.mockResolvedValue([{ id: 'd1', status: 'draft', subject: 'still here' }]);
    const queue = await buildQueue();
    expect(queue.sources.brain.error).toBe('inbox boom');
    expect(queue.sources.brain.availability).toBe('unavailable');
    expect(queue.sources.brain.total).toBeNull();
    expect(queue.totalsBySource.brain).toBeNull();
    expect(queue.total).toBeNull();
    expect(queue.partial).toBe(true);
    expect(queue.items.find(i => i.source === 'drafts')).toBeTruthy();
  });

  it('returns every row within the bounded source read and reports its total', async () => {
    brainStorage.getInboxLog.mockResolvedValue(
      Array.from({ length: 40 }, (_, i) => ({ id: `b${i}`, capturedText: `t${i}`, capturedAt: '2026-06-03T10:00:00.000Z' }))
    );
    const queue = await buildQueue();
    const brainRows = queue.items.filter(i => i.source === 'brain');
    expect(brainRows).toHaveLength(40);
    expect(queue.sources.brain.total).toBe(40);
    expect(queue.sources.brain.shown).toBe(40);
    expect(queue.sources.brain.truncation).toBe(false);
  });

  it('keeps page order stable when a source changes between cursor requests', async () => {
    const firstRows = Array.from({ length: 5 }, (_, i) => ({
      id: `b${i}`,
      capturedText: `row ${i}`,
      capturedAt: '2026-06-03T10:00:00.000Z',
    }));
    brainStorage.getInboxLog.mockResolvedValue(firstRows);
    const first = await buildQueue({ limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['brain:b0', 'brain:b1']);
    expect(first.total).toBe(5);
    expect(first.counts.total).toBe(5);
    expect(first.nextCursor).toBeTruthy();

    brainStorage.getInboxLog.mockResolvedValue([{ id: 'new', capturedText: 'changed source' }]);
    const second = await buildQueue({ limit: 2, cursor: first.nextCursor });
    expect(second.items.map((item) => item.id)).toEqual(['brain:b2', 'brain:b3']);
    expect(second.counts.total).toBe(5);
    expect(brainStorage.getInboxLog).toHaveBeenCalledTimes(1);

    const third = await buildQueue({ cursor: second.nextCursor });
    expect(third.items.map((item) => item.id)).toEqual(['brain:b4']);
    expect(third.nextCursor).toBeNull();
  });

  it('rejects malformed, changed, and expired cursors explicitly', async () => {
    await expect(buildQueue({ cursor: 'not-a-cursor' })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_CURSOR',
    });

    brainStorage.getInboxLog.mockResolvedValue([
      { id: 'b1', capturedText: 'one' },
      { id: 'b2', capturedText: 'two' },
    ]);
    const first = await buildQueue({ limit: 1, query: { source: 'brain' } });
    await expect(buildQueue({ cursor: first.nextCursor, query: { source: 'ask' } })).rejects.toMatchObject({
      status: 400,
      code: 'CURSOR_QUERY_MISMATCH',
    });

    vi.useFakeTimers({ now: Date.now() });
    const expiring = await buildQueue({ limit: 1 });
    vi.advanceTimersByTime(30_001);
    await expect(buildQueue({ cursor: expiring.nextCursor })).rejects.toMatchObject({
      status: 409,
      code: 'CURSOR_EXPIRED',
    });
  });

  it('marks a bounded source as partial instead of claiming inbox zero', async () => {
    brainStorage.getInboxLog.mockResolvedValue(
      Array.from({ length: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1 }, (_, i) => ({ id: `b${i}`, capturedText: `t${i}` }))
    );
    const queue = await buildQueue({ limit: 10 });
    expect(brainStorage.getInboxLog).toHaveBeenCalledWith({ status: 'needs_review', limit: REVIEW_QUEUE_SOURCE_READ_LIMIT + 1 });
    expect(queue.partial).toBe(true);
    expect(queue.total).toBeNull();
    expect(queue.totalsBySource.brain).toBeNull();
    expect(queue.sources.brain).toMatchObject({
      total: null,
      lowerBound: 100,
      truncation: true,
      availability: 'available',
      error: null,
    });
  });

  it('tags resolvable rows with an inline action verb, leaves no-clean-resolve sources without one', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify', capturedAt: '2026-06-03T10:00:00.000Z' }]);
    cosTaskStore.getCosApprovalView.mockResolvedValue({ awaitingApproval: [{ id: 'sys-1', description: 'approve me', priority: 'HIGH', createdAt: '2026-06-03T09:00:00.000Z' }] });
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 1, assistantTurnCount: 1 }]);
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{ id: 'disk:primary', type: 'disk', severity: 'critical', title: 'crit', detail: 'full', link: '/apps' }]);
    backup.getState.mockResolvedValue({ status: 'error', error: 'disk full' });
    const queue = await buildQueue();
    expect(queue.items.find(i => i.source === 'brain').action).toBe('Done');
    expect(queue.items.find(i => i.source === 'cos').action).toBe('Approve');
    // Ask "promote" needs a per-turn target choice (drill-down), and health
    // (live-computed) / backup (settings-driven retry) have no clean local
    // resolve — none of them carry an inline action. Backup rows are cleared
    // through Mark done, which records a revision-keyed triage marker.
    expect(queue.items.find(i => i.source === 'ask').action).toBeUndefined();
    expect(queue.items.find(i => i.source === 'health').action).toBeUndefined();
    expect(queue.items.find(i => i.source === 'backup').action).toBeUndefined();
  });

  it('attaches source-appropriate meta chips when the raw field is present', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify', source: 'voice', capturedAt: '2026-06-03T10:00:00.000Z' }]);
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 4, assistantTurnCount: 2 }]);
    cosTaskStore.getCosApprovalView.mockResolvedValue({ awaitingApproval: [{ id: 'sys-1', description: 'approve me', priority: 'MEDIUM', createdAt: '2026-06-03T09:00:00.000Z' }] });
    messageDrafts.listDrafts.mockResolvedValue([{ id: 'd1', status: 'draft', subject: 's', to: ['boss@example.com'], sendVia: 'gmail', updatedAt: '2026-06-03T08:00:00.000Z' }]);
    proactiveAlerts.generateNonProductAlerts.mockResolvedValue([{ id: 'system_resource:memory', type: 'system_resource', severity: 'critical', title: 'mem', detail: 'high', link: '/apps' }]);
    const queue = await buildQueue();
    expect(queue.items.find(i => i.source === 'brain').meta).toEqual({ captureSource: 'voice' });
    expect(queue.items.find(i => i.source === 'ask').meta).toEqual({ turnCount: 4 });
    expect(queue.items.find(i => i.source === 'cos').meta).toEqual({ priority: 'MEDIUM' });
    expect(queue.items.find(i => i.source === 'drafts').meta).toEqual({ recipient: 'boss@example.com', channel: 'gmail' });
    expect(queue.items.find(i => i.source === 'health').meta).toEqual({ alertType: 'system_resource' });
  });

  it('omits meta entirely when the raw fields are missing (no fabricated values)', async () => {
    // Brain entry with no `source`, draft with no recipient/channel — meta should
    // be absent, not an empty object.
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify', capturedAt: '2026-06-03T10:00:00.000Z' }]);
    messageDrafts.listDrafts.mockResolvedValue([{ id: 'd1', status: 'draft', subject: 's', to: [], updatedAt: '2026-06-03T08:00:00.000Z' }]);
    const queue = await buildQueue();
    expect(queue.items.find(i => i.source === 'brain').meta).toBeUndefined();
    expect(queue.items.find(i => i.source === 'drafts').meta).toBeUndefined();
  });

  it('drops an out-of-range cos priority rather than badge-ing it', async () => {
    cosTaskStore.getCosApprovalView.mockResolvedValue({ awaitingApproval: [{ id: 'sys-1', description: 'x', priority: 'URGENT', createdAt: '2026-06-03T09:00:00.000Z' }] });
    const queue = await buildQueue();
    expect(queue.items.find(i => i.source === 'cos').meta).toBeUndefined();
  });

  it('advertises Ask promote targets (brain/task) and no other source carries them', async () => {
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 1, assistantTurnCount: 1 }]);
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify', capturedAt: '2026-06-03T10:00:00.000Z' }]);
    const queue = await buildQueue();
    const ask = queue.items.find(i => i.source === 'ask');
    // No active goals → goal target is not offered and no picker options ride along.
    expect(ask.promoteTargets).toEqual(['brain', 'task']);
    expect(ask.goalOptions).toBeUndefined();
    expect(queue.items.find(i => i.source === 'brain').promoteTargets).toBeUndefined();
  });

  it('adds the goal target + active-goal options to Ask rows when goals exist', async () => {
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 1, assistantTurnCount: 1 }]);
    identity.getGoals.mockResolvedValue({
      goals: [
        { id: 'g1', title: 'Ship inbox zero', status: 'active' },
        { id: 'g2', title: 'Archived idea', status: 'archived' }, // filtered out (not active)
        { title: 'No id', status: 'active' }                       // filtered out (no id)
      ]
    });
    const queue = await buildQueue();
    const ask = queue.items.find(i => i.source === 'ask');
    expect(ask.promoteTargets).toEqual(['brain', 'task', 'goal']);
    expect(ask.goalOptions).toEqual([{ id: 'g1', title: 'Ship inbox zero' }]);
  });

  it('degrades to no goal target when the goal store fails', async () => {
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 1, assistantTurnCount: 1 }]);
    identity.getGoals.mockRejectedValue(new Error('goals unreadable'));
    const queue = await buildQueue();
    const ask = queue.items.find(i => i.source === 'ask');
    // Ask still surfaces; just without the goal option.
    expect(ask.promoteTargets).toEqual(['brain', 'task']);
    expect(ask.goalOptions).toBeUndefined();
  });

  it('skips malformed goal entries without sinking the whole queue', async () => {
    askConversations.listConversations.mockResolvedValue([{ id: 'a1', title: 'promote me', promoted: false, turnCount: 1, assistantTurnCount: 1 }]);
    // A null / non-object entry must not throw synchronously in the filter —
    // that would run before the per-producer catch and sink every source.
    identity.getGoals.mockResolvedValue({ goals: [null, 'bogus', { id: 'g1', title: 'Real goal', status: 'active' }] });
    const queue = await buildQueue();
    const ask = queue.items.find(i => i.source === 'ask');
    expect(ask).toBeTruthy();
    expect(ask.promoteTargets).toEqual(['brain', 'task', 'goal']);
    expect(ask.goalOptions).toEqual([{ id: 'g1', title: 'Real goal' }]);
  });
});

describe('reviewQueue triage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEmpty();
    __resetAlertsCache();
    __resetQueueSnapshots();
  });

  afterEach(() => {
    __resetQueueSnapshots();
    vi.useRealTimers();
  });

  it('emits one payload-free invalidation at snooze expiry and the next local day without periodic reads', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T23:58:00.000Z'));
    userTimezone.getUserTimezone.mockResolvedValue('UTC');
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'brain.classify:b1', occurrence: '', revision: 'revision-1',
      snoozedUntil: '2026-09-20T23:59:00.000Z', dismissed: false, deliveryGeneration: 0,
    }]);
    await buildQueue({ query: { view: 'today' } });
    await buildQueue({ query: { view: 'today' } });
    const reads = reviewQueueTriageStore.listReviewQueueTriage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reviewService.reviewEvents.emit).toHaveBeenCalledExactlyOnceWith('queue:changed');
    expect(reviewQueueTriageStore.listReviewQueueTriage).toHaveBeenCalledTimes(reads);
    // The reconciling consumer read arms the next deadline, local midnight.
    await buildQueue({ query: { view: 'today' } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reviewService.reviewEvents.emit).toHaveBeenCalledTimes(2);
  });

  it('hides a snoozed row until the injected expiry, then shows it again', async () => {
    const now = Date.parse('2026-09-20T10:00:00.000Z');
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify', capturedAt: 'revision-1' }]);
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'brain.classify:b1',
      occurrence: '',
      revision: 'revision-1',
      snoozedUntil: '2026-09-20T11:00:00.000Z',
    }]);

    const hidden = await buildQueue({ now: new Date(now) });
    expect(hidden.items).toEqual([]);
    expect(hidden.counts.total).toBe(0);

    const visible = await buildQueue({ now: new Date('2026-09-20T11:00:00.000Z') });
    expect(visible.items.map((item) => item.id)).toEqual(['brain:b1']);

    const snoozedView = await buildQueue({
      query: { view: 'snoozed' },
      now: new Date(now),
    });
    expect(snoozedView.items.map((item) => item.id)).toEqual(['brain:b1']);
    expect(snoozedView.items[0].triageOperations).toEqual([
      { id: 'unsnooze', label: 'Unsnooze', available: true },
    ]);
  });

  it('keys presentation state by occurrence and revision instead of source id alone', () => {
    const item = {
      id: 'thread:one',
      source: 'threads',
      sourceRef: 'one',
      actionKind: 'brain.thread',
      occurrence: 'morning',
      revision: 'revision-1',
      isRecommendation: false,
    };
    const identity = queueActionIdentity(item);
    const state = {
      ...identity,
      snoozedUntil: '2026-09-20T11:00:00.000Z',
    };

    expect(applyQueueTriage([item], [state], new Date('2026-09-20T10:00:00.000Z'))).toEqual([]);
    expect(applyQueueTriage([
      { ...item, occurrence: 'evening' },
    ], [state], new Date('2026-09-20T10:00:00.000Z'))).toHaveLength(1);
  });

  it('does not advertise triage controls for history, terminal, or unavailable rows', () => {
    const rows = applyQueueTriage([
      { id: 'history:h1', source: 'history', isRecommendation: false },
      { id: 'threads:t1', source: 'threads', meta: { localStatus: 'done' }, isRecommendation: false },
      { id: 'todo:t1', source: 'todo', meta: { status: 'completed' }, isRecommendation: false },
      { id: 'media:m1', source: 'media', availability: 'unavailable', available: false, isRecommendation: false },
    ]);

    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.triageOperations.length === 0)).toBe(true);
  });

  it('revalidates capabilities before allowing an optional dismissal', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'required' }]);

    await expect(triageQueueItem('brain:b1', 'dismiss')).rejects.toMatchObject({
      status: 400,
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).not.toHaveBeenCalled();

    askConversations.listConversations.mockResolvedValue([{
      id: 'a1', title: 'optional', promoted: false, assistantTurnCount: 1, updatedAt: 'revision-1',
    }]);
    await expect(triageQueueItem('ask:a1', 'dismiss')).resolves.toMatchObject({
      id: 'ask:a1', operation: 'dismiss', triaged: true,
    });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'ask.promote:a1',
      revision: 'revision-1',
      dismissed: true,
    }));
  });

  it('reads only the direct producer for direct IDs and loads goals only for Ask', async () => {
    askConversations.listConversations.mockResolvedValue([{
      id: 'a1', title: 'Optional', promoted: false, assistantTurnCount: 1,
    }]);

    await expect(triageQueueItem('brain:missing', 'unsnooze')).rejects.toMatchObject({
      status: 404, code: 'NOT_FOUND',
    });
    expect(brainStorage.getInboxLog).toHaveBeenCalledOnce();
    expect(askConversations.listConversations).not.toHaveBeenCalled();
    expect(identity.getGoals).not.toHaveBeenCalled();
    expect(reviewService.getItems).not.toHaveBeenCalled();
    expect(proactiveAlerts.generateNonProductAlerts).not.toHaveBeenCalled();

    await expect(triageQueueItem('ask:a1', 'dismiss')).resolves.toMatchObject({ triaged: true });
    expect(identity.getGoals).toHaveBeenCalledOnce();
    expect(brainStorage.getInboxLog).toHaveBeenCalledOnce();
  });

  it.each([
    ['cos', 'task_approval', { taskId: 'target' }, '/cos/tasks', 'task.approval'],
  ])('gathers the adapter producers for %s IDs', async (source, type, metadata, link, actionKind) => {
    notifications.getNotifications.mockResolvedValue([{ id: 'record', type, metadata, link }]);

    await expect(triageQueueItem(`${source}:target`, 'unsnooze')).resolves.toMatchObject({ triaged: true });
    expect(reviewService.getItems).toHaveBeenCalledExactlyOnceWith({ status: 'pending', matches: expect.any(Function) });
    expect(notifications.getNotifications).toHaveBeenCalledOnce();
    expect(cosTaskStore.getCosApprovalView).toHaveBeenCalledTimes(source === 'cos' ? 1 : 0);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: `${actionKind}:target`,
    }));
    expect(brainStorage.getInboxLog).not.toHaveBeenCalled();
    expect(identity.getGoals).not.toHaveBeenCalled();
  });

  it.each([
    ['media', 'mind_render_proposal', { proposalId: 'mp-1' }, 'media.render-proposal', 'mp-1'],
    ['browser-tab', 'browser_help_request', { targetId: 'TAB1' }, 'browser.help-request', 'TAB1'],
    ['cos-job', 'agent_warning', { kind: 'autonomous-job-incident', incidentId: 'inc-1', jobId: 'job-1' }, 'cos.job-incident', 'inc-1'],
    ['ci-rules', 'required_ci_migration', { revision: 'rev-1' }, 'github.required-ci-migration', 'rev-1'],
  ])('snoozes and unsnoozes %s rows without a 404', async (source, type, metadata, actionKind, rawId) => {
    notifications.getNotifications.mockResolvedValue([{ id: 'record', type, metadata, link: '/example', title: 'Needs you' }]);
    const now = new Date('2026-09-20T10:00:00.000Z');

    await expect(triageQueueItem(`${source}:${rawId}`, 'snooze', {
      snoozedUntil: '2026-09-20T11:00:00.000Z',
    }, { now })).resolves.toMatchObject({ triaged: true, triage: { snoozedUntil: '2026-09-20T11:00:00.000Z' } });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenLastCalledWith(expect.objectContaining({
      actionKey: `${actionKind}:${rawId}`,
      snoozedUntil: '2026-09-20T11:00:00.000Z',
    }));

    await expect(triageQueueItem(`${source}:${rawId}`, 'unsnooze')).resolves.toMatchObject({ triaged: true });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenLastCalledWith(expect.objectContaining({
      actionKey: `${actionKind}:${rawId}`,
    }));
  });

  it.each([
    ['cos-job', 'agent_warning', { kind: 'autonomous-job-incident', incidentId: 'inc-1', jobId: 'job-1' }, 'cos.job-incident', 'inc-1'],
    ['ci-rules', 'required_ci_migration', { revision: 'rev-1' }, 'github.required-ci-migration', 'rev-1'],
  ])('marks a %s row done through triage with the observed revision', async (source, type, metadata, actionKind, rawId) => {
    notifications.getNotifications.mockResolvedValue([{ id: 'record', type, metadata, link: '/example', title: 'Needs you' }]);
    const [item] = (await readQueueResponse()).items;
    expect(item.id).toBe(`${source}:${rawId}`);
    expect(item.triageOperations).toContainEqual({ id: 'mark-done', label: 'Mark done', available: true });

    await expect(triageQueueItem(item.id, 'mark-done', {
      observed: { occurrence: item.occurrence, revision: item.revision },
    })).resolves.toMatchObject({ triaged: true, triage: { dismissed: true } });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenLastCalledWith(expect.objectContaining({
      actionKey: `${actionKind}:${rawId}`,
      dismissed: true,
    }));
  });

  it('resolves a triage target for every notification action source and cos-job', async () => {
    const cases = [
      ...Object.entries(NOTIFICATION_ACTION_POLICY).map(([type, policy]) => ({
        source: policy.actionSource,
        rawId: policy.compoundReference ? 'ref:ref' : 'ref',
        notification: {
          type,
          metadata: Object.fromEntries(policy.referenceFields.map((field) => [field, 'ref'])),
        },
      })),
      {
        source: 'cos-job',
        rawId: 'ref',
        notification: { type: 'agent_warning', metadata: { kind: 'autonomous-job-incident', incidentId: 'ref', jobId: 'job' } },
      },
    ];

    for (const { source, rawId, notification } of cases) {
      notifications.getNotifications.mockResolvedValue([{ id: 'record', title: 'Needs you', link: '/example', ...notification }]);
      await expect(triageQueueItem(`${source}:${rawId}`, 'unsnooze'), source).resolves.toMatchObject({ triaged: true });
    }
  });

  it('rejects a triage mutation when the owning source read is unavailable', async () => {
    brainStorage.getInboxLog.mockRejectedValue(new Error('inbox unavailable'));

    await expect(triageQueueItem('brain:b1', 'snooze', {
      snoozedUntil: '2026-09-20T11:00:00.000Z',
    }, { now: new Date('2026-09-20T10:00:00.000Z') })).rejects.toMatchObject({ status: 503, code: 'SOURCE_UNAVAILABLE' });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).not.toHaveBeenCalled();
  });

  it.each([
    ['review', reviewService.getItems],
    ['notifications', notifications.getNotifications],
  ])('returns 503 for a missing adapted row when the %s producer fails', async (_source, read) => {
    read.mockRejectedValue(new Error('producer unavailable'));

    await expect(triageQueueItem('memory:missing', 'unsnooze')).rejects.toMatchObject({
      status: 503, code: 'SOURCE_UNAVAILABLE',
    });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalled();
  });

  it('triages an adapted row found by a healthy producer during a backing source outage', async () => {
    reviewService.getItems.mockRejectedValue(new Error('review unavailable'));
    notifications.getNotifications.mockResolvedValue([{
      id: 'record', type: 'task_approval', metadata: { taskId: 'target' }, link: '/cos/tasks',
    }]);

    await expect(triageQueueItem('cos:target', 'unsnooze')).resolves.toMatchObject({ triaged: true });
  });

  it('arms snooze expiry without a queue read and preserves it when another row is snoozed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T10:00:00.000Z'));
    brainStorage.getInboxLog.mockResolvedValue([
      { id: 'b1', capturedText: 'first' },
      { id: 'b2', capturedText: 'second' },
    ]);
    await triageQueueItem('brain:b1', 'snooze', { snoozedUntil: '2026-09-20T10:01:00.000Z' });
    await triageQueueItem('brain:b2', 'snooze', { snoozedUntil: '2026-09-20T10:02:00.000Z' });

    await vi.advanceTimersByTimeAsync(59_999);
    expect(reviewService.reviewEvents.emit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reviewService.reviewEvents.emit).toHaveBeenCalledExactlyOnceWith('queue:changed');
  });

  it('persists a future snooze without invoking the source completion primitive', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'required', capturedAt: 'revision-1' }]);

    await expect(triageQueueItem('brain:b1', 'snooze', {
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    }, { now: new Date('2026-09-20T10:00:00.000Z') })).resolves.toMatchObject({ id: 'brain:b1', operation: 'snooze', triaged: true });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'brain.classify:b1',
      revision: 'revision-1',
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    }));
    expect(brain.markInboxDone).not.toHaveBeenCalled();
  });

  it('rejects an effectively permanent snooze window', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'required' }]);

    await expect(triageQueueItem('brain:b1', 'snooze', {
      snoozedUntil: '2099-01-01T00:00:00.000Z',
    }, { now: new Date('2026-09-20T10:00:00.000Z') })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(reviewQueueTriageStore.upsertReviewQueueTriage).not.toHaveBeenCalled();
  });

  it('clears a stored snooze through the explicit unsnooze operation', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'required', capturedAt: 'revision-1' }]);
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'brain.classify:b1',
      occurrence: '',
      revision: 'revision-1',
      snoozedUntil: '2099-01-01T00:00:00.000Z',
    }]);

    await expect(triageQueueItem('brain:b1', 'unsnooze')).resolves.toMatchObject({
      id: 'brain:b1',
      operation: 'unsnooze',
      triaged: true,
      triage: { snoozedUntil: null },
    });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'brain.classify:b1',
      revision: 'revision-1',
    }));
  });

  it('invalidates a pagination snapshot after a triage mutation', async () => {
    brainStorage.getInboxLog.mockResolvedValue([
      { id: 'b1', capturedText: 'first' },
      { id: 'b2', capturedText: 'second' },
    ]);
    const first = await buildQueue({ limit: 1 });
    expect(first.nextCursor).toBeTruthy();

    await triageQueueItem('brain:b1', 'snooze', {
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    }, { now: new Date('2026-09-20T10:00:00.000Z') });

    await expect(buildQueue({ limit: 1, cursor: first.nextCursor })).rejects.toMatchObject({
      status: 409,
      code: 'CURSOR_EXPIRED',
    });
  });

  it.each([
    ['resolve', () => resolveQueueItem('brain:b1')],
    ['complete', () => resolveQueueItem('todo:todo-1', 'complete')],
    ['promote', () => promoteAskQueueItem('ask:a1', 'brain')],
  ])('invalidates an active cursor after %s', async (_operation, mutate) => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'classify' }]);
    brain.markInboxDone.mockResolvedValue({ id: 'b1' });
    storedItems.mockReturnValue([{ id: 'todo-1', type: 'todo', status: 'pending', title: 'Follow up' }]);
    askConversations.listConversations.mockResolvedValue([{
      id: 'a1', title: 'Optional', promoted: false, assistantTurnCount: 1,
    }]);
    askPromote.promoteLatestAssistantTurn.mockResolvedValue({ target: 'brain', ref: { type: 'brain', id: 'note-1' } });
    const first = await buildQueue({ limit: 1 });
    expect(first.nextCursor).toBeTruthy();

    await mutate();

    await expect(buildQueue({ cursor: first.nextCursor })).rejects.toMatchObject({
      status: 409, code: 'CURSOR_EXPIRED',
    });
  });

  it('removes an expired unused marker during projection', async () => {
    brainStorage.getInboxLog.mockResolvedValue([{ id: 'b1', capturedText: 'required', capturedAt: 'revision-1' }]);
    const marker = {
      actionKey: 'brain.classify:b1',
      occurrence: '',
      revision: 'revision-1',
      snoozedUntil: '2026-09-20T09:00:00.000Z',
      dismissed: false,
      deliveryGeneration: 0,
    };
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([marker]);

    const queue = await buildQueue({ now: new Date('2026-09-20T10:00:00.000Z') });
    expect(queue.items.map((item) => item.id)).toEqual(['brain:b1']);
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(marker);
  });
});

describe('reviewQueue.promoteAskQueueItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('promotes the latest assistant turn to brain via the shared promote helper', async () => {
    askPromote.promoteLatestAssistantTurn.mockResolvedValue({ target: 'brain', ref: { type: 'brain', id: 'note-1' } });
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'ask.promote:conv-1',
      revision: 'revision-1',
      dismissed: true,
    }]);
    const result = await promoteAskQueueItem('ask:conv-1', 'brain');
    expect(askPromote.promoteLatestAssistantTurn).toHaveBeenCalledWith({ conversationId: 'conv-1', target: 'brain', goalId: undefined });
    expect(result).toMatchObject({ source: 'ask', id: 'ask:conv-1', promoted: true, target: 'brain', ref: { type: 'brain', id: 'note-1' } });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'ask.promote:conv-1',
    }));
  });

  it('promotes to task target', async () => {
    askPromote.promoteLatestAssistantTurn.mockResolvedValue({ target: 'task', ref: { type: 'task', id: 't-1' } });
    await promoteAskQueueItem('ask:conv-2', 'task');
    expect(askPromote.promoteLatestAssistantTurn).toHaveBeenCalledWith({ conversationId: 'conv-2', target: 'task', goalId: undefined });
  });

  it('promotes to a goal target with the supplied goalId', async () => {
    askPromote.promoteLatestAssistantTurn.mockResolvedValue({ target: 'goal', ref: { type: 'goal', id: 'g1', entryId: 'e1' } });
    const result = await promoteAskQueueItem('ask:conv-9', 'goal', 'g1');
    expect(askPromote.promoteLatestAssistantTurn).toHaveBeenCalledWith({ conversationId: 'conv-9', target: 'goal', goalId: 'g1' });
    expect(result).toMatchObject({ source: 'ask', id: 'ask:conv-9', promoted: true, target: 'goal' });
  });

  it('rejects a goal target with no goalId (400) before touching the helper', async () => {
    await expect(promoteAskQueueItem('ask:conv-1', 'goal')).rejects.toMatchObject({ status: 400 });
    expect(askPromote.promoteLatestAssistantTurn).not.toHaveBeenCalled();
  });

  it('rejects a non-ask row with a 400', async () => {
    await expect(promoteAskQueueItem('brain:b1', 'brain')).rejects.toMatchObject({ status: 400 });
    expect(askPromote.promoteLatestAssistantTurn).not.toHaveBeenCalled();
  });

  it('rejects a genuinely unsupported target with a 400', async () => {
    await expect(promoteAskQueueItem('ask:conv-1', 'calendar')).rejects.toMatchObject({ status: 400 });
    expect(askPromote.promoteLatestAssistantTurn).not.toHaveBeenCalled();
  });

  it('propagates the 404 when no assistant turn exists', async () => {
    const err = new Error('Conversation has no assistant answer to promote');
    err.status = 404;
    askPromote.promoteLatestAssistantTurn.mockRejectedValue(err);
    await expect(promoteAskQueueItem('ask:conv-3', 'brain')).rejects.toMatchObject({ status: 404 });
  });
});

describe('the daily Brain question', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEmpty();
    brainQuestion.getDailyQuestion.mockResolvedValue({
      id: 'match:idea-1:music-video:mv-1', since: '2025-01-01T00:00:00.000Z', title: 'Did “Keeper” become “Harbor”?', summary: 'The names match',
      link: { to: '/music-video/mv-1', label: 'Open it' }, answers: [{ id: 'link', label: 'Link' }, { id: 'not-this', label: 'Not this' }],
    });
  });

  it('is one optional row with its answers, and an answer reaches the question by its full id', async () => {
    const { items } = await readQueueResponse();
    expect(items).toEqual([expect.objectContaining({
      id: 'brain-question:match:idea-1:music-video:mv-1', required: false, isRecommendation: true, drillTo: '/music-video/mv-1', drillLabel: 'Open it',
      operations: [{ id: 'link', label: 'Link', available: true }, { id: 'not-this', label: 'Not this', available: true }],
    })]);
    brainQuestion.answerQuestion.mockResolvedValue({ id: 'idea-1' });
    const response = await request(app).post('/api/review/queue/resolve').send({ id: items[0].id, operation: 'not-this' });
    expect(response.status).toBe(200);
    expect(brainQuestion.answerQuestion).toHaveBeenCalledWith('match:idea-1:music-video:mv-1', 'not-this');
  });

  it('keeps the snooze of a question that left the queue, because it decides when the question returns', async () => {
    const [item] = (await readQueueResponse()).items;
    const snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();
    await request(app).post('/api/review/queue/triage').send({ id: item.id, operation: 'snooze', snoozedUntil });
    const stored = reviewQueueTriageStore.upsertReviewQueueTriage.mock.calls[0][0];
    expect(stored).toMatchObject({ actionKey: 'brain.question:match:idea-1:music-video:mv-1', occurrence: null, revision: null });
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([stored]);
    brainQuestion.getDailyQuestion.mockResolvedValue(null);
    await buildQueue({ query: { view: 'all' } });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalled();
  });
});

describe('reviewQueue.resolveQueueItem', () => {
  it('marks only the chosen Mind render proposal reviewed', async () => {
    const row = (kind, id) => ({
      id, type: 'mind_render_proposal', metadata: { proposalId: `${kind}:asset` },
      link: '/media/image', title: 'A render to review',
    });
    const image = row('image', 'one'), video = row('video', 'two');
    notifications.getNotifications.mockResolvedValue([image, video]);
    await expect(resolveQueueItem('media:image:asset', 'complete')).resolves.toMatchObject({ resolved: true });
    const [[matches]] = notifications.completeNotificationActions.mock.calls;
    expect([image, video].filter(matches)).toEqual([image]);
  });

  it('marks the help request of only the chosen browser tab done', async () => {
    const row = (targetId) => ({ id: targetId, type: 'browser_help_request', metadata: { targetId }, link: `/browser/live/${targetId}`, title: 'Needs you' });
    const rows = [row('TAB1'), row('TAB2')];
    notifications.getNotifications.mockResolvedValue(rows);
    await expect(resolveQueueItem('browser-tab:TAB1', 'complete')).resolves.toMatchObject({ resolved: true });
    const [matches] = notifications.completeNotificationActions.mock.lastCall;
    expect(rows.filter(matches)).toEqual([rows[0]]);
    await expect(resolveQueueItem('browser-tab:TAB9', 'complete')).rejects.toMatchObject({ status: 404 });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('dispatches brain rows to markInboxDone', async () => {
    brain.markInboxDone.mockResolvedValue({ id: 'b1', status: 'done' });
    reviewQueueTriageStore.listReviewQueueTriage.mockResolvedValue([{
      actionKey: 'brain.classify:b1',
      revision: 'revision-1',
      snoozedUntil: '2026-09-27T10:00:00.000Z',
    }]);
    const result = await resolveQueueItem('brain:b1');
    expect(brain.markInboxDone).toHaveBeenCalledWith('b1');
    expect(result).toMatchObject({ source: 'brain', id: 'brain:b1', resolved: true });
    expect(reviewQueueTriageStore.removeReviewQueueTriage).toHaveBeenCalledWith(expect.objectContaining({
      actionKey: 'brain.classify:b1',
    }));
  });

  it('approves and rejects memory rows through memoryBackend', async () => {
    memoryService.approveMemory.mockResolvedValue({ success: true, id: 'mem-1' });
    memoryService.rejectMemory.mockResolvedValue({ success: true, id: 'mem-2' });

    await expect(resolveQueueItem('memory:mem-1', 'approve')).resolves.toMatchObject({
      source: 'memory',
      id: 'memory:mem-1',
      operation: 'approve',
      resolved: true,
    });
    expect(memoryService.approveMemory).toHaveBeenCalledWith('mem-1');

    await expect(resolveQueueItem('memory:mem-2', 'reject')).resolves.toMatchObject({
      source: 'memory',
      id: 'memory:mem-2',
      operation: 'reject',
      resolved: true,
    });
    expect(memoryService.rejectMemory).toHaveBeenCalledWith('mem-2');
  });

  it('propagates Mind-owned 409 errors on memory approve and reject without clearing projections', async () => {
    const mindOwnedError = Object.assign(new Error('Only the Persistent Mind may change its memories'), {
      status: 409,
      code: 'MIND_MEMORY_OWNED_BY_MIND',
    });
    memoryService.approveMemory.mockRejectedValue(mindOwnedError);
    memoryService.rejectMemory.mockRejectedValue(mindOwnedError);

    await expect(resolveQueueItem('memory:mind-1', 'approve')).rejects.toMatchObject({
      status: 409,
      code: 'MIND_MEMORY_OWNED_BY_MIND',
    });
    await expect(resolveQueueItem('memory:mind-1', 'reject')).rejects.toMatchObject({
      status: 409,
      code: 'MIND_MEMORY_OWNED_BY_MIND',
    });
    expect(reviewService.dismissByReferenceId).not.toHaveBeenCalled();
    expect(notifications.removeByMetadata).not.toHaveBeenCalled();
    expect(reviewQueueTriageStore.removeReviewQueueTriage).not.toHaveBeenCalled();
  });

  it('treats rejecting an already-deleted memory as resolved and clears its stale projections', async () => {
    memoryService.rejectMemory.mockResolvedValue({ success: false, error: 'Memory not found' });
    reviewService.dismissByReferenceId.mockResolvedValue(undefined);
    notifications.removeByMetadata.mockResolvedValue(undefined);
    const result = await resolveQueueItem('memory:gone-1', 'reject');
    expect(result).toMatchObject({ source: 'memory', operation: 'reject', resolved: true });
    expect(reviewService.dismissByReferenceId).toHaveBeenCalledWith('gone-1');
    expect(notifications.removeByMetadata).toHaveBeenCalledWith('memoryId', 'gone-1');
  });

  it('keeps approving an already-deleted memory a 404 while still clearing its stale rows', async () => {
    memoryService.approveMemory.mockResolvedValue({ success: false, error: 'Memory not found' });
    reviewService.dismissByReferenceId.mockResolvedValue(undefined);
    notifications.removeByMetadata.mockResolvedValue(undefined);
    await expect(resolveQueueItem('memory:gone-2', 'approve')).rejects.toMatchObject({ status: 404 });
    expect(reviewService.dismissByReferenceId).toHaveBeenCalledWith('gone-2');
  });

  it('dispatches draft rows to approveDraft', async () => {
    messageDrafts.approveDraft.mockResolvedValue({ id: 'd1', status: 'approved' });
    await resolveQueueItem('drafts:d1');
    expect(messageDrafts.approveDraft).toHaveBeenCalledWith('d1');
  });

  it('completes and reopens Brain commitments through the locked Brain store', async () => {
    brainStorage.updateWith.mockImplementation(async (type, id, mutate) => {
      expect(type).toBe('threads');
      expect(id).toBe('thread-1');
      return { id, ...(await mutate({ id, status: 'open', externalState: 'open' })) };
    });

    await expect(resolveQueueItem('threads:thread-1', 'complete')).resolves.toMatchObject({
      source: 'threads', operation: 'complete', resolved: true,
    });
    await expect(resolveQueueItem('threads:thread-1', 'reopen')).resolves.toMatchObject({
      source: 'threads', operation: 'reopen', resolved: true,
    });
    expect(brainStorage.updateWith).toHaveBeenCalledTimes(2);
  });

  it('completes and reopens manual todo rows without using generic Review completion', async () => {
    await expect(resolveQueueItem('todo:todo-1', 'complete')).resolves.toMatchObject({
      source: 'todo', operation: 'complete', resolved: true,
    });
    await expect(resolveQueueItem('todo:todo-1', 'reopen')).resolves.toMatchObject({
      source: 'todo', operation: 'reopen', resolved: true,
    });
    expect(reviewService.completeItem).toHaveBeenCalledWith('todo-1');
    expect(reviewService.reopenItem).toHaveBeenCalledWith('todo-1');
  });

  it('dispatches explicit source operations through the owning service', async () => {
    cosTaskStore.approveTask.mockResolvedValue({ id: 'sys-1', approvalRequired: false });
    const result = await resolveQueueItem('cos:sys-1', 'approve');
    expect(cosTaskStore.approveTask).toHaveBeenCalledWith('sys-1');
    expect(reviewService.dismissByReferenceId).toHaveBeenCalledWith('sys-1');
    expect(result).toMatchObject({ source: 'cos', id: 'cos:sys-1', operation: 'approve', resolved: true });
  });

  it('keeps a successful CoS approval successful when legacy cleanup fails', async () => {
    cosTaskStore.approveTask.mockResolvedValue({ id: 'sys-1', approvalRequired: false });
    reviewService.dismissByReferenceId.mockRejectedValueOnce(new Error('review store down'));

    await expect(resolveQueueItem('cos:sys-1', 'approve')).resolves.toMatchObject({
      source: 'cos',
      operation: 'approve',
      resolved: true,
    });
  });

  it('preserves colons in the raw id (splits on the first only)', async () => {
    brain.markInboxDone.mockResolvedValue({ id: 'b:1:2', status: 'done' });
    await resolveQueueItem('brain:b:1:2');
    expect(brain.markInboxDone).toHaveBeenCalledWith('b:1:2');
  });

  it('rejects sources without an inline resolve (ask/health) and unknown sources with a 400', async () => {
    await expect(resolveQueueItem('ask:a1')).rejects.toMatchObject({ status: 400 });
    await expect(resolveQueueItem('health:x')).rejects.toMatchObject({ status: 400 });
    await expect(resolveQueueItem('nope:x')).rejects.toMatchObject({ status: 400 });
  });

  it('surfaces a 404 when the primitive returns null (record gone)', async () => {
    brain.markInboxDone.mockResolvedValue(null);
    await expect(resolveQueueItem('brain:missing')).rejects.toMatchObject({ status: 404 });
  });

  it('maps a CoS approve {error} result to a 409', async () => {
    cosTaskStore.approveTask.mockResolvedValue({ error: 'Task does not require approval' });
    await expect(resolveQueueItem('cos:sys-1')).rejects.toMatchObject({ status: 409 });
  });

  it('resolves a plan-question hold by retiring its notification, not just the stored item', async () => {
    reviewService.dismissByReferenceId.mockResolvedValue([]);
    notifications.getNotifications.mockResolvedValue([
      { id: 'plan-notification', type: 'plan_question', metadata: { agentId: 'agent-1' } },
      { id: 'other-notification', type: 'plan_question', metadata: { agentId: 'other-agent' } },
    ]);

    await expect(resolveQueueItem('plan:agent-1', 'complete')).resolves.toMatchObject({ resolved: true });

    const [matches] = notifications.completeNotificationActions.mock.lastCall;
    expect(matches({ type: 'plan_question', metadata: { agentId: 'agent-1' } })).toBe(true);
    expect(matches({ type: 'plan_question', metadata: { agentId: 'other-agent' } })).toBe(false);
  });

  it('resolves an autopilot-paused hold keyed on its compound seriesId:runId reference', async () => {
    reviewService.dismissByReferenceId.mockResolvedValue([]);
    notifications.getNotifications.mockResolvedValue([
      { id: 'pause-notification', type: 'autopilot_paused', metadata: { autopilotPauseSeriesId: 'series-1', runId: 'run-1' } },
    ]);

    await resolveQueueItem('autopilot:series-1:run-1', 'complete');

    expect(reviewService.dismissByReferenceId).toHaveBeenCalledWith('series-1:run-1');
    expect(notifications.completeNotificationActions).toHaveBeenCalledOnce();
  });

  it('resolves a content-review hold from its stored review item', async () => {
    reviewService.dismissByReferenceId.mockResolvedValue([{ id: 'review-2', status: 'dismissed' }]);
    notifications.getNotifications.mockResolvedValue([]);

    await expect(resolveQueueItem('content:malware-scan:report-1', 'complete')).resolves.toMatchObject({ resolved: true });
    expect(reviewService.dismissByReferenceId).toHaveBeenCalledWith('malware-scan:report-1');
  });

  it('404s a source-owned hold complete when nothing matches (already resolved elsewhere)', async () => {
    reviewService.dismissByReferenceId.mockResolvedValue([]);
    notifications.getNotifications.mockResolvedValue([]);

    await expect(resolveQueueItem('content:gone', 'complete')).rejects.toMatchObject({ status: 404 });
  });

  it('resolves a stored record by its own id', async () => {
    reviewService.resolveStoredItem.mockResolvedValue({ id: 'legacy-1', status: 'dismissed' });

    await expect(resolveQueueItem('review:legacy-1', 'complete')).resolves.toMatchObject({
      source: 'review', operation: 'complete', resolved: true,
    });
    expect(reviewService.resolveStoredItem).toHaveBeenCalledWith('legacy-1');
  });
});


it('surfaces source watch changes with the matched rule, link and mark-seen operation', async () => {
  const id = 'a'.repeat(64);
  sourceWatches.listSourceWatchAlerts.mockResolvedValueOnce([{
    id, title: 'New feed item', text: 'Version 2.1', rule: 'version 2.',
    url: 'https://example.com/release', timestamp: '2026-05-01T00:00:00.000Z', before: null,
  }]);
  const { items } = await buildQueue();
  expect(items).toContainEqual(expect.objectContaining({
    id: `watch:${id}`, actionKind: 'watch_alert', action: 'Mark seen',
    summary: 'Matched “version 2.” · Version 2.1',
    sourceWatchChange: { url: 'https://example.com/release', before: null },
  }));
  sourceWatches.dismissSourceWatchAlert.mockResolvedValueOnce({ dismissed: true });
  await expect(resolveQueueItem(`watch:${id}`)).resolves.toMatchObject({ resolved: true });
  expect(sourceWatches.dismissSourceWatchAlert).toHaveBeenCalledWith(id);
});

it('points at everything new in the Ideas feed with one optional row, and none when nothing is new', async () => {
  const ideaRows = async () => (await buildQueue()).items.filter((item) => item.source === 'ideas');
  expect(await ideaRows()).toEqual([]);
  // The evening of January 4 for the user: dismissed then, the row is back with the set of the next morning.
  userTimezone.getUserTimezone.mockResolvedValue('America/Los_Angeles');
  ideasFeed.readNewSketches.mockResolvedValue({ count: 6, newest_at: new Date('2026-01-05T06:00:00Z') });
  expect(await ideaRows()).toEqual([expect.objectContaining({
    id: 'ideas:new', title: '6 new ideas', required: false, isRecommendation: true,
    occurrence: '2026-01-04', drillTo: '/creative-commission', operations: [],
    triageOperations: expect.arrayContaining([expect.objectContaining({ id: 'dismiss' })]),
  })]);
});

it('shows only the newest actionable incident per system task with an agent handoff, not a mutation', async () => {
  const notice = (incidentId, link, timestamp) => ({
    id: incidentId, type: 'agent_warning', title: 'Projection needs attention', link, timestamp,
    metadata: { kind: 'autonomous-job-incident', jobId: 'job-example', incidentId },
  });
  notifications.getNotifications.mockResolvedValue([
    notice('new-incident', '/eidoverse', '2026-12-05T03:00:00Z'),
    notice('old-incident', '/cos/jobs', '2026-12-05T02:00:00Z'),
  ]);
  const result = await buildQueue();
  const incidents = result.items.filter(row => row.actionKind === 'cos.job-incident');
  expect(incidents).toEqual([expect.objectContaining({
    id: 'cos-job:new-incident', required: true, drillTo: '/eidoverse', operations: [],
    investigation: expect.objectContaining({ label: 'Resolve with agent', description: 'Resolve scheduled task incident new-incident' }),
  })]);
});

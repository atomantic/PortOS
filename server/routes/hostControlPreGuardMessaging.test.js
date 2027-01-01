import { EventEmitter } from 'node:events';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectAuthorizedWorkflows } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-messaging-authority-') }));
afterAll(cleanupTempDataRoots);

// Every write here is gated by the default-deny policy (#16018); the refusal and
// principal matrix live in services/authGate.test.js and server/test/guards/modules/hostControlCoverage.test.js.
// This suite proves each mounted router still runs behind the real gates for a
// local operator and a delegated agent session. The Messages and Review
// services are doubled so nothing reaches a browser tab or the draft store.
const auth = vi.hoisted(() => ({ enabled: false }));
const effects = vi.hoisted(() => ({
  approve: vi.fn(async (id) => ({ id, status: 'approved' })),
  update: vi.fn(async (id, changes) => ({ id, ...changes })),
  sendDraft: vi.fn(async () => ({ success: true })),
  requestUnsubscribe: vi.fn(async () => ({ status: 'requested' })),
  scheduleDraft: vi.fn(async (id, sendAt) => ({ id, status: 'approved', sendAt })),
  cancelDraftSend: vi.fn(async (id) => ({ id, status: 'approved' })),
  resolveQueueItem: vi.fn(async () => ({ resolved: true })),
}));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(), getSettings: vi.fn(async () => ({})), updateSettingsWith: vi.fn(),
}));
vi.mock('../services/messageDrafts.js', async (importOriginal) => ({
  ...await importOriginal(), approveDraft: effects.approve, updateDraft: effects.update, cancelDraftSend: effects.cancelDraftSend,
}));
vi.mock('../services/messageNewsletters.js', () => ({ requestUnsubscribe: effects.requestUnsubscribe }));
vi.mock('../services/messageSender.js', () => ({ sendDraft: effects.sendDraft, scheduleDraft: effects.scheduleDraft }));
// Service graphs the mounted routers import; their handlers are not reached.
vi.mock('../services/messageSync.js', () => ({}));
vi.mock('../services/messageAccounts.js', () => ({}));
vi.mock('../services/review.js', () => ({ reviewEvents: { emit: vi.fn() } }));
vi.mock('../services/reviewQueue.js', () => ({
  buildQueue: vi.fn(), MAX_REVIEW_QUEUE_SNOOZE_MS: 30 * 24 * 60 * 60 * 1000,
  resolveQueueItem: effects.resolveQueueItem, triageQueueItem: vi.fn(), promoteAskQueueItem: vi.fn(),
}));


const DRAFT = '22222222-2222-4222-8222-222222222222';
// One write per router: [method, path, body, effect, success status].
const workflows = [
  ['put', `/api/messages/drafts/${DRAFT}`, { subject: 'Example draft' }, effects.update, 200],
  ['delete', `/api/messages/drafts/${DRAFT}/schedule`, undefined, effects.cancelDraftSend, 200],
];
const operatorOnly = [
  ['post', `/api/messages/drafts/${DRAFT}/approve`, {}, effects.approve, 200],
  ['put', `/api/messages/drafts/${DRAFT}`, { status: 'approved' }, effects.update, 200],
  ['post', `/api/messages/drafts/${DRAFT}/send`, {}, effects.sendDraft, 200],
  ['post', '/api/messages/newsletters/unsubscribe', { accountId: DRAFT, listKey: 'list:news.example.com', messageId: 'example' }, effects.requestUnsubscribe, 200],
  ['put', `/api/messages/drafts/${DRAFT}/schedule`, { sendAt: '2027-03-14T12:00:00.000Z' }, effects.scheduleDraft, 200],
  ['post', '/api/review/queue/resolve', { id: `drafts:${DRAFT}` }, effects.resolveQueueItem, 200],
];

const mounts = [
  ['/api/messages', (await import('./messages.js')).default],
  ['/api/review', (await import('./review.js')).default],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('Messages and Review routers behind the default-deny gate (#16114)', () => {
  it('delegates draft edits while requiring the operator to approve, send or choose a send time', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows, operatorOnly });
    expect(effects.approve).toHaveBeenLastCalledWith(DRAFT, expect.any(Function));
    expect(effects.resolveQueueItem).toHaveBeenLastCalledWith(`drafts:${DRAFT}`);
  });
});

// The standing notification against the real brain and the real notification store, both in a temporary data
// folder. Only the model answer and the clock-free environment around it are fakes.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const h = vi.hoisted(() => ({ answer: null, mode: 'execute' }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('capture-review-'),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'instance-a', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../provider/providers.js', () => ({
  getActiveProvider: async () => ({ id: 'example', type: 'api', defaultModel: 'example-model', enabled: true }),
  getProviderById: async () => ({ id: 'example', type: 'api', defaultModel: 'example-model', enabled: true }),
}));
vi.mock('../promptService.js', () => ({ buildPrompt: async () => 'Example prompt' }));
vi.mock('../promptRunner.js', () => ({
  runPromptThroughProvider: async () => {
    if (h.answer instanceof Error) throw h.answer;
    return { text: JSON.stringify(h.answer), model: 'example-model', providerId: 'example' };
  },
}));
vi.mock('../cos/cosState.js', () => ({ getDomainAutonomyMode: async () => h.mode }));
vi.mock('../domainUsage.js', () => ({
  getDomainBudgetStatus: async () => ({ withinBudget: true }), recordDomainUsage: async () => {},
}));
vi.mock('../ownTextDecisions.js', () => ({
  askOwnTextDecision: async () => null, measureOwnTextDecision: async () => null, resolveOwnTextMode: async () => 'off',
}));

import { _stopCaptureReviewAlert, initCaptureReviewAlert } from './captureReviewAlert.js';
import { applyRemoteRecord, brainEvents, getInboxLogById, listInboxEntries } from './brainStorage.js';
import { captureThought, deleteInboxEntry, markInboxDone, resolveReview, updateInboxEntry } from './brain.js';
import { clearAll, getNotifications, markAllAsRead, notificationEvents } from '../notifications.js';

const UNSURE = { destination: 'ideas', confidence: 0.1, title: 'Example', extracted: { title: 'Example', oneLiner: 'Example' }, reasons: ['Example'] };
const alerts = vi.fn();
const standing = () => getNotifications({ type: 'capture_review' });
const titles = async () => (await standing()).map(({ title }) => title);

/** A capture goes in the way the user makes one; resolves once its classification ended. */
async function capture(text) {
  const classified = new Promise(resolve => { brainEvents.once('classified', resolve); });
  const { inboxLog } = await captureThought(text);
  await classified;
  return inboxLog.id;
}

const restart = async (whileOff) => {
  await _stopCaptureReviewAlert();
  await whileOff?.();
  await initCaptureReviewAlert();
};

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.answer = UNSURE;
  h.mode = 'execute';
  notificationEvents.on('added', alerts);
  await initCaptureReviewAlert();
});
afterEach(async () => {
  await _stopCaptureReviewAlert();
  for (const { id } of await listInboxEntries()) await deleteInboxEntry(id);
  await clearAll();
  notificationEvents.off('added', alerts);
  alerts.mockClear();
  vi.restoreAllMocks();
});
afterAll(cleanupTempDataRoots);

describe('captures that need a decision', () => {
  it('alerts for the first one, counts the next ones in place, and leaves with the last', async () => {
    const first = await capture('Example one');
    await vi.waitFor(async () => expect(await titles()).toEqual(['1 capture needs your decision']));
    expect(alerts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ link: '/brain/inbox', read: false }));
    const [{ id }] = await standing();
    await markAllAsRead();

    h.answer = new Error('Example provider failure');
    const second = await capture('Example two');
    h.answer = UNSURE;
    const third = await capture('Example three');
    await vi.waitFor(async () => expect(await titles()).toEqual(['3 captures need your decision']));
    expect(await standing()).toMatchObject([{ id, read: true }]);

    await resolveReview(first, 'ideas');
    await deleteInboxEntry(second);
    await vi.waitFor(async () => expect(await titles()).toEqual(['1 capture needs your decision']));
    await markInboxDone(third);
    await vi.waitFor(async () => expect(await titles()).toEqual([]));
    expect(alerts).toHaveBeenCalledOnce();

    await capture('Example four');
    await vi.waitFor(() => expect(alerts).toHaveBeenCalledTimes(2));
  });

  it('repeats nothing after a restart and drops captures that were handled meanwhile', async () => {
    const first = await capture('Example one');
    const second = await capture('Example two');
    await vi.waitFor(async () => expect(await titles()).toEqual(['2 captures need your decision']));

    await restart(() => markInboxDone(first));
    expect(await titles()).toEqual(['1 capture needs your decision']);
    await restart(() => markInboxDone(second));
    expect(await titles()).toEqual([]);
    expect(alerts).toHaveBeenCalledOnce();
  });

  it('stays quiet about what was already waiting, until a new one arrives', async () => {
    let old;
    await restart(async () => { old = await capture('Example old'); });
    await updateInboxEntry(old, { capturedText: 'Example old, edited' });
    await restart();
    expect(await titles()).toEqual([]);

    await capture('Example new');
    await vi.waitFor(async () => expect(await titles()).toEqual(['2 captures need your decision']));
    expect(alerts).toHaveBeenCalledOnce();
  });

  it('ignores captures made with classification off and captures from another machine', async () => {
    h.mode = 'off';
    const { inboxLog } = await captureThought('Example by hand');
    expect((await getInboxLogById(inboxLog.id)).status).toBe('needs_review');
    await applyRemoteRecord('inbox', 'a1b2c3d4-0000-4000-8000-000000000001', {
      capturedText: 'Example from a peer', capturedAt: '2026-01-01T00:00:00.000Z', status: 'needs_review', classification: UNSURE,
      originInstanceId: 'instance-b', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }, 'create');
    expect(await listInboxEntries({ status: 'needs_review' })).toHaveLength(2);
    expect(await titles()).toEqual([]);

    h.mode = 'execute';
    await capture('Example here');
    await vi.waitFor(async () => expect(await titles()).toEqual(['1 capture needs your decision']));
  });
});

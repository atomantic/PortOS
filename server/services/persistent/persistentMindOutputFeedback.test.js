import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getNotifications: vi.fn(), completeNotificationActions: vi.fn(), appendPersistentMindAnnotation: vi.fn(),
}));
vi.mock('../notifications.js', async (original) => ({
  ...await original(), getNotifications: mocks.getNotifications, completeNotificationActions: mocks.completeNotificationActions,
}));
vi.mock('./persistentMindContext.js', () => ({ appendPersistentMindAnnotation: mocks.appendPersistentMindAnnotation }));

import { NOTIFICATION_TYPES } from '../../lib/notificationTypes.js';
import { rateMindResearchRender } from './persistentMindOutputFeedback.js';

const renderId = 'image:research-test.png';
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getNotifications.mockResolvedValue([{ type: NOTIFICATION_TYPES.MIND_RESEARCH_READY, metadata: { renderId }, link: '/media/history' }]);
  mocks.appendPersistentMindAnnotation.mockResolvedValue({ appended: true });
  mocks.completeNotificationActions.mockResolvedValue([]);
});

it('stores attributable feedback before completing the original research notification', async () => {
  await expect(rateMindResearchRender(renderId, { rating: 'negative', comment: 'Prefer less haze.' })).resolves.toEqual({ success: true });
  expect(mocks.appendPersistentMindAnnotation).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining('Prefer less haze.'),
    outputFeedback: { kind: 'research-draft', rating: 'negative', target: renderId, link: '/media/history' },
  }));
  expect(mocks.appendPersistentMindAnnotation.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeNotificationActions.mock.invocationCallOrder[0]);
  const match = mocks.completeNotificationActions.mock.calls[0][0];
  expect(match({ type: NOTIFICATION_TYPES.MIND_RESEARCH_READY, metadata: { renderId } })).toBe(true);
  expect(match({ type: NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL, metadata: { renderId } })).toBe(false);
});

it('uses neither a proposal nor a missing artifact as permission to create feedback', async () => {
  mocks.getNotifications.mockResolvedValue([{ type: NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL, metadata: { renderId } }]);
  await expect(rateMindResearchRender(renderId, { rating: 'positive' })).resolves.toBeNull();
  expect(mocks.appendPersistentMindAnnotation).not.toHaveBeenCalled();
});

it('preserves the review item when feedback storage fails', async () => {
  mocks.appendPersistentMindAnnotation.mockResolvedValue({ error: 'storage error' });
  await expect(rateMindResearchRender(renderId, { rating: 'negative' })).rejects.toMatchObject({ code: 'MIND_OUTPUT_FEEDBACK_CONFLICT' });
  expect(mocks.completeNotificationActions).not.toHaveBeenCalled();
});

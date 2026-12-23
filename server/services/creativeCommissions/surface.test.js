import { describe, it, expect, vi, beforeEach } from 'vitest';

// notifications is lazy-imported inside the surfaces, so mock it. The
// mock lets us assert the surfacing shape without file I/O.
const addNotificationMock = vi.fn(async () => {});
vi.mock('../notifications.js', () => ({
  addNotification: (...a) => addNotificationMock(...a),
  NOTIFICATION_TYPES: { CREATIVE_COMMISSION: 'creative_commission' },
  PRIORITY_LEVELS: { MEDIUM: 'medium' },
}));

const { surfaceCommissionBlocked } = await import('./surface.js');

const commission = { id: 'commission-1', name: 'Nightly Surreal' };
const run = { id: 'run-A', reason: 'budget' };

beforeEach(() => vi.clearAllMocks());

// The brain inbox federates and commissions do not, so only the local
// notification store is written.
describe('surfaceCommissionBlocked', () => {
  it('links the commission and states the reason', async () => {
    await surfaceCommissionBlocked(commission, run);
    expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'creative_commission',
      description: 'budget',
      link: '/creative-commission/commission-1',
      metadata: { commissionId: 'commission-1', runId: 'run-A' },
    }));
  });

  it('never throws even if the notification store fails', async () => {
    addNotificationMock.mockRejectedValueOnce(new Error('notif store down'));
    await expect(surfaceCommissionBlocked(commission, run)).resolves.toBeUndefined();
  });
});

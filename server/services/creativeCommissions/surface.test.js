import { describe, it, expect, vi, beforeEach } from 'vitest';

// notifications is lazy-imported inside the surfaces, so mock it. The
// mock lets us assert the surfacing shape without file I/O.
const addNotificationMock = vi.fn(async () => {});
const addNotificationOnceMock = vi.fn(async () => {});
const runIdeasMock = vi.fn(async () => []);
vi.mock('../creativeSketches/store.js', () => ({ listRunSketchStates: (...a) => runIdeasMock(...a) }));
vi.mock('../notifications.js', () => ({
  addNotification: (...a) => addNotificationMock(...a),
  addNotificationOnce: (...a) => addNotificationOnceMock(...a),
  NOTIFICATION_TYPES: { CREATIVE_COMMISSION: 'creative_commission' },
  PRIORITY_LEVELS: { MEDIUM: 'medium' },
}));

const { surfaceCommissionBlocked, surfaceCommissionSetFailed } = await import('./surface.js');

const commission = { id: 'commission-1', name: 'Nightly Surreal' };
const run = { id: 'run-A', reason: 'budget' };

beforeEach(() => vi.clearAllMocks());

// The brain inbox federates and commissions do not, so only the local
// notification store is written.
describe('surfaceCommissionBlocked', () => {
  it('links the run and states the reason', async () => {
    await surfaceCommissionBlocked(commission, run);
    expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'creative_commission',
      description: 'budget',
      link: '/creative-commission/commission-1?run=run-A',
      metadata: { commissionId: 'commission-1', runId: 'run-A' },
    }));
  });

  it('never throws even if the notification store fails', async () => {
    addNotificationMock.mockRejectedValueOnce(new Error('notif store down'));
    await expect(surfaceCommissionBlocked(commission, run)).resolves.toBeUndefined();
  });
});

describe('surfaceCommissionSetFailed', () => {
  const sketch = { source: 'commission', source_id: 'commission-1', run_id: 'run-1' };
  const idea = (status, failureReason = null) => ({ status, failureReason, commissionName: 'Nightly Surreal' });

  it('sends one notice per run, linking it, when every idea failed', async () => {
    runIdeasMock.mockResolvedValueOnce([idea('failed'), idea('failed', 'The image model is missing.')]);
    await surfaceCommissionSetFailed(sketch);
    expect(runIdeasMock).toHaveBeenCalledWith('run-1');
    expect(addNotificationOnceMock).toHaveBeenCalledExactlyOnceWith('failedSetRunId', 'run-1', expect.objectContaining({
      title: '“Nightly Surreal” made nothing',
      description: 'The image model is missing.',
      link: '/creative-commission/commission-1?run=run-1',
      metadata: { commissionId: 'commission-1', runId: 'run-1', failedSetRunId: 'run-1' },
    }));
  });

  it.each([
    ['one idea is good', [idea('failed', 'No model'), idea('ready')]],
    ['one idea is still being made', [idea('failed', 'No model'), idea('running')]],
    ['its commission was deleted', [{ status: 'failed', commissionName: null }]],
  ])('says nothing when %s', async (_name, ideas) => {
    runIdeasMock.mockResolvedValueOnce(ideas);
    await surfaceCommissionSetFailed(sketch);
    expect(addNotificationOnceMock).not.toHaveBeenCalled();
  });

  it('never throws when the ideas cannot be read, and ignores other sketches', async () => {
    runIdeasMock.mockRejectedValueOnce(new Error('db down'));
    await expect(surfaceCommissionSetFailed(sketch)).resolves.toBeUndefined();
    await surfaceCommissionSetFailed({ source: 'mind', run_id: 'run-1' });
    expect(runIdeasMock).toHaveBeenCalledOnce();
    expect(addNotificationOnceMock).not.toHaveBeenCalled();
  });
});

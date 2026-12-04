import { describe, it, expect, vi, beforeEach } from 'vitest';

const config = vi.hoisted(() => ({ value: { autoApproveInvestigations: true } }));
vi.mock('./cos/cosState.js', () => ({ getConfig: vi.fn(async () => config.value) }));
const producer = vi.hoisted(() => ({
  tasks: [],
  fileInvestigationTask: vi.fn(async () => ({ task: { id: 'task-inv' }, approvalRequired: false, loopReason: null })),
}));
vi.mock('./investigationTaskProducer.js', () => ({
  fileInvestigationTask: producer.fileInvestigationTask,
  readAllTasksFlat: vi.fn(async () => producer.tasks),
}));
const clearTaskTypeFailurePark = vi.hoisted(() => vi.fn(async () => true));
vi.mock('./taskScheduleBackoff.js', () => ({ clearTaskTypeFailurePark }));
vi.mock('./cos/cosEvents.js', () => ({ emitLog: vi.fn() }));

const {
  failureParkFingerprint, fileFailureParkInvestigation, unparkAfterFailureParkInvestigation,
} = await import('./taskScheduleParkInvestigation.js');

const parkedAt = '2026-01-01T00:00:00.000Z';
const record = { consecutiveFailures: 6, failureParkedAt: parkedAt, failureParkReason: 'task-blocked' };

describe('failure-park investigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.value = { autoApproveInvestigations: true };
    producer.tasks = [];
  });

  it('files an investigation bound to the exact park when auto-approve is on', async () => {
    expect(await fileFailureParkInvestigation('pr-watcher', 'app-1', record)).toEqual({ id: 'task-inv' });
    const [args] = producer.fileInvestigationTask.mock.calls[0];
    expect(args.fingerprint).toBe(failureParkFingerprint('pr-watcher', 'app-1'));
    expect(args.metadata.scheduleFailurePark).toEqual({ taskType: 'pr-watcher', appId: 'app-1', parkedAt });
    expect(args.description).toContain('task-blocked');
  });

  it.each([
    ['auto-approve is off', () => { config.value = { autoApproveInvestigations: false }; }, record],
    ['the cause is missing access', () => {}, { ...record, failureParkReason: 'usage-limit' }],
  ])('files nothing when %s', async (_label, arrange, parkRecord) => {
    arrange();
    expect(await fileFailureParkInvestigation('pr-watcher', null, parkRecord)).toBeNull();
    expect(producer.fileInvestigationTask).not.toHaveBeenCalled();
  });

  it('reuses an open investigation for the same park scope', async () => {
    const open = { id: 'task-open', status: 'pending', metadata: { investigationFingerprint: failureParkFingerprint('pr-watcher', null) } };
    producer.tasks = [open];
    expect(await fileFailureParkInvestigation('pr-watcher', null, record)).toBe(open);
    expect(producer.fileInvestigationTask).not.toHaveBeenCalled();
  });

  const investigation = (overrides = {}) => ({
    id: 'task-inv',
    status: 'completed',
    metadata: { isInvestigation: true, scheduleFailurePark: { taskType: 'pr-watcher', appId: 'app-1', parkedAt }, ...overrides },
  });

  it('unparks only the park it was filed for once the investigation completes', async () => {
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(true);
    expect(clearTaskTypeFailurePark).toHaveBeenCalledExactlyOnceWith('pr-watcher', 'app-1', { expectedParkedAt: parkedAt });
  });

  it.each([
    ['still open', { status: 'blocked' }],
    ['auto-expired', { metadata: { resolution: 'auto-expired' } }],
  ])('leaves the park when the investigation is %s', async (_label, change) => {
    const task = investigation(change.metadata);
    if (change.status) task.status = change.status;
    expect(await unparkAfterFailureParkInvestigation(task)).toBe(false);
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();
  });
});

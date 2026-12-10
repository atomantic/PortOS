import { describe, expect, it, vi } from 'vitest';
import { formatMindResponsibilitiesPrompt, readMindResponsibilities, readScheduledFailureRehearsal } from './persistentMindResponsibilities.js';

const selected = { persistentMindPlaybook: { mode: 'instance-operator', responsibilities: ['scheduled-failures'] },
  persistentMindCapabilities: { readPortos: true, allowedAppIds: ['portos-default'] },
  persistentMindMaintainer: { appIds: ['portos-default', 'other-private-app'] } };
const park = '2026-12-10T00:00:00.000Z';
const deps = () => ({
  readSchedule: vi.fn(async () => ({
    tasks: { 'branch-reconcile': {}, 'pr-reviewer': {} },
    executions: {
      'task:branch-reconcile': { perApp: {
        'portos-default': { consecutiveFailures: 5, failureParkedAt: park, failureParkReason: 'task-blocked', raw: '/private-checkout' },
        'other-private-app': { consecutiveFailures: 99, failureParkedAt: park },
      } },
      'task:pr-reviewer': { perApp: { 'portos-default': { consecutiveFailures: 1, lastErrorCategory: 'auth-error' } } },
    },
  })),
  readApps: vi.fn(async () => [{ id: 'portos-default', name: 'PortOS', taskTypeOverrides: {
    'branch-reconcile': { enabled: true }, 'pr-reviewer': { enabled: true },
  } }]),
  readTasks: vi.fn(async () => [
    { status: 'in_progress', description: 'private task body', metadata: {
      scheduleFailurePark: { taskType: 'branch-reconcile', appId: 'portos-default', parkedAt: park },
    } },
    { status: 'pending', metadata: {
      scheduleFailurePark: { taskType: 'pr-reviewer', appId: 'portos-default', parkedAt: park },
    } },
  ]),
});

describe('scheduled failure responsibility', () => {
  it('rehearses selected scope, matches the current recovery, and omits raw content', async () => {
    const reads = deps();
    expect(await readScheduledFailureRehearsal(selected, reads)).toEqual({ status: 'available', total: 2, partial: false, rows: [
      { taskType: 'branch-reconcile', appId: 'portos-default', appName: 'PortOS', disposition: 'investigate', category: 'task-blocked', consecutiveFailures: 5, parked: true, recovery: 'in_progress' },
      { taskType: 'pr-reviewer', appId: 'portos-default', appName: 'PortOS', disposition: 'investigate', category: 'auth-error', consecutiveFailures: 1, parked: false, recovery: 'not-observed' },
    ] });
    const context = formatMindResponsibilitiesPrompt(await readMindResponsibilities(selected, reads));
    expect(context).toContain('branch-reconcile');
    expect(context).toContain('do not duplicate it');
    expect(context).not.toMatch(/other-private-app|private-checkout|private task body/);
  });

  it('does not touch the ledger for a disabled wake input or a missing read grant', async () => {
    const reads = deps();
    expect(await readMindResponsibilities({ ...selected, persistentMindPlaybook: { mode: 'instance-operator' } }, reads)).toBeNull();
    expect(await readScheduledFailureRehearsal({ ...selected, persistentMindCapabilities: {} }, reads))
      .toEqual({ status: 'not-granted', rows: [] });
    expect(reads.readSchedule).not.toHaveBeenCalled();
  });

  it('does not treat an unavailable task list as proof there is no recovery', async () => {
    const reads = deps();
    reads.readTasks.mockRejectedValue(new Error('unavailable'));
    const result = await readScheduledFailureRehearsal(selected, reads);
    expect(result.partial).toBe(true);
    expect(result.rows.every(row => row.recovery === 'unverified')).toBe(true);
  });
});

it('stands down when disabled or when an existing fix is awaiting rollout', async () => {
  const reads = deps();
  const schedule = await reads.readSchedule();
  schedule.tasks['pr-reviewer'].enabled = false;
  schedule.executions['task:branch-reconcile'].perApp['portos-default'].failureParkFixCommit = 'a'.repeat(40);
  reads.readSchedule.mockResolvedValue(schedule);
  expect((await readScheduledFailureRehearsal(selected, reads)).rows.map(row => row.disposition))
    .toEqual(['fix-pending', 'stand-down']);
  expect(reads.readTasks).not.toHaveBeenCalled();
});

it('keeps a completed diagnosis bound to the same park instead of calling it unowned', async () => {
  const reads = deps();
  const tasks = await reads.readTasks();
  tasks[0].status = 'completed';
  reads.readTasks.mockResolvedValue(tasks);
  const result = await readScheduledFailureRehearsal(selected, reads);
  expect(result.rows[0].recovery).toBe('completed');
  expect(formatMindResponsibilitiesPrompt(result)).toContain('completed diagnosis without a recorded fix');
});

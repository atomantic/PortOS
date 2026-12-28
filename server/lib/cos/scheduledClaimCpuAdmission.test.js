import { describe, expect, it, vi } from 'vitest';
import { isScheduledClaimTask, scheduledClaimCpuHoldReason } from './scheduledClaimCpuAdmission.js';
import { scheduledClaimBatchTaskId } from './scheduledClaimBatches.js';

const sample = (one, fifteen, platform = 'darwin') => ({
  platform, cores: () => 12, loadavg: () => [one, 0, fifteen],
});

describe('scheduled claim host CPU admission', () => {
  it('holds sustained and current overload, but not a brief burst nor a recovering host', () => {
    expect(scheduledClaimCpuHoldReason({}, sample(28, 78))).toContain('1-minute load 2.33/core; 15-minute load 6.5/core');
    expect(scheduledClaimCpuHoldReason({}, sample(28, 40))).toBeNull();
    expect(scheduledClaimCpuHoldReason({}, sample(11.6, 70.28))).toBeNull();
    expect(scheduledClaimCpuHoldReason({}, sample(16, 78))).toBeNull();
    expect(scheduledClaimCpuHoldReason({}, sample(24, 48))).not.toBeNull();
  });

  it.each([{ enabled: false }, { performanceAlerts: false }])('honors disabled detection without probing CPU (%o)', resourceGuard => {
    const loadavg = vi.fn();
    expect(scheduledClaimCpuHoldReason({ resourceGuard }, { platform: 'darwin', loadavg })).toBeNull();
    expect(loadavg).not.toHaveBeenCalled();
  });

  it('leaves unavailable load signals and Windows unchanged', () => {
    expect(scheduledClaimCpuHoldReason({}, sample(NaN, 78))).toBeNull();
    expect(scheduledClaimCpuHoldReason({}, sample(28, 78, 'win32'))).toBeNull();
    expect(scheduledClaimCpuHoldReason({}, { ...sample(28, 78), cores: () => 0 })).toBeNull();
  });

  it('recognizes clocked batch and ordinary claims, not manual/idle/perpetual-only tasks', () => {
    const tick = '2026-12-27T23:00:00.000Z';
    const app = 'example-app';
    const ordinary = { id: 'sys-example--claim-issue-mock', metadata: { app, analysisType: 'claim-issue' } };
    expect(isScheduledClaimTask(ordinary)).toBe(true);
    expect(isScheduledClaimTask({ ...ordinary, metadata: { ...ordinary.metadata, perpetual: true } })).toBe(false);
    expect(isScheduledClaimTask({ ...ordinary, metadata: { ...ordinary.metadata, perpetual: true, scheduledClaimCronAt: tick } })).toBe(true);
    expect(isScheduledClaimTask({ ...ordinary, id: 'app-improve-manual' })).toBe(false);
    expect(isScheduledClaimTask({ ...ordinary, id: 'user-claim-1' })).toBe(false);
    expect(isScheduledClaimTask({ ...ordinary, metadata: { ...ordinary.metadata, analysisType: 'repo-sync' } })).toBe(false);
    expect(isScheduledClaimTask({
      id: scheduledClaimBatchTaskId(app, Date.parse(tick)),
      metadata: { app, analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: tick },
    })).toBe(true);
  });
});

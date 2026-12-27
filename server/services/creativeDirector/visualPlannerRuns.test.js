import { expect, it, vi } from 'vitest';
const { stopRun } = vi.hoisted(() => ({ stopRun: vi.fn() }));
vi.mock('../runner.js', () => ({ stopRun }));
import { cancelVisualPlannerRuns, trackVisualPlanner } from './visualPlannerRuns.js';

it('retries exact cancellation when Stop lands between admission and child registration', async () => {
  stopRun.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const tracked = trackVisualPlanner('project', 'plan');
  const other = trackVisualPlanner('other-project', 'other-plan');
  tracked.onRunCreated('provider-run');
  tracked.admit();
  other.onRunCreated('other-provider-run');
  other.admit();
  try {
    await cancelVisualPlannerRuns('project');
    await vi.waitFor(() => expect(stopRun).toHaveBeenCalledTimes(2));
    expect(stopRun.mock.calls).toEqual([['provider-run'], ['provider-run']]);
    expect(other.canceled).toBe(false);
  } finally { tracked.settle(); other.settle(); }
});

it('retiring an old plan does not cancel a newer plan of the same project', async () => {
  stopRun.mockReset().mockResolvedValue(true);
  const old = trackVisualPlanner('project', 'old-plan');
  const next = trackVisualPlanner('project', 'new-plan');
  old.onRunCreated('old-provider');
  old.admit();
  next.onRunCreated('new-provider');
  next.admit();
  try {
    await cancelVisualPlannerRuns('project', new Set(['old-plan']));
    expect(stopRun).toHaveBeenCalledExactlyOnceWith('old-provider');
    expect(next.canceled).toBe(false);
  } finally { old.settle(); next.settle(); }
});

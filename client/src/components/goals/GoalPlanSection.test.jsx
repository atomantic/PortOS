import { describe, it, expect, vi } from 'vitest';

vi.mock('../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => null }));
import { render, screen, fireEvent } from '@testing-library/react';
import GoalPlanSection from './GoalPlanSection';

const GOAL = {
  id: 'goal-1', targetDate: '2030-01-01', milestones: [{ id: 'm1' }],
  timeBlockConfig: {}, scheduledEvents: [{ id: 'e1' }]
};

const renderSection = (props = {}) => {
  const handlers = {
    handleRemoveSchedule: vi.fn(), handleAcceptPhases: vi.fn(), setProposedPhases: vi.fn()
  };
  render(
    <GoalPlanSection
      goal={GOAL} pendingActions={new Set()} planOpen setPlanOpen={vi.fn()}
      generatingPhases={false} handleGeneratePhases={vi.fn()}
      proposedPhases={null} handleAcceptDecomposition={vi.fn()}
      decomposing={false} handleDecompose={vi.fn()} proposedDecomposition={null}
      setProposedDecomposition={vi.fn()} schedulingBusy={false}
      handleSchedule={vi.fn()} handleReschedule={vi.fn()}
      {...handlers} {...props}
    />
  );
  return handlers;
};

describe('GoalPlanSection', () => {
  it('requires inline confirmation before removing the schedule', () => {
    const { handleRemoveSchedule } = renderSection();
    fireEvent.click(screen.getByRole('button', { name: /^Remove$/ }));
    expect(handleRemoveSchedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Confirm remove schedule'));
    expect(handleRemoveSchedule).toHaveBeenCalledTimes(1);
  });

  it('can still remove the scheduled blocks after the time block config was cleared', () => {
    const { handleRemoveSchedule } = renderSection({ goal: { ...GOAL, timeBlockConfig: null } });
    expect(screen.getByText('1 event scheduled')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reschedule' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Remove$/ }));
    fireEvent.click(screen.getByTitle('Confirm remove schedule'));
    expect(handleRemoveSchedule).toHaveBeenCalledTimes(1);
  });

  it('cancelling the confirmation does not remove the schedule', () => {
    const { handleRemoveSchedule } = renderSection();
    fireEvent.click(screen.getByRole('button', { name: /^Remove$/ }));
    fireEvent.click(screen.getByTitle('Cancel remove schedule'));
    expect(handleRemoveSchedule).not.toHaveBeenCalled();
    expect(screen.queryByTitle('Confirm remove schedule')).toBeNull();
  });

  it.each([
    ['Generate Plan', 'proposedPhases', 'handleGeneratePhases'],
    ['Decompose into Tasks', 'proposedDecomposition', 'handleDecompose'],
  ])('asks before %s replaces a proposal that was not accepted', (name, proposal, handler) => {
    const run = vi.fn();
    renderSection({ [proposal]: [{ _key: 'a', title: 'Edited by hand', targetDate: '', order: 0 }], [handler]: run });
    fireEvent.click(screen.getByRole('button', { name }));
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Replace it' }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('disables Accept Plan while accepting and reorders without mutating state objects', () => {
    const phases = [
      { _key: 'a', title: 'A', description: '', targetDate: '2030-01-01', order: 0 },
      { _key: 'b', title: 'B', description: '', targetDate: '2030-01-01', order: 1 }
    ];
    const { setProposedPhases } = renderSection({
      proposedPhases: phases, pendingActions: new Set(['accept-phases'])
    });
    expect(screen.getByRole('button', { name: 'Accept Plan' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Move phase 2 up' }));
    const next = setProposedPhases.mock.calls[0][0];
    expect(next.map(p => p._key)).toEqual(['b', 'a']);
    expect(next.map(p => p.order)).toEqual([0, 1]);
    expect(phases[0].order).toBe(0);
    expect(phases[1].order).toBe(1);
  });

  const done = { completedAt: '2026-01-01T00:00:00.000Z' };
  const open = { completedAt: null };

  it.each([
    [[open, open, open, done, done], 'Replaces 3 open milestones. Your 2 completed ones stay.'],
    [[open, done], 'Replaces 1 open milestone. Your 1 completed one stays.'],
    [[open, open], 'Replaces 2 open milestones.'],
    [[done, done], 'Your 2 completed milestones stay.'],
    [[done], 'Your 1 completed milestone stays.']
  ])('says what accepting either proposal does to %j', (milestones, text) => {
    renderSection({ goal: { ...GOAL, milestones }, proposedPhases: [], proposedDecomposition: [] });
    expect(screen.getAllByText(text)).toHaveLength(2);
  });

  it('says nothing about replacement when the goal has no milestones', () => {
    renderSection({ goal: { ...GOAL, milestones: [] }, proposedPhases: [], proposedDecomposition: [] });
    expect(screen.queryByText(/Replaces|completed/)).toBeNull();
  });
});

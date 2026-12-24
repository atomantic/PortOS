import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => null }));
vi.mock('../../hooks/useDefaultModel', () => ({ default: () => ({ source: 'system' }), defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }) }));
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../test/pressControl.js';

// The panel fires getActivities()/getCalendarAccounts() on mount; stub them so the
// read view renders without network. The badge assertions below only care about
// the static read-mode markup.
const { getInstanceFeatures } = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [{ id: 'post', enabled: true }] })),
}));
vi.mock('../ui/Toast');
vi.mock('../../services/apiMeatspace.js', () => ({
  getActivities: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../../services/apiCalendar.js', () => ({
  getCalendarAccounts: vi.fn(() => Promise.resolve([])),
}));
vi.mock('../../services/apiGoals.js', () => ({
  updateGoal: vi.fn(() => Promise.resolve({})),
  completeGoalMilestone: vi.fn(),
  updateGoalTodo: vi.fn(),
  updateMilestoneTask: vi.fn(),
  addMilestoneTask: vi.fn(),
  acceptGoalDecomposition: vi.fn(),
  deleteMilestoneTask: vi.fn(),
  updateGoalProgressEntry: vi.fn(),
  acceptGoalPhases: vi.fn(),
  linkGoalActivity: vi.fn(),
  linkGoalCalendar: vi.fn(),
  updateGoalMilestone: vi.fn(),
  deleteGoalMilestone: vi.fn(),
  deleteGoal: vi.fn(),
  addGoalMilestone: vi.fn(),
  checkInGoal: vi.fn(),
  scheduleGoalTimeBlocks: vi.fn(),
  removeGoalSchedule: vi.fn(),
  rescheduleGoalTimeBlocks: vi.fn(),
  generateGoalPhases: vi.fn(),
  decomposeGoal: vi.fn(),
}));

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures,
  getSettings: vi.fn(() => Promise.resolve({ timezone: 'UTC' })),
}));

import toast from '../ui/Toast';
import { addGoalMilestone, checkInGoal, completeGoalMilestone, deleteGoal, deleteGoalMilestone, updateGoalMilestone, updateGoalTodo, updateMilestoneTask, addMilestoneTask, deleteMilestoneTask, updateGoalProgressEntry, acceptGoalPhases, acceptGoalDecomposition, linkGoalActivity, linkGoalCalendar, scheduleGoalTimeBlocks, removeGoalSchedule, updateGoal, generateGoalPhases, decomposeGoal } from '../../services/apiGoals.js';
import { getActivities } from '../../services/apiMeatspace.js';
import { getCalendarAccounts } from '../../services/apiCalendar.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';

import { formatDateNumeric } from '../../lib/formatters';
import { MemoryRouter, Routes, Route, Link, useNavigate } from '../../lib/router/index.js';
import GoalDetailPanel from './GoalDetailPanel';

const baseGoal = {
  id: 'g-1',
  title: 'Master the craft',
  description: 'A description',
  category: 'mastery',
  horizon: '5-year',
  status: 'active',
  goalType: 'standard',
  progress: 40,
  urgency: 0.8,
  tags: ['focus'],
  todos: [],
  milestones: [],
  checkIns: [
    { id: 'ci-1', date: '2026-05-01', status: 'on-track', actualProgress: 40 },
  ],
};

const renderPanel = async (goal = baseGoal, onClose = () => {}) => {
  const view = render(
    <MemoryRouter initialEntries={['/goals/g-1']}>
      <Routes>
        <Route path="/goals/:goalId" element={<GoalDetailPanel goal={goal} allGoals={[goal]} onClose={onClose} onRefresh={() => {}} />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
      <Link to="/other">Leave goals</Link>
    </MemoryRouter>
  );

  await act(async () => { await Promise.resolve(); });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  return view;
};

const openEdit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByText('Edit'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetInstanceFeatureCache();
  getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
});

describe('GoalDetailPanel accessibility', () => {
  it('shows what a check-in from the phone app holds, and claims no status for it', async () => {
    const phone = { blockers: [], commitments: [], note: '' };
    await renderPanel({ ...baseGoal, checkIns: [
      { ...phone, id: 'p-1', date: '2026-05-02', progressPct: 35, note: 'Practised twice', blockers: ['Travel'], commitments: ['Book a teacher'] },
      { ...phone, id: 'p-2', date: '2026-06-02', progressPct: 0, alignmentRating: 7, promptAnswered: 'Is this still the right goal?', note: 'Yes' },
    ] });
    const toggle = screen.getByRole('button', { name: 'Check-ins (2)' });
    fireEvent.click(toggle);
    for (const text of ['Progress: 35%', 'Practised twice', 'Travel', 'Book a teacher', 'Alignment: 7/10', 'Is this still the right goal?', 'Yes']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByText('Behind')).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it('exposes disclosure states and the latest check-in status while collapsed', async () => {
    await renderPanel({
      ...baseGoal,
      checkIns: [...baseGoal.checkIns, { id: 'ci-2', date: '2026-05-02', status: 'at-risk', actualProgress: 41 }],
    });

    for (const name of ['Plan', 'Check-ins (2) Latest status: At Risk', 'Log progress']) {
      const button = screen.getByRole('button', { name, expanded: false });
      expect(button).toHaveAttribute('type', 'button');
      fireEvent.click(button);
      expect(screen.getByRole('button', { name, expanded: true })).toBe(button);
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-expanded', 'false');
    }
  });

  it('announces todo states and names the items to delete or unlink', async () => {
    const date = '2026-05-01';
    const todos = [
      { id: 't1', title: 'Sketch', status: 'pending' },
      { id: 't2', title: 'Cut', status: 'in-progress' },
      { id: 't3', title: 'Measure', status: 'done' },
    ];
    await renderPanel({
      ...baseGoal,
      todos,
      progressLog: [
        { id: 'p1', date, note: 'First entry' },
        { id: 'p2', date, note: 'Second entry' },
      ],
      linkedActivities: [{ activityName: 'Practice' }],
      linkedCalendars: [{ subcalendarId: 'c1', subcalendarName: 'Workshop' }],
    });

    for (const todo of todos) {
      const toggle = screen.getByRole('button', { name: `Mark ${todo.title} as done`, pressed: todo.status === 'done' });
      expect(toggle).toHaveAccessibleDescription('');
      expect(screen.getByRole('button', { name: `Delete todo ${todo.title}` })).toBeInTheDocument();
    }
    for (const name of [
      `Delete progress entry 1 from ${formatDateNumeric(date)}`,
      `Delete progress entry 2 from ${formatDateNumeric(date)}`,
      'Unlink Practice',
      'Unlink Workshop',
    ]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('names the proposed phase, milestone, and task controls', async () => {
    generateGoalPhases.mockResolvedValue([{ title: 'Prepare' }, { title: 'Build' }]);
    decomposeGoal.mockResolvedValue([{ title: 'First pass', tasks: [{ title: 'Make a pattern' }] }]);
    await renderPanel({ ...baseGoal, targetDate: '2026-12-05' });

    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate Plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decompose into Tasks' }));
    await screen.findByRole('button', { name: 'Delete task 1 in milestone 1: Make a pattern' });
    for (const name of [
      'Move phase 1 down', 'Move phase 2 up', 'Delete phase 1', 'Delete phase 2',
      'Move milestone 1 up', 'Move milestone 1 down', 'Delete milestone 1',
    ]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('groups named weekday toggles and reflects changes to their pressed state', async () => {
    await renderPanel({ ...baseGoal, timeBlockConfig: { preferredDays: ['mon'] } });
    await openEdit();

    const days = within(screen.getByRole('group', { name: 'Preferred days' }));
    expect(days.getAllByRole('button')).toHaveLength(7);
    for (const name of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
      expect(days.getByRole('button', { name, pressed: name === 'Monday' })).toBeInTheDocument();
    }
    fireEvent.click(days.getByRole('button', { name: 'Monday', pressed: true }));
    expect(days.getByRole('button', { name: 'Monday', pressed: false })).toBeInTheDocument();
  });

  it('focuses the goal heading and dismisses with Escape from inside the panel', async () => {
    const onClose = vi.fn();
    await renderPanel(baseGoal, onClose);

    const heading = screen.getByRole('heading', { name: baseGoal.title, level: 2 });
    expect(heading).toHaveFocus();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(heading, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('dismisses the open provenance popover before the detail panel', async () => {
    const onClose = vi.fn();
    await renderPanel(baseGoal, onClose);

    const chip = screen.getByRole('button', { name: 'Inferred' });
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(chip, { key: 'Escape' });
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(chip, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('leaves Escape to form controls and preserves edits', async () => {
    const onClose = vi.fn();
    await renderPanel(baseGoal, onClose);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New todo title' }), { key: 'Escape' });
    await openEdit();
    const monday = within(screen.getByRole('group', { name: 'Preferred days' })).getByRole('button', { name: 'Monday' });
    fireEvent.keyDown(monday, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('GoalDetailPanel completion', () => {
  const press = async (name) => {
    fireEvent.click(screen.getByRole('button', { name }));
    await act(async () => { await Promise.resolve(); });
  };

  it('opens a completed goal again in place, and a completed or abandoned one from its panel', async () => {
    updateGoal.mockImplementation(async (_id, patch) => ({ ...baseGoal, ...patch, updatedAt: new Date().toISOString() }));
    const { unmount } = await renderPanel();
    await press('Complete');
    expect(updateGoal).toHaveBeenLastCalledWith('g-1', { status: 'completed' });
    await press('Reopen');
    expect(updateGoal).toHaveBeenLastCalledWith('g-1', { status: 'active' });
    unmount();

    await renderPanel({ ...baseGoal, status: 'abandoned' });
    await press('Reopen');
    expect(updateGoal).toHaveBeenLastCalledWith('g-1', { status: 'active' });
  });

  it('gives a goal up without deleting it, and the keyboard goes to Reopen', async () => {
    const user = userEvent.setup();
    updateGoal.mockImplementation(async (_id, patch) => ({ ...baseGoal, ...patch, updatedAt: new Date().toISOString() }));
    await renderPanel();
    await pressControl(user, screen.getByRole('button', { name: 'Abandon' }));
    expect(updateGoal).toHaveBeenLastCalledWith('g-1', { status: 'abandoned' });
    expect(await screen.findByRole('button', { name: 'Reopen' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Abandon' })).toBeNull();
  });

  it('unchecks a completed milestone', async () => {
    completeGoalMilestone.mockResolvedValue({});
    await renderPanel({ ...baseGoal, milestones: [{ id: 'ms-1', title: 'Draft', completedAt: '2026-05-01T00:00:00.000Z' }] });
    await press('Mark Draft incomplete');
    expect(completeGoalMilestone).toHaveBeenCalledWith('g-1', 'ms-1');
  });
});

describe('a milestone of a goal', () => {
  const milestone = { id: 'ms-1', title: 'Drfat', description: 'Ten pages', targetDate: '2026-09-01', completedAt: null, tasks: [{ id: 't1', title: 'Outline' }] };
  const goal = { ...baseGoal, updatedAt: '2026-05-01T00:00:00.000Z', milestones: [milestone], scheduledEvents: [{ id: 's1', milestoneId: 'ms-1' }, { id: 's2', milestoneId: 'ms-2' }] };

  it('shows its description and can be corrected, with the keyboard going to the form and back', async () => {
    const user = userEvent.setup();
    const saved = { ...milestone, title: 'Draft', targetDate: null };
    updateGoalMilestone.mockResolvedValue({ ...goal, updatedAt: '2026-05-02T00:00:00.000Z', milestones: [saved] });
    await renderPanel(goal);
    expect(screen.getByText('Ten pages')).toBeInTheDocument();
    await pressControl(user, screen.getByRole('button', { name: 'Edit milestone Drfat' }));
    expect(screen.getByLabelText('Title')).toHaveFocus();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Draft' } });
    fireEvent.change(screen.getByLabelText('Target date'), { target: { value: '' } });
    await pressControl(user, screen.getByRole('button', { name: 'Save' }));
    expect(updateGoalMilestone).toHaveBeenCalledWith('g-1', 'ms-1', { title: 'Draft', description: 'Ten pages', targetDate: null });
    expect(await screen.findByRole('button', { name: 'Edit milestone Draft' })).toHaveFocus();
  });

  it('is deleted after a question that names what goes with it', async () => {
    const user = userEvent.setup();
    deleteGoalMilestone.mockResolvedValue({ goal: { ...goal, updatedAt: '2026-05-02T00:00:00.000Z', milestones: [] }, timeBlocksLeft: 1 });
    await renderPanel(goal);
    await pressControl(user, screen.getByRole('button', { name: 'Delete milestone Drfat' }));
    expect(screen.getByText('Delete this milestone and its 1 task? Its 1 time block is removed from Google Calendar. This cannot be undone.')).toBeInTheDocument();
    await pressControl(user, screen.getByTitle('Confirm delete milestone'));
    expect(deleteGoalMilestone).toHaveBeenCalledWith('g-1', 'ms-1');
    await waitFor(() => expect(screen.queryByText('Drfat')).toBeNull());
    expect(screen.getByText('Milestone deleted')).toBeInTheDocument();
    expect(toast.warning).toHaveBeenLastCalledWith('Milestone deleted. 1 time block stays in Google Calendar because it is not connected.');
  });
});

it('shows the date of each proposed milestone, saves a changed one, and an empty one as no date (#26856)', async () => {
  const user = userEvent.setup();
  decomposeGoal.mockResolvedValue([
    { title: 'Kept', tasks: [], order: 0, targetDate: '2027-01-10' },
    { title: 'Changed', tasks: [], order: 1, targetDate: '2027-02-10' },
    { title: 'Emptied', tasks: [], order: 2, targetDate: '2027-03-10' },
    { title: 'Invalid', tasks: [], order: 3, targetDate: '2027-02-30' },
  ]);
  acceptGoalDecomposition.mockResolvedValue({ ...baseGoal, updatedAt: '2026-05-02T00:00:00.000Z' });
  await renderPanel();
  await user.click(screen.getByRole('button', { name: 'Plan' }));
  await user.click(screen.getByRole('button', { name: 'Decompose into Tasks' }));
  const date = (n) => screen.getByLabelText(`Milestone ${n} target date`);
  expect(await screen.findByLabelText('Milestone 1 target date')).toHaveValue('2027-01-10');
  expect(date(4)).toHaveValue('');
  fireEvent.change(date(2), { target: { value: '2027-02-15' } });
  fireEvent.change(date(3), { target: { value: '' } });
  await user.click(screen.getByRole('button', { name: 'Accept Tasks' }));
  expect(acceptGoalDecomposition.mock.calls[0][1].map(({ targetDate }) => targetDate)).toEqual(['2027-01-10', '2027-02-15', null, null]);
});

describe('time blocks of a goal or milestone that is finished', () => {
  const block = (id, date, milestoneId) => ({ id, googleEventId: id, date, milestoneId, startsAt: `${date}T09:00:00.000Z` });
  const milestone = { id: 'ms-1', title: 'Draft', completedAt: null };
  const goal = {
    ...baseGoal, updatedAt: '2026-05-01T00:00:00.000Z', milestones: [milestone, { id: 'ms-2', title: 'Edit', completedAt: null }],
    scheduledEvents: [block('past', '2020-01-01', 'ms-1'), block('a', '2999-01-01', 'ms-1'), block('b', '2999-01-02', 'ms-2')],
  };
  const press = async (name) => { await userEvent.click(screen.getByRole('button', { name })); };
  beforeEach(() => {
    updateGoal.mockImplementation(async (_id, patch) => ({ ...goal, ...patch, updatedAt: new Date().toISOString() }));
    removeGoalSchedule.mockResolvedValue({ deleted: 2 });
  });

  it.each(['Complete', 'Abandon'])('asks about the coming ones after %s, and Remove takes out only those', async (action) => {
    await renderPanel(goal);
    await press(action);
    expect(await screen.findByText('Its 2 coming time blocks are still in Google Calendar.')).toBeInTheDocument();
    expect(removeGoalSchedule).not.toHaveBeenCalled();
    await press('Remove them');
    expect(removeGoalSchedule).toHaveBeenCalledExactlyOnceWith('g-1', { comingOnly: true });
    expect(screen.queryByText(/coming time blocks/)).toBeNull();
    expect(screen.getByText('Time blocks removed')).toBeInTheDocument();
  });

  it('keeps them on request, and asks nothing after Reopen or without coming blocks', async () => {
    const { unmount } = await renderPanel(goal);
    await press('Complete');
    await press('Keep them');
    expect(screen.queryByText(/coming time blocks/)).toBeNull();
    await press('Reopen');
    await press('Complete');
    expect(await screen.findByText(/coming time blocks/)).toBeInTheDocument();
    await press('Reopen');
    expect(screen.queryByText(/coming time blocks/)).toBeNull();
    unmount();

    updateGoal.mockResolvedValue({ ...baseGoal, status: 'completed', scheduledEvents: [goal.scheduledEvents[0]], updatedAt: '2026-05-02T00:00:00.000Z' });
    await renderPanel({ ...goal, scheduledEvents: [goal.scheduledEvents[0]] });
    await press('Complete');
    expect(await screen.findByRole('button', { name: 'Reopen' })).toBeInTheDocument();
    expect(screen.queryByText(/coming time block/)).toBeNull();
    expect(removeGoalSchedule).not.toHaveBeenCalled();
  });

  it('keeps the question when the calendar refuses, so that Remove can be tried again', async () => {
    removeGoalSchedule.mockRejectedValue(new Error('Google OAuth not configured'));
    await renderPanel(goal);
    await press('Complete');
    await press('Remove them');
    expect(screen.getByText('Its 2 coming time blocks are still in Google Calendar.')).toBeInTheDocument();
  });

  it('asks about the blocks of a completed milestone only, and not when it is opened again', async () => {
    const done = { ...milestone, completedAt: '2026-05-02T00:00:00.000Z' };
    completeGoalMilestone.mockResolvedValue(done);
    const panel = (current) => (
      <MemoryRouter><GoalDetailPanel goal={current} allGoals={[current]} onClose={() => {}} onRefresh={() => view.rerender(panel({ ...goal, milestones: [done, goal.milestones[1]] }))} /></MemoryRouter>
    );
    const view = render(panel(goal));
    await press('Mark Draft complete');
    expect(await screen.findByText('Its 1 coming time block is still in Google Calendar.')).toBeInTheDocument();
    await press('Remove them');
    expect(removeGoalSchedule).toHaveBeenCalledExactlyOnceWith('g-1', { milestoneId: 'ms-1', comingOnly: true });

    completeGoalMilestone.mockResolvedValue(milestone);
    await press('Mark Draft incomplete');
    expect(screen.queryByText(/coming time block/)).toBeNull();
  });

  it('puts a keyboard user on the question and back on Reopen', async () => {
    const user = userEvent.setup();
    await renderPanel(goal);
    await pressControl(user, screen.getByRole('button', { name: 'Complete' }));
    expect(await screen.findByRole('group', { name: 'Its 2 coming time blocks are still in Google Calendar.' })).toHaveFocus();
    await pressControl(user, screen.getByRole('button', { name: 'Keep them' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reopen' })).toHaveFocus());
  });
});

it('corrects a todo in place, with the keyboard going to the form and back (#26789)', async () => {
  const user = userEvent.setup();
  updateGoalTodo.mockResolvedValue({});
  await renderPanel({ ...baseGoal, todos: [{ id: 't1', title: 'Mesure', status: 'pending', priority: 'low', estimateMinutes: 30 }] });
  await pressControl(user, screen.getByRole('button', { name: 'Edit todo Mesure' }));
  expect(screen.getByLabelText('Title')).toHaveFocus();
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Measure ' } });
  fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'high' } });
  fireEvent.change(screen.getByLabelText('Estimate (minutes)'), { target: { value: '' } });
  await pressControl(user, screen.getByRole('button', { name: 'Save' }));
  expect(updateGoalTodo).toHaveBeenCalledWith('g-1', 't1', { title: 'Measure', priority: 'high', estimateMinutes: null });
  expect(await screen.findByRole('button', { name: 'Edit todo Mesure' })).toHaveFocus();
});

it('links an activity with its own number of times and a note, and shows both (#26789)', async () => {
  const user = userEvent.setup();
  getActivities.mockResolvedValueOnce([{ name: 'Walk', cadence: 'week', frequency: 1 }, { name: 'Read', cadence: 'day', frequency: 2 }]);
  linkGoalActivity.mockResolvedValue({});
  await renderPanel({ ...baseGoal, linkedActivities: [{ activityName: 'Read', requiredFrequency: 3, note: 'Before bed' }] });
  expect(screen.getByRole('group', { name: 'Linked activities' })).toHaveTextContent('Read · 3/dayBefore bed');
  const group = within(screen.getByRole('group', { name: 'Linked activities' }));
  await user.selectOptions(group.getByLabelText('Activity'), 'Walk');
  await user.type(group.getByLabelText('Times per week for this goal (optional)'), '4');
  await user.type(group.getByLabelText('Activity note (optional)'), 'By the river');
  await user.click(group.getByRole('button', { name: 'Link' }));
  expect(linkGoalActivity).toHaveBeenLastCalledWith('g-1', { activityName: 'Walk', requiredFrequency: 4, note: 'By the river' });

  await user.selectOptions(group.getByLabelText('Activity'), 'Walk');
  await user.click(group.getByRole('button', { name: 'Link' }));
  expect(linkGoalActivity).toHaveBeenLastCalledWith('g-1', { activityName: 'Walk' });
});

it('adds a milestone with its target date', async () => {
  addGoalMilestone.mockResolvedValue({});
  await renderPanel();
  fireEvent.change(screen.getByLabelText('New milestone title'), { target: { value: 'Draft' } });
  fireEvent.change(screen.getByLabelText('New milestone target date'), { target: { value: '2026-09-01' } });
  fireEvent.keyDown(screen.getByLabelText('New milestone title'), { key: 'Enter' });
  await act(async () => { await Promise.resolve(); });
  expect(addGoalMilestone).toHaveBeenCalledWith('g-1', { title: 'Draft', targetDate: '2026-09-01' });
  expect(screen.getByLabelText('New milestone target date')).toHaveValue('');
});

describe('GoalDetailPanel keyboard focus', () => {
  const button = (name) => screen.getByRole('button', { name });

  it('goes into the edit form and back to Edit after Cancel and Save', async () => {
    const user = userEvent.setup();
    await renderPanel();
    await pressControl(user, button('Edit'));
    expect(screen.getByLabelText('Title')).toHaveFocus();
    await pressControl(user, button('Cancel'));
    expect(button('Edit')).toHaveFocus();
    await user.keyboard('{Enter}');
    await pressControl(user, button('Save'));
    await waitFor(() => expect(button('Edit')).toHaveFocus());
  });

  it('returns to the control that opened a progress form or asked for a proposal', async () => {
    const user = userEvent.setup();
    generateGoalPhases.mockResolvedValue([{ title: 'P', description: '', targetDate: '2030-01-01', order: 0 }]);
    decomposeGoal.mockResolvedValue([{ title: 'M', description: '', tasks: [], order: 0 }]);
    await renderPanel({ ...baseGoal, targetDate: '2030-01-01' });
    await pressControl(user, button('Log progress'));
    await pressControl(user, button('Cancel'));
    expect(button('Log progress')).toHaveFocus();

    await pressControl(user, button('Plan'));
    for (const name of ['Generate Plan', 'Decompose into Tasks']) {
      await pressControl(user, button(name));
      await pressControl(user, await screen.findByRole('button', { name: 'Discard' }));
      expect(button(name)).toHaveFocus();
    }
  });

  it('stays in the list that a deleted or unlinked row was in', async () => {
    const user = userEvent.setup();
    const goal = {
      ...baseGoal, todos: [{ id: 't1', title: 'Todo', status: 'pending' }],
      progressLog: [{ id: 'p1', date: '2026-01-01', note: 'Work' }],
      linkedActivities: [{ activityName: 'Run' }], linkedCalendars: [{ subcalendarId: 'c1', subcalendarName: 'Home' }],
    };
    const panel = (over) => <MemoryRouter><GoalDetailPanel goal={{ ...goal, ...over }} allGoals={[goal]} onClose={() => {}} onRefresh={() => {}} /></MemoryRouter>;
    const { rerender } = render(panel());
    await act(async () => {});
    const removeRow = async (name, over, target) => {
      act(() => button(name).focus());
      await user.keyboard('{Shift}');
      rerender(panel(over));
      expect(target()).toHaveFocus();
    };
    await removeRow('Delete todo Todo', { todos: [] }, () => screen.getByLabelText('New todo title'));
    await removeRow(/Delete progress entry 1/, { progressLog: [] }, () => button('Log progress'));
    await removeRow('Unlink Run', { linkedActivities: [] }, () => screen.getByRole('group', { name: 'Linked activities' }));
    await removeRow('Unlink Home', { linkedCalendars: [] }, () => screen.getByRole('group', { name: 'Linked calendars' }));
  });
});

describe('GoalDetailPanel results', () => {
  const run = async (goal, name) => {
    await renderPanel({ ...baseGoal, targetDate: '2030-01-01', timeBlockConfig: { preferredDays: ['mon'] }, milestones: [{ id: 'm1', title: 'M' }], ...goal });
    const region = document.querySelector('p[role="status"]');
    expect(region).toBeEmptyDOMElement();
    if (name !== 'Run Check-In') fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    fireEvent.click(screen.getByRole('button', { name }));
    await act(async () => {});
    return region;
  };

  it('announces the end of a check-in, a plan, a breakdown and a schedule change', async () => {
    checkInGoal.mockResolvedValue({ status: 'at-risk' });
    generateGoalPhases.mockResolvedValue([{ title: 'P', description: '', targetDate: '2030-01-01', order: 0 }]);
    decomposeGoal.mockResolvedValue([{ title: 'A', tasks: [] }, { title: 'B', tasks: [] }]);
    scheduleGoalTimeBlocks.mockResolvedValue({ count: 3 });
    for (const [name, text] of [
      ['Run Check-In', 'Check-in saved: At Risk'],
      ['Generate Plan', '1 phase proposed'],
      ['Decompose into Tasks', '2 milestones proposed'],
      ['Schedule Time Blocks', '3 time blocks scheduled'],
    ]) {
      expect(await run({}, name)).toHaveTextContent(text);
      cleanup();
    }
  });

  it('says why a schedule run added no time block', async () => {
    scheduleGoalTimeBlocks.mockResolvedValue({ count: 0 });
    await run({}, 'Schedule Time Blocks');
    expect(toast.warning).toHaveBeenLastCalledWith('No time blocks were added. No open milestone has a preferred day left before its date.');
  });
});

describe('GoalDetailPanel deletion', () => {
  it('names the calendar time blocks in the question and says when they stay', async () => {
    deleteGoal.mockResolvedValue({ timeBlocksLeft: 2 });
    await renderPanel({ ...baseGoal, scheduledEvents: [{ id: 's1' }, { id: 's2' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText(/Its 2 time blocks are removed from Google Calendar\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /delete goal/i }));
    await act(async () => { await Promise.resolve(); });
    expect(toast.warning).toHaveBeenCalledWith('Goal deleted. 2 time blocks stay in Google Calendar because it is not connected.');
  });
});

describe('GoalDetailPanel badge migration to <Pill>', () => {
  it('renders the category/horizon/status badges with the shared Pill structural shape', async () => {
    await renderPanel();
    // Pill emits `inline-flex items-center gap-1 rounded` + the sm size's `text-xs px-2 py-0.5`.
    const category = screen.getByText('Mastery');
    expect(category.className).toContain('inline-flex');
    expect(category.className).toContain('rounded');
    expect(category.className).toContain('px-2');
    expect(category.className).toContain('py-0.5');
    expect(category.className).toContain('text-xs');
    // Data-driven colors are still supplied via className (tone="bare").
    expect(category.className).toContain('text-blue-400');
    expect(category.className).toContain('bg-blue-500/20');

    const horizon = screen.getByText('5 Years');
    expect(horizon.className).toContain('inline-flex');
    expect(horizon.className).toContain('bg-gray-700');

    const status = screen.getByText('Active');
    expect(status.className).toContain('inline-flex');
    expect(status.className).toContain('text-port-text-muted');
  });

  it('renders the urgency badge as a Pill with its computed color and warning icon', async () => {
    await renderPanel();
    const urgency = screen.getByText('80% urgency');
    expect(urgency.className).toContain('inline-flex');
    expect(urgency.className).toContain('bg-gray-700');
    // urgency >= 0.7 → red text + an AlertTriangle icon rendered inside the Pill.
    expect(urgency.className).toContain('text-red-400');
    expect(urgency.querySelector('svg')).not.toBeNull();
  });

  it('renders read-only tag chips as Pills with a leading Tag icon', async () => {
    await renderPanel();
    const tag = screen.getByText('focus');
    expect(tag.className).toContain('inline-flex');
    expect(tag.className).toContain('text-port-accent');
    expect(tag.querySelector('svg')).not.toBeNull();
  });

  it('does not emit a stray border-color utility for bordered={false} bare Pills', async () => {
    await renderPanel();
    const category = screen.getByText('Mastery');
    // bordered={false} strips both the `border` width and any tone border-color.
    expect(category.className).not.toMatch(/\bborder\b/);
  });

  it('keeps the goal-type badge as its own non-standard-size span (not a Pill)', async () => {
    // sub-apex exercises the goalType !== 'standard' branch; its text-xs+px-1.5 size
    // is intentionally left un-migrated so Pill's padding can't shift it.
    await renderPanel({ ...baseGoal, goalType: 'sub-apex' });
    const typeBadge = screen.getByText('Sub-Apex');
    expect(typeBadge.tagName).toBe('SPAN');
    expect(typeBadge.className).toContain('px-1.5');
    expect(typeBadge.className).not.toContain('inline-flex');
  });

  it('keeps the todo-priority badge as its own px-1 span (not a Pill)', async () => {
    // px-1 is tighter than Pill's xs (px-1.5); migrating would widen it, so it
    // stays a native span. Pin that so the exception can't silently regress.
    await renderPanel({
      ...baseGoal,
      todos: [{ id: 't-1', title: 'do thing', status: 'todo', priority: 'high' }],
    });
    const priorityBadge = screen.getByText('high');
    expect(priorityBadge.tagName).toBe('SPAN');
    expect(priorityBadge.className).toContain('px-1');
    expect(priorityBadge.className).not.toContain('inline-flex');
  });

  it('omits zero-minute estimates while preserving nonzero estimates and their units', async () => {
    await renderPanel({
      ...baseGoal,
      todos: [
        { id: 't-zero', title: 'zero estimate', status: 'todo', priority: 'low', estimateMinutes: 0 },
        { id: 't-estimate', title: 'estimated task', status: 'todo', priority: 'medium', estimateMinutes: 15 },
      ],
    });

    expect(screen.getByText('15m')).toBeTruthy();
    expect(screen.queryByText('0m')).toBeNull();
    expect(screen.queryByText('0', { exact: true })).toBeNull();
  });
});

describe('GoalDetailPanel provenance chip', () => {
  it('renders an Inferred provenance chip when an AI-derived reading is present', async () => {
    // baseGoal carries urgency: 0.8 → the urgency/feasibility readings are modeled,
    // so the header must declare provenance the same way the insight surfaces do.
    await renderPanel();
    expect(screen.getByText('Inferred')).toBeTruthy();
  });

  it('omits the provenance chip when there is no AI-derived reading', async () => {
    // A goal with neither urgency nor feasibility has nothing modeled to attribute.
    await renderPanel({ ...baseGoal, urgency: undefined, feasibility: undefined });
    expect(screen.queryByText('Inferred')).toBeNull();
  });

  it('suppresses the provenance chip in edit mode (readings are off-screen)', async () => {
    // Edit mode swaps the urgency/activity-budget read view for the edit form, so
    // a chip attributing those readings would point at content no longer shown.
    await renderPanel();
    expect(screen.getByText('Inferred')).toBeTruthy(); // read mode: present
    await openEdit();
    expect(screen.queryByText('Inferred')).toBeNull();
  });
});

describe('GoalDetailPanel related-pages override (issue #2679)', () => {
  it('shows the category default (greyed) when no per-goal override is set', async () => {
    // mastery → ['post', 'memory'] → "Daily POST, Memory" per goalFeatureMap.
    await renderPanel();
    await openEdit();
    expect(screen.getByText(/Default \(Mastery\):/)).toBeTruthy();
    expect(screen.getByText(/Daily POST, Memory/)).toBeTruthy();
  });

  it('initializes the multi-select from goal.featureAreas and reflects selection', async () => {
    await renderPanel({ ...baseGoal, featureAreas: ['writersRoom'] });
    await openEdit();
    const writersBtn = screen.getByRole('button', { name: /Writers Room/ });
    expect(writersBtn.getAttribute('aria-pressed')).toBe('true');
    // With an override present, the category-default hint is hidden.
    expect(screen.queryByText(/Default \(/)).toBeNull();
  });

  it('round-trips the override through updateGoal when saved', async () => {
    await renderPanel(); // no override → falls back to category default
    await openEdit();
    // Toggle two areas on, then save.
    fireEvent.click(screen.getByRole('button', { name: /Universes/ }));
    fireEvent.click(screen.getByRole('button', { name: /Tribe/ }));
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
      await Promise.resolve();
    });
    expect(updateGoal).toHaveBeenCalledWith(
      'g-1',
      expect.objectContaining({ featureAreas: ['universes', 'tribe'] })
    );
  });

  it('sends an empty featureAreas array when the override is cleared (falls back to category default)', async () => {
    await renderPanel({ ...baseGoal, featureAreas: ['universes'] });
    await openEdit();
    // Toggle the sole selected area off.
    fireEvent.click(screen.getByRole('button', { name: /Universes/ }));
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
      await Promise.resolve();
    });
    expect(updateGoal).toHaveBeenCalledWith(
      'g-1',
      expect.objectContaining({ featureAreas: [] })
    );
  });

  it('omits featureAreas when the selector was untouched (no stale-snapshot clobber of a concurrent peer edit)', async () => {
    // The editor sends a startEdit snapshot of every field. Re-sending an
    // untouched featureAreas would let that stale value win the whole-record LWW
    // merge and erase a featureAreas change a federated peer made while the editor
    // was open. Omitting the field lets the service preserve whatever is stored —
    // including any forward-unknown id from a newer peer, which is never dropped.
    await renderPanel({ ...baseGoal, featureAreas: ['someFutureAreaFromANewerPeer'] });
    await openEdit();
    // Change only the title; never touch the feature-area buttons.
    const titleInput = screen.getByDisplayValue('Master the craft');
    fireEvent.change(titleInput, { target: { value: 'Master the craft, revised' } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
      await Promise.resolve();
    });
    const [, payload] = updateGoal.mock.calls[0];
    expect(payload).not.toHaveProperty('featureAreas');
    expect(payload.title).toBe('Master the craft, revised');
  });

  it('preserves forward-unknown ids when the override IS changed', async () => {
    // A goal carries a forward-unknown id plus a known one; the user toggles
    // another known area. The unknown id (invisible in this install's UI) must
    // ride along untouched so it is never erased across federation.
    await renderPanel({ ...baseGoal, featureAreas: ['someFutureAreaFromANewerPeer', 'universes'] });
    await openEdit();
    // Toggle a different known area on → override changed.
    fireEvent.click(screen.getByRole('button', { name: /Tribe/ }));
    await act(async () => {
      fireEvent.click(screen.getByText('Save'));
      await Promise.resolve();
    });
    const [, payload] = updateGoal.mock.calls[0];
    expect(payload.featureAreas).toEqual(['someFutureAreaFromANewerPeer', 'universes', 'tribe']);
  });

  it('shows the category-default hint for an override of only forward-unknown ids', async () => {
    // Only forward-unknown ids selected → no visible button is active and the
    // the Goal Progress links fall back to the category default at read time, so the hint
    // must be shown (gating on known-selection, not raw array length).
    await renderPanel({ ...baseGoal, featureAreas: ['someFutureAreaFromANewerPeer'] });
    await openEdit();
    expect(screen.getByText(/Default \(Mastery\):/)).toBeTruthy();
    expect(screen.getByText(/Daily POST, Memory/)).toBeTruthy();
  });

  it('hides POST from the picker and falls back to the next enabled default when POST is disabled', async () => {
    getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
    await renderPanel();
    await openEdit();
    expect(await screen.findByText(/Default \(Mastery\):/)).toBeTruthy();
    expect(screen.getByText(/Default \(Mastery\):/)).toHaveTextContent('Memory');
    expect(screen.queryByText(/Daily POST, Memory/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Daily POST/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Memory/ })).toBeTruthy();
  });
});

describe('GoalDetailPanel link picker load states', () => {
  it('shows an independent retryable error per list, and a distinct empty state on success', async () => {
    getActivities.mockRejectedValueOnce(new Error('activities down'));
    getCalendarAccounts.mockRejectedValueOnce(new Error('calendars down'));
    await renderPanel();

    expect(screen.getByText(/Could not load activities — activities down/)).toBeTruthy();
    expect(screen.getByText(/Could not load calendars — calendars down/)).toBeTruthy();
    expect(screen.queryByText('No activities available to link.')).toBeNull();
    expect(getActivities).toHaveBeenCalledWith({ silent: true });
    expect(getCalendarAccounts).toHaveBeenCalledWith({ silent: true });

    // Retry only the activities list; calendars stay in error.
    getActivities.mockResolvedValueOnce([{ name: 'Running' }]);
    const retries = screen.getAllByRole('button', { name: 'Retry' });
    expect(retries).toHaveLength(2);
    await act(async () => { fireEvent.click(retries[0]); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole('combobox', { name: 'Activity' })).toBeTruthy();
    expect(screen.queryByText(/Could not load activities/)).toBeNull();
    expect(screen.getByText(/Could not load calendars/)).toBeTruthy();
  });

  it('renders explicit empty copy when both lists load successfully but are empty', async () => {
    await renderPanel();
    expect(screen.getByText('No activities available to link.')).toBeTruthy();
    expect(screen.getByText('No calendars available to link.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it('puts time blocks at a set time in a chosen calendar, and shows the saved ones (#26789)', async () => {
  const user = userEvent.setup();
  getCalendarAccounts.mockResolvedValue([{ name: 'Example', subcalendars: [{ calendarId: 'c-focus', name: 'Focus', enabled: true }] }]);
  const saved = { preferredDays: ['mon'], timeSlot: 'evening', sessionDurationMinutes: 90 };
  const { unmount } = await renderPanel({ ...baseGoal, timeBlockConfig: saved });
  await openEdit();
  expect(screen.getByLabelText('Time slot')).toHaveDisplayValue('Evening (18:00)');
  expect(screen.getByLabelText('Google calendar')).toHaveDisplayValue('Main calendar');
  await user.selectOptions(screen.getByLabelText('Time slot'), 'At a set time');
  fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '07:30' } });
  await user.selectOptions(screen.getByLabelText('Google calendar'), 'Focus');
  await user.click(screen.getByText('Save'));
  const timeBlockConfig = { ...saved, timeSlot: '07:30', subcalendarId: 'c-focus' };
  expect(updateGoal).toHaveBeenLastCalledWith('g-1', { timeBlockConfig });
  unmount();

  await renderPanel({ ...baseGoal, timeBlockConfig });
  await openEdit();
  expect(screen.getByLabelText('Start time')).toHaveValue('07:30');
  expect(screen.getByLabelText('Google calendar')).toHaveDisplayValue('Focus');
  getCalendarAccounts.mockResolvedValue([]);
});

it('can clear and save a time block config after removing its last preferred day', async () => {
  await renderPanel({
    ...baseGoal,
    timeBlockConfig: { preferredDays: ['mon'], timeSlot: 'evening', sessionDurationMinutes: 90 },
  });
  await openEdit();

  fireEvent.click(screen.getByRole('button', { name: 'Monday', pressed: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear config' }));
  expect(screen.queryByRole('button', { name: 'Clear config' })).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });
  expect(updateGoal).toHaveBeenCalledWith('g-1', expect.objectContaining({ timeBlockConfig: null }));
});

describe('GoalDetailPanel unsaved edits guard (#24350)', () => {
  it('prompts before navigating away from a dirty edit; Keep editing retains it, Discard proceeds', async () => {
    await renderPanel();
    await openEdit();
    fireEvent.change(screen.getByDisplayValue('Master the craft'), { target: { value: 'Edited title' } });

    fireEvent.click(screen.getByText('Leave goals'));
    expect(screen.getByText('Discard your unsaved goal edits?')).toBeInTheDocument();
    expect(screen.queryByText('Other page')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByDisplayValue('Edited title')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Leave goals'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it('navigates freely when the edit form is untouched', async () => {
    await renderPanel();
    await openEdit();
    await act(async () => { fireEvent.click(screen.getByText('Leave goals')); });
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it('confirms Cancel only when the form is dirty', async () => {
    await renderPanel();
    await openEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    await openEdit();
    fireEvent.change(screen.getByDisplayValue('Master the craft'), { target: { value: 'Edited title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard your unsaved goal edits?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByDisplayValue('Edited title')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});

it('corrects a task of a milestone in place, with the keyboard going to the form and back', async () => {
  const task = { id: 't1', title: 'Mesure', status: 'pending', priority: 'low', estimateMinutes: 30 };
  const milestone = { id: 'm1', title: 'Prepare', tasks: [task] };
  const goal = { ...baseGoal, updatedAt: '2026-01-01T00:00:00.000Z', milestones: [milestone] };
  updateMilestoneTask.mockImplementation(async (_goal, _milestone, _task, data) => ({
    ...goal, updatedAt: '2026-01-02T00:00:00.000Z', milestones: [{ ...milestone, tasks: [{ ...task, ...data }] }],
  }));
  const user = userEvent.setup();
  await renderPanel(goal);
  await pressControl(user, screen.getByRole('button', { name: 'Edit task Mesure' }));
  const title = screen.getByLabelText('Title');
  expect(title).toHaveFocus();
  await user.clear(title);
  await user.type(title, 'Measure');
  await user.selectOptions(screen.getByLabelText('Priority'), 'high');
  await user.clear(screen.getByLabelText('Estimate (minutes)'));
  await pressControl(user, screen.getByRole('button', { name: 'Save' }));
  expect(updateMilestoneTask).toHaveBeenCalledExactlyOnceWith('g-1', 'm1', 't1', { title: 'Measure', priority: 'high', estimateMinutes: null });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit task Measure' })).toHaveFocus());
});

describe('GoalDetailPanel Save with a missing field', () => {
  it('names the preferred days or the title, goes to the field, and sends nothing', async () => {
    await renderPanel({ ...baseGoal, timeBlockConfig: { preferredDays: ['mon'], timeSlot: 'morning', sessionDurationMinutes: 60 } });
    await openEdit();
    const save = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Monday' }));
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose at least one preferred day, or clear the config.');
    expect(screen.getByRole('button', { name: 'Monday' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Tuesday' }));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' ' } });
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent('A goal needs a title.');
    expect(screen.getByLabelText('Title')).toHaveFocus();
    expect(updateGoal).not.toHaveBeenCalled();
  });
});

it('says that a linked activity is gone, only after the activities are read', async () => {
  const goal = {
    ...baseGoal, linkedActivities: [{ activityName: 'Running' }, { activityName: 'Sailing' }],
    feasibility: { totalPerWeek: 0, weeksAvailable: 10, links: [] },
  };
  getActivities.mockRejectedValueOnce(new Error('offline'));
  await renderPanel(goal);
  expect(screen.queryByText(/no longer exists/)).toBeNull();
  cleanup();

  getActivities.mockResolvedValueOnce([{ name: 'Running', cadence: 'week', frequency: 3 }]);
  await renderPanel(goal);
  expect(screen.getAllByText(/no longer exists/)).toHaveLength(1);
  expect(screen.getByText('Sailing').parentElement).toHaveTextContent('This activity no longer exists, so it does not count. Unlink it, or link another one.');
  expect(screen.queryByText('Activity Budget')).toBeNull();
});

it('shows the day a goal was completed or given up, and nothing for one closed earlier', async () => {
  await renderPanel({ ...baseGoal, status: 'completed', completedDate: '2026-03-04' });
  expect(screen.getByText(`Completed ${formatDateNumeric('2026-03-04')}`)).toBeInTheDocument();
  cleanup();
  await renderPanel({ ...baseGoal, status: 'abandoned', abandonedDate: '2026-03-05' });
  expect(screen.getByText(`Abandoned ${formatDateNumeric('2026-03-05')}`)).toBeInTheDocument();
  cleanup();
  await renderPanel({ ...baseGoal, status: 'completed' });
  expect(screen.getByText('Completed')).toBeInTheDocument();
});

describe('GoalDetailPanel work that is not saved yet', () => {
  const leave = () => act(async () => { fireEvent.click(screen.getByText('Leave goals')); });
  const propose = async () => {
    generateGoalPhases.mockResolvedValue([{ title: 'Phase one', targetDate: '2026-02-01', order: 0 }]);
    const view = await renderPanel({ ...baseGoal, targetDate: '2026-12-31' });
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate Plan' })); });
    return view;
  };

  it('asks before a page change drops a proposed plan, and not after it is accepted', async () => {
    await propose();
    await leave();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByLabelText('Phase 1 title')).toHaveValue('Phase one');
    acceptGoalPhases.mockResolvedValue({ ...baseGoal, updatedAt: '2026-01-02T00:00:00.000Z' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept Plan' })); });
    await leave();
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it('asks before a page change drops a progress note', async () => {
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Log progress' }));
    fireEvent.change(screen.getByLabelText('Progress note'), { target: { value: 'Practised' } });
    await leave();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it('does not ask when the goal itself is deleted', async () => {
    deleteGoal.mockResolvedValue({});
    const Panel = () => {
      const navigate = useNavigate();
      return <GoalDetailPanel goal={baseGoal} allGoals={[baseGoal]} onClose={() => navigate('/other')} onRefresh={() => {}} />;
    };
    render(<MemoryRouter initialEntries={['/goals/g-1']}><Routes><Route path="/goals/:goalId" element={<Panel />} /><Route path="/other" element={<p>Other page</p>} /></Routes></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Log progress' }));
    fireEvent.change(screen.getByLabelText('Progress note'), { target: { value: 'Practised' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete goal' })); });
    expect(await screen.findByText('Other page')).toBeInTheDocument();
  });
});

describe('corrections in the lists of a goal (#26827)', () => {
  const button = (name) => screen.getByRole('button', { name });
  const task = { id: 't1', title: 'Cut', status: 'pending', priority: 'low' };
  const goal = {
    ...baseGoal, updatedAt: '2026-01-01T00:00:00.000Z',
    milestones: [{ id: 'm1', title: 'Prepare', tasks: [task] }],
    todos: [{ id: 'd1', title: 'Todo', status: 'pending' }],
    progressLog: [{ id: 'p1', date: '2025-12-20', note: 'Practsied', durationMinutes: 30 }],
    linkedActivities: [{ activityName: 'Walk', requiredFrequency: 4, note: 'By the rivr' }],
  };
  const saved = (patch) => ({ ...goal, ...patch, updatedAt: '2026-01-02T00:00:00.000Z' });

  it('changes the frequency and note of a linked activity in place', async () => {
    const user = userEvent.setup();
    getActivities.mockResolvedValueOnce([{ name: 'Walk', cadence: 'week', frequency: 2 }]);
    linkGoalActivity.mockImplementation(async (_id, link) => saved({ linkedActivities: [link] }));
    await renderPanel(goal);
    await pressControl(user, button('Edit the link to Walk'));
    const frequency = screen.getByLabelText('Times per week for this goal (optional)');
    expect(frequency).toHaveFocus();
    await user.clear(frequency);
    await user.clear(screen.getByLabelText('Activity note (optional)'));
    await user.type(screen.getByLabelText('Activity note (optional)'), 'By the river{Enter}');
    expect(linkGoalActivity).toHaveBeenCalledExactlyOnceWith('g-1', { activityName: 'Walk', requiredFrequency: null, note: 'By the river' });
    expect(await screen.findByText('By the river')).toBeInTheDocument();
    expect(button('Edit the link to Walk')).toHaveFocus();
  });

  it('corrects a progress entry in place and keeps its date', async () => {
    const user = userEvent.setup();
    updateGoalProgressEntry.mockImplementation(async (_id, entryId, data) => saved({ progressLog: [{ id: entryId, ...data }] }));
    await renderPanel(goal);
    await pressControl(user, button(/^Edit progress entry 1/));
    const note = screen.getByLabelText('Note');
    expect(note).toHaveFocus();
    await user.clear(note);
    await user.type(note, 'Practised');
    await pressControl(user, button('Save'));
    expect(updateGoalProgressEntry).toHaveBeenCalledExactlyOnceWith('g-1', 'p1', { date: '2025-12-20', note: 'Practised', durationMinutes: 30 });
    expect(await screen.findByText('Practised')).toBeInTheDocument();
    expect(button(/^Edit progress entry 1/)).toHaveFocus();
  });

  it('adds a single task to a milestone and deletes one after a question', async () => {
    const user = userEvent.setup();
    const milestones = (tasks) => [{ ...goal.milestones[0], tasks }];
    addMilestoneTask.mockImplementation(async (_id, _milestone, data) => saved({ milestones: milestones([task, { id: 't2', ...data }]) }));
    deleteMilestoneTask.mockResolvedValue({ ...saved({ milestones: milestones([task]) }), updatedAt: '2026-01-03T00:00:00.000Z' });
    await renderPanel(goal);
    await pressControl(user, button('Add a task to Prepare'));
    expect(screen.getByLabelText('Title')).toHaveFocus();
    await user.keyboard('Measure{Enter}');
    expect(addMilestoneTask).toHaveBeenCalledExactlyOnceWith('g-1', 'm1', { title: 'Measure', priority: 'medium' });
    expect(await screen.findByText('Measure')).toBeInTheDocument();
    expect(button('Add a task to Prepare')).toHaveFocus();

    await pressControl(user, button('Delete task Measure'));
    expect(deleteMilestoneTask).not.toHaveBeenCalled();
    await pressControl(user, screen.getByTitle('Confirm delete task'));
    expect(deleteMilestoneTask).toHaveBeenCalledWith('g-1', 'm1', 't2');
    await waitFor(() => expect(screen.queryByText('Measure')).toBeNull());
  });

  it.each([
    ['Edit todo Todo', 'Title'], ['Edit milestone Prepare', 'Title'], ['Edit task Cut', 'Title'], ['Add a task to Prepare', 'Title'],
    [/^Edit progress entry 1/, 'Note'], ['Edit the link to Walk', 'Activity note (optional)'],
  ])('asks before the text of the form behind "%s" is dropped', async (name, field) => {
    await renderPanel(goal);
    fireEvent.click(button(name));
    fireEvent.change(screen.getByLabelText(field), { target: { value: 'Half typed' } });

    // By another form, by the goal's own form, and by a link.
    const other = name === 'Edit todo Todo' ? 'Edit milestone Prepare' : 'Edit todo Todo';
    for (const leave of [other, 'Edit']) {
      fireEvent.click(button(leave));
      fireEvent.click(button('Keep editing'));
      expect(screen.getByLabelText(field)).toHaveValue('Half typed');
    }
    await act(async () => { fireEvent.click(screen.getByText('Leave goals')); });
    expect(screen.queryByText('Other page')).toBeNull();
    await act(async () => { fireEvent.click(button('Discard')); });
    expect(screen.getByText('Other page')).toBeInTheDocument();
  });

  it.each(['New todo title', 'New milestone title'])('asks before the text in "%s" is dropped', async (field) => {
    await renderPanel(goal);
    fireEvent.change(screen.getByLabelText(field), { target: { value: 'Half typed' } });
    await act(async () => { fireEvent.click(screen.getByText('Leave goals')); });
    fireEvent.click(button('Keep it'));
    expect(screen.getByLabelText(field)).toHaveValue('Half typed');
  });

  it('goes from an untouched form to another one without a question', async () => {
    await renderPanel(goal);
    fireEvent.click(button('Edit todo Todo'));
    fireEvent.click(button('Edit milestone Prepare'));
    expect(screen.getByLabelText('Description')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit milestone Prepare' })).toBeNull();
    expect(button('Edit todo Todo')).toBeInTheDocument();
  });
});

it('says which events of a linked calendar count, and changes that in place', async () => {
  const link = { subcalendarId: 'c1', subcalendarName: 'Workshop', matchPattern: 'gmy' };
  const goal = { ...baseGoal, updatedAt: '2026-01-01T00:00:00.000Z', linkedCalendars: [link] };
  linkGoalCalendar.mockImplementation(async (_id, saved) => ({ ...goal, updatedAt: '2026-01-02T00:00:00.000Z', linkedCalendars: [saved] }));
  const user = userEvent.setup();
  await renderPanel(goal);
  expect(screen.getByText('Only events that contain “gmy”')).toBeInTheDocument();
  await pressControl(user, screen.getByRole('button', { name: 'Edit the link to Workshop' }));
  const text = screen.getByLabelText('Only events that contain this text (optional)');
  expect(text).toHaveFocus();
  await user.clear(text);
  await user.type(text, 'gym{Enter}');
  expect(linkGoalCalendar).toHaveBeenCalledExactlyOnceWith('g-1', { ...link, matchPattern: 'gym' });
  expect(await screen.findByText('Only events that contain “gym”')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Edit the link to Workshop' })).toHaveFocus();
});

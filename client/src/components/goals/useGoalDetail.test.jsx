import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const getActivities = vi.fn(() => Promise.resolve([]));
const getSettings = vi.fn(() => Promise.resolve({ timezone: 'America/Los_Angeles' }));
const getCalendarAccounts = vi.fn(() => Promise.resolve([]));
const scheduleGoalTimeBlocks = vi.fn(() => Promise.resolve({}));
const removeGoalSchedule = vi.fn(() => Promise.resolve({}));
const rescheduleGoalTimeBlocks = vi.fn(() => Promise.resolve({}));
const checkInGoal = vi.fn(() => Promise.resolve({ id: 'check-in-1' }));
const updateGoalProgress = vi.fn(() => Promise.resolve({}));
const updateGoal = vi.fn(() => Promise.resolve({}));
const addGoalProgress = vi.fn(() => Promise.resolve({}));
const addGoalTodo = vi.fn(() => Promise.resolve({}));
const generateGoalPhases = vi.fn(() => Promise.resolve([]));
const decomposeGoal = vi.fn(() => Promise.resolve([]));
const addGoalMilestone = vi.fn(() => Promise.resolve({}));
const completeGoalMilestone = vi.fn(() => Promise.resolve({}));
const completeMilestoneTask = vi.fn(() => Promise.resolve({}));
const acceptGoalPhases = vi.fn(() => Promise.resolve({}));
const acceptGoalDecomposition = vi.fn(() => Promise.resolve({}));
const deleteGoal = vi.fn(() => Promise.resolve({}));
const updateGoalTodo = vi.fn(() => Promise.resolve({}));
const deleteGoalTodo = vi.fn(() => Promise.resolve({}));
const deleteGoalProgress = vi.fn(() => Promise.resolve({}));
const linkGoalActivity = vi.fn(() => Promise.resolve({}));
const unlinkGoalActivity = vi.fn(() => Promise.resolve({}));
const linkGoalCalendar = vi.fn(() => Promise.resolve({}));
const unlinkGoalCalendar = vi.fn(() => Promise.resolve({}));

vi.mock('../../hooks/useDefaultModel', () => ({ default: () => ({ source: 'system' }), defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }) }));
vi.mock('../../services/apiMeatspace.js', () => ({
  getActivities: (...args) => getActivities(...args),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: (...args) => getSettings(...args),
}));
vi.mock('../../services/apiCalendar.js', () => ({
  getCalendarAccounts: (...args) => getCalendarAccounts(...args),
}));
vi.mock('../../services/apiGoals.js', () => ({
  scheduleGoalTimeBlocks: (...args) => scheduleGoalTimeBlocks(...args),
  removeGoalSchedule: (...args) => removeGoalSchedule(...args),
  rescheduleGoalTimeBlocks: (...args) => rescheduleGoalTimeBlocks(...args),
  checkInGoal: (...args) => checkInGoal(...args),
  updateGoalProgress: (...args) => updateGoalProgress(...args),
  updateGoal: (...args) => updateGoal(...args),
  addGoalProgress: (...args) => addGoalProgress(...args),
  addGoalTodo: (...args) => addGoalTodo(...args),
  generateGoalPhases: (...args) => generateGoalPhases(...args),
  decomposeGoal: (...args) => decomposeGoal(...args),
  addGoalMilestone: (...args) => addGoalMilestone(...args),
  completeGoalMilestone: (...args) => completeGoalMilestone(...args),
  completeMilestoneTask: (...args) => completeMilestoneTask(...args),
  acceptGoalPhases: (...args) => acceptGoalPhases(...args),
  acceptGoalDecomposition: (...args) => acceptGoalDecomposition(...args),
  deleteGoal: (...args) => deleteGoal(...args),
  updateGoalTodo: (...args) => updateGoalTodo(...args),
  deleteGoalTodo: (...args) => deleteGoalTodo(...args),
  deleteGoalProgress: (...args) => deleteGoalProgress(...args),
  linkGoalActivity: (...args) => linkGoalActivity(...args),
  unlinkGoalActivity: (...args) => unlinkGoalActivity(...args),
  linkGoalCalendar: (...args) => linkGoalCalendar(...args),
  unlinkGoalCalendar: (...args) => unlinkGoalCalendar(...args),
}));

const { useGoalDetail } = await import('./useGoalDetail');

const GOAL = { id: 'goal-1', title: 'Example Goal', horizon: 'quarter', category: 'health' };

const renderGoalDetail = (onRefresh = vi.fn()) => ({
  onRefresh,
  ...renderHook(() => useGoalDetail({ goal: GOAL, allGoals: [GOAL], onClose: vi.fn(), onRefresh }))
});

// Each row is [handler name, the mocked api fn it must call].
const SCHEDULING_ACTIONS = [
  ['handleSchedule', () => scheduleGoalTimeBlocks],
  ['handleRemoveSchedule', () => removeGoalSchedule],
  ['handleReschedule', () => rescheduleGoalTimeBlocks]
];

describe('useGoalDetail saveEdit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateGoal.mockResolvedValue({});
  });

  it('gates duplicate saves while the update is in flight', async () => {
    let release;
    updateGoal.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const { result } = renderGoalDetail();
    act(() => { result.current.startEdit(); });
    let first;
    act(() => { first = result.current.saveEdit(); });
    expect(result.current.saving).toBe(true);
    await act(async () => { await result.current.saveEdit(); });
    expect(updateGoal).toHaveBeenCalledTimes(1);
    await act(async () => { release({}); await first; });
    expect(result.current.saving).toBe(false);
  });

  it('keeps a concurrent feature-area edit when the local form has not changed that field', async () => {
    const { result, rerender } = renderHook(
      ({ goal }) => useGoalDetail({ goal, allGoals: [goal] }),
      { initialProps: { goal: { ...GOAL, featureAreas: ['post'] } } },
    );
    act(() => { result.current.startEdit(); });
    rerender({ goal: { ...GOAL, featureAreas: ['browser'] } });
    await act(async () => { await result.current.saveEdit(); });

    expect(updateGoal.mock.calls[0][1]).not.toHaveProperty('featureAreas');
  });

  it('sends only the edited fields, so a change made elsewhere meanwhile survives', async () => {
    const { result } = renderGoalDetail();
    act(() => { result.current.startEdit(); });
    act(() => { result.current.setForm(form => ({ ...form, targetDate: '2027-03-01' })); });
    await act(async () => { await result.current.saveEdit(); });

    expect(updateGoal).toHaveBeenCalledWith('goal-1', { targetDate: '2027-03-01' });
  });

  it('saves a tag that was typed and not added', async () => {
    const { result } = renderGoalDetail();
    act(() => { result.current.startEdit(); });
    act(() => { result.current.setTagInput(' outdoors '); });
    await act(async () => { await result.current.saveEdit(); });
    expect(updateGoal).toHaveBeenLastCalledWith('goal-1', { tags: ['outdoors'] });
  });

  it('keeps edit mode and form data when saving fails', async () => {
    updateGoal.mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();
    act(() => { result.current.startEdit(); });
    const originalForm = result.current.form;
    await act(async () => { await result.current.saveEdit(); });
    expect(result.current.saving).toBe(false);
    expect(result.current.editing).toBe(true);
    expect(result.current.form).toEqual(originalForm);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});

describe('useGoalDetail scheduling actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    scheduleGoalTimeBlocks.mockResolvedValue({});
    removeGoalSchedule.mockResolvedValue({});
    rescheduleGoalTimeBlocks.mockResolvedValue({});
  });

  it.each(SCHEDULING_ACTIONS)('%s calls its endpoint with the goal id and clears busy on success', async (handler, apiFn) => {
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current[handler](); });

    expect(apiFn()).toHaveBeenCalledWith(GOAL.id);
    expect(result.current.schedulingBusy).toBe(false);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each(SCHEDULING_ACTIONS)('%s flips schedulingBusy true while the request is in flight', async (handler, apiFn) => {
    let release;
    apiFn().mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { result } = renderGoalDetail();

    let pending;
    act(() => { pending = result.current[handler](); });
    expect(result.current.schedulingBusy).toBe(true);

    await act(async () => { release({}); await pending; });
    expect(result.current.schedulingBusy).toBe(false);
  });

  // Issue #3517: a rejected request used to abort before setSchedulingBusy(false),
  // latching every scheduling button on "Scheduling..." until a full page reload.
  it.each(SCHEDULING_ACTIONS)('%s clears schedulingBusy when the request rejects', async (handler, apiFn) => {
    apiFn().mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current[handler](); });

    expect(result.current.schedulingBusy).toBe(false);
    // The panel still refreshes so a partially-written schedule shows real state.
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each(SCHEDULING_ACTIONS)('%s can be retried after a failure', async (handler, apiFn) => {
    apiFn().mockRejectedValueOnce(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => { await result.current[handler](); });
    expect(result.current.schedulingBusy).toBe(false);

    // The retry is the click that was impossible while the flag stayed latched.
    await act(async () => { await result.current[handler](); });
    expect(apiFn()).toHaveBeenCalledTimes(2);
    expect(result.current.schedulingBusy).toBe(false);
  });

  // A bare `.catch()` on the call would miss this: it never gets attached when the
  // action throws before handing back a promise, so the reset would be skipped and
  // the buttons would latch exactly as they did before the fix.
  it.each(SCHEDULING_ACTIONS)('%s clears schedulingBusy when the action throws synchronously', async (handler, apiFn) => {
    apiFn().mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current[handler](); });

    expect(result.current.schedulingBusy).toBe(false);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not surface a rejection to the caller as an unhandled promise', async () => {
    scheduleGoalTimeBlocks.mockRejectedValue(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => {
      await expect(result.current.handleSchedule()).resolves.toBeUndefined();
    });
  });
});

// Issue #3518: handleCheckIn opened the accordion and refreshed unconditionally, so
// a failed check-in expanded an unchanged list with no sign anything went wrong.
describe('useGoalDetail handleCheckIn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    checkInGoal.mockResolvedValue({ id: 'check-in-1' });
  });

  it('opens the check-ins list and refreshes when the server returns a check-in', async () => {
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current.handleCheckIn(); });

    expect(checkInGoal).toHaveBeenCalledWith(GOAL.id, {});
    expect(result.current.checkInsOpen).toBe(true);
    expect(result.current.checkingIn).toBe(false);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('flips checkingIn true while the request is in flight', async () => {
    let release;
    checkInGoal.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { result } = renderGoalDetail();

    let pending;
    act(() => { pending = result.current.handleCheckIn(); });
    expect(result.current.checkingIn).toBe(true);

    await act(async () => { release({ id: 'check-in-1' }); await pending; });
    expect(result.current.checkingIn).toBe(false);
  });

  it('leaves the check-ins list closed and skips the refresh when the request rejects', async () => {
    checkInGoal.mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current.handleCheckIn(); });

    expect(result.current.checkInsOpen).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
    // The button must re-arm — the failure is recoverable by clicking again.
    expect(result.current.checkingIn).toBe(false);
  });

  // A 204/empty body is "nothing was created", not a check-in worth revealing.
  it('leaves the check-ins list closed when the server returns no check-in', async () => {
    checkInGoal.mockResolvedValue(null);
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current.handleCheckIn(); });

    expect(result.current.checkInsOpen).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(result.current.checkingIn).toBe(false);
  });

  // A bare `.catch()` never gets attached when the call throws before handing back
  // a promise, so the reset would be skipped and the button would latch forever.
  it('clears checkingIn when the api call throws synchronously', async () => {
    checkInGoal.mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current.handleCheckIn(); });

    expect(result.current.checkingIn).toBe(false);
    expect(result.current.checkInsOpen).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not surface a rejection to the caller as an unhandled promise', async () => {
    checkInGoal.mockRejectedValue(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => {
      await expect(result.current.handleCheckIn()).resolves.toBeUndefined();
    });
  });

  it('can be retried after a failure', async () => {
    checkInGoal.mockRejectedValueOnce(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => { await result.current.handleCheckIn(); });
    expect(result.current.checkInsOpen).toBe(false);

    await act(async () => { await result.current.handleCheckIn(); });
    expect(checkInGoal).toHaveBeenCalledTimes(2);
    expect(result.current.checkInsOpen).toBe(true);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

// Issue #3520: the handler threw on a failed PUT, so ProgressSlider kept rendering
// the dragged percentage as if it had been saved.
describe('useGoalDetail handleProgressChange', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    updateGoalProgress.mockResolvedValue({});
  });

  it('applies the server goal and reports success', async () => {
    updateGoalProgress.mockResolvedValueOnce({ ...GOAL, progress: 85, updatedAt: '2026-01-01T00:00:00.000Z' });
    const { result, onRefresh } = renderGoalDetail();

    let outcome;
    await act(async () => { outcome = await result.current.handleProgressChange(85); });

    expect(updateGoalProgress).toHaveBeenCalledWith(GOAL.id, 85);
    expect(result.current.goal.progress).toBe(85);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(outcome).toBe(true);
  });

  it('reports failure and skips the refresh when the request rejects', async () => {
    updateGoalProgress.mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();

    let outcome;
    await act(async () => { outcome = await result.current.handleProgressChange(85); });

    expect(outcome).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  // A bare `.catch()` never gets attached when the call throws before handing back a
  // promise, so the failure would surface as a rejection instead of a `false`.
  it('reports failure when the api call throws synchronously', async () => {
    updateGoalProgress.mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result, onRefresh } = renderGoalDetail();

    let outcome;
    await act(async () => { outcome = await result.current.handleProgressChange(85); });

    expect(outcome).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not surface a rejection to the caller as an unhandled promise', async () => {
    updateGoalProgress.mockRejectedValue(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => {
      await expect(result.current.handleProgressChange(85)).resolves.toBe(false);
    });
  });
});

describe('useGoalDetail creation actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    addGoalProgress.mockResolvedValue({});
    addGoalTodo.mockResolvedValue({});
  });

  it('gates duplicate progress submissions and refreshes after success', async () => {
    let release;
    addGoalProgress.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const { result, onRefresh } = renderGoalDetail();
    act(() => { result.current.setProgressForm({ date: '2026-08-27', note: 'Shipped it', durationMinutes: '' }); });
    let first;
    act(() => { first = result.current.handleAddProgress(); });
    expect(result.current.progressSubmitting).toBe(true);
    await act(async () => { await result.current.handleAddProgress(); });
    expect(addGoalProgress).toHaveBeenCalledTimes(1);
    await act(async () => { release({}); await first; });
    expect(result.current.progressSubmitting).toBe(false);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('preserves progress input and skips refresh after failure', async () => {
    addGoalProgress.mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();
    act(() => { result.current.setProgressForm({ date: '2026-08-27', note: 'Retry me', durationMinutes: '5' }); });
    await act(async () => { await result.current.handleAddProgress(); });
    expect(result.current.progressForm.note).toBe('Retry me');
    expect(result.current.progressSubmitting).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('gates duplicate todo submissions and preserves input after failure', async () => {
    let release;
    addGoalTodo.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const { result } = renderGoalDetail();
    act(() => { result.current.setNewTodoTitle('Follow up'); });
    let first;
    act(() => { first = result.current.handleAddTodo(); });
    expect(result.current.todoSubmitting).toBe(true);
    await act(async () => { await result.current.handleAddTodo(); });
    expect(addGoalTodo).toHaveBeenCalledTimes(1);
    await act(async () => { release({}); await first; });
    expect(result.current.todoSubmitting).toBe(false);
  });
});

// Issue #5201: a failed generate/decompose left the previous proposal on screen
// once the "Generating..."/"Decomposing..." label reset, reading as if the new
// request had succeeded and returned the same result again.
describe('useGoalDetail handleGeneratePhases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    generateGoalPhases.mockResolvedValue([{ title: 'Phase 1', order: 0 }]);
  });

  it('sets the proposal and clears generatingPhases on success', async () => {
    const { result } = renderGoalDetail();

    await act(async () => { await result.current.handleGeneratePhases(); });

    expect(generateGoalPhases).toHaveBeenCalledWith(GOAL.id, {});
    expect(result.current.proposedPhases).toEqual([{ title: 'Phase 1', order: 0, _key: 'phase-0' }]);
    expect(result.current.generatingPhases).toBe(false);
  });

  it('clears a stale proposal and generatingPhases when the request rejects', async () => {
    generateGoalPhases.mockResolvedValueOnce([{ title: 'Old phase', order: 0 }]);
    const { result } = renderGoalDetail();
    await act(async () => { await result.current.handleGeneratePhases(); });
    expect(result.current.proposedPhases).toEqual([{ title: 'Old phase', order: 0, _key: 'phase-0' }]);

    generateGoalPhases.mockRejectedValueOnce(new Error('server exploded'));
    await act(async () => { await result.current.handleGeneratePhases(); });

    expect(result.current.proposedPhases).toBeNull();
    expect(result.current.generatingPhases).toBe(false);
  });

  // A bare `.catch()` never gets attached when the call throws before handing back
  // a promise, so the reset would be skipped and the button would latch forever.
  it('clears generatingPhases when the api call throws synchronously', async () => {
    generateGoalPhases.mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result } = renderGoalDetail();

    await act(async () => { await result.current.handleGeneratePhases(); });

    expect(result.current.generatingPhases).toBe(false);
    expect(result.current.proposedPhases).toBeNull();
  });

  it('does not surface a rejection to the caller as an unhandled promise', async () => {
    generateGoalPhases.mockRejectedValue(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => {
      await expect(result.current.handleGeneratePhases()).resolves.toBeUndefined();
    });
  });
});

describe('useGoalDetail handleDecompose', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    decomposeGoal.mockResolvedValue([{ title: 'Milestone 1', order: 0 }]);
  });

  it('sets the proposal (stamped with a client key) and clears decomposing on success', async () => {
    const { result } = renderGoalDetail();

    await act(async () => { await result.current.handleDecompose(); });

    expect(decomposeGoal).toHaveBeenCalledWith(GOAL.id, {});
    expect(result.current.proposedDecomposition).toEqual([{ title: 'Milestone 1', order: 0, targetDate: '', _key: 'prop-0' }]);
    expect(result.current.decomposing).toBe(false);
  });

  it('clears a stale proposal and decomposing when the request rejects', async () => {
    decomposeGoal.mockResolvedValueOnce([{ title: 'Old milestone', order: 0 }]);
    const { result } = renderGoalDetail();
    await act(async () => { await result.current.handleDecompose(); });
    expect(result.current.proposedDecomposition).not.toBeNull();

    decomposeGoal.mockRejectedValueOnce(new Error('server exploded'));
    await act(async () => { await result.current.handleDecompose(); });

    expect(result.current.proposedDecomposition).toBeNull();
    expect(result.current.decomposing).toBe(false);
  });

  // A bare `.catch()` never gets attached when the call throws before handing back
  // a promise, so the reset would be skipped and the button would latch forever.
  it('clears decomposing when the api call throws synchronously', async () => {
    decomposeGoal.mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result } = renderGoalDetail();

    await act(async () => { await result.current.handleDecompose(); });

    expect(result.current.decomposing).toBe(false);
    expect(result.current.proposedDecomposition).toBeNull();
  });

  it('does not surface a rejection to the caller as an unhandled promise', async () => {
    decomposeGoal.mockRejectedValue(new Error('server exploded'));
    const { result } = renderGoalDetail();

    await act(async () => {
      await expect(result.current.handleDecompose()).resolves.toBeUndefined();
    });
  });
});

describe('useGoalDetail milestone actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    addGoalMilestone.mockResolvedValue({});
    completeGoalMilestone.mockResolvedValue({});
    completeMilestoneTask.mockResolvedValue({});
  });

  it('gates duplicate milestone submissions and clears the form after success', async () => {
    let release;
    addGoalMilestone.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const { result } = renderGoalDetail();
    act(() => { result.current.setNewMilestone({ title: 'Ship it', targetDate: '' }); });

    let first;
    act(() => { first = result.current.handleAddMilestone(); });
    expect(result.current.milestoneSubmitting).toBe(true);
    await act(async () => { await result.current.handleAddMilestone(); });
    expect(addGoalMilestone).toHaveBeenCalledTimes(1);
    await act(async () => { release({}); await first; });
    expect(result.current.milestoneSubmitting).toBe(false);
    expect(result.current.newMilestone).toEqual({ title: '', targetDate: '' });
  });

  it('preserves milestone input and clears submitting after failure', async () => {
    addGoalMilestone.mockRejectedValue(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();
    act(() => { result.current.setNewMilestone({ title: 'Retry me', targetDate: '2026-09-01' }); });

    await act(async () => { await result.current.handleAddMilestone(); });
    expect(result.current.newMilestone).toEqual({ title: 'Retry me', targetDate: '2026-09-01' });
    expect(result.current.milestoneSubmitting).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ['completeGoalMilestone', completeGoalMilestone, 'handleCompleteMilestone'],
    ['completeMilestoneTask', completeMilestoneTask, 'handleCompleteMilestoneTask']
  ])('%s swallows rejected requests and can be retried', async (_name, apiFn, handler) => {
    apiFn.mockRejectedValueOnce(new Error('server exploded'));
    const { result, onRefresh } = renderGoalDetail();

    await act(async () => {
      await expect(handler === 'handleCompleteMilestone'
        ? result.current[handler]('milestone-1')
        : result.current[handler]('milestone-1', 'task-1')).resolves.toBeUndefined();
    });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(result.current.milestoneActions.size).toBe(0);

    await act(async () => {
      await (handler === 'handleCompleteMilestone'
        ? result.current[handler]('milestone-1')
        : result.current[handler]('milestone-1', 'task-1'));
    });
    expect(apiFn).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['completeGoalMilestone', completeGoalMilestone, 'handleCompleteMilestone'],
    ['completeMilestoneTask', completeMilestoneTask, 'handleCompleteMilestoneTask']
  ])('%s clears its action state when the API throws synchronously', async (_name, apiFn, handler) => {
    apiFn.mockImplementation(() => { throw new Error('threw before returning a promise'); });
    const { result, onRefresh } = renderGoalDetail();
    await act(async () => {
      await expect(handler === 'handleCompleteMilestone'
        ? result.current[handler]('milestone-1')
        : result.current[handler]('milestone-1', 'task-1')).resolves.toBeUndefined();
    });
    expect(result.current.milestoneActions.size).toBe(0);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});

// 01:30 UTC is the previous evening in the configured zone (UTC-8), so the
// progress entry must default to that local day, not the UTC day.
describe('useGoalDetail progress entry date', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
    addGoalProgress.mockResolvedValue({});
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T01:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('defaults to the user-local day when the form opens', async () => {
    const { result } = renderGoalDetail();
    await act(async () => {});
    act(() => { result.current.setShowProgressForm(true); });
    expect(result.current.progressForm.date).toBe('2026-11-06');
  });

  it('submits a hand-picked date unchanged', async () => {
    const { result } = renderGoalDetail();
    await act(async () => {});
    act(() => { result.current.setShowProgressForm(true); });
    act(() => { result.current.setProgressForm({ ...result.current.progressForm, date: '2026-10-01', note: 'Backfill' }); });
    await act(async () => { await result.current.handleAddProgress(); });
    expect(addGoalProgress).toHaveBeenCalledWith('goal-1', expect.objectContaining({ date: '2026-10-01' }));
  });
});

describe('useGoalDetail guarded mutations', () => {
  const PHASES = [{ title: 'P1', description: '', targetDate: '2030-01-01', order: 0 }];
  // Each row: [name, call, api mock]
  const CASES = [
    ['handleSetStatus', r => r.handleSetStatus('completed'), () => updateGoal],
    ['handleUpdateTodo', r => r.handleUpdateTodo('todo-1', { title: 'Example' }), () => updateGoalTodo],
    ['handleDelete', r => r.handleDelete(), () => deleteGoal],
    ['handleDeleteProgress', r => r.handleDeleteProgress('p1'), () => deleteGoalProgress],
    ['handleUnlinkActivity', r => r.handleUnlinkActivity('Run'), () => unlinkGoalActivity],
    ['handleUnlinkCalendar', r => r.handleUnlinkCalendar('cal-1'), () => unlinkGoalCalendar],
    ['handleToggleTodo', r => r.handleToggleTodo({ id: 't1', status: 'pending' }), () => updateGoalTodo],
    ['handleDeleteTodo', r => r.handleDeleteTodo('t1'), () => deleteGoalTodo]
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    getActivities.mockResolvedValue([]);
    getCalendarAccounts.mockResolvedValue([]);
  });

  it.each(CASES)('%s ignores a duplicate call while in flight', async (_n, call, api) => {
    let release;
    api().mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const { result } = renderGoalDetail();
    let first;
    act(() => { first = call(result.current); });
    expect(result.current.pendingActions.size).toBe(1);
    await act(async () => { await call(result.current); });
    expect(api()).toHaveBeenCalledTimes(1);
    await act(async () => { release({}); await first; });
    expect(result.current.pendingActions.size).toBe(0);
  });

  it.each(CASES)('%s swallows an API rejection without refreshing', async (_n, call, api) => {
    api().mockRejectedValueOnce(new Error('boom'));
    const { result, onRefresh } = renderGoalDetail();
    await act(async () => { await call(result.current); });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(result.current.pendingActions.size).toBe(0);
  });

  it('handleAcceptPhases gates double-clicks and keeps the proposal on failure', async () => {
    generateGoalPhases.mockResolvedValueOnce(PHASES);
    const { result, onRefresh } = renderGoalDetail();
    await act(async () => { await result.current.handleGeneratePhases(); });
    expect(result.current.proposedPhases[0]._key).toBeTruthy();

    acceptGoalPhases.mockRejectedValueOnce(new Error('boom'));
    await act(async () => { await result.current.handleAcceptPhases(); });
    expect(result.current.proposedPhases).toHaveLength(1);
    expect(onRefresh).not.toHaveBeenCalled();

    let release;
    acceptGoalPhases.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    let first;
    act(() => { first = result.current.handleAcceptPhases(); });
    await act(async () => { await result.current.handleAcceptPhases(); });
    expect(acceptGoalPhases).toHaveBeenCalledTimes(2);
    await act(async () => { release({}); await first; });
    expect(result.current.proposedPhases).toBeNull();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('handleAcceptDecomposition keeps the proposal on failure', async () => {
    decomposeGoal.mockResolvedValueOnce([{ title: 'M1', tasks: [] }]);
    const { result, onRefresh } = renderGoalDetail();
    await act(async () => { await result.current.handleDecompose(); });
    acceptGoalDecomposition.mockRejectedValueOnce(new Error('boom'));
    await act(async () => { await result.current.handleAcceptDecomposition(); });
    expect(result.current.proposedDecomposition).toHaveLength(1);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('handleLinkActivity keeps the selection on failure', async () => {
    linkGoalActivity.mockRejectedValueOnce(new Error('boom'));
    const { result } = renderGoalDetail();
    act(() => { result.current.setSelectedActivity('Run'); });
    await act(async () => { await result.current.handleLinkActivity(); });
    expect(result.current.selectedActivity).toBe('Run');
  });
});

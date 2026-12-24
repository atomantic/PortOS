/**
 * All state + handlers backing the GoalDetailPanel (edit form, todos, milestones, plan/phases,
 * check-ins, progress log, activity/calendar links).
 *
 * Loads activities + subcalendars on mount. Use when: GoalDetailPanel composition shell; not intended
 * for reuse outside the goals panel.
 */

import { useState, useRef, useEffect } from 'react';
import { getActivities } from '../../services/apiMeatspace.js';
import { getCalendarAccounts } from '../../services/apiCalendar.js';
import {
  updateGoal,
  generateGoalPhases,
  acceptGoalPhases,
  decomposeGoal,
  acceptGoalDecomposition,
  completeMilestoneTask,
  addMilestoneTask,
  updateMilestoneTask,
  deleteMilestoneTask,
  checkInGoal,
  scheduleGoalTimeBlocks,
  removeGoalSchedule,
  rescheduleGoalTimeBlocks,
  deleteGoal,
  addGoalMilestone,
  updateGoalMilestone,
  deleteGoalMilestone,
  completeGoalMilestone,
  linkGoalActivity,
  addGoalProgress,
  updateGoalProgressEntry,
  deleteGoalProgress,
  unlinkGoalActivity,
  linkGoalCalendar,
  unlinkGoalCalendar,
  updateGoalProgress,
  addGoalTodo,
  updateGoalTodo,
  deleteGoalTodo,
} from '../../services/apiGoals.js';
import useListResource from '../../hooks/useListResource';
import useUserTimezone from '../../hooks/useUserTimezone.js';
import toast from '../ui/Toast';
import { plural } from '../../lib/formatters';
import { todayKeyInTimezone } from '../../lib/timezone.js';
import { toUserDayKey } from '../../../../server/lib/activeDays.js';
import { comingTimeBlocks } from '../../../../server/lib/digitalTwin/goalTimeBlocks.js';
import { CHECK_IN_STATUS_CONFIG, MAX_TAGS, MAX_TAG_LENGTH } from './goalConstants';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { pickedSelection } from '../../lib/providers/providerModels';

// Module-level so useListResource sees a stable fetcher. silent: the pickers
// render their own inline error + Retry, so the default toast would duplicate it.
const fetchActivities = () => getActivities({ silent: true });
const fetchSubcalendars = async () => {
  const accounts = await getCalendarAccounts({ silent: true });
  const scs = [];
  for (const account of (accounts || [])) {
    for (const sc of (account.subcalendars || [])) {
      if (sc.enabled && !sc.dormant) scs.push({ ...sc, accountName: account.name });
    }
  }
  return scs;
};

export function useGoalDetail({ goal: treeGoal, allGoals, onClose, onRefresh }) {
  const selection = pickedSelection(defaultModelSelection(useDefaultModel()));
  const [savedGoal, setSavedGoal] = useState(null);
  // The mutation response leads until a tree read reaches the same revision.
  // Keep tree-only readings (velocity, feasibility, etc.) until they are recomputed.
  const goal = savedGoal && savedGoal.id === treeGoal?.id
    && Date.parse(savedGoal.updatedAt) > (Date.parse(treeGoal.updatedAt) || 0)
    ? { ...treeGoal, ...savedGoal }
    : treeGoal;
  const applyGoal = (updatedGoal) => {
    setSavedGoal(previous => previous && Date.parse(previous.updatedAt) > Date.parse(updatedGoal.updatedAt)
      ? previous : updatedGoal);
  };
  const [editing, setEditing] = useState(false);
  // JSON of the form as startEdit seeded it; isEditDirty and saveEdit compare against it.
  const editSnapshot = useRef('');
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({});
  const [tagInput, setTagInput] = useState('');
  const [newMilestone, setNewMilestone] = useState({ title: '', targetDate: '' });
  const [milestoneSubmitting, setMilestoneSubmitting] = useState(false);
  const milestoneSubmittingRef = useRef(false);
  const [milestoneActions, setMilestoneActions] = useState(() => new Set());
  const activitiesList = useListResource(fetchActivities);
  const activities = activitiesList.items;
  const [selectedActivity, setSelectedActivity] = useState('');
  const [activityFrequency, setActivityFrequency] = useState('');
  const [activityNote, setActivityNote] = useState('');
  const [showProgressForm, setShowProgressForm] = useState(false);
  const userTimezone = useUserTimezone();
  const freshProgressForm = () => ({ date: todayKeyInTimezone(userTimezone), note: '', durationMinutes: '' });
  const [progressForm, setProgressForm] = useState(freshProgressForm);
  // The timezone resolves after mount, so re-key the default date whenever the form opens.
  useEffect(() => {
    if (showProgressForm) setProgressForm(f => ({ ...f, date: todayKeyInTimezone(userTimezone) }));
  }, [showProgressForm, userTimezone]);
  const [progressSubmitting, setProgressSubmitting] = useState(false);
  const progressSubmittingRef = useRef(false);
  const subcalendarsList = useListResource(fetchSubcalendars);
  const subcalendars = subcalendarsList.items;
  const [selectedCalendar, setSelectedCalendar] = useState('');
  const [calendarMatchPattern, setCalendarMatchPattern] = useState('');
  const [newTodoTitle, setNewTodoTitle] = useState('');
  const [newTodoPriority, setNewTodoPriority] = useState('medium');
  const [newTodoEstimate, setNewTodoEstimate] = useState('');
  const [todoSubmitting, setTodoSubmitting] = useState(false);
  const todoSubmittingRef = useRef(false);
  // Plan & scheduling state
  const [planOpen, setPlanOpen] = useState(false);
  const [generatingPhases, setGeneratingPhases] = useState(false);
  const [proposedPhases, setProposedPhases] = useState(null);
  const [decomposing, setDecomposing] = useState(false);
  const [proposedDecomposition, setProposedDecomposition] = useState(null);
  const [schedulingBusy, setSchedulingBusy] = useState(false);
  // What was completed or given up last, for the question about its coming time blocks: `{ milestoneId? }`.
  const [closed, setClosed] = useState(null);
  const [checkInsOpen, setCheckInsOpen] = useState(false);
  const [checkingIn, setCheckingIn] = useState(false);
  // What the last model or calendar run ended with, for a screen reader.
  const [resultStatus, setResultStatus] = useState('');
  // The one edit form that is open in the lists, as `todo:<id>` or `task:<id>`, and the one opened last.
  const [openForm, setOpenForm] = useState(null);
  const [lastForm, setLastForm] = useState(null);
  const [formDirty, setFormDirty] = useState(false);
  const showForm = (key) => { setOpenForm(key); setLastForm(key); };
  const closeForm = () => setOpenForm(null);
  // In-flight keys for one-shot mutations (accept/complete/link/toggle/delete). The ref is the
  // synchronous double-click guard (state lags a render); the Set mirrors it so buttons can disable.
  const pendingRef = useRef(new Set());
  const [pendingActions, setPendingActions] = useState(() => new Set());

  // Runs `fn` at most once per key at a time. Failures are swallowed on purpose — `request()` already
  // toasts them — so callers never leak an unhandled rejection and their proposal/input state is
  // left untouched for retry. Resolves true only when `fn` succeeded.
  const runGuarded = async (key, fn) => {
    if (pendingRef.current.has(key)) return false;
    pendingRef.current.add(key);
    setPendingActions(new Set(pendingRef.current));
    try {
      await fn();
      return true;
    } catch {
      return false;
    } finally {
      pendingRef.current.delete(key);
      setPendingActions(new Set(pendingRef.current));
    }
  };

  const runGoalUpdate = (key, mutate) => runGuarded(key, async () => {
    applyGoal(await mutate());
  });

  const startEdit = () => {
    const initial = {
      title: goal.title,
      description: goal.description || '',
      horizon: goal.horizon,
      category: goal.category,
      goalType: goal.goalType || 'standard',
      parentId: goal.parentId || '',
      tags: [...(goal.tags || [])],
      targetDate: goal.targetDate || '',
      timeBlockConfig: goal.timeBlockConfig || null,
      // Per-goal related-pages override (issue #2679). An empty
      // array = "no override" — getGoalFeatureAreas falls back to the category
      // default, so we don't need a separate null sentinel here.
      featureAreas: [...(goal.featureAreas || [])]
    };
    editSnapshot.current = JSON.stringify(initial);
    setForm(initial);
    setTagInput('');
    closeForm();
    setEditing(true);
  };

  const tagsWithTyped = () => {
    const tag = tagInput.trim().slice(0, MAX_TAG_LENGTH);
    return tag && form.tags.length < MAX_TAGS && !form.tags.includes(tag) ? [...form.tags, tag] : form.tags;
  };

  const saveEdit = async () => {
    if (saving) return;
    // Send only what was edited here: the form is a snapshot from startEdit, so an
    // untouched field would undo a change made meanwhile on another screen or peer.
    // An edited featureAreas goes out whole, with ids this version does not know.
    const seeded = JSON.parse(editSnapshot.current);
    // A tag that was typed and not added yet belongs to the edit too.
    const payload = Object.fromEntries(Object.entries({ ...form, tags: tagsWithTyped() })
      .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(seeded[key]))
      .map(([key, value]) => [key, ['parentId', 'targetDate', 'timeBlockConfig'].includes(key) ? value || null : value]));
    setSaving(true);
    try {
      applyGoal(await updateGoal(goal.id, payload));
    } catch {
      return;
    } finally {
      setSaving(false);
    }
    setEditing(false);
  };

  // `try/catch/finally` rather than the `.catch(() => null)` used before, for the
  // same reason as runSchedulingAction below: a bare `.catch` only covers a
  // rejected promise, so a call that threw before returning one would skip the
  // reset and latch the button on "Generating..." until a full page reload. No
  // custom toast on purpose — `request()` already toasts the failure. The stale
  // proposal is cleared up front so a failed regenerate can't read as "generation
  // succeeded and returned the same plan again".
  const handleGeneratePhases = async () => {
    setGeneratingPhases(true);
    setResultStatus('');
    setProposedPhases(null);
    try {
      const phases = await generateGoalPhases(goal.id, selection);
      // Stable client key so reorder/delete doesn't mis-associate controlled inputs by index.
      setProposedPhases(phases.map((p, i) => ({ ...p, _key: `phase-${i}` })));
      setResultStatus(`${plural(phases.length, 'phase')} proposed`);
    } catch {
      // Deliberately swallowed — see the single-layer note above.
    } finally {
      setGeneratingPhases(false);
    }
  };

  const handleAcceptPhases = async () => {
    if (!proposedPhases?.length) return;
    const ok = await runGoalUpdate('accept-phases', () => acceptGoalPhases(goal.id, proposedPhases));
    if (!ok) return;
    setProposedPhases(null);
  };

  // Same single-layer error handling as handleGeneratePhases above.
  const handleDecompose = async () => {
    setDecomposing(true);
    setResultStatus('');
    setProposedDecomposition(null);
    try {
      const milestones = await decomposeGoal(goal.id, selection);
      // Stamp a stable client key so the reorderable/editable proposal list keys
      // on identity, not array index (index keys mis-associate controlled-input
      // state across a swap). `_key` is stripped by the accept Zod schema.
      // A date the model wrote wrong shows as an empty field, so it is saved as what the field shows: no date.
      setProposedDecomposition(milestones.map((m, i) => ({ ...m, targetDate: toUserDayKey(m.targetDate, 'UTC') ?? '', _key: `prop-${i}` })));
      setResultStatus(`${plural(milestones.length, 'milestone')} proposed`);
    } catch {
      // Deliberately swallowed — see the single-layer note above.
    } finally {
      setDecomposing(false);
    }
  };

  const handleAcceptDecomposition = async () => {
    if (!proposedDecomposition?.length) return;
    const ok = await runGoalUpdate('accept-decomposition', () => acceptGoalDecomposition(
      goal.id, proposedDecomposition.map(m => ({ ...m, targetDate: m.targetDate || null }))
    ));
    if (!ok) return;
    setProposedDecomposition(null);
  };

  const handleCompleteMilestoneTask = async (milestoneId, taskId) => {
    const actionKey = `task:${milestoneId}:${taskId}`;
    if (milestoneActions.has(actionKey)) return;
    setMilestoneActions(prev => new Set(prev).add(actionKey));
    try {
      await completeMilestoneTask(goal.id, milestoneId, taskId);
      onRefresh();
    } catch {
      // The request helper owns the toast; keep the task available for retry.
    } finally {
      setMilestoneActions(prev => {
        const next = new Set(prev);
        next.delete(actionKey);
        return next;
      });
    }
  };

  // The response is the signal (issue #3518): a failed check-in used to expand the
  // accordion onto an unchanged list and fire a pointless refresh, so the only
  // feedback the user got was an empty panel. Now the panel opens only when the
  // server actually returned the new check-in. No custom toast on purpose —
  // `request()` already toasts the failure, so this stays a single-layer error UI.
  // `try/finally` rather than the `.catch(() => null)` used elsewhere in this hook
  // for the same reason as runSchedulingAction below: a bare `.catch` only covers a
  // rejected promise, so a call that threw before returning one would skip the reset
  // and latch the button on "Checking in..." until a full page reload.
  const handleCheckIn = async () => {
    setCheckingIn(true);
    setResultStatus('');
    let checkIn = null;
    try {
      checkIn = await checkInGoal(goal.id, selection);
    } catch {
      // Deliberately swallowed — see the single-layer note above.
    } finally {
      setCheckingIn(false);
    }
    if (checkIn == null) return;
    setCheckInsOpen(true);
    setResultStatus(`Check-in saved: ${CHECK_IN_STATUS_CONFIG[checkIn.status]?.label ?? 'Unknown'}`);
    onRefresh();
  };

  // The three time-block actions share one busy flag, so they share one runner
  // (issue #3517). Swallowing the failure is what clears `schedulingBusy` — without
  // it the buttons latch on "Scheduling..." forever and the only recovery is a full
  // page reload. No custom toast here on purpose: `request()` already toasts the
  // failure, so this stays a single-layer error UI. The refresh runs either way,
  // because a failed schedule/reschedule can still have written some blocks before
  // erroring and the panel should show reality.
  // `finally` rather than the `.catch(() => null)` used elsewhere in this hook:
  // a bare `.catch` only covers a rejected promise, so an action that threw
  // before returning one would skip the reset and re-open this very bug.
  const runSchedulingAction = async (action, onDone) => {
    setSchedulingBusy(true);
    setResultStatus('');
    try {
      onDone(await action(goal.id));
    } catch {
      // Deliberately swallowed — see the single-layer note above.
    } finally {
      setSchedulingBusy(false);
      onRefresh();
    }
  };

  const reportScheduled = ({ count }) => {
    if (count > 0) setResultStatus(`${plural(count, 'time block')} scheduled`);
    else toast.warning('No time blocks were added. No open milestone has a preferred day left before its date.');
  };

  const handleSchedule = () => runSchedulingAction(scheduleGoalTimeBlocks, reportScheduled);

  const handleRemoveSchedule = () => runSchedulingAction(removeGoalSchedule, () => setResultStatus('Time blocks removed'));

  const closedMilestone = goal?.milestones?.find(({ id }) => id === closed?.milestoneId);
  // Reopening the goal or the milestone takes the question back.
  const isStillClosed = closed?.milestoneId ? closedMilestone?.completedAt : closed && goal?.status !== 'active';
  const blocksLeft = isStillClosed ? comingTimeBlocks(goal, { ...closed, timezone: userTimezone }).length : 0;
  const blocksQuestion = blocksLeft > 0 && {
    milestoneId: closed.milestoneId,
    text: `Its ${plural(blocksLeft, 'coming time block')} ${blocksLeft === 1 ? 'is' : 'are'} still in Google Calendar.`,
    busy: schedulingBusy,
    onKeep: () => setClosed(null),
    onRemove: () => runSchedulingAction((goalId) => removeGoalSchedule(goalId, { ...closed, comingOnly: true }), () => {
      setClosed(null);
      setResultStatus('Time blocks removed');
    }),
  };

  const handleReschedule = () => runSchedulingAction(rescheduleGoalTimeBlocks, reportScheduled);

  const handleDelete = async () => {
    let timeBlocksLeft = 0;
    const ok = await runGuarded('delete-goal', async () => {
      timeBlocksLeft = (await deleteGoal(goal.id))?.timeBlocksLeft ?? 0;
    });
    if (!ok) {
      // Some of its time blocks can be gone from the calendar before the failure.
      if (goal.scheduledEvents?.length) onRefresh();
      return;
    }
    if (timeBlocksLeft) {
      toast.warning(`Goal deleted. ${plural(timeBlocksLeft, 'time block')} ${timeBlocksLeft === 1 ? 'stays' : 'stay'} in Google Calendar because it is not connected.`);
    }
    // Nothing is left to save them for.
    setProposedPhases(null);
    setProposedDecomposition(null);
    resetProgressForm();
    setNewMilestone({ title: '', targetDate: '' });
    setNewTodoTitle('');
    setActivityNote('');
    setCalendarMatchPattern('');
    closeForm();
    onClose();
    onRefresh();
  };

  const handleSetStatus = async (status) => {
    const ok = await runGoalUpdate('goal-status', () => updateGoal(goal.id, { status }));
    if (ok && status !== 'active') setClosed({});
  };

  const handleAddMilestone = async () => {
    if (milestoneSubmittingRef.current || !newMilestone.title.trim()) return;
    milestoneSubmittingRef.current = true;
    setMilestoneSubmitting(true);
    try {
      await addGoalMilestone(goal.id, {
        title: newMilestone.title,
        ...(newMilestone.targetDate ? { targetDate: newMilestone.targetDate } : {})
      });
      setNewMilestone({ title: '', targetDate: '' });
      onRefresh();
    } catch {
      // Keep the form intact so the user can retry. The request helper owns the toast.
    } finally {
      milestoneSubmittingRef.current = false;
      setMilestoneSubmitting(false);
    }
  };

  const handleCompleteMilestone = async (milestoneId) => {
    const actionKey = `milestone:${milestoneId}`;
    if (milestoneActions.has(actionKey)) return;
    setMilestoneActions(prev => new Set(prev).add(actionKey));
    try {
      const milestone = await completeGoalMilestone(goal.id, milestoneId);
      onRefresh();
      if (milestone.completedAt) setClosed({ milestoneId });
    } catch {
      // The request helper owns the toast; keep the milestone available for retry.
    } finally {
      setMilestoneActions(prev => {
        const next = new Set(prev);
        next.delete(actionKey);
        return next;
      });
    }
  };

  const handleUpdateMilestone = (milestoneId, data) => (
    runGoalUpdate(`edit-milestone:${milestoneId}`, () => updateGoalMilestone(goal.id, milestoneId, data))
  );

  const handleUpdateMilestoneTask = (milestoneId, taskId, data) => (
    runGoalUpdate(`edit-task:${taskId}`, () => updateMilestoneTask(goal.id, milestoneId, taskId, data))
  );

  const handleAddMilestoneTask = (milestoneId, { estimateMinutes, ...data }) => (
    runGoalUpdate(`add-task:${milestoneId}`, () => addMilestoneTask(goal.id, milestoneId, { ...data, ...(estimateMinutes && { estimateMinutes }) }))
  );

  const handleDeleteMilestoneTask = (milestoneId, taskId) => (
    runGoalUpdate(`delete-task:${taskId}`, () => deleteMilestoneTask(goal.id, milestoneId, taskId))
  );

  const handleDeleteMilestone = async (milestoneId) => {
    setResultStatus('');
    let left = 0;
    const ok = await runGoalUpdate(`delete-milestone:${milestoneId}`, async () => {
      const { goal: updated, timeBlocksLeft } = await deleteGoalMilestone(goal.id, milestoneId);
      left = timeBlocksLeft;
      return updated;
    });
    if (!ok) {
      // Some of its time blocks can be gone from the calendar before the failure.
      if (goal.scheduledEvents?.length) onRefresh();
      return;
    }
    setResultStatus('Milestone deleted');
    if (left) toast.warning(`Milestone deleted. ${plural(left, 'time block')} ${left === 1 ? 'stays' : 'stay'} in Google Calendar because it is not connected.`);
  };

  const handleLinkActivity = async () => {
    if (!selectedActivity) return;
    const ok = await runGoalUpdate('link-activity', () => linkGoalActivity(goal.id, {
      activityName: selectedActivity,
      ...(activityFrequency && { requiredFrequency: Number(activityFrequency) }),
      ...(activityNote.trim() && { note: activityNote.trim() }),
    }));
    if (!ok) return;
    setSelectedActivity('');
    setActivityFrequency('');
    setActivityNote('');
  };

  const handleUpdateActivityLink = (activityName, data) => (
    runGoalUpdate(`edit-activity:${activityName}`, () => linkGoalActivity(goal.id, { activityName, ...data }))
  );

  const handleAddProgress = async () => {
    if (progressSubmittingRef.current || !progressForm.note.trim() || !progressForm.date) return;
    progressSubmittingRef.current = true;
    setProgressSubmitting(true);
    try {
      await addGoalProgress(goal.id, {
        date: progressForm.date,
        note: progressForm.note,
        ...(progressForm.durationMinutes ? { durationMinutes: parseInt(progressForm.durationMinutes, 10) } : {})
      });
      setProgressForm(freshProgressForm());
      setShowProgressForm(false);
      onRefresh();
    } catch {
      // Keep the form intact so the user can retry. The request helper owns the toast.
    } finally {
      progressSubmittingRef.current = false;
      setProgressSubmitting(false);
    }
  };

  const resetProgressForm = () => {
    setProgressForm(freshProgressForm());
    setShowProgressForm(false);
  };

  const handleUpdateProgress = (entryId, data) => (
    runGoalUpdate(`edit-progress:${entryId}`, () => updateGoalProgressEntry(goal.id, entryId, data))
  );

  const handleDeleteProgress = async (entryId) => {
    const ok = await runGuarded(`delete-progress:${entryId}`, () => deleteGoalProgress(goal.id, entryId));
    if (ok) onRefresh();
  };

  const handleUnlinkActivity = async (activityName) => {
    await runGoalUpdate(`unlink-activity:${activityName}`, () => unlinkGoalActivity(goal.id, activityName));
  };

  const handleLinkCalendar = async () => {
    if (!selectedCalendar) return;
    const sc = subcalendars.find(s => s.calendarId === selectedCalendar);
    if (!sc) return;
    const ok = await runGoalUpdate('link-calendar', () => linkGoalCalendar(goal.id, {
      subcalendarId: sc.calendarId,
      subcalendarName: sc.name,
      matchPattern: calendarMatchPattern
    }));
    if (!ok) return;
    setSelectedCalendar('');
    setCalendarMatchPattern('');
  };

  const handleUpdateCalendarLink = ({ subcalendarId, subcalendarName }, matchPattern) => (
    runGoalUpdate(`edit-calendar:${subcalendarId}`, () => linkGoalCalendar(goal.id, { subcalendarId, subcalendarName, matchPattern }))
  );

  const handleUnlinkCalendar = async (subcalendarId) => {
    await runGoalUpdate(`unlink-calendar:${subcalendarId}`, () => unlinkGoalCalendar(goal.id, subcalendarId));
  };

  // The return value is the signal (issue #3520): ProgressSlider renders its own
  // dragged `draft`, so a failed PUT has to tell it to snap back — otherwise the
  // panel keeps showing a percentage the database never took. No custom toast on
  // purpose — `request()` already toasts the failure, so this stays a single-layer
  // error UI. `try/catch` rather than a bare `.catch()` for the same reason as
  // runSchedulingAction above: a call that throws before handing back a promise
  // would skip the catch and report a save that never happened.
  const handleProgressChange = async (value) => {
    try {
      applyGoal(await updateGoalProgress(goal.id, value));
    } catch {
      return false;
    }
    return true;
  };

  const handleAddTodo = async () => {
    if (todoSubmittingRef.current || !newTodoTitle.trim()) return;
    todoSubmittingRef.current = true;
    setTodoSubmitting(true);
    try {
      await addGoalTodo(goal.id, {
        title: newTodoTitle,
        priority: newTodoPriority,
        ...(newTodoEstimate ? { estimateMinutes: parseInt(newTodoEstimate, 10) } : {})
      });
      setNewTodoTitle('');
      setNewTodoPriority('medium');
      setNewTodoEstimate('');
      onRefresh();
    } catch {
      // Keep the form intact so the user can retry. The request helper owns the toast.
    } finally {
      todoSubmittingRef.current = false;
      setTodoSubmitting(false);
    }
  };

  const handleToggleTodo = async (todo) => {
    const nextStatus = todo.status === 'done' ? 'pending' : 'done';
    const ok = await runGuarded(`todo:${todo.id}`, () => updateGoalTodo(goal.id, todo.id, { status: nextStatus }));
    if (ok) onRefresh();
  };

  const handleUpdateTodo = async (todoId, data) => {
    const ok = await runGuarded(`todo:${todoId}`, () => updateGoalTodo(goal.id, todoId, data));
    if (ok) onRefresh();
    return ok;
  };

  const handleDeleteTodo = async (todoId) => {
    const ok = await runGuarded(`todo:${todoId}`, () => deleteGoalTodo(goal.id, todoId));
    if (ok) onRefresh();
  };

  const addTag = () => {
    setForm({ ...form, tags: tagsWithTyped() });
    setTagInput('');
  };

  const removeTag = (tag) => {
    setForm({ ...form, tags: form.tags.filter(t => t !== tag) });
  };

  // Toggle a related-pages area id in the per-goal override (issue #2679).
  // Mirrors addTag/removeTag: the form owns the list, the hook owns the mutation.
  const toggleFeatureArea = (areaId) => {
    setForm(prev => {
      const current = prev.featureAreas || [];
      const next = current.includes(areaId)
        ? current.filter(a => a !== areaId)
        : [...current, areaId];
      return { ...prev, featureAreas: next };
    });
  };

  // Exclude self and descendants from parent options to prevent cycles
  const getDescendantIds = (id) => {
    const ids = new Set([id]);
    const queue = [id];
    while (queue.length) {
      const current = queue.shift();
      for (const g of (allGoals || [])) {
        if (g.parentId === current && !ids.has(g.id)) {
          ids.add(g.id);
          queue.push(g.id);
        }
      }
    }
    return ids;
  };

  const hasUnsavedWork = Boolean(proposedPhases?.length || proposedDecomposition?.length
    || [progressForm.note, newMilestone.title, newTodoTitle, activityNote, calendarMatchPattern].some(text => text.trim()));
  const isEditDirty = editing && (JSON.stringify(form) !== editSnapshot.current || tagInput.trim() !== '');

  return {
    goal,
    editing, setEditing, saving, isEditDirty, hasUnsavedWork,
    openForm, lastForm, showForm, closeForm, formDirty, setFormDirty,
    form, setForm,
    tagInput, setTagInput,
    newMilestone, setNewMilestone,
    milestoneSubmitting, milestoneActions, pendingActions,
    activities, activitiesState: activitiesList.state, activitiesError: activitiesList.error, retryActivities: activitiesList.retry,
    selectedActivity, setSelectedActivity, activityFrequency, setActivityFrequency, activityNote, setActivityNote,
    showProgressForm, setShowProgressForm,
    progressForm, setProgressForm,
    progressSubmitting,
    subcalendars, subcalendarsState: subcalendarsList.state, subcalendarsError: subcalendarsList.error, retrySubcalendars: subcalendarsList.retry,
    selectedCalendar, setSelectedCalendar,
    calendarMatchPattern, setCalendarMatchPattern,
    newTodoTitle, setNewTodoTitle,
    newTodoPriority, setNewTodoPriority,
    newTodoEstimate, setNewTodoEstimate,
    todoSubmitting,
    planOpen, setPlanOpen,
    generatingPhases,
    proposedPhases, setProposedPhases,
    decomposing,
    proposedDecomposition, setProposedDecomposition,
    schedulingBusy, blocksQuestion,
    checkInsOpen, setCheckInsOpen,
    checkingIn, resultStatus,
    startEdit, saveEdit,
    handleGeneratePhases, handleAcceptPhases,
    handleDecompose, handleAcceptDecomposition, handleCompleteMilestoneTask,
    handleCheckIn, handleSchedule, handleRemoveSchedule, handleReschedule,
    handleDelete, handleSetStatus,
    handleAddMilestone, handleUpdateMilestone, handleAddMilestoneTask, handleUpdateMilestoneTask, handleDeleteMilestoneTask, handleDeleteMilestone, handleCompleteMilestone,
    handleLinkActivity, handleUpdateActivityLink, handleAddProgress, resetProgressForm, handleUpdateProgress, handleDeleteProgress,
    handleUnlinkActivity, handleLinkCalendar, handleUpdateCalendarLink, handleUnlinkCalendar,
    handleProgressChange, handleAddTodo, handleToggleTodo, handleUpdateTodo, handleDeleteTodo,
    addTag, removeTag, toggleFeatureArea, getDescendantIds
  };
}

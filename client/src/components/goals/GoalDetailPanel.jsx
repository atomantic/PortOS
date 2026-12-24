import { useLayoutEffect, useRef } from 'react';
import { X, AlertTriangle, Calendar, Activity, Tag, Ban, Check, RotateCcw, Trash2 } from '../icons';
import Pill from '../ui/Pill';
import ProvenanceChip from '../ui/ProvenanceChip';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import AddToThreadButton from '../threads/AddToThreadButton';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useDraftExit from '../../hooks/useDraftExit.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import {
  CATEGORY_CONFIG, HORIZON_OPTIONS, GOAL_TYPE_CONFIG, GOAL_TYPE_OPTIONS, DEFAULT_NEW_GOAL, goalClosedOn, restingGoalLabel
} from './goalConstants';
import { useGoalDetail } from './useGoalDetail';
import GoalEvidence from './GoalEvidence';
import ProgressSlider from './ProgressSlider';
import GoalEditForm from './GoalEditForm';
import GoalTodoList from './GoalTodoList';
import GoalBlocksQuestion from './GoalBlocksQuestion';
import GoalMilestones from './GoalMilestones';
import GoalPlanSection from './GoalPlanSection';
import GoalCheckIns from './GoalCheckIns';
import GoalProgressLog from './GoalProgressLog';
import GoalLinkedActivities from './GoalLinkedActivities';
import GoalLinkedCalendars from './GoalLinkedCalendars';
import { isEditableTarget } from '../../lib/a11yKeyboard';
import { formatCount, formatDateNumeric, plural } from '../../lib/formatters';

// Re-exported for backward compatibility — GoalsListView/GoalsTreeView/GoalProgressWidget
// import these from GoalDetailPanel. Source of truth is ./goalConstants.
export { CATEGORY_CONFIG, HORIZON_OPTIONS, GOAL_TYPE_CONFIG, GOAL_TYPE_OPTIONS, DEFAULT_NEW_GOAL };

const urgencyColor = (u) => {
  if (u == null) return 'text-gray-500';
  if (u >= 0.7) return 'text-red-400';
  if (u >= 0.4) return 'text-yellow-400';
  return 'text-port-success';
};

// The goal itself is yours — title, horizon, category are all stated outright.
// The urgency and activity-budget readings, though, are computed from your life
// expectancy, health timeline, and linked activities — modeled from your data,
// not numbers you entered. The chip declares that so a derived reading never
// reads as something you set. Only rendered when such a reading is present.
const READING_PROVENANCE = {
  level: 'inferred',
  explainer:
    'Urgency and activity-budget readings are computed from your life-expectancy and health timeline, this goal\'s horizon and target date, and the activities you linked to it — modeled from your data, not values you entered.',
  whatWouldChange:
    'Updating your health timeline, the goal\'s horizon or target date, or the activities linked to it shifts these readings.',
};

export default function GoalDetailPanel({ goal: treeGoal, allGoals, evidence, onClose, onRefresh }) {
  const s = useGoalDetail({ goal: treeGoal, allGoals, onClose, onRefresh });
  const { goal } = s;
  const editGuard = useUnsavedChangesGuard(s.isEditDirty && !s.saving);
  const workDraft = useDraftExit(s.hasUnsavedWork);
  const formDraft = useDraftExit(s.formDirty);
  const forms = {
    open: s.openForm,
    last: s.lastForm,
    show: (key) => formDraft.leave(() => s.showForm(key)),
    close: s.closeForm,
    onDirty: s.setFormDirty,
  };
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const editRef = useSwapFocus(s.editing);
  const statusRef = useSwapFocus(goal?.status);
  const panelRef = useRef(null);
  const headingRef = useRef(null);
  const goalId = goal?.id;
  // Restore focus before removing the focused panel from the DOM.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const previousFocus = document.activeElement;
    headingRef.current?.focus({ preventScroll: true });
    return () => {
      if (panel?.contains(document.activeElement) && previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [goalId]);

  if (!goal) return null;

  const handleKeyDown = (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || s.editing || isEditableTarget(event.target)) return;
    if (!event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    onClose();
  };

  const cat = CATEGORY_CONFIG[goal.category] || CATEGORY_CONFIG.mastery;
  const CatIcon = cat.icon;
  const parent = goal.parentId ? allGoals?.find(g => g.id === goal.parentId) : null;
  const children = allGoals?.filter(g => g.parentId === goal.id) || [];

  const excludedIds = s.getDescendantIds(goal.id);
  const parentOptions = (allGoals || []).filter(g => !excludedIds.has(g.id));

  const timeBlocks = goal.scheduledEvents?.length ?? 0;

  // Only declare provenance when an AI-derived reading is actually on the panel:
  // a modeled urgency, or an activity-budget block (which needs `feasibility.links`
  // to render). Edit mode replaces these readings with the edit form, so the chip
  // is also suppressed there — see the `!s.editing` gate in the header below.
  const hasDerivedReading = goal.urgency != null
    || goal.feasibility?.links?.length > 0;

  return (
    <section ref={panelRef} aria-label="Goal details" onKeyDown={handleKeyDown} className="w-full bg-port-card border-l border-port-border h-full overflow-y-auto p-4 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <div className={`p-1.5 rounded ${cat.bg} shrink-0`}>
            <CatIcon className={`w-4 h-4 ${cat.color}`} />
          </div>
          <h2 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-white truncate">{goal.title}</h2>
          {goal.goalType && goal.goalType !== 'standard' && (
            // Not <Pill>: text-xs + px-1.5 is a size combo Pill doesn't carry, and
            // its sm/xs padding would override the className, shifting this badge.
            <span className={`shrink-0 text-xs px-1.5 py-0.5 rounded ${GOAL_TYPE_CONFIG[goal.goalType]?.bg} ${GOAL_TYPE_CONFIG[goal.goalType]?.color}`}>
              {GOAL_TYPE_CONFIG[goal.goalType]?.label}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!s.editing && hasDerivedReading && <ProvenanceChip {...READING_PROVENANCE} align="end" />}
          <AddToThreadButton
            refItem={{ kind: 'goal', id: goal.id, label: goal.title || goal.id }}
            size="sm"
            ariaLabel={`Add goal "${goal.title || goal.id}" to Brain thread`}
          />
          <button onClick={onClose} aria-label="Close panel" className="flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg text-gray-500 hover:text-white shrink-0">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Always on the page: a live region is read out only when its text changes. */}
      <p role="status" className="sr-only">{s.resultStatus}</p>

      <UnsavedChangesConfirm
        guard={editGuard}
        when={!s.saving}
        question="Discard your unsaved goal edits?"
        label="Discard unsaved goal edits"
        onDiscard={() => { s.setEditing(false); editGuard.proceed(); }}
      />

      <UnsavedChangesConfirm
        guard={workDraft.exit}
        question="Discard the proposed plan or the text that you did not save?"
        cancelText="Keep it"
        label="Discard unsaved goal work"
        stacked
        onDiscard={workDraft.discard}
      />

      <UnsavedChangesConfirm
        guard={formDraft.exit}
        question="Discard the changes in the open form?"
        label="Discard the changes in the open form"
        stacked
        onDiscard={formDraft.discard}
      />

      {s.editing ? (
        <GoalEditForm
          titleRef={editRef}
          form={s.form}
          setForm={s.setForm}
          tagInput={s.tagInput}
          setTagInput={s.setTagInput}
          addTag={s.addTag}
          removeTag={s.removeTag}
          toggleFeatureArea={s.toggleFeatureArea}
          parentOptions={parentOptions}
          saveEdit={s.saveEdit}
          saving={s.saving}
          isDirty={s.isEditDirty}
          onCancel={() => s.setEditing(false)}
          subcalendars={s.subcalendars}
          subcalendarsState={s.subcalendarsState}
          subcalendarsError={s.subcalendarsError}
          retrySubcalendars={s.retrySubcalendars}
        />
      ) : (
        <>
          {/* Info */}
          {goal.description && (
            <p className="text-sm text-gray-400">{goal.description}</p>
          )}

          <div className="flex flex-wrap gap-2 text-xs">
            <Pill tone="bare" bordered={false} className={`${cat.bg} ${cat.color}`}>{cat.label}</Pill>
            <Pill tone="bare" bordered={false} className="bg-gray-700 text-gray-300">
              {HORIZON_OPTIONS.find(h => h.value === goal.horizon)?.label}
            </Pill>
            {goal.urgency != null && (
              <Pill tone="bare" bordered={false} icon={goal.urgency >= 0.7 ? AlertTriangle : undefined} className={`bg-gray-700 ${urgencyColor(goal.urgency)}`}>
                {Math.round(goal.urgency * 100)}% urgency
              </Pill>
            )}
            <Pill tone="bare" bordered={false} className="bg-port-border text-port-text-muted">
              {[restingGoalLabel(goal) ?? 'Active', formatDateNumeric(goalClosedOn(goal))].filter(Boolean).join(' ')}
            </Pill>
          </div>

          <GoalEvidence evidence={evidence} showNewest />

          {/* Progress Bar */}
          <ProgressSlider goal={goal} onCommit={s.handleProgressChange} />

          {/* Todos */}
          <GoalTodoList
            goal={goal}
            forms={forms}
            pendingActions={s.pendingActions}
            newTodoTitle={s.newTodoTitle}
            setNewTodoTitle={s.setNewTodoTitle}
            newTodoPriority={s.newTodoPriority}
            setNewTodoPriority={s.setNewTodoPriority}
            newTodoEstimate={s.newTodoEstimate}
            setNewTodoEstimate={s.setNewTodoEstimate}
            todoSubmitting={s.todoSubmitting}
            handleAddTodo={s.handleAddTodo}
            handleToggleTodo={s.handleToggleTodo}
            handleUpdateTodo={s.handleUpdateTodo}
            handleDeleteTodo={s.handleDeleteTodo}
          />

          {/* Feasibility */}
          {goal.feasibility?.links?.length > 0 && (
            <div className="text-xs space-y-1">
              <div className="flex items-center gap-1.5 text-gray-400">
                <Activity className="w-3.5 h-3.5" />
                <span className="font-medium">Activity Budget</span>
              </div>
              <div className="pl-5 space-y-0.5">
                <div className="text-gray-300">
                  {goal.feasibility.totalPerWeek}/week across {goal.feasibility.links.length} {goal.feasibility.links.length === 1 ? 'activity' : 'activities'}
                </div>
                {goal.feasibility.links.map(l => (
                  <div key={l.activityName} className="text-gray-500">
                    {l.activityName}: {l.perWeek}/wk ({formatCount(l.totalOverHorizon)} total)
                  </div>
                ))}
                <div className="text-gray-500">
                  {plural(goal.feasibility.weeksAvailable, 'week')} available
                </div>
              </div>
            </div>
          )}

          {/* Tags */}
          {goal.tags?.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {goal.tags.map(tag => (
                <Pill key={tag} tone="bare" bordered={false} icon={Tag} className="max-w-full wrap-anywhere bg-port-accent/20 text-port-accent">
                  {tag}
                </Pill>
              ))}
            </div>
          )}

          {/* Parent */}
          {parent && (
            <div className="text-xs text-gray-500">
              Parent: <span className="text-gray-300">{parent.title}</span>
            </div>
          )}

          {/* Children */}
          {children.length > 0 && (
            <div className="text-xs text-gray-500">
              Sub-goals: {children.map(c => c.title).join(', ')}
            </div>
          )}

          {/* Milestones */}
          <GoalMilestones
            goal={goal}
            forms={forms}
            newMilestone={s.newMilestone}
            setNewMilestone={s.setNewMilestone}
            handleAddMilestone={s.handleAddMilestone}
            handleUpdateMilestone={s.handleUpdateMilestone}
            handleAddMilestoneTask={s.handleAddMilestoneTask}
            handleUpdateMilestoneTask={s.handleUpdateMilestoneTask}
            handleDeleteMilestoneTask={s.handleDeleteMilestoneTask}
            handleDeleteMilestone={s.handleDeleteMilestone}
            pendingActions={s.pendingActions}
            handleCompleteMilestone={s.handleCompleteMilestone}
            handleCompleteMilestoneTask={s.handleCompleteMilestoneTask}
            milestoneSubmitting={s.milestoneSubmitting}
            milestoneActions={s.milestoneActions}
            blocksQuestion={s.blocksQuestion}
          />

          {/* Target Date */}
          {goal.targetDate && (
            <div className="flex items-center gap-1.5 text-xs text-gray-400">
              <Calendar className="w-3.5 h-3.5" />
              <span>Target: {formatDateNumeric(goal.targetDate)}</span>
            </div>
          )}

          {/* Plan Section */}
          <GoalPlanSection
            goal={goal}
            pendingActions={s.pendingActions}
            planOpen={s.planOpen}
            setPlanOpen={s.setPlanOpen}
            generatingPhases={s.generatingPhases}
            handleGeneratePhases={s.handleGeneratePhases}
            proposedPhases={s.proposedPhases}
            setProposedPhases={s.setProposedPhases}
            handleAcceptPhases={s.handleAcceptPhases}
            decomposing={s.decomposing}
            handleDecompose={s.handleDecompose}
            proposedDecomposition={s.proposedDecomposition}
            setProposedDecomposition={s.setProposedDecomposition}
            handleAcceptDecomposition={s.handleAcceptDecomposition}
            schedulingBusy={s.schedulingBusy}
            handleSchedule={s.handleSchedule}
            handleReschedule={s.handleReschedule}
            handleRemoveSchedule={s.handleRemoveSchedule}
          />

          {/* Check-ins */}
          <GoalCheckIns
            goal={goal}
            checkInsOpen={s.checkInsOpen}
            setCheckInsOpen={s.setCheckInsOpen}
            checkingIn={s.checkingIn}
            handleCheckIn={s.handleCheckIn}
          />

          {/* Progress Log */}
          <GoalProgressLog
            goal={goal}
            forms={forms}
            pendingActions={s.pendingActions}
            showProgressForm={s.showProgressForm}
            setShowProgressForm={s.setShowProgressForm}
            progressForm={s.progressForm}
            setProgressForm={s.setProgressForm}
            progressSubmitting={s.progressSubmitting}
            handleAddProgress={s.handleAddProgress}
            resetProgressForm={s.resetProgressForm}
            handleUpdateProgress={s.handleUpdateProgress}
            handleDeleteProgress={s.handleDeleteProgress}
          />

          {/* Linked Activities */}
          <GoalLinkedActivities
            goal={goal}
            forms={forms}
            pendingActions={s.pendingActions}
            activities={s.activities}
            activitiesState={s.activitiesState}
            activitiesError={s.activitiesError}
            retryActivities={s.retryActivities}
            selectedActivity={s.selectedActivity}
            setSelectedActivity={s.setSelectedActivity}
            activityFrequency={s.activityFrequency}
            setActivityFrequency={s.setActivityFrequency}
            activityNote={s.activityNote}
            setActivityNote={s.setActivityNote}
            handleLinkActivity={s.handleLinkActivity}
            handleUpdateActivityLink={s.handleUpdateActivityLink}
            handleUnlinkActivity={s.handleUnlinkActivity}
          />

          {/* Linked Calendars */}
          <GoalLinkedCalendars
            goal={goal}
            forms={forms}
            pendingActions={s.pendingActions}
            subcalendars={s.subcalendars}
            subcalendarsState={s.subcalendarsState}
            subcalendarsError={s.subcalendarsError}
            retrySubcalendars={s.retrySubcalendars}
            selectedCalendar={s.selectedCalendar}
            setSelectedCalendar={s.setSelectedCalendar}
            calendarMatchPattern={s.calendarMatchPattern}
            setCalendarMatchPattern={s.setCalendarMatchPattern}
            handleLinkCalendar={s.handleLinkCalendar}
            handleUpdateCalendarLink={s.handleUpdateCalendarLink}
            handleUnlinkCalendar={s.handleUnlinkCalendar}
          />

          {/* Actions */}
          <div className="flex flex-wrap gap-2 pt-2 border-t border-port-border">
            <button
              ref={editRef}
              onClick={() => formDraft.leave(s.startEdit)}
              className="px-3 py-1.5 text-xs rounded bg-port-border text-gray-300 hover:bg-gray-600"
            >
              Edit
            </button>
            {/* One button for both, so it keeps the keyboard's place when a press changes it. */}
            <button
              ref={statusRef}
              onClick={() => s.handleSetStatus(goal.status === 'active' ? 'completed' : 'active')}
              disabled={s.pendingActions.has('goal-status')}
              className={`flex items-center gap-1 px-3 py-1.5 text-xs rounded disabled:opacity-50 ${goal.status === 'active'
                ? 'bg-port-success/20 text-port-success hover:bg-port-success/30'
                : 'bg-port-border text-gray-300 hover:bg-gray-600'}`}
            >
              {goal.status === 'active' ? <><Check className="w-3 h-3" /> Complete</> : <><RotateCcw className="w-3 h-3" /> Reopen</>}
            </button>
            {goal.status === 'active' && (
              <button
                onClick={() => s.handleSetStatus('abandoned')}
                disabled={s.pendingActions.has('goal-status')}
                title="Give this goal up and keep its history"
                className="flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-port-border text-port-text hover:bg-port-border/70 disabled:opacity-50"
              >
                <Ban className="w-3 h-3" /> Abandon
              </button>
            )}
            <button
              onClick={() => requestDelete(goal.id)}
              disabled={s.pendingActions.has('delete-goal')}
              className="flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-red-500/20 text-red-400 hover:bg-red-500/30 disabled:opacity-50"
            >
              <Trash2 className="w-3 h-3" />
              {s.pendingActions.has('delete-goal') ? 'Deleting...' : 'Delete'}
            </button>
          </div>
          {s.blocksQuestion && !s.blocksQuestion.milestoneId && <GoalBlocksQuestion question={s.blocksQuestion} />}
          {isConfirming(goal.id) && (
            <InlineConfirmRow
              question={`Delete this goal and all its todos & progress? ${timeBlocks ? `Its ${plural(timeBlocks, 'time block')} ${timeBlocks === 1 ? 'is' : 'are'} removed from Google Calendar. ` : ''}This cannot be undone.`}
              stacked
              confirmText="Delete goal"
              confirmTitle="Confirm delete goal"
              cancelTitle="Cancel delete"
              onConfirm={() => confirmDelete(() => s.handleDelete())}
              onCancel={cancelDelete}
            />
          )}
        </>
      )}
    </section>
  );
}

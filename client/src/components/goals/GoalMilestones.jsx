import { useId } from 'react';
import { Milestone, Check, Calendar, Pencil, Plus, Trash2 } from '../icons';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import GoalBlocksQuestion from './GoalBlocksQuestion';
import GoalTaskForm from './GoalTaskForm';
import useFormDraft from './useFormDraft';
import { PRIORITY_BADGE } from './goalConstants';
import { formatDateNumeric, plural } from '../../lib/formatters';

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 2000;
const FIELD = 'w-full bg-port-card border border-port-border rounded px-2 py-1 text-xs text-port-text';
const ICON_BUTTON = 'port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center shrink-0 text-port-text-muted disabled:opacity-50';

function MilestoneForm({ milestone, saving, titleRef, onDirty, onSave, onCancel }) {
  const id = useId();
  const [draft, change] = useFormDraft({
    title: milestone.title, description: milestone.description || '', targetDate: milestone.targetDate || '',
  }, onDirty);
  const invalid = !draft.title.trim() || isTextOverLimit(draft.description, DESCRIPTION_MAX);
  return (
    <form
      aria-label={`Edit milestone ${milestone.title}`}
      className="space-y-1.5 p-2 rounded bg-port-bg border border-port-border"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || saving) return;
        onSave({ title: draft.title.trim(), description: draft.description.trim(), targetDate: draft.targetDate || null });
      }}
    >
      <label htmlFor={`${id}-title`} className="block text-xs text-port-text-muted">Title</label>
      <input ref={titleRef} id={`${id}-title`} type="text" maxLength={TITLE_MAX} value={draft.title} onChange={e => change({ title: e.target.value })} className={FIELD} />
      <label htmlFor={`${id}-description`} className="block text-xs text-port-text-muted">Description</label>
      <LimitedTextarea id={`${id}-description`} rows={2} limit={DESCRIPTION_MAX} value={draft.description} onChange={e => change({ description: e.target.value })} className={`${FIELD} resize-y`} />
      <label htmlFor={`${id}-date`} className="block text-xs text-port-text-muted">Target date</label>
      <input id={`${id}-date`} type="date" value={draft.targetDate} onChange={e => change({ targetDate: e.target.value })} className={FIELD} />
      <div className="flex gap-1 pt-1">
        <button type="submit" disabled={saving || invalid} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="port-studio-btn">Cancel</button>
      </div>
    </form>
  );
}

function MilestoneTasks({ milestone, forms, pendingActions, milestoneActions, onAdd, onUpdate, onDelete, onComplete }) {
  const tasks = milestone.tasks ?? [];
  const newTask = `new-task:${milestone.id}`;
  const ownForm = forms.open === newTask || tasks.some(task => forms.open === `task:${task.id}`);
  const formRef = useSwapFocus(ownForm ? forms.open : null);
  const groupRef = useSwapFocus(tasks.length);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  return (
    <div ref={groupRef} role="group" aria-label={`Tasks of ${milestone.title}`} className="pl-6 space-y-0.5">
      {tasks.map(task => {
        const done = task.status === 'done';
        const form = `task:${task.id}`;
        if (forms.open === form) return (
          <GoalTaskForm
            key={task.id}
            task={task}
            label={`Edit task ${task.title}`}
            titleRef={formRef}
            saving={pendingActions.has(`edit-task:${task.id}`)}
            onDirty={forms.onDirty}
            onSave={async (data) => { if (await onUpdate(task.id, data)) forms.close(); }}
            onCancel={forms.close}
          />
        );
        return (
          <div key={task.id}>
            <div className="flex items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => onComplete(task.id)}
                disabled={milestoneActions?.has(`task:${milestone.id}:${task.id}`)}
                aria-label={done ? `Mark ${task.title} incomplete` : `Mark ${task.title} complete`}
                className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                  done
                    ? 'bg-port-success/20 border-port-success text-port-success'
                    : 'border-gray-600 hover:border-port-accent'
                }`}
              >
                {done && <Check className="w-2.5 h-2.5" />}
              </button>
              <span className={`flex-1 min-w-0 wrap-anywhere text-port-text-muted ${done ? 'line-through' : ''}`}>
                {task.title}
              </span>
              {task.estimateMinutes != null && (
                <span className="text-port-text-muted shrink-0">{task.estimateMinutes}m</span>
              )}
              <span className={`shrink-0 px-1 rounded ${PRIORITY_BADGE[task.priority] || PRIORITY_BADGE.medium}`}>
                {task.priority || 'medium'}
              </span>
              <div className="flex shrink-0 items-center gap-3">
                <button
                  ref={forms.last === form ? formRef : undefined}
                  type="button"
                  onClick={() => { cancelDelete(); forms.show(form); }}
                  aria-label={`Edit task ${task.title}`}
                  title="Edit"
                  className={`${ICON_BUTTON} hover:text-port-text`}
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => requestDelete(task.id)}
                  disabled={pendingActions.has(`delete-task:${task.id}`)}
                  aria-label={`Delete task ${task.title}`}
                  title="Delete"
                  className={`${ICON_BUTTON} hover:text-port-error`}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>
            {isConfirming(task.id) && (
              <InlineConfirmRow
                stacked
                question="Delete this task? This cannot be undone."
                confirmTitle="Confirm delete task"
                cancelTitle="Cancel delete"
                onConfirm={() => confirmDelete(() => onDelete(task.id))}
                onCancel={cancelDelete}
              />
            )}
          </div>
        );
      })}
      {forms.open === newTask ? (
        <GoalTaskForm
          task={{ title: '' }}
          label={`New task of ${milestone.title}`}
          titleRef={formRef}
          saving={pendingActions.has(`add-task:${milestone.id}`)}
          onDirty={forms.onDirty}
          onSave={async (data) => { if (await onAdd(data)) forms.close(); }}
          onCancel={forms.close}
        />
      ) : (
        <button
          ref={forms.last === newTask ? formRef : undefined}
          type="button"
          onClick={() => forms.show(newTask)}
          aria-label={`Add a task to ${milestone.title}`}
          className="min-h-6 pointer-coarse:min-h-11 inline-flex items-center gap-1 text-[11px] text-port-text-muted hover:text-port-text"
        >
          <Plus className="w-3 h-3" /> Add task
        </button>
      )}
    </div>
  );
}

export default function GoalMilestones({
  goal, forms, newMilestone, setNewMilestone, handleAddMilestone, handleUpdateMilestone, handleDeleteMilestone, handleCompleteMilestone,
  handleAddMilestoneTask, handleUpdateMilestoneTask, handleDeleteMilestoneTask, handleCompleteMilestoneTask, milestoneSubmitting, milestoneActions, pendingActions, blocksQuestion
}) {
  const editRef = useSwapFocus(forms.open?.startsWith('milestone:') ? forms.open : null);
  const newTitleRef = useSwapFocus(goal.milestones?.length ?? 0);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const deleteQuestion = (ms) => {
    const blocks = goal.scheduledEvents?.filter(block => block.milestoneId === ms.id).length ?? 0;
    return [
      `Delete this milestone${ms.tasks?.length ? ` and its ${plural(ms.tasks.length, 'task')}` : ''}?`,
      blocks > 0 && `Its ${plural(blocks, 'time block')} ${blocks === 1 ? 'is' : 'are'} removed from Google Calendar.`,
      'This cannot be undone.',
    ].filter(Boolean).join(' ');
  };

  return (
    <div>
      <div className="flex items-center gap-1 mb-2">
        <Milestone className="w-3.5 h-3.5 text-port-text-muted" />
        <span className="text-xs font-medium text-port-text-muted">
          Milestones ({goal.milestones?.filter(m => m.completedAt).length || 0}/{goal.milestones?.length || 0})
        </span>
      </div>
      {goal.milestones?.length > 0 && (
        <div className="space-y-1.5 mb-2">
          {goal.milestones.map(ms => (
            <div key={ms.id} className="space-y-1">
              {forms.open === `milestone:${ms.id}` ? (
                <MilestoneForm
                  milestone={ms}
                  titleRef={editRef}
                  saving={pendingActions?.has(`edit-milestone:${ms.id}`)}
                  onDirty={forms.onDirty}
                  onSave={async (data) => { if (await handleUpdateMilestone(ms.id, data)) forms.close(); }}
                  onCancel={forms.close}
                />
              ) : (
                <>
                  <div className="flex items-center gap-2 text-sm">
                    <button
                      type="button"
                      onClick={() => handleCompleteMilestone(ms.id)}
                      disabled={milestoneActions?.has(`milestone:${ms.id}`)}
                      aria-label={ms.completedAt ? `Mark ${ms.title} incomplete` : `Mark ${ms.title} complete`}
                      className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                        ms.completedAt
                          ? 'bg-port-success/20 border-port-success text-port-success'
                          : 'border-gray-600 hover:border-port-accent'
                      }`}
                    >
                      {ms.completedAt && <Check className="w-3 h-3" />}
                    </button>
                    <span className={`flex-1 min-w-0 wrap-anywhere text-xs ${ms.completedAt ? 'text-port-text-muted line-through' : 'text-port-text'}`}>
                      {ms.title}
                    </span>
                    {ms.targetDate && (
                      <span className="text-xs text-port-text-muted shrink-0 flex items-center gap-1">
                        <Calendar className="w-3 h-3" />
                        {formatDateNumeric(ms.targetDate)}
                      </span>
                    )}
                    <div className="flex shrink-0 items-center gap-3">
                      <button
                        ref={forms.last === `milestone:${ms.id}` ? editRef : undefined}
                        type="button"
                        onClick={() => { cancelDelete(); forms.show(`milestone:${ms.id}`); }}
                        aria-label={`Edit milestone ${ms.title}`}
                        title="Edit"
                        className={`${ICON_BUTTON} hover:text-port-text`}
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => requestDelete(ms.id)}
                        disabled={pendingActions?.has(`delete-milestone:${ms.id}`)}
                        aria-label={`Delete milestone ${ms.title}`}
                        title="Delete"
                        className={`${ICON_BUTTON} hover:text-port-error`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  {ms.description && <p className="pl-6 text-xs text-port-text-muted whitespace-pre-line wrap-anywhere">{ms.description}</p>}
                </>
              )}
              {blocksQuestion && blocksQuestion.milestoneId === ms.id && <GoalBlocksQuestion question={blocksQuestion} />}
              {isConfirming(ms.id) && (
                <InlineConfirmRow
                  stacked
                  question={deleteQuestion(ms)}
                  confirmTitle="Confirm delete milestone"
                  cancelTitle="Cancel delete"
                  onConfirm={() => confirmDelete(() => handleDeleteMilestone(ms.id))}
                  onCancel={cancelDelete}
                />
              )}
              <MilestoneTasks
                milestone={ms}
                forms={forms}
                pendingActions={pendingActions}
                milestoneActions={milestoneActions}
                onAdd={(data) => handleAddMilestoneTask(ms.id, data)}
                onUpdate={(taskId, data) => handleUpdateMilestoneTask(ms.id, taskId, data)}
                onDelete={(taskId) => handleDeleteMilestoneTask(ms.id, taskId)}
                onComplete={(taskId) => handleCompleteMilestoneTask(ms.id, taskId)}
              />
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        <input
          ref={newTitleRef}
          type="text"
          value={newMilestone.title}
          onChange={e => setNewMilestone({ ...newMilestone, title: e.target.value })}
          onKeyDown={e => e.key === 'Enter' && handleAddMilestone()}
          placeholder="Add milestone..."
          aria-label="New milestone title"
          className="flex-1 min-w-32 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
        />
        <input
          type="date"
          value={newMilestone.targetDate}
          onChange={e => setNewMilestone({ ...newMilestone, targetDate: e.target.value })}
          aria-label="New milestone target date"
          className="bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text"
        />
        <button
          type="button"
          onClick={handleAddMilestone}
          disabled={milestoneSubmitting || !newMilestone.title.trim()}
          className="port-studio-btn port-btn-tint px-2 py-1 text-xs rounded disabled:opacity-50"
        >
          Add
        </button>
      </div>
    </div>
  );
}

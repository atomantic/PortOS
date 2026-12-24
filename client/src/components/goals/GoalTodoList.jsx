import { useId, useState } from 'react';
import { ListTodo, Check, Pencil, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { PRIORITY_BADGE } from './goalConstants';

const TITLE_MAX = 200;
const ESTIMATE_MAX = 14400;
const FIELD = 'bg-port-card border border-port-border rounded px-2 py-1 text-xs text-port-text';
const ICON_BUTTON = 'port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center shrink-0 text-port-text-muted disabled:opacity-50';

function PriorityOptions() {
  return (
    <>
      <option value="low">Low</option>
      <option value="medium">Medium</option>
      <option value="high">High</option>
    </>
  );
}

function TodoForm({ todo, saving, titleRef, onSave, onCancel }) {
  const id = useId();
  const [draft, setDraft] = useState({
    title: todo.title, priority: todo.priority || 'medium', estimate: String(todo.estimateMinutes || ''),
  });
  const change = (patch) => setDraft(current => ({ ...current, ...patch }));
  return (
    <form
      aria-label={`Edit todo ${todo.title}`}
      className="space-y-1.5 p-2 rounded bg-port-bg border border-port-border"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || !draft.title.trim()) return;
        onSave({ title: draft.title.trim(), priority: draft.priority, estimateMinutes: draft.estimate ? Number(draft.estimate) : null });
      }}
    >
      <label htmlFor={`${id}-title`} className="block text-xs text-port-text-muted">Title</label>
      <input ref={titleRef} id={`${id}-title`} type="text" maxLength={TITLE_MAX} value={draft.title} onChange={e => change({ title: e.target.value })} className={`w-full ${FIELD}`} />
      <div className="flex flex-wrap gap-2">
        <div>
          <label htmlFor={`${id}-priority`} className="block text-xs text-port-text-muted">Priority</label>
          <select id={`${id}-priority`} value={draft.priority} onChange={e => change({ priority: e.target.value })} className={FIELD}>
            <PriorityOptions />
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-estimate`} className="block text-xs text-port-text-muted">Estimate (minutes)</label>
          <input id={`${id}-estimate`} type="number" min="1" max={ESTIMATE_MAX} step="1" value={draft.estimate} onChange={e => change({ estimate: e.target.value })} className={`w-24 ${FIELD}`} />
        </div>
      </div>
      <div className="flex gap-1 pt-1">
        <button type="submit" disabled={saving || !draft.title.trim()} className="port-studio-btn port-studio-btn-primary">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="port-studio-btn">Cancel</button>
      </div>
    </form>
  );
}

export default function GoalTodoList({
  goal, pendingActions, newTodoTitle, setNewTodoTitle, newTodoPriority, setNewTodoPriority,
  newTodoEstimate, setNewTodoEstimate, todoSubmitting, handleAddTodo, handleToggleTodo, handleUpdateTodo, handleDeleteTodo
}) {
  const [editingId, setEditingId] = useState(null);
  const [lastEditedId, setLastEditedId] = useState(null);
  const editRef = useSwapFocus(editingId);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const titleRef = useSwapFocus(goal.todos?.length ?? 0);
  return (
    <div>
      <div className="flex items-center gap-1 mb-2">
        <ListTodo className="w-3.5 h-3.5 text-gray-500" />
        <span className="text-xs font-medium text-gray-400">
          Todos ({goal.todos?.filter(t => t.status === 'done').length || 0}/{goal.todos?.length || 0})
        </span>
      </div>
      {goal.todos?.length > 0 && (
        <div className="space-y-1 mb-2">
          {goal.todos.map(todo => (
            <div key={todo.id}>
            {editingId === todo.id ? (
              <TodoForm
                todo={todo}
                titleRef={editRef}
                saving={pendingActions.has(`todo:${todo.id}`)}
                onSave={async (data) => { if (await handleUpdateTodo(todo.id, data)) setEditingId(null); }}
                onCancel={() => setEditingId(null)}
              />
            ) : (
            <div className="flex items-center gap-2 text-xs group">
              <button
                type="button"
                onClick={() => handleToggleTodo(todo)}
                disabled={pendingActions.has(`todo:${todo.id}`)}
                aria-label={`Mark ${todo.title} as done`}
                aria-pressed={todo.status === 'done'}
                className="group/toggle port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center justify-center shrink-0 disabled:opacity-50"
              >
                <span aria-hidden="true" className={`w-4 h-4 rounded border flex items-center justify-center ${
                  todo.status === 'done'
                    ? 'bg-port-success/20 border-port-success text-port-success'
                    : 'border-gray-600 group-hover/toggle:border-port-accent'
                }`}>
                  {todo.status === 'done' && <Check className="w-3 h-3" />}
                </span>
              </button>
              <span className={`flex-1 min-w-0 wrap-anywhere ${todo.status === 'done' ? 'text-port-text-muted line-through' : 'text-port-text'}`}>
                {todo.title}
              </span>
              {/* Not <Pill>: px-1 is tighter than Pill's xs (px-1.5) and would be overridden. */}
              <span className={`shrink-0 px-1 py-0.5 rounded text-[10px] ${PRIORITY_BADGE[todo.priority] || PRIORITY_BADGE.medium}`}>
                {todo.priority}
              </span>
              {Boolean(todo.estimateMinutes) && (
                <span className="shrink-0 text-gray-600">{todo.estimateMinutes}m</span>
              )}
              <div className="flex shrink-0 items-center gap-3 py-1">
                <button
                  ref={todo.id === lastEditedId ? editRef : undefined}
                  type="button"
                  onClick={() => { cancelDelete(); setEditingId(todo.id); setLastEditedId(todo.id); }}
                  className={`${ICON_BUTTON} hover:text-port-text`}
                  title="Edit" aria-label={`Edit todo ${todo.title}`}
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => requestDelete(todo.id)}
                  className={`${ICON_BUTTON} hover:text-port-error`}
                  title="Delete" aria-label={`Delete todo ${todo.title}`}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>
            )}
            {isConfirming(todo.id) && (
              <InlineConfirmRow
                className="mt-2"
                question="Delete this todo? This cannot be undone."
                confirmTitle="Confirm delete"
                cancelTitle="Cancel delete"
                onConfirm={() => confirmDelete(() => handleDeleteTodo(todo.id))}
                onCancel={cancelDelete}
              />
            )}
            </div>
          ))}
        </div>
      )}
      <div className="space-y-1">
        <div className="flex gap-1">
          <input
            ref={titleRef}
            type="text"
            value={newTodoTitle}
            onChange={e => setNewTodoTitle(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && !todoSubmitting && handleAddTodo()}
            placeholder="Add todo..."
            aria-label="New todo title"
            className="flex-1 bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
          />
          <button
            onClick={handleAddTodo}
            disabled={todoSubmitting || !newTodoTitle.trim()}
            className="port-studio-btn port-btn-tint px-2 py-1 text-xs rounded disabled:opacity-50"
          >
            Add
          </button>
        </div>
        {newTodoTitle.trim() && (
          <div className="flex gap-1">
            <select
              value={newTodoPriority}
              onChange={e => setNewTodoPriority(e.target.value)}
              aria-label="New todo priority"
              className="bg-port-bg border border-port-border rounded px-1.5 py-0.5 text-xs text-white"
            >
              <PriorityOptions />
            </select>
            <input
              type="number"
              value={newTodoEstimate}
              onChange={e => setNewTodoEstimate(e.target.value)}
              placeholder="Est. min"
              aria-label="New todo estimate in minutes"
              min="1"
              className="w-20 bg-port-bg border border-port-border rounded px-1.5 py-0.5 text-xs text-white"
            />
          </div>
        )}
      </div>
    </div>
  );
}

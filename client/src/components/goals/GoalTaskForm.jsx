/** Title, priority and estimate of a goal's todo or of a milestone's task. `onSave` gets all three. */
import { useId, useState } from 'react';

const TITLE_MAX = 200;
const ESTIMATE_MAX = 14400;
const FIELD = 'bg-port-card border border-port-border rounded px-2 py-1 text-xs text-port-text';

export function PriorityOptions() {
  return (
    <>
      <option value="low">Low</option>
      <option value="medium">Medium</option>
      <option value="high">High</option>
    </>
  );
}

export default function GoalTaskForm({ task, label, saving, titleRef, onSave, onCancel }) {
  const id = useId();
  const [draft, setDraft] = useState({
    title: task.title, priority: task.priority || 'medium', estimate: String(task.estimateMinutes || ''),
  });
  const change = (patch) => setDraft(current => ({ ...current, ...patch }));
  return (
    <form
      aria-label={label}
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

import { useId, useState } from 'react';
import { Library, Pencil, Plus, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { createHtmlStoryTask, deleteHtmlStoryTask, updateHtmlStoryTask } from '../../services/apiHtmlPages.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// Mirrors htmlStoryTaskSchema: 5 s to 5 min, a title of at most 80 characters, and a seed within the page-brief cap.
const MIN_SEC = 5;
const MAX_SEC = 300;
const TITLE_MAX = 80;
const BRIEF_MAX = 20_000;

const fieldClass = 'block min-h-[44px] w-full rounded-lg border border-port-border bg-port-bg px-3 text-sm text-white focus:border-port-accent focus:outline-none';
const smallButton = 'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-40';

const KINDS = [
  { id: 'fixed', label: 'Locked brief', hint: 'Every model gets this brief as written.' },
  { id: 'director', label: 'Seed the models direct', hint: 'Each model plans its own film from this seed, and the seed can be edited per run.' },
];
const kindLabel = (mode) => KINDS.find((kind) => kind.id === mode)?.label || KINDS[0].label;

/** The fields for a new task or an edit. `task` is the saved task being edited, or null for a new one. */
function TaskForm({ task, seedMax, onSaved, onCancel, ref }) {
  const formId = useId();
  const [title, setTitle] = useState(task?.runLabel || '');
  const [mode, setMode] = useState(task?.mode || 'fixed');
  const [durationSec, setDurationSec] = useState(String(task?.durationSec ?? 60));
  const [brief, setBrief] = useState(task?.brief || '');
  const [saving, setSaving] = useState(false);
  const seconds = Number(durationSec);
  const briefMax = mode === 'director' ? seedMax : BRIEF_MAX;
  const problem = !title.trim() ? 'Give the task a title.'
    : !Number.isInteger(seconds) || seconds < MIN_SEC || seconds > MAX_SEC ? `Choose a whole number of seconds from ${MIN_SEC} to ${MAX_SEC}.`
      : !brief.trim() ? 'Write the brief.'
        : brief.length > briefMax ? `${brief.length} characters — the limit is ${briefMax}.` : null;

  const save = async () => {
    if (problem || saving) return;
    setSaving(true);
    const body = { title: title.trim(), mode, durationSec: seconds, brief };
    const saved = await (task ? updateHtmlStoryTask(task.id, body, { silent: true }) : createHtmlStoryTask(body, { silent: true }))
      .catch((error) => { toast.error(error?.message || 'Could not save the task'); return null; });
    setSaving(false);
    if (saved) onSaved(saved);
  };

  return (
    // A group, not a <form>: the library sits inside the page's run form, and a nested form would submit that one too.
    // Enter in a one-line field saves this task instead of starting a run.
    <div
      role="group"
      aria-label={task ? `Edit ${task.runLabel}` : 'New benchmark task'}
      onKeyDown={(event) => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') { event.preventDefault(); save(); } }}
      className="space-y-3 rounded-lg border border-port-accent/40 bg-port-bg p-3"
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <label htmlFor={`${formId}-title`} className="space-y-1 text-xs text-gray-400">
          <span>Title</span>
          <input ref={ref} id={`${formId}-title`} value={title} maxLength={TITLE_MAX} onChange={(e) => setTitle(e.target.value)} className={fieldClass} />
        </label>
        <label htmlFor={`${formId}-length`} className="space-y-1 text-xs text-gray-400">
          <span>Length (s)</span>
          <input id={`${formId}-length`} type="number" inputMode="numeric" min={MIN_SEC} max={MAX_SEC} step={1} value={durationSec} onChange={(e) => setDurationSec(e.target.value)} className={fieldClass} />
        </label>
      </div>
      <fieldset className="space-y-1">
        <legend className="text-xs text-gray-400">How models get it</legend>
        <div className="flex flex-wrap gap-2">
          {KINDS.map((kind) => (
            <label key={kind.id} className={`inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded border px-3 text-xs ${mode === kind.id ? 'border-port-accent text-white' : 'border-port-border text-gray-300'}`}>
              <input type="radio" name={`${formId}-mode`} value={kind.id} checked={mode === kind.id} onChange={() => setMode(kind.id)} className="accent-port-accent" />
              {kind.label}
            </label>
          ))}
        </div>
        <p className="text-[11px] text-gray-500">{KINDS.find((kind) => kind.id === mode).hint} PortOS adds the same production contract as the built-in benchmark: one offline HTML film with its own soundtrack, played by the cassette.</p>
      </fieldset>
      <label htmlFor={`${formId}-brief`} className="block space-y-1 text-xs text-gray-400">
        <span>{mode === 'director' ? 'Seed' : 'Brief'}</span>
        <textarea id={`${formId}-brief`} value={brief} rows={8} onChange={(e) => setBrief(e.target.value)} aria-invalid={Boolean(problem && brief)} className={`${fieldClass} resize-y py-2`} />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span role={problem ? 'status' : undefined} className={problem ? 'text-port-warning' : 'text-gray-600'}>{problem || 'Sent exactly as written.'}</span>
        <span className={brief.length > briefMax ? 'text-port-error' : 'text-gray-600'}>{brief.length}/{briefMax}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={save} disabled={Boolean(problem) || saving} className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-port-accent px-4 text-sm font-medium text-port-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
          {saving ? 'Saving…' : task ? 'Save changes' : 'Save task'}
        </button>
        <button type="button" onClick={onCancel} className={smallButton}>Cancel</button>
      </div>
    </div>
  );
}

/** One task: its title, length and kind, its brief on demand, Use, and for the person's own tasks Edit and Delete. */
function TaskRow({ task, selected, onUse, onEdit, onRemoved }) {
  const [confirming, setConfirming] = useState(false);
  // Briefs run to several thousand characters; one is rendered only while its row is open.
  const [showBrief, setShowBrief] = useState(false);
  const remove = async () => {
    const done = await deleteHtmlStoryTask(task.id, { silent: true }).catch((error) => { toast.error(error?.message || 'Could not delete the task'); return null; });
    setConfirming(false);
    if (done) onRemoved(task.id);
  };
  return (
    <li className={`space-y-2 rounded-lg border p-2 ${selected ? 'border-port-accent' : 'border-port-border'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm text-white">{task.custom ? task.runLabel : task.label}</p>
          <p className="text-[11px] text-gray-500">{task.durationSec} s · {task.mode === 'director' ? kindLabel('director') : kindLabel('fixed')}{task.custom ? ' · yours' : ''}</p>
        </div>
        <button type="button" onClick={() => onUse(task.id)} aria-pressed={selected} className={smallButton}>{selected ? 'Selected' : 'Use'}</button>
        {task.custom && (
          <>
            <button type="button" onClick={() => onEdit(task)} aria-label={`Edit ${task.runLabel}`} className={`${smallButton} min-w-[44px] px-0`}><Pencil size={14} aria-hidden="true" /></button>
            <button type="button" onClick={() => setConfirming(true)} aria-label={`Delete ${task.runLabel}`} className={`${smallButton} min-w-[44px] px-0 hover:text-port-error`}><Trash2 size={14} aria-hidden="true" /></button>
          </>
        )}
      </div>
      {confirming && (
        <InlineConfirmRow question={`Delete ${task.runLabel}? Runs already made from it keep their copy.`} onConfirm={remove} onCancel={() => setConfirming(false)} autoFocus />
      )}
      <details className="text-xs text-gray-400" onToggle={(event) => setShowBrief(event.currentTarget.open)}>
        <summary className="flex min-h-[44px] cursor-pointer items-center text-gray-300">{showBrief ? 'Hide' : 'Show'} the {task.mode === 'director' ? 'seed' : 'brief'}</summary>
        {showBrief && <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-gray-300">{task.brief}</pre>}
      </details>
    </li>
  );
}

/**
 * The benchmark task library: the built-in film briefs and the person's own, each with its brief on demand.
 * New, edited and deleted tasks are saved on the server and reported up, so the page's task picker matches.
 *
 * @param {object} props
 * @param {Array<object>} props.challenges built-in and custom story challenges, as the catalog lists them
 * @param {string} [props.selectedId] the task the form will run
 * @param {(id: string) => void} props.onUse select a task to run
 * @param {(challenge: object) => void} props.onSaved a task was created or edited
 * @param {(id: string) => void} props.onRemoved a task was deleted
 * @param {number} props.seedMax the page-brief cap a seed must fit
 */
export default function BenchmarkTaskLibrary({ challenges, selectedId, onUse, onSaved, onRemoved, seedMax }) {
  const [editing, setEditing] = useState(null);
  const newTaskRef = useSwapFocus(!!editing);
  const [open, setOpen] = useState(false);
  const builtIn = challenges.filter((task) => !task.custom);
  const own = challenges.filter((task) => task.custom);
  const saved = (challenge) => { setEditing(null); onSaved(challenge); toast.success(`Saved ${challenge.runLabel}`); };

  return (
    <details className="rounded-lg border border-port-border bg-port-bg px-3 py-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-gray-200">
        <Library size={14} aria-hidden="true" /> Task library <span className="text-xs text-gray-500">{builtIn.length} built in · {own.length} yours</span>
      </summary>
      {open && (
      <div className="mt-2 space-y-3">
        {editing ? (
          <TaskForm ref={newTaskRef} key={editing === 'new' ? 'new' : editing.id} task={editing === 'new' ? null : editing} seedMax={seedMax} onSaved={saved} onCancel={() => setEditing(null)} />
        ) : (
          <button ref={newTaskRef} type="button" onClick={() => setEditing('new')} className={`${smallButton} border-dashed`}><Plus size={12} aria-hidden="true" /> New task</button>
        )}
        <section aria-label="Your tasks" className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Yours</h3>
          {own.length ? (
            <ul className="space-y-2">
              {own.map((task) => <TaskRow key={task.id} task={task} selected={task.id === selectedId} onUse={onUse} onEdit={setEditing} onRemoved={onRemoved} />)}
            </ul>
          ) : <p className="text-xs text-gray-500">No tasks of your own yet. New task saves a brief any model can run.</p>}
        </section>
        <section aria-label="Built-in tasks" className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Built in</h3>
          <ul className="space-y-2">
            {builtIn.map((task) => <TaskRow key={task.id} task={task} selected={task.id === selectedId} onUse={onUse} onEdit={setEditing} onRemoved={onRemoved} />)}
          </ul>
        </section>
      </div>
      )}
    </details>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Edit3, Plus, Trash2 } from '../icons';
import { getCosJobNotepad, setCosJobNote, deleteCosJobNote, clearCosJobNotepad } from '../../services/apiAgents.js';
import { formatCount } from '../../lib/formatters';
import ListLoadError from '../ui/ListLoadError';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { MAX_KEY_CHARS, NOTE_KEY_PATTERN } from '../../../../server/lib/autonomousJobNotepadLimits.js';

const ICON_BUTTON_CLASS = 'inline-flex items-center justify-center min-h-[44px] min-w-[44px] text-port-text-muted hover:text-port-text transition-colors';

// The notepad is fetched once when the section opens; each mutation
// replaces local state with the server's full-notepad response (no refetch).
function NotepadBody({ jobId, jobName }) {
  const [pad, setPad] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [draftKey, setDraftKey] = useState('');
  const [draftValue, setDraftValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const clearButtonRef = useRef(null);

  useEffect(() => {
    let active = true;
    setPad(null);
    setLoadFailed(false);
    getCosJobNotepad(jobId, { silent: true })
      .then((result) => { if (active) setPad(result); })
      .catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, [jobId, loadAttempt]);

  const apply = (call) => call.then((result) => { setPad(result); return true; }).catch(() => false);

  const key = draftKey.trim();
  const keyValid = NOTE_KEY_PATTERN.test(key) && key.length <= MAX_KEY_CHARS;
  const showKeyHint = key !== '' && !keyValid;
  const save = async (event) => {
    event.preventDefault();
    if (!keyValid || saving) return;
    setSaving(true);
    const ok = await apply(setCosJobNote(jobId, key, draftValue));
    setSaving(false);
    if (ok) { setDraftKey(''); setDraftValue(''); }
  };

  const idBase = `job-notepad-${jobId}`;

  return (
    <div className="space-y-2 text-xs" data-testid="job-notepad">
      {loadFailed && <ListLoadError what="notepad" onRetry={() => setLoadAttempt(attempt => attempt + 1)} />}
      {!loadFailed && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-port-text-muted">
            {pad ? `${formatCount(pad.usedBytes)} / ${formatCount(pad.maxBytes)} bytes used` : 'Loading…'}
          </span>
          {pad?.notes.length > 0 && !confirmingClear && (
            <button ref={clearButtonRef} type="button" onClick={() => setConfirmingClear(true)} className="px-2 py-1 border border-port-border rounded text-port-text-muted hover:text-port-text">
              Clear all
            </button>
          )}
        </div>
      )}
      {confirmingClear && (
        <InlineConfirmRow
          autoFocus
          aria-label={`Confirm clear notepad for job ${jobName}`}
          returnFocusRef={clearButtonRef}
          question="Clear every notepad entry for this job?"
          confirmText="Clear all"
          onConfirm={() => { setConfirmingClear(false); apply(clearCosJobNotepad(jobId)); }}
          onCancel={() => setConfirmingClear(false)}
        />
      )}
      {pad?.notes.length === 0 && <p className="text-port-text-muted">No entries. Agents can write cursors here with <code>portos-api notepad set</code>.</p>}
      <ul className="space-y-1">
        {pad?.notes.map((note) => (
          <li key={note.key} className="flex items-start gap-2 p-2 bg-port-bg border border-port-border rounded">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-port-text break-all">{note.key}</div>
              <pre className="mt-1 text-port-text font-mono whitespace-pre-wrap break-all max-h-32 overflow-y-auto">{note.value}</pre>
            </div>
            <button type="button" className={ICON_BUTTON_CLASS} aria-label={`Edit ${note.key}`} title="Edit" onClick={() => { setDraftKey(note.key); setDraftValue(note.value); }}>
              <Edit3 size={14} />
            </button>
            <button type="button" className={ICON_BUTTON_CLASS} aria-label={`Delete ${note.key}`} title="Delete" onClick={() => apply(deleteCosJobNote(jobId, note.key))}>
              <Trash2 size={14} />
            </button>
          </li>
        ))}
      </ul>
      {pad && (
        <form onSubmit={save} className="space-y-2">
          <label htmlFor={`${idBase}-key`} className="block text-port-text-muted">Key</label>
          <input
            id={`${idBase}-key`}
            value={draftKey}
            onChange={(e) => setDraftKey(e.target.value)}
            maxLength={MAX_KEY_CHARS}
            aria-invalid={showKeyHint}
            aria-describedby={showKeyHint ? `${idBase}-key-hint` : undefined}
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded font-mono text-port-text"
            placeholder="last-processed-pr"
          />
          {showKeyHint && (
            <p id={`${idBase}-key-hint`} role="alert" className="text-port-error">
              Use only letters A–Z, digits, periods, underscores, colons, and hyphens.
            </p>
          )}
          <label htmlFor={`${idBase}-value`} className="block text-port-text-muted">Value</label>
          <textarea
            id={`${idBase}-value`}
            value={draftValue}
            onChange={(e) => setDraftValue(e.target.value)}
            rows={2}
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded font-mono text-port-text"
          />
          <button
            type="submit"
            disabled={!keyValid || saving}
            className="inline-flex items-center gap-1.5 min-h-[44px] px-3 py-1.5 border border-port-border rounded text-port-text hover:bg-port-border/50 disabled:opacity-50"
          >
            <Plus size={14} /> Save entry
          </button>
        </form>
      )}
    </div>
  );
}

// Collapsible section; the notepad is fetched only once the user opens it.
export default function JobNotepad({ jobId, jobName = jobId }) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="group" onToggle={(e) => { if (e.currentTarget.open) setOpened(true); }}>
      <summary className="text-xs text-port-text-muted cursor-pointer hover:text-port-text transition-colors">Notepad</summary>
      <div className="mt-2">{opened && <NotepadBody jobId={jobId} jobName={jobName} />}</div>
    </details>
  );
}

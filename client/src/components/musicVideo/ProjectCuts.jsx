import { useCallback, useEffect, useId, useState } from 'react';
import { History, Save, Trash2 } from '../icons';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import useConfirmDelete from '../../hooks/useConfirmDelete.js';
import useListResource from '../../hooks/useListResource.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import { deleteMusicVideoCut, listMusicVideoCuts, restoreMusicVideoCut, saveMusicVideoCut } from '../../services/apiMusicVideo.js';
import { formatCount, formatDateTime, formatDurationSec } from '../../lib/formatters.js';
import { inputClass } from './controlClasses.js';

const plural = (n, word) => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`;

// What a restore changed beyond the board, in the words of its one toast.
function restoredMessage(label, { before, missing, storyboardSyncStopped, analysisError }) {
  return [
    `Restored “${label}”. The edit it replaced is saved as “${before.label}”.`,
    missing.length ? `${plural(missing.length, 'media file')} it used ${missing.length === 1 ? 'is' : 'are'} gone, so ${missing.length === 1 ? 'that place is' : 'those places are'} empty.` : '',
    storyboardSyncStopped ? 'The board no longer follows the storyboard, because their shots differ.' : '',
    analysisError ? 'Its song could not be analyzed. Analyze it again on the Song step.' : '',
  ].filter(Boolean).join(' ');
}

/**
 * Named cuts of the open project: save the current edit, put a saved one back
 * or delete it. A restore needs no confirmation, since the edit it replaces is
 * saved as a cut of its own. `onRestored(project)` puts the result on the page.
 */
export default function ProjectCuts({ project, onRestored }) {
  const fieldId = useId();
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  // The running action: 'save' or the id of the cut being restored or deleted.
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const fetchCuts = useCallback(() => listMusicVideoCuts(project.id, { silent: true }).then(({ cuts }) => cuts), [project.id]);
  const { items: cuts, state, error: loadError, retry, setItems } = useListResource(fetchCuts, { retainOnRetry: true });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  useEffect(() => subscribeSocketEvent('music-video:cuts', (event) => { if (event.projectId === project.id) retry(); }), [project.id, retry]);

  const run = (action, request) => {
    setBusy(action);
    setError('');
    return request().catch((err) => setError(err?.message || 'That did not work. Try again.')).finally(() => setBusy(null));
  };
  const addCut = (cut) => setItems((prev) => [cut, ...prev.filter(({ id }) => id !== cut.id)]);
  const save = (event) => {
    event.preventDefault();
    if (busy || !label.trim()) return;
    run('save', () => saveMusicVideoCut(project.id, { label: label.trim(), ...(note.trim() ? { note: note.trim() } : {}) }, { silent: true }).then(({ cut }) => {
      addCut(cut);
      setLabel('');
      setNote('');
    }));
  };
  const restore = (cut) => run(cut.id, () => restoreMusicVideoCut(project.id, cut.id, { silent: true }).then(({ project: restored, ...outcome }) => {
    addCut(outcome.before);
    onRestored(restored);
    const message = restoredMessage(cut.label, outcome);
    if (outcome.missing.length || outcome.analysisError) toast.error(message);
    else toast.success(message);
  }));
  const remove = (cut) => confirmDelete(() => run(cut.id, () => deleteMusicVideoCut(project.id, cut.id, { silent: true })
    .then(() => setItems((prev) => prev.filter(({ id }) => id !== cut.id)))));

  return (
    <section aria-labelledby={`${fieldId}-title`} className="min-w-0 space-y-2">
      <h3 id={`${fieldId}-title`} className="text-sm font-medium">Cuts</h3>
      <p className="text-xs text-port-text-muted">Save the current edit under a name and go back to it at any time. Shots keep every take they have now. Cuts stay on this machine.</p>
      <form onSubmit={save} className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-40">
          <label htmlFor={`${fieldId}-name`} className="block text-xs text-port-text-muted">Cut name</label>
          <input id={`${fieldId}-name`} value={label} maxLength={120} onChange={(e) => setLabel(e.target.value)} className={`${inputClass} min-h-[44px] pointer-fine:sm:min-h-0`} />
        </div>
        <div className="min-w-0 flex-1 basis-40">
          <label htmlFor={`${fieldId}-note`} className="block text-xs text-port-text-muted">Note (optional)</label>
          <input id={`${fieldId}-note`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} className={`${inputClass} min-h-[44px] pointer-fine:sm:min-h-0`} />
        </div>
        <button type="submit" disabled={!label.trim() || busy !== null} className="port-btn port-btn-primary min-h-[44px] gap-1 pointer-fine:sm:min-h-0">
          <Save size={15} aria-hidden="true" /> {busy === 'save' ? 'Saving…' : 'Save cut'}
        </button>
      </form>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      {state === 'error' && <ListLoadError what="the saved cuts" error={loadError} onRetry={retry} />}
      {state === 'ready' && cuts.length === 0 && <p className="text-xs text-port-text-muted">No cuts saved yet.</p>}
      {cuts.length > 0 && (
        <ul className="divide-y divide-port-border rounded border border-port-border">
          {cuts.map((cut) => (
            <li key={cut.id} className="flex flex-wrap items-center gap-2 px-2 py-1.5">
              <div className="min-w-0 flex-1 basis-40">
                <p className="break-words text-sm">{cut.label}</p>
                {cut.note && <p className="break-words text-xs text-port-text-muted">{cut.note}</p>}
                <p className="text-xs text-port-text-muted">{formatDateTime(cut.createdAt)} · {plural(cut.shotCount, 'shot')} · {formatDurationSec(cut.durationSec)}</p>
              </div>
              {isConfirming(cut.id) ? (
                <ConfirmButtonPair prompt="Delete?" confirmText="Delete" ariaLabel={`Confirm delete cut ${cut.label}`} confirmAriaLabel={`Confirm delete cut ${cut.label}`}
                  onConfirm={() => remove(cut)} onCancel={cancelDelete} />
              ) : (
                <>
                  <button type="button" onClick={() => restore(cut)} disabled={busy !== null} aria-label={`Restore ${cut.label}`}
                    className="port-btn port-btn-secondary min-h-[44px] gap-1 text-xs pointer-fine:sm:min-h-0">
                    <History size={14} aria-hidden="true" /> {busy === cut.id ? 'Working…' : 'Restore'}
                  </button>
                  <button type="button" onClick={() => requestDelete(cut.id)} disabled={busy !== null} aria-label={`Delete cut ${cut.label}`} title="Delete cut"
                    className="port-btn port-btn-secondary min-h-[44px] min-w-[44px] justify-center text-port-error pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0">
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

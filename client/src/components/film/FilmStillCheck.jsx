// Check one still of a Film shot against its prompt and reference pictures. Music Video's check, asked for
// by the director each time: the reviewer they chose answers, and nothing about the take changes.

import { useId, useState } from 'react';
import { useLocalStoragePersisted } from '../../hooks/useLocalStorageBool.js';
import { checkFilmStill } from '../../services/apiFilm';
import ReviewerPicker from '../shotStudio/ReviewerPicker.jsx';
import { takeVerdict, TakeVerdictBadge, TakeVerdictIssues } from '../shotStudio/TakeVerdict.jsx';

/** `take` is the saved still; `render` is the editor's `{ revision, blocked }`. */
export default function FilmStillCheck({ workId, shot, take, render, onClose }) {
  const id = useId();
  const { revision, blocked } = render;
  // Providers belong to this machine, so the choice stays in this browser.
  const [reviewer, setReviewer] = useLocalStoragePersisted(`portos.film.stillReviewer.${workId}`, null);
  const [state, setState] = useState({ busy: false, result: null, error: null });
  const [open, setOpen] = useState(true);
  const ready = !blocked && Boolean(revision?.id && revision.contentHash);

  const run = async () => {
    if (!ready || state.busy) return;
    setState({ busy: true, result: null, error: null });
    try {
      const result = await checkFilmStill(workId, {
        draftVersionId: revision.id,
        expectedContentHash: revision.contentHash,
        expectedFinishingRevision: revision.finishing?.revision ?? null,
        shotId: shot.sceneId,
        source: take.filename,
        ...(reviewer ? { reviewer } : {}),
      }, { silent: true });
      setState({ busy: false, result, error: null });
      setOpen(true);
    } catch (error) {
      setState({ busy: false, result: null, error: error.message || 'Could not check the still' });
    }
  };

  const { result } = state;
  const verdict = result && takeVerdict(result.verdict, result.checks.filter((check) => check.status !== 'pass'));
  return (
    <section aria-label={`Check ${take.name}`} className="min-w-0 basis-full space-y-2 rounded border border-port-border p-2">
      <p className="text-xs text-port-text-muted">A vision model compares this still with the shot prompt and the reference pictures. It may use paid quota. The result is not saved.</p>
      <ReviewerPicker id={`${id}-reviewer`} label="Frame check" value={reviewer} onChange={setReviewer} disabled={state.busy} />
      {blocked && <p className="text-[11px] text-port-text-muted">{blocked}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!ready || state.busy} onClick={run}>
          {state.busy ? 'Checking…' : 'Run check'}
        </button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Close check</button>
      </div>
      {state.error && <p role="alert" className="text-xs text-port-error">{state.error}</p>}
      {result && (
        <div role="status" className="space-y-1">
          <p className="text-xs text-port-text-muted">Checked by {result.model ? `${result.providerId} · ${result.model}` : result.providerId}, with {result.references.length ? result.references.map(({ name }) => name).join(', ') : 'no reference pictures'}.</p>
          {result.skippedReferences.map(({ name, filename }) => <p key={filename} className="text-[11px] text-port-warning">{name}'s reference was not sent.</p>)}
          <TakeVerdictBadge name={take.name} verdict={verdict} open={open} onToggle={() => setOpen((value) => !value)} />
          {open && <TakeVerdictIssues verdict={verdict} />}
          <details className="text-xs">
            <summary className="cursor-pointer text-[11px] text-port-text-muted pointer-coarse:min-h-11">Sent prompt</summary>
            <p className="whitespace-pre-wrap break-words">{result.prompt}</p>
          </details>
        </div>
      )}
    </section>
  );
}

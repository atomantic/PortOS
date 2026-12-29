// Film start check (#27727): on demand, put each played clip's first picture beside the shot's start still and let the
// director save that picture as the start, or keep a different still on purpose.

import { useState } from 'react';
import { filmStartInputs, filmStartSignature } from '../../../../server/lib/film/filmStartCheck.js';
import { plural } from '../../lib/formatters.js';
import { checkFilmStarts, saveFilmStartFrame } from '../../services/apiFilm';
import toast from '../ui/Toast';

const WHY = { different: 'The clip opens on a different picture than the still.', unreadable: 'Could not compare.' };

function Picture({ src, label }) {
  return (
    <figure className="min-w-0">
      {src ? <img src={src} alt={label} className="w-full rounded border border-port-border" />
        : <div className="grid aspect-video place-items-center rounded border border-dashed border-port-border text-port-text-muted">None</div>}
      <figcaption className="text-port-text-muted">{label}</figcaption>
    </figure>
  );
}

/**
 * `scenes` are the plan's shots and `finishing` the `{ shots, frame }` on screen; a row whose inputs no longer match
 * them is out of date. `blocked` names why nothing can be checked or saved (unsaved work). `onSaved(work, draftBase)`
 * applies the saved script; `onKeep(shotId, signature | null)` records the director's choice.
 */
export default function FilmStartCheck({ workId, revision, scenes, stableIds, finishing, blocked, onSaved, onKeep = null, onOpenShot }) {
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(null);
  const [saved, setSaved] = useState({});

  const check = async () => {
    setBusy('check');
    const found = await checkFilmStarts(workId, { silent: true })
      .catch((err) => { toast.error(`Could not check the start stills: ${err.message}`); return null; });
    setBusy(null);
    if (!found) return;
    setSaved({});
    setResult(found);
  };
  const save = async (row) => {
    setBusy(row.shotId);
    const base = { id: revision.id, contentHash: revision.contentHash };
    const done = await saveFilmStartFrame(workId, row.shotId, { draftVersionId: base.id, expectedContentHash: base.contentHash, signature: row.signature }, { silent: true })
      .catch((err) => { toast.error(`Could not save the start still for ${row.shotId}: ${err.message}`); return null; });
    setBusy(null);
    if (!done) return;
    setSaved((current) => ({ ...current, [row.shotId]: done.filename }));
    onSaved(done.work, base);
    toast.success(`Shot ${row.shotId} now starts from its clip's first picture`);
  };

  const rows = (result?.shots ?? []).flatMap((row) => {
    if (row.status === 'match') return [];
    const shot = scenes.find((item) => item.sceneId === row.shotId);
    const inputs = shot ? filmStartInputs(shot, finishing) : null;
    const current = Boolean(inputs) && filmStartSignature(inputs) === row.signature;
    return [{ ...row, shot, current, kept: current && inputs.keptStart === row.signature }];
  });
  const open = rows.filter((row) => !row.kept && !saved[row.shotId]).length;

  return (
    <section aria-label="Start still check" className="mx-2 my-0.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className="port-studio-btn" disabled={Boolean(blocked) || busy !== null} onClick={check}>
          {busy === 'check' ? 'Checking…' : 'Check start stills'}
        </button>
        {blocked && <span className="text-port-text-muted">{blocked}</span>}
        {result && (
          <>
            <span role="status" className="text-port-text-muted">
              {open ? `${plural(open, 'shot')} to review` : 'Nothing left to review'} of {plural(result.shots.length, 'clip shot')}
            </span>
            <button type="button" className="port-studio-btn" onClick={() => setResult(null)}>Close</button>
          </>
        )}
      </div>
      {rows.length > 0 && (
        <ul className="mt-1 max-h-72 space-y-1.5 overflow-y-auto">
          {rows.map((row) => (
            <li key={`${row.number}-${row.shotId}`} aria-label={`Shot ${row.number} ${row.shotId}`} className="space-y-1 rounded border border-port-border bg-port-bg/40 p-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <strong>{row.number}. {row.shotId}</strong>
                <span className="text-port-text-muted">{[row.reversed && 'Reversed', row.mirrored && 'Mirrored'].filter(Boolean).join(' · ')}</span>
              </div>
              {saved[row.shotId] ? (
                <p className="text-port-success">Saved. The next clip starts from {saved[row.shotId]}.</p>
              ) : !row.current ? (
                <p className="text-port-warning">The take, still or framing changed since this check. Check again.</p>
              ) : (
                <>
                  <p className={row.kept ? 'text-port-text-muted' : 'text-port-warning'}>
                    {row.kept ? 'You kept this start on purpose.' : row.reason ?? WHY[row.status] ?? WHY.different}
                  </p>
                  {row.status !== 'unreadable' && (
                    <div className="grid grid-cols-2 gap-1.5">
                      <Picture src={row.stillPreview} label="Start still" />
                      <Picture src={row.headPreview} label="Clip first picture" />
                    </div>
                  )}
                </>
              )}
              <div className="flex flex-wrap gap-1.5">
                {row.current && !saved[row.shotId] && row.status !== 'unreadable' && (
                  <>
                    {stableIds.has(row.shotId) && (
                      <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={Boolean(blocked) || busy !== null} onClick={() => save(row)}>
                        {busy === row.shotId ? 'Saving…' : 'Use clip picture as start'}
                      </button>
                    )}
                    {onKeep && (
                      <button type="button" className="port-studio-btn" onClick={() => onKeep(row.shotId, row.kept ? null : row.signature)}>
                        {row.kept ? 'Review again' : 'Keep this start'}
                      </button>
                    )}
                  </>
                )}
                {row.shot && <button type="button" className="port-studio-btn" onClick={() => onOpenShot(row.shot)}>Open shot</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

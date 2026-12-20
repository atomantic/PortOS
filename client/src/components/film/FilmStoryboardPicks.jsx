// "From storyboard" on Takes & Prompt (#24730): the pictures the Writers Room Storyboard tab made for the
// script's scenes, offered as takes for the open shot. They are keyed by the analysis' scene ids, not Film
// shot ids, so nothing is matched automatically: the director picks the picture for this shot. The latest
// successful script analysis is read each time the list is opened (a click, never a timer).

import { useEffect, useState } from 'react';
import { getWritersRoomAnalysis, listWritersRoomAnalyses } from '../../services/apiWritersRoom';
import MediaImage from '../MediaImage.jsx';

const NOT_LOADED = Object.freeze({ status: 'loading', pictures: [], error: null });

/** The storyboard's pictures in scene order: `[{ sceneId, heading, filename }]`. */
export function storyboardPictures(analysis) {
  const images = analysis?.sceneImages || {};
  return (analysis?.result?.scenes || []).flatMap((scene, index) => {
    const sceneId = scene.id || `scene-${index}`;
    const filename = images[sceneId]?.filename;
    return typeof filename === 'string' && filename ? [{ sceneId, heading: scene.heading || `Scene ${index + 1}`, filename }] : [];
  });
}

/** `onPick(filename)` files the picture as a take of the open shot; `shotId` resets the list's open state per shot. */
export default function FilmStoryboardPicks({ workId, shotId, onPick }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(NOT_LOADED);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => { setOpen(false); }, [shotId]);
  useEffect(() => {
    if (!open) return undefined;
    let current = true;
    setState(NOT_LOADED);
    // listAnalyses is newest first and carries metadata only; the scenes and their pictures are in the full snapshot.
    listWritersRoomAnalyses(workId, { silent: true })
      .then((list) => {
        const latest = list.find((item) => item.kind === 'script' && item.status === 'succeeded');
        return latest ? getWritersRoomAnalysis(workId, latest.id, { silent: true }) : null;
      })
      .then((analysis) => { if (current) setState({ status: 'ready', pictures: storyboardPictures(analysis), error: null }); })
      .catch((error) => { if (current) setState({ status: 'error', pictures: [], error: error.message || 'Could not read the storyboard' }); });
    return () => { current = false; };
  }, [open, workId, attempt]);

  return (
    <div className="space-y-1">
      <button type="button" className="port-studio-btn" aria-expanded={open} onClick={() => setOpen((value) => !value)}>From storyboard</button>
      {open && (
        <section aria-label="Storyboard pictures" className="space-y-1 rounded border border-port-border bg-port-bg/40 p-1.5">
          {state.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Reading the storyboard…</p>}
          {state.status === 'error' && (
            <p role="alert" className="text-xs text-port-error">
              {state.error}{' '}
              <button type="button" className="text-port-accent hover:underline" onClick={() => setAttempt((value) => value + 1)}>Retry</button>
            </p>
          )}
          {state.status === 'ready' && !state.pictures.length && (
            <p className="text-xs text-port-text-muted">No storyboard pictures yet. Adapt the script and render scene pictures on the Writers Room Storyboard tab.</p>
          )}
          {state.pictures.length > 0 && (
            <ul className="max-h-56 space-y-1 overflow-y-auto">
              {state.pictures.map((picture) => (
                <li key={picture.sceneId} className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="grid h-10 w-16 shrink-0 place-items-center overflow-hidden rounded bg-port-bg">
                    <MediaImage thumbnail src={`/data/images/${picture.filename}`} loading="lazy" alt="" className="h-full w-full object-cover" />
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={picture.heading}>{picture.heading}</span>
                  <button type="button" className="port-studio-btn shrink-0" aria-label={`Use ${picture.heading} as a take`} onClick={() => onPick(picture.filename)}>
                    Use as take
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

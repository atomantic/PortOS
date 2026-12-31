// "From storyboard" on Takes & Prompt (#24730): the pictures the Writers Room Storyboard tab made for the
// script's scenes, offered as takes for the open shot. They are keyed by the analysis' scene ids, not Film
// shot ids, so nothing is matched automatically: the director picks the picture for this shot. The latest
// successful script analysis is read each time the list is opened (a click, never a timer).

import { useEffect, useState } from 'react';
import { getWritersRoomAnalysis, listWritersRoomAnalyses } from '../../services/apiWritersRoom';
import MediaImage from '../MediaImage.jsx';
import { Link } from '../../lib/router/index.js';

const NOT_LOADED = Object.freeze({ status: 'loading', pictures: [], error: null });

/** The storyboard's pictures in scene order: `[{ sceneId, heading, filename }]`. */
function storyboardPictures(analysis) {
  const images = analysis?.sceneImages || {};
  return (analysis?.result?.scenes || []).flatMap((scene, index) => {
    const sceneId = scene.id || `scene-${index}`;
    const filename = images[sceneId]?.filename;
    return typeof filename === 'string' && filename ? [{ sceneId, heading: scene.heading || `Scene ${index + 1}`, filename }] : [];
  });
}

/** `onPick(filename)` files the picture as a take of the open shot. Key it by shot to reset the list's open state. */
export default function FilmStoryboardPicks({ workId, onPick }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(NOT_LOADED);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open || !workId) return undefined;
    let current = true;
    setState(NOT_LOADED);
    // listAnalyses is newest first and carries metadata only; the scenes and their pictures are in the full snapshot.
    listWritersRoomAnalyses(workId, { silent: true })
      .then((list) => {
        if (!current) return null;
        if (!Array.isArray(list)) throw new Error('Could not read the storyboard list.');
        const latest = list.find((item) => item.kind === 'script' && item.status === 'succeeded');
        return latest ? getWritersRoomAnalysis(workId, latest.id, { silent: true }).then((analysis) => {
          if (!Array.isArray(analysis?.result?.scenes)) throw new Error('Could not read the storyboard scenes.');
          return analysis;
        }) : null;
      })
      .then((analysis) => { if (current) setState({ status: 'ready', pictures: storyboardPictures(analysis), hasStoryboard: Boolean(analysis?.result?.scenes?.length), error: null }); })
      .catch((error) => { if (current) setState({ status: 'error', pictures: [], error: error?.message || 'Could not read the storyboard' }); });
    return () => { current = false; };
  }, [open, workId, attempt]);

  if (!workId || !onPick) return null;
  const refresh = () => { setState(NOT_LOADED); setAttempt((value) => value + 1); };
  const toggle = () => { if (!open) setState(NOT_LOADED); setOpen(!open); };
  const storyboardPath = `/writers-room/works/${encodeURIComponent(workId)}?storyboard=boards`;
  return (
    <div className="space-y-1">
      <button type="button" className="port-studio-btn" aria-expanded={open} onClick={toggle}>From storyboard</button>
      {open && (
        <section aria-label="Storyboard pictures" className="space-y-1 rounded border border-port-border bg-port-bg/40 p-1.5">
          {state.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Reading the storyboard…</p>}
          {state.status === 'error' && (
            <div className="space-y-2">
              <p role="alert" className="text-xs text-port-error">{state.error}</p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="port-studio-btn" onClick={refresh}>Retry</button>
                <Link to={storyboardPath} className="port-studio-btn">Open Writers Room Storyboard</Link>
              </div>
            </div>
          )}
          {state.status === 'ready' && !state.pictures.length && (
            <div className="space-y-2 text-xs text-port-text-muted">
              <p>{state.hasStoryboard ? 'No storyboard pictures have been rendered yet.' : 'No storyboard scenes are available yet. Run Adapt to create its scenes.'} Render scene pictures in Writers Room to use them as takes here.</p>
              <div className="flex flex-wrap items-center gap-2">
                <Link to={storyboardPath} className="port-studio-btn">Open Writers Room Storyboard</Link>
                <button type="button" className="port-studio-btn" onClick={refresh}>Refresh pictures</button>
              </div>
            </div>
          )}
          {state.pictures.length > 0 && (
            <ul className="max-h-56 space-y-1 overflow-y-auto">
              {state.pictures.map((picture) => (
                <li key={picture.sceneId} className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="grid h-10 w-16 shrink-0 place-items-center overflow-hidden rounded bg-port-bg">
                    <MediaImage thumbnail src={`/data/images/${encodeURIComponent(picture.filename)}`} loading="lazy" alt="" className="h-full w-full object-cover" />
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

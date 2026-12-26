// The Stage's 3D view: the shot's blocking at the Film playhead, through its taking camera or an orbit view.

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import usePrevizCastModels from '../../hooks/usePrevizCastModels.js';
import SectionErrorBoundary from '../SectionErrorBoundary';
import { lazyWithReload } from '../../lib/lazyWithReload.js';
import { aspectRatio } from '../../lib/greybox';
import { filmPrevizFrameAt } from '../../../../server/lib/film/filmPreviz.js';

// three.js loads only once 3D is turned on (#25545).
const PrevizCanvas = lazyWithReload(() => import('../musicVideo/PrevizCanvas.jsx'));

const SET_NOTES = {
  unlinked: 'is not linked to this film',
  missing: 'could not be found',
  'no-greybox': 'has no greybox yet',
};

/**
 * Follows the Film clock: the paused playhead, or every animation frame while it plays
 * (a local-only timer that ends when playback stops).
 */
function usePlayheadTime(position, read) {
  const [t, setT] = useState(position.t);
  useEffect(() => {
    setT(position.t);
    if (!position.playing) return undefined;
    let frame;
    const tick = () => {
      setT(read().t);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [position, read]);
  return t;
}

export default function FilmPrevizView({ model, setNotes, duration, position, read, orbit, onBuildShot, frameAspect = '16:9' }) {
  const castModels = usePrevizCastModels(model.project.concept);
  const labelPortal = useRef(null);
  const t = usePlayheadTime(position, read);
  const frame = useMemo(() => filmPrevizFrameAt(model, t, duration), [model, t, duration]);
  const set = frame ? setNotes[frame.cut.sceneId] : null;
  const ratio = aspectRatio(frame?.camera.aspect || frameAspect);
  const pov = frame?.actors.find((actor) => actor.holder);
  const empty = !frame ? 'This shot has no blocking yet.' : !frame.greybox ? 'Loading the set…' : null;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
      <div
        ref={labelPortal}
        data-testid="film-previz-view"
        data-shot={frame?.cut.sceneId || ''}
        className="relative max-h-full w-full overflow-hidden"
        style={{ aspectRatio: ratio, maxWidth: `calc(100% * ${ratio})` }}
      >
        {empty ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs text-port-text-muted">
            <p>{empty}</p>
            {!frame && onBuildShot && <button type="button" className="port-studio-btn" onClick={onBuildShot}>Block this shot</button>}
          </div>
        ) : (
          <SectionErrorBoundary label="3D view" variant="card" resetKey={frame.cut.sceneId} className="relative z-10">
            <Suspense fallback={<p role="status" className="flex h-full items-center justify-center text-xs text-port-text-muted">Loading 3D view…</p>}>
              <PrevizCanvas frame={frame} castModels={castModels} labelPortal={labelPortal} orbit={orbit} />
            </Suspense>
          </SectionErrorBoundary>
        )}
        {frame && (
          <p className="port-media-overlay-strong pointer-events-none absolute left-1 top-1 max-w-[90%] truncate rounded px-1 text-[10px]">
            {[set?.label, orbit ? 'Orbit view' : `${Math.round(frame.camera.focalLengthMm)} mm`, pov ? `POV: ${pov.name} (${pov.pose === 'sit' ? 'seated' : 'standing'})` : null].filter(Boolean).join(' · ')}
          </p>
        )}
        {set?.status && SET_NOTES[set.status] && (
          <p role="status" className="port-media-overlay-strong absolute bottom-1 left-1 max-w-[90%] rounded px-1 text-[10px] text-port-warning">
            {set.label} {SET_NOTES[set.status]}; blocking on the neutral floor.
          </p>
        )}
      </div>
    </div>
  );
}

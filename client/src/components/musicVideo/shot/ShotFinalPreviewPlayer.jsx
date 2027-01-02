import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Film, RefreshCw } from '../../icons';
import AccessibleVideo from '../../AccessibleVideo.jsx';
import { getMusicVideoShotFinalPreview, renderMusicVideoShotFinalPreview } from '../../../services/apiMusicVideo.js';
import { formatTimecode } from '../../../lib/formatters.js';
import { shotButtonClass as BUTTON } from '../controlClasses.js';

const SOURCE_LABELS = {
  segment: 'Cached shot render',
  'shot-preview': 'Shot preview',
  'final-render': 'Final render',
};

const UNAVAILABLE_MESSAGES = {
  untimed: 'Set this shot’s start and end times to preview its final clip.',
  'no-final-render': 'No final render is cached for this shot yet.',
  'out-of-range': 'This shot falls outside the cached final render.',
};

const offsetLabel = (frames) => {
  if (!Number.isInteger(frames) || frames === 0) return null;
  return `offset ${frames > 0 ? '+' : ''}${frames}f`;
};

const shotPreviewInputsKey = (project, scene) => JSON.stringify([
  project?.renderHistoryId,
  project?.composition?.mode,
  project?.filmLook,
  scene?.videoHistoryId,
  scene?.referenceImageId,
  scene?.offsetFrames,
  scene?.speedFps,
  scene?.reverse,
  scene?.mirror,
  scene?.holdLastFrame,
  scene?.startSec,
  scene?.endSec,
  scene?.filmLook,
  scene?.colorMatch,
  scene?.templateEffects,
  scene?.frameFit,
  scene?.glitches,
  scene?.transitionIn,
  scene?.transitionOut,
  scene?.transitionInPlacement,
  scene?.transitionOutPlacement,
  scene?.wipeIn,
  scene?.wipeOut,
]);

/**
 * Plays this shot's cached final-render clip (from its offset frame through the
 * end of its timeline span, with the final film look applied) and offers a
 * one-shot re-render when the shot was edited after the last final render.
 */
export default function ShotFinalPreviewPlayer({ project, scene, disabled = false, readOnly = false }) {
  const projectId = project?.id;
  const sceneId = scene?.sceneId;
  const inputsKey = useMemo(() => shotPreviewInputsKey(project, scene), [project, scene]);
  const ticketRef = useRef(0);
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [rendering, setRendering] = useState(false);

  const load = useCallback(() => {
    if (!projectId || !sceneId) return;
    const ticket = ++ticketRef.current;
    setState((prev) => ({ status: 'loading', data: prev.data, error: null }));
    getMusicVideoShotFinalPreview(projectId, sceneId, { silent: true })
      .then((data) => {
        if (ticket !== ticketRef.current) return;
        setState({ status: 'ready', data, error: null });
      })
      .catch((err) => {
        if (ticket !== ticketRef.current) return;
        setState({ status: 'error', data: null, error: err?.message || 'Could not load final-look preview' });
      });
  }, [projectId, sceneId]);

  useEffect(() => {
    setRendering(false);
    setState({ status: 'loading', data: null, error: null });
    load();
    return () => { ticketRef.current += 1; };
  }, [load, inputsKey]);

  const handleRender = () => {
    if (!projectId || !sceneId || rendering || disabled) return;
    const ticket = ++ticketRef.current;
    setRendering(true);
    setState((prev) => ({ ...prev, error: null }));
    renderMusicVideoShotFinalPreview(projectId, sceneId, { silent: true })
      .then((data) => {
        if (ticket !== ticketRef.current) return;
        setState({ status: 'ready', data, error: null });
      })
      .catch((err) => {
        if (ticket !== ticketRef.current) return;
        setState((prev) => ({ ...prev, error: err?.message || 'Could not render shot preview' }));
      })
      .finally(() => {
        if (ticket === ticketRef.current) setRendering(false);
      });
  };

  const data = state.data;
  const hasVideo = Boolean(data?.available && data?.url);
  const timingSummary = data && Number.isFinite(data.startSec) && Number.isFinite(data.endSec)
    ? `${formatTimecode(data.startSec)}–${formatTimecode(data.endSec)} (${Number((data.durationSec ?? (data.endSec - data.startSec)).toFixed(2))}s)`
    : null;
  const offset = offsetLabel(data?.offsetFrames);

  return (
    <div className="min-w-0 space-y-1.5" data-testid="shot-final-preview">
      {hasVideo ? (
        <AccessibleVideo aria-label="Final shot preview video"
          key={data.url}
          src={data.url}
          className="block w-full aspect-video object-contain rounded border border-port-border bg-black"
          muted
          playsInline
          loop
          autoPlay
          controls
          data-testid="shot-final-preview-video"
        />
      ) : (
        <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded border border-port-border bg-black/80 px-3 text-center text-xs text-port-text-muted">
          {state.status === 'loading' || rendering ? (
            <span className="inline-flex items-center gap-1.5" role="status">
              <Activity size={14} className="animate-spin" aria-hidden="true" />
              {rendering ? 'Rendering final-look shot preview…' : 'Loading final-look preview…'}
            </span>
          ) : state.status === 'error' ? (
            <>
              <p role="alert" className="text-port-error">{state.error}</p>
              <button type="button" className={BUTTON} onClick={load}>
                <RefreshCw size={12} aria-hidden="true" /> Retry
              </button>
            </>
          ) : (
            <>
              <p>{UNAVAILABLE_MESSAGES[data?.reason] || 'Final-look preview is not cached for this shot yet.'}</p>
              {!readOnly && data?.canRender && (
                <button type="button" className={BUTTON} onClick={handleRender} disabled={disabled || rendering}>
                  <Film size={12} aria-hidden="true" /> Render shot preview
                </button>
              )}
            </>
          )}
        </div>
      )}

      {hasVideo && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-port-text-muted">
          <span>{SOURCE_LABELS[data.source] || 'Final render'}</span>
          {timingSummary && <span className="tabular-nums">{timingSummary}</span>}
          {offset && <span className="tabular-nums">{offset}</span>}
          {data.stale && (
            <span className="rounded bg-port-warning/15 px-1.5 py-0.5 text-port-warning" data-testid="shot-final-preview-stale">
              Edited since final render
            </span>
          )}
          {!readOnly && data.canRender && (data.stale || rendering) && (
            <button type="button" className={`${BUTTON} ml-auto`} onClick={handleRender} disabled={disabled || rendering}>
              {rendering
                ? <><Activity size={12} className="animate-spin" aria-hidden="true" /> Rendering…</>
                : <><RefreshCw size={12} aria-hidden="true" /> Update preview</>}
            </button>
          )}
        </div>
      )}

      {hasVideo && state.error && (
        <p role="alert" className="text-[11px] text-port-error">{state.error}</p>
      )}
    </div>
  );
}

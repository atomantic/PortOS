import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { createMusicVideoGlitchPainter } from '../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js';
import { drawFigurePicture, figureClipSettling, isMirroredPicture } from './animaticPicture.js';
import WipeOverlay from './WipeOverlay.jsx';
import { copiesVideoFrames } from '../../lib/videoFrameCopy.js';
import { GlitchDraft } from '../videoEditor/GlitchPreview.jsx';
import {
  blockBox, crtRasterBox, edgeGlows, indexTransitionFrames, mergeGlitchFrames, sceneImageEffectGlitchFrames, sceneShotGlitchFrames, sceneTransitionSections, transitionFrameAt, transitionGlitchFrames,
} from '../../../../server/lib/musicVideo/musicVideoTransitions.js';

// Bound both landscape and portrait previews. A treatment can run for the entire shot.
const MAX_CANVAS_PX = 960;

const paintEffect = createMusicVideoGlitchPainter({ blockBox, crtRasterBox, edgeGlows });

/** Paint one glitch frame (`params` from musicVideoTransitions.js) of what the figure shows. */
export function paintFigureGlitch(canvas, figure, params, frame, composite = null) {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return false;
  const scale = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_PX / Math.max(box.width, box.height));
  const width = Math.max(1, Math.round(box.width * scale));
  const height = Math.max(1, Math.round(box.height * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  // Signal tuning reads and rewrites this preview's pixels on every affected frame.
  const out = canvas.getContext('2d', { willReadFrequently: true });
  if (!out) return false;

  out.fillStyle = '#000';
  out.fillRect(0, 0, width, height);
  // A wipe already contains the held outgoing frame and the incoming shot.
  if (composite) out.drawImage(composite, 0, 0, width, height);
  else if (!drawFigurePicture(out, figure, width, height)) return false;

  paintEffect(canvas, params, frame);
  return true;
}

/**
 * The shots' cut transitions over the storyboard animatic: on each glitched
 * frame (the same frames the final render repaints) a canvas over the picture
 * paints the glitch of what is on screen; every other frame it stays hidden.
 * Below the lyric layer, as the render keeps its typography clean.
 */
export default function TransitionGlitch({
  scenes, figureRef, audioRef = null, clock = null, time, endSec = null, fps, layered = false, cameras = null,
  posters = null, planned = null, wipeFps = fps,
}) {
  const canvasRef = useRef(null);
  const lastFrame = useRef(null);
  const draft = useContext(GlitchDraft);
  const previewScenes = useMemo(() => draft?.glitches
    ? scenes.map(scene => scene.sceneId === draft.sceneId ? { ...scene, glitches: draft.glitches } : scene)
    : scenes, [draft, scenes]);
  // A still's glitch to its end frame (an image effect) paints the same way, on the frames the render repaints.
  // So do the glitches a shot sets at moments inside it, including a camera's default cuts.
  const glitches = useMemo(() => indexTransitionFrames(mergeGlitchFrames(transitionGlitchFrames(sceneTransitionSections(scenes, fps, { endSec, cameras })),
    sceneImageEffectGlitchFrames(scenes, fps, { layered, endSec, cameras }), sceneShotGlitchFrames(previewScenes, fps, { endSec, cameras }))), [scenes, previewScenes, fps, endSec, layered, cameras]);
  const paint = useCallback((t, composite) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const hit = transitionFrameAt(glitches, Math.floor(t * fps + 1e-6));
    // Mid-seek the clip cannot be copied; keep the last glitch frame rather than paint the shot's still.
    if (hit && figureClipSettling(figureRef.current)) return;
    // Paused seeks repaint until media settles. Avoid running the pixel filter
    // over the same decoded frame each time. Wipes and photo stacks can change
    // independently of the underlying image, so always repaint those.
    const figure = figureRef.current;
    const media = hit?.params.treatment && !composite && !figure?.querySelector('[data-photo-stack]')
      ? figure?.querySelector('video[data-ready="true"]:not([aria-hidden="true"])')
        ?? figure?.querySelector('img:not([aria-hidden="true"])') : null;
    const inputs = media && [hit, canvas, canvas.clientWidth, canvas.clientHeight, media,
      media.currentSrc, media.currentTime, media.style.cssText, isMirroredPicture(media), copiesVideoFrames()];
    if (inputs && lastFrame.current && inputs.every((value, i) => value === lastFrame.current[i])) return;
    const shown = !!hit && paintFigureGlitch(canvas, figure, hit.params, hit.frame, composite);
    lastFrame.current = shown ? inputs : null;
    canvas.style.visibility = shown ? 'visible' : 'hidden';
  }, [glitches, fps, figureRef]);
  // A standalone cut preview has no master transport. Its first decoded frame
  // and a completed seek can arrive after the paused time has already painted.
  useEffect(() => {
    const figure = figureRef.current;
    if (!figure || audioRef || clock || !glitches.size) return;
    const redraw = () => paint(time);
    const events = ['load', 'loadeddata', 'seeked'];
    for (const event of events) figure.addEventListener(event, redraw, true);
    return () => { for (const event of events) figure.removeEventListener(event, redraw, true); };
  }, [figureRef, audioRef, clock, glitches, paint, time]);
  return (
    <>
      <WipeOverlay scenes={wipeFps ? scenes : null} cameras={cameras} figureRef={figureRef} audioRef={audioRef} clock={clock} posters={posters}
        time={time} endSec={endSec} planned={planned} fps={wipeFps} afterPaint={glitches.size ? paint : null} />
      {glitches.size > 0 && (
        <canvas
          ref={canvasRef}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="animatic-glitch"
          style={{ visibility: 'hidden' }}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
      )}
    </>
  );
}

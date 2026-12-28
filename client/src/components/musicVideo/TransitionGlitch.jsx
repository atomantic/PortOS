import { useCallback, useMemo, useRef } from 'react';
import { createMusicVideoGlitchPainter } from '../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js';
import { drawFigurePicture, figureClipSettling } from './animaticPicture.js';
import WipeOverlay from './WipeOverlay.jsx';
import {
  blockBox, crtRasterBox, edgeGlows, indexTransitionFrames, mergeGlitchFrames, sceneImageEffectGlitchFrames, sceneShotGlitchFrames, sceneTransitionSections, transitionFrameAt, transitionGlitchFrames,
} from '../../../../server/lib/musicVideo/musicVideoTransitions.js';

// The canvas paints at most this wide; a glitch lasts a few frames, so detail past it is never seen.
const MAX_CANVAS_PX = 960;

const paintEffect = createMusicVideoGlitchPainter({ blockBox, crtRasterBox, edgeGlows });

/** Paint one glitch frame (`params` from musicVideoTransitions.js) of what the figure shows. */
export function paintFigureGlitch(canvas, figure, params, frame, composite = null) {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return false;
  const width = Math.min(MAX_CANVAS_PX, Math.round(box.width * (window.devicePixelRatio || 1)));
  const height = Math.round(width * box.height / box.width);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const out = canvas.getContext('2d');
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
  // A still's glitch to its end frame (an image effect) paints the same way, on the frames the render repaints.
  // So do the glitches a shot sets at moments inside it, including a camera's default cuts.
  const glitches = useMemo(() => indexTransitionFrames(mergeGlitchFrames(transitionGlitchFrames(sceneTransitionSections(scenes, fps, { endSec, cameras })),
    sceneImageEffectGlitchFrames(scenes, fps, { layered, endSec, cameras }), sceneShotGlitchFrames(scenes, fps, { endSec, cameras }))), [scenes, fps, endSec, layered, cameras]);
  const paint = useCallback((t, composite) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const hit = transitionFrameAt(glitches, Math.floor(t * fps + 1e-6));
    // Mid-seek the clip cannot be copied; keep the last glitch frame rather than paint the shot's still.
    if (hit && figureClipSettling(figureRef.current)) return;
    const shown = !!hit && paintFigureGlitch(canvas, figureRef.current, hit.params, hit.frame, composite);
    canvas.style.visibility = shown ? 'visible' : 'hidden';
  }, [glitches, fps, figureRef]);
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

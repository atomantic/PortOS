import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sceneWipeCuts } from '../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { compileWipeNode, createMusicVideoWipePainter, wipeDefinition } from '../../../../server/lib/musicVideo/musicVideoWipes.js';
import useHeldPicture, { overlaySize, sizeCanvas, useLateStillPaint } from '../../hooks/useHeldPicture.js';
import { prepareVideoFrameCopies } from '../../lib/videoFrameCopy.js';
import { drawFigurePicture, figureClipSettling } from './animaticPicture.js';
import { useSettledPaint, useSongFrames } from './animaticTiming.js';

const paintWipe = createMusicVideoWipePainter({ definitions: wipeDefinition, compile: compileWipeNode });

const cutAt = (cuts, frame) => cuts.find((cut) => frame >= cut.cutFrame && frame < cut.cutFrame + cut.frames) || null;

/**
 * The shots' wipes over the storyboard animatic, on the frames the final render
 * paints them (`sceneWipeCuts`, one definition with the render's ffmpeg filter).
 * The cut stays where it is: from the cut on, the figure already shows the
 * incoming shot, and this canvas paints the outgoing shot's held last picture
 * over it (`useHeldPicture`), taken away by the wipe.
 * Below the lyric layer, as the render keeps its typography clean.
 */
export default function WipeOverlay({
  scenes, figureRef, audioRef = null, clock = null, posters = null, time, endSec = null, planned = null, cameras = null, fps, afterPaint = null,
}) {
  const canvasRef = useRef(null);
  const incomingRef = useRef({ canvas: null, cut: null });
  const cuts = useMemo(() => sceneWipeCuts(scenes, fps, { endSec, planned, cameras }), [scenes, fps, endSec, planned, cameras]);
  const { stills, hold, heldPicture } = useHeldPicture({ scenes, cuts, posters, figureRef, time, fps });

  const paintWipeFrame = useCallback((t) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const frame = Math.floor(t * fps + 1e-6);
    const size = overlaySize(canvas);
    if (size) hold(frame, size);
    const cut = cutAt(cuts, frame);
    const outgoing = size && cut ? heldPicture(cut, size, audioRef?.current?.paused) : null;
    if (!outgoing) { canvas.style.visibility = 'hidden'; return; }
    const { width, height } = size;
    incomingRef.current.canvas ||= document.createElement('canvas');
    const { canvas: incoming, cut: keptCut } = incomingRef.current;
    // A clip that seeks on every frame, as a reversed one does, has no picture between two frames: its last one stays.
    const keep = keptCut === cut && incoming.width === width && incoming.height === height && figureClipSettling(figureRef.current);
    if (!keep) {
      const inCtx = sizeCanvas(incoming, size);
      inCtx.fillStyle = '#000';
      inCtx.fillRect(0, 0, width, height);
      incomingRef.current.cut = drawFigurePicture(inCtx, figureRef.current, width, height) ? cut : null;
    }
    const out = sizeCanvas(canvas, size);
    const shown = !!out && paintWipe(out, {
      outgoing, incoming, style: cut.style, slit: cut.slit, index: frame - cut.cutFrame, frames: cut.frames, color: cut.color || null, width, height,
    });
    canvas.style.visibility = shown ? 'visible' : 'hidden';
    return shown ? canvas : null;
  }, [cuts, hold, heldPicture, fps, figureRef, audioRef]);

  // Read the clock once. A timed effect must sample this exact wipe frame, including on seeks.
  const paint = useCallback((t) => {
    const composite = paintWipeFrame(t);
    afterPaint?.(t, composite);
  }, [paintWipeFrame, afterPaint]);
  const copies = cuts.length > 0 || !!afterPaint;
  useEffect(() => { if (copies) prepareVideoFrameCopies(); }, [copies]);
  useLateStillPaint(stills, paint, { clock, audioRef, time });
  // A pause, a scrub or a frame step lands through `time`; playback runs on animation frames.
  useSettledPaint(audioRef, time, paint, clock);
  useSongFrames(audioRef, paint, copies, clock);
  if (!cuts.length) return null;
  return (
    <canvas
      ref={canvasRef}
      tabIndex={-1}
      aria-hidden="true"
      data-testid="animatic-wipe"
      data-wipes={cuts.length}
      style={{ visibility: 'hidden' }}
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
}

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sceneWipeCuts } from '../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { compileWipeNode, createMusicVideoWipePainter, wipeDefinition } from '../../../../server/lib/musicVideo/musicVideoWipes.js';
import { drawFigurePicture } from './animaticPicture.js';
import { useSettledPaint, useSongFrames } from './animaticTiming.js';

// The canvas paints at most this wide, as the glitch overlay does.
const MAX_CANVAS_PX = 960;
// How close to a cut (in frames) the outgoing picture is held for the wipe.
const HOLD_FRAMES = 3;

const paintWipe = createMusicVideoWipePainter({ definitions: wipeDefinition, compile: compileWipeNode });

const cutAt = (cuts, frame) => cuts.find((cut) => frame >= cut.cutFrame && frame < cut.cutFrame + cut.frames) || null;
const cutAhead = (cuts, frame) => cuts.find((cut) => frame < cut.cutFrame && frame >= cut.cutFrame - HOLD_FRAMES) || null;

function sizeCanvas(canvas, width, height) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return canvas.getContext('2d');
}

function drawContained(ctx, img, width, height, mirror = false) {
  const scale = Math.min(width / img.naturalWidth, height / img.naturalHeight);
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  // A mirrored shot's still shows flipped in the frame, as the render's hflip does.
  if (mirror) { ctx.save(); ctx.translate(width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(img, (width - dw) / 2, (height - dh) / 2, dw, dh);
  if (mirror) ctx.restore();
}

/**
 * The shots' wipes over the storyboard animatic, on the frames the final render
 * paints them (`sceneWipeCuts`, one definition with the render's ffmpeg filter).
 * The cut stays where it is: from the cut on, the figure already shows the
 * incoming shot, and this canvas paints the outgoing shot's held last picture
 * over it, taken away by the wipe. The held picture is the figure's own frame
 * just before the cut, or the outgoing still when playback jumped straight in.
 * Below the lyric layer, as the render keeps its typography clean.
 */
export default function WipeOverlay({
  scenes, figureRef, audioRef = null, clock = null, posters = null, time, endSec = null, planned = null, cameras = null, fps, afterPaint = null,
}) {
  const canvasRef = useRef(null);
  const heldRef = useRef({ key: null, canvas: null });
  const incomingRef = useRef(null);
  const cuts = useMemo(() => sceneWipeCuts(scenes, fps, { endSec, planned, cameras }), [scenes, fps, endSec, planned, cameras]);
  // The outgoing stills, loaded ahead, for a wipe reached by a seek rather than by playback.
  const stills = useMemo(() => {
    const byId = new Map((scenes || []).map((scene) => [scene.sceneId, scene]));
    const map = new Map();
    for (const cut of cuts) {
      const scene = byId.get(cut.fromSceneId);
      const src = posters?.get?.(cut.fromSceneId) || (scene?.referenceImageId ? `/data/images/${scene.referenceImageId}` : null);
      if (!src || typeof Image === 'undefined') continue;
      const img = new Image();
      img.src = src;
      map.set(cut.fromSceneId, { img, mirror: scene?.mirror === true });
    }
    return map;
  }, [scenes, cuts, posters]);

  const paintWipeFrame = useCallback((t) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const box = canvas.getBoundingClientRect();
    const frame = Math.floor(t * fps + 1e-6);
    const hide = () => { canvas.style.visibility = 'hidden'; };
    if (!box.width || !box.height) { hide(); return; }
    const width = Math.min(MAX_CANVAS_PX, Math.round(box.width * (window.devicePixelRatio || 1)));
    const height = Math.round(width * box.height / box.width);
    const held = heldRef.current;
    const ahead = cutAhead(cuts, frame);
    const holdKey = (cut) => `${cut.cutFrame}:${width}x${height}:${stills.get(cut.fromSceneId)?.img.src ?? ''}`;
    if (ahead) {
      // Keep the outgoing shot's picture as the frame shows it before the cut.
      held.canvas ||= document.createElement('canvas');
      const ctx = sizeCanvas(held.canvas, width, height);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
      held.key = drawFigurePicture(ctx, figureRef.current, width, height) ? holdKey(ahead) : null;
    }
    const cut = cutAt(cuts, frame);
    if (!cut) { hide(); return; }
    const key = holdKey(cut);
    let outgoing = held.key === key ? held.canvas : null;
    if (!outgoing) {
      const { img: still, mirror } = stills.get(cut.fromSceneId) || {};
      if (!still?.complete || !still.naturalWidth) { hide(); return; }
      held.canvas ||= document.createElement('canvas');
      const ctx = sizeCanvas(held.canvas, width, height);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
      drawContained(ctx, still, width, height, mirror);
      held.key = key;
      outgoing = held.canvas;
    }
    incomingRef.current ||= document.createElement('canvas');
    const incoming = incomingRef.current;
    const inCtx = sizeCanvas(incoming, width, height);
    inCtx.fillStyle = '#000';
    inCtx.fillRect(0, 0, width, height);
    drawFigurePicture(inCtx, figureRef.current, width, height);
    const out = sizeCanvas(canvas, width, height);
    const shown = !!out && paintWipe(out, {
      outgoing, incoming, style: cut.style, index: frame - cut.cutFrame, frames: cut.frames, color: cut.color || null, width, height,
    });
    canvas.style.visibility = shown ? 'visible' : 'hidden';
    return shown ? canvas : null;
  }, [cuts, stills, fps, figureRef]);

  // Read the clock once. A timed effect must sample this exact wipe frame, including on seeks.
  const paint = useCallback((t) => {
    const composite = paintWipeFrame(t);
    afterPaint?.(t, composite);
  }, [paintWipeFrame, afterPaint]);
  // A cold poster may arrive after the paused seek has finished settling.
  useEffect(() => {
    const repaint = () => {
      const audio = audioRef?.current;
      if (clock?.playing || audio?.paused === false) return;
      paint(clock?.read().t ?? audio?.currentTime ?? time);
    };
    for (const { img } of stills.values()) img.onload = repaint;
    return () => { for (const { img } of stills.values()) img.onload = null; };
  }, [stills, paint, clock, audioRef, time]);
  // A pause, a scrub or a frame step lands through `time`; playback runs on animation frames.
  useSettledPaint(audioRef, time, paint, clock);
  useSongFrames(audioRef, paint, cuts.length > 0 || !!afterPaint, clock);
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

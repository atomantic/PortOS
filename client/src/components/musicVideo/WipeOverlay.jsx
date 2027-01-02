import { useCallback, useEffect, useMemo, useRef } from 'react';
import { sceneWipeCuts } from '../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { compileWipeNode, createMusicVideoWipePainter, wipeDefinition } from '../../../../server/lib/musicVideo/musicVideoWipes.js';
import { hasFrame, pictureCropStyle } from '../../lib/videoFrame.js';
import { drawFigurePicture, drawFitted } from './animaticPicture.js';
import { useSettledPaint, useSongFrames } from './animaticTiming.js';

// The canvas paints at most this wide, as the glitch overlay does.
const MAX_CANVAS_PX = 960;
// How close to a cut (in frames) the outgoing picture is held for the wipe.
const HOLD_FRAMES = 3;
const NO_DISSOLVES = [];

const paintWipe = createMusicVideoWipePainter({ definitions: wipeDefinition, compile: compileWipeNode });

const cutAt = (cuts, frame) => cuts.find((cut) => frame >= cut.cutFrame && frame < cut.cutFrame + cut.frames) || null;
const cutAhead = (cuts, frame) => cuts.find((cut) => frame < cut.cutFrame && frame >= cut.cutFrame - HOLD_FRAMES) || null;
const dissolveAt = (dissolves, frame) => dissolves.find(({ cutFrame, beforeFrames, afterFrames }) => (
  frame >= cutFrame - beforeFrames && frame < cutFrame + afterFrames)) || null;

function sizeCanvas(canvas, width, height) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return canvas.getContext('2d');
}

// The size to paint `canvas` at, or null while it has no box.
function paintSize(canvas) {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const width = Math.min(MAX_CANVAS_PX, Math.round(box.width * (window.devicePixelRatio || 1)));
  return { width, height: Math.round(width * box.height / box.width) };
}

// The canvas in `holder[key]`, sized and black.
function blackCanvas(holder, key, { width, height }) {
  holder[key] ||= document.createElement('canvas');
  const ctx = sizeCanvas(holder[key], width, height);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  return ctx;
}

/**
 * The shots' wipes over the storyboard animatic, on the frames the final render
 * paints them (`sceneWipeCuts`, one definition with the render's ffmpeg filter).
 * The cut stays where it is: from the cut on, the figure already shows the
 * incoming shot, and this canvas paints the outgoing shot's held last picture
 * over it, taken away by the wipe. The held picture is the figure's own frame
 * just before the cut, or the outgoing still when playback jumped straight in.
 * Below the lyric layer, as the render keeps its typography clean.
 *
 * `dissolves` (`[{ cutFrame, beforeFrames, afterFrames, fromSceneId }]`) are a
 * timeline's own, centred on the cut as its render blends them. Before the cut
 * the figure's waiting clip (`data-next`) comes half-way in over the picture;
 * from the cut on the held picture goes from half-way out. Both stand still,
 * where the render plays the spare footage.
 */
export default function WipeOverlay({
  scenes, figureRef, audioRef = null, clock = null, posters = null, time, endSec = null, planned = null, cameras = null, fps, afterPaint = null,
  dissolves = NO_DISSOLVES,
}) {
  const canvasRef = useRef(null);
  const heldRef = useRef({ key: null, canvas: null });
  const incomingRef = useRef(null);
  const cuts = useMemo(() => sceneWipeCuts(scenes, fps, { endSec, planned, cameras }), [scenes, fps, endSec, planned, cameras]);
  // The cuts that go on showing the outgoing picture.
  const holds = useMemo(() => [...cuts, ...dissolves.filter(({ afterFrames }) => afterFrames > 0)], [cuts, dissolves]);
  const active = cuts.length > 0 || dissolves.length > 0;
  // The outgoing stills, loaded ahead, for a wipe reached by a seek rather than by playback.
  const stills = useMemo(() => {
    const byId = new Map((scenes || []).map((scene) => [scene.sceneId, scene]));
    const map = new Map();
    for (const cut of holds) {
      if (map.has(cut.fromSceneId)) continue;
      const scene = byId.get(cut.fromSceneId);
      const src = posters?.get?.(cut.fromSceneId) || (scene?.referenceImageId ? `/data/images/${scene.referenceImageId}` : null);
      if (!src || typeof Image === 'undefined') continue;
      const img = new Image();
      img.src = src;
      const mirror = scene?.mirror === true;
      const style = pictureCropStyle(scene?.crop, mirror) ?? { objectFit: 'contain' };
      map.set(cut.fromSceneId, { img, mirror, style });
    }
    return map;
  }, [scenes, holds, posters]);

  const holdKey = useCallback((cut, { width, height }) => {
    const still = stills.get(cut.fromSceneId);
    return `${cut.cutFrame}:${width}x${height}:${still?.img.src ?? ''}:${still?.mirror}:${still?.style.objectPosition}`;
  }, [stills]);
  // The outgoing shot's last picture at `cut`, or null while neither the figure nor the still has given one.
  const outgoingAt = useCallback((cut, size) => {
    const held = heldRef.current;
    const key = holdKey(cut, size);
    if (held.key === key) return held.canvas;
    const { img: still, mirror, style } = stills.get(cut.fromSceneId) || {};
    if (!still?.complete || !still.naturalWidth) return null;
    drawFitted(blackCanvas(held, 'canvas', size), still, size.width, size.height, style, mirror);
    held.key = key;
    return held.canvas;
  }, [stills, holdKey]);

  const paintWipeFrame = useCallback((t) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const frame = Math.floor(t * fps + 1e-6);
    const hide = () => { canvas.style.visibility = 'hidden'; };
    const ahead = cutAhead(holds, frame);
    const cut = cutAt(cuts, frame);
    // Most frames have nothing to paint, and measuring the canvas would make the browser lay out the page on each.
    const size = ahead || cut ? paintSize(canvas) : null;
    if (!size) { hide(); return; }
    const { width, height } = size;
    if (ahead) {
      // Keep the outgoing shot's picture as the frame shows it before the cut.
      const held = heldRef.current;
      held.key = drawFigurePicture(blackCanvas(held, 'canvas', size), figureRef.current, width, height) ? holdKey(ahead, size) : null;
    }
    const outgoing = cut && outgoingAt(cut, size);
    if (!outgoing) { hide(); return; }
    drawFigurePicture(blackCanvas(incomingRef, 'current', size), figureRef.current, width, height);
    const incoming = incomingRef.current;
    const out = sizeCanvas(canvas, width, height);
    const shown = !!out && paintWipe(out, {
      outgoing, incoming, style: cut.style, index: frame - cut.cutFrame, frames: cut.frames, color: cut.color || null, width, height,
    });
    canvas.style.visibility = shown ? 'visible' : 'hidden';
    return shown ? canvas : null;
  }, [cuts, holds, holdKey, outgoingAt, fps, figureRef]);

  // Over the wiped picture when the cut has both, as the render blends the joined picture.
  const paintDissolveFrame = useCallback((t, wiped) => {
    const canvas = canvasRef.current;
    const figure = figureRef.current;
    const frame = Math.floor(t * fps + 1e-6);
    const blend = canvas && dissolveAt(dissolves, frame);
    const size = blend && paintSize(canvas);
    if (!size) return wiped;
    const { width, height } = size;
    const index = frame - blend.cutFrame;
    let over;
    if (index < 0) {
      const next = figure?.querySelector('video[data-next="true"]');
      if (!next || !hasFrame(next)) return wiped;
      drawFitted(blackCanvas(incomingRef, 'current', size), next, width, height);
      over = incomingRef.current;
    } else {
      over = outgoingAt(blend, size);
    }
    if (!over) return wiped;
    if (!wiped && !drawFigurePicture(blackCanvas(canvasRef, 'current', size), figure, width, height)) return wiped;
    const out = canvas.getContext('2d');
    out.save();
    out.globalAlpha = 0.5 * (index < 0 ? 1 + index / blend.beforeFrames : 1 - index / blend.afterFrames);
    out.drawImage(over, 0, 0, width, height);
    out.restore();
    canvas.style.visibility = 'visible';
    return canvas;
  }, [dissolves, outgoingAt, fps, figureRef]);

  // Read the clock once. A timed effect must sample this exact wipe frame, including on seeks.
  const paint = useCallback((t) => {
    const composite = paintDissolveFrame(t, paintWipeFrame(t));
    afterPaint?.(t, composite);
  }, [paintWipeFrame, paintDissolveFrame, afterPaint]);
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
  // So may the figure's own picture, when its file is slow to load or seek.
  useEffect(() => {
    const figure = figureRef.current;
    if (!figure || !clock || clock.playing || !(active || afterPaint)) return undefined;
    let handle = 0;
    // The figure marks its element ready on this same event, so it is read a frame later.
    const repaint = () => {
      cancelAnimationFrame(handle);
      handle = requestAnimationFrame(() => paint(clock.read().t));
    };
    const events = ['load', 'loadeddata', 'seeked'];
    for (const event of events) figure.addEventListener(event, repaint, true);
    return () => {
      cancelAnimationFrame(handle);
      for (const event of events) figure.removeEventListener(event, repaint, true);
    };
  }, [figureRef, clock, active, afterPaint, paint]);
  // A pause, a scrub or a frame step lands through `time`; playback runs on animation frames.
  useSettledPaint(audioRef, time, paint, clock);
  useSongFrames(audioRef, paint, active || !!afterPaint, clock);
  if (!active) return null;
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

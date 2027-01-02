import { useCallback, useEffect, useMemo, useRef } from 'react';
import useHeldPicture, { overlaySize, sizeCanvas, useCutsNear, useLateStillPaint } from '../../hooks/useHeldPicture.js';
import { applyPictureStyle, pictureCropStyle } from '../../lib/videoFrame.js';
import { prepareVideoFrameCopies } from '../../lib/videoFrameCopy.js';
import { blenderCutEffects, sceneCutEffect } from '../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { drawFitted } from '../musicVideo/animaticPicture.js';
import { useImagePreload, useSettledPaint, useSongFrames } from '../musicVideo/animaticTiming.js';

/** The film's cut effects on the frames its MP4 draws them: both read `blenderCutEffects`. */
function filmCutEffects(scenes, { fps, endSec }) {
  const frameAt = (sec) => Math.round(sec * fps + 1e-6);
  return blenderCutEffects(scenes.map((scene, i) => ({
    id: scene.sceneId, cutEffect: sceneCutEffect(scene),
    startFrame: frameAt(scene.startSec), endFrame: frameAt(scenes[i + 1]?.startSec ?? endSec ?? scene.endSec),
  })), { fps }).map(({ fromId, toId, ...fx }) => ({ ...fx, fromSceneId: fromId, toSceneId: toId }));
}

/**
 * Film's cut effects (`fade-black`, `dissolve`, `beat-toggle`) over a stage driven by `clock`
 * (`{ read, playing }`). A dissolve is centred on the cut, as the MP4 renders it: the next shot's picture rises
 * to half before the cut, then the previous shot's last picture (`useHeldPicture`) falls from half.
 * `posters` are the pictures the shots start on, `endPosters` the ones they end on. The next shot's picture comes from
 * its own clip when the figure has it loaded (`data-next-shot`): a poster can have other colors than the clip on screen.
 */
export default function CutEffectOverlay({ scenes, posters = null, endPosters = null, figureRef, clock, time, endSec = null, fps = 24 }) {
  const blackRef = useRef(null);
  const incomingRef = useRef(null);
  const incomingClipRef = useRef(null);
  const outgoingRef = useRef(null);
  const effects = useMemo(() => filmCutEffects(scenes, { fps, endSec }), [scenes, fps, endSec]);
  const dissolves = useMemo(() => effects.filter(({ style }) => style === 'dissolve'), [effects]);
  const { stills, hold, heldPicture } = useHeldPicture({ scenes, cuts: dissolves, posters: endPosters, figureRef, time, fps });
  useImagePreload(useCutsNear(effects, time, fps).filter(({ style }) => style === 'dissolve' || style === 'beat-toggle')
    .map(({ toSceneId }) => posters?.get(toSceneId)).filter(Boolean));

  // The previous shot's picture over the next one, `leaving` its dissolve at `opacity`.
  const paintOutgoing = useCallback((frame, leaving, opacity) => {
    const canvas = outgoingRef.current;
    if (!canvas) return;
    const size = overlaySize(canvas);
    if (size) hold(Math.floor(frame), size);
    const held = size && leaving ? heldPicture(leaving, size) : null;
    if (held) sizeCanvas(canvas, size).drawImage(held, 0, 0);
    canvas.style.opacity = held ? String(opacity) : '0';
    canvas.style.visibility = held ? 'visible' : 'hidden';
  }, [hold, heldPicture]);

  // The next shot's own clip, which waits in the figure on its first frame. False when there is none to draw.
  const paintIncomingClip = useCallback((next, style, opacity) => {
    const canvas = incomingClipRef.current;
    const clip = figureRef.current?.querySelector('video[data-next-shot]');
    const ready = next && clip?.dataset.nextShot === next.sceneId && clip.readyState >= 2 && !clip.seeking;
    const size = canvas && ready ? overlaySize(canvas) : null;
    if (size) {
      const ctx = sizeCanvas(canvas, size);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, size.width, size.height);
      drawFitted(ctx, clip, size.width, size.height, { style: { objectFit: 'contain', ...style }, mirrored: next.mirror === true });
      canvas.style.opacity = String(opacity);
    }
    if (canvas) canvas.style.visibility = size ? 'visible' : 'hidden';
    return !!size;
  }, [figureRef]);

  const paint = useCallback((t) => {
    const black = blackRef.current;
    const incoming = incomingRef.current;
    if (!black || !incoming) return;
    const frame = t * fps + 1e-6;
    let blackOpacity = 0;
    let incomingOpacity = 0;
    let incomingId;
    let outgoingOpacity = 0;
    let leaving = null;
    for (const fx of effects) {
      const fromCut = frame - fx.cutFrame;
      if (fx.style === 'fade-black') {
        if (fromCut < 0 && fromCut >= -fx.outFrames) blackOpacity = Math.max(blackOpacity, 1 + fromCut / fx.outFrames);
        else if (fromCut >= 0 && fromCut < fx.inFrames) blackOpacity = Math.max(blackOpacity, 1 - fromCut / fx.inFrames);
      } else if (fx.style === 'dissolve') {
        if (fromCut < 0 && fromCut >= -fx.beforeFrames) {
          incomingId = fx.toSceneId;
          incomingOpacity = (1 + fromCut / fx.beforeFrames) / 2;
        } else if (fromCut >= 0 && fromCut < fx.afterFrames) {
          leaving = fx;
          outgoingOpacity = (1 - fromCut / fx.afterFrames) / 2;
        }
      } else if (fx.style === 'beat-toggle' && fx.incoming.some(([a, b]) => frame >= a && frame < b)) {
        incomingId = fx.toSceneId;
        incomingOpacity = 1;
      }
    }
    black.style.opacity = String(blackOpacity);
    black.style.visibility = blackOpacity > 0.001 ? 'visible' : 'hidden';
    paintOutgoing(frame, leaving, outgoingOpacity);
    const next = incomingOpacity > 0.001 ? scenes.find(scene => scene.sceneId === incomingId) : null;
    // Before its cut a moving crop rests where the shot starts, as in the MP4.
    const style = pictureCropStyle(next?.crop, next?.mirror);
    const fromClip = paintIncomingClip(next, style, incomingOpacity);
    const incomingSrc = next && !fromClip && posters?.get?.(incomingId);
    if (incomingSrc) {
      applyPictureStyle(incoming, style);
      if (incoming.getAttribute('src') !== incomingSrc) incoming.setAttribute('src', incomingSrc);
    }
    const visible = incomingSrc && incoming.complete && incoming.naturalWidth > 0;
    incoming.style.opacity = visible ? String(incomingOpacity) : '0';
    incoming.style.visibility = visible ? 'visible' : 'hidden';
  }, [effects, paintIncomingClip, paintOutgoing, posters, scenes, fps]);

  const copies = effects.some(({ style }) => style !== 'fade-black');
  useEffect(() => { if (copies) prepareVideoFrameCopies(); }, [copies]);
  useLateStillPaint(stills, paint, { clock, time });
  useSettledPaint(null, time, paint, clock);
  useSongFrames(null, paint, effects.length > 0, clock);

  if (!effects.length) return null;
  return (
    <>
      {dissolves.length > 0 && (
        <canvas
          ref={outgoingRef}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="film-cut-outgoing"
          style={{ visibility: 'hidden', opacity: 0 }}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
      )}
      {copies && (
        <canvas
          ref={incomingClipRef}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="film-cut-incoming-clip"
          style={{ visibility: 'hidden', opacity: 0 }}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
      )}
      <img
        ref={incomingRef}
        onLoad={() => paint(clock?.read().t ?? time)}
        alt=""
        aria-hidden="true"
        data-testid="film-cut-incoming"
        style={{ visibility: 'hidden', opacity: 0 }}
        className="pointer-events-none absolute inset-0 h-full w-full bg-black object-contain"
      />
      <div
        ref={blackRef}
        aria-hidden="true"
        data-testid="film-cut-fade"
        style={{ visibility: 'hidden', opacity: 0 }}
        className="pointer-events-none absolute inset-0 bg-black"
      />
    </>
  );
}

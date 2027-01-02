/**
 * Keep the outgoing shot's last picture through a cut, for the preview effects that still show it afterwards: wipes and Film's dissolves.
 *
 * The cut stays where it is: from it on, the figure already shows the incoming shot. The held picture is the
 * figure's own frame just before the cut, or the outgoing shot's poster when playback jumped straight in.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { drawFigurePicture, drawFitted } from '../components/musicVideo/animaticPicture.js';
import { PICTURE_ZOOM, pictureCropStyle } from '../lib/videoFrame.js';

// The canvas paints at most this wide, as the glitch overlay does.
const MAX_CANVAS_PX = 960;
// How close to a cut (in frames) the outgoing picture is held.
const HOLD_FRAMES = 3;

const cutAhead = (cuts, frame) => cuts.find((cut) => frame < cut.cutFrame && frame >= cut.cutFrame - HOLD_FRAMES) || null;

/** The pixel size an overlay canvas paints at, or null while it has no box. */
export function overlaySize(canvas) {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const width = Math.min(MAX_CANVAS_PX, Math.round(box.width * (window.devicePixelRatio || 1)));
  return { width, height: Math.round(width * box.height / box.width) };
}

/** `canvas` at that size, and its 2D context. */
export function sizeCanvas(canvas, { width, height }) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return canvas.getContext('2d');
}

/**
 * The cuts whose pictures are worth loading with the playhead at `time`: the one behind it, the next one and the two
 * after that. `time` has to change at least once a shot.
 */
export function useCutsNear(cuts, time, fps) {
  const frame = Math.floor(time * fps + 1e-6);
  const next = cuts.filter(({ cutFrame }) => cutFrame <= frame).length;
  return useMemo(() => cuts.slice(Math.max(0, next - 1), next + 3), [cuts, next]);
}

/**
 * `cuts` are `{ cutFrame, fromSceneId }` in order. Call `hold(frame, size)` on every painted frame: near a cut it
 * copies what the figure shows. `heldPicture(cut, size)` is that copy as a canvas, or null while nothing has loaded.
 * Its third argument asks for the copy to show while the player is paused.
 * `stills` are the outgoing pictures it falls back to, loaded ahead for the cuts near `time`.
 */
export default function useHeldPicture({ scenes, cuts, posters, figureRef, time, fps }) {
  const heldRef = useRef({ key: null, canvas: null });
  // The same picture as Music Video shows it paused, for a pause inside the effect: the clip it is from has left by then.
  const savedRef = useRef({ key: null, canvas: null });
  const imagesRef = useRef(new Map());
  const near = useCutsNear(cuts, time, fps);
  const stills = useMemo(() => {
    const byId = new Map((scenes || []).map((scene) => [scene.sceneId, scene]));
    const images = new Map();
    const map = new Map();
    for (const cut of near) {
      const scene = byId.get(cut.fromSceneId);
      const src = posters?.get?.(cut.fromSceneId) || (scene?.referenceImageId ? `/data/images/${scene.referenceImageId}` : null);
      if (!src || typeof Image === 'undefined') continue;
      // An edit gives new scenes and posters, mostly of the same pictures. One that failed to load is asked for again.
      let img = images.get(src) ?? imagesRef.current.get(src);
      if (!img || (img.complete && !img.naturalWidth)) {
        img = new Image();
        img.src = src;
      }
      images.set(src, img);
      const mirror = scene?.mirror === true;
      // The picture the shot ends on, so a moving crop is where it ends.
      const style = { objectFit: 'contain', ...pictureCropStyle(scene?.crop, mirror, 1) };
      map.set(cut.fromSceneId, { img, mirror, style });
    }
    imagesRef.current = images;
    return map;
  }, [scenes, near, posters]);

  const keyOf = useCallback((cut, { width, height }) => {
    const still = stills.get(cut.fromSceneId);
    return `${cut.cutFrame}:${width}x${height}:${still?.img.src ?? ''}:${still?.mirror}:${still?.style.objectPosition}:${still?.style[PICTURE_ZOOM]}`;
  }, [stills]);

  // Draw `picture` on black, as the render letterboxes it. False keeps nothing.
  const draw = useCallback((held, key, size, picture) => {
    held.canvas ||= document.createElement('canvas');
    const ctx = sizeCanvas(held.canvas, size);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, size.width, size.height);
    held.key = picture(ctx) === false ? null : key;
  }, []);

  const hold = useCallback((frame, size) => {
    const ahead = cutAhead(cuts, frame);
    if (!ahead) return;
    const figure = figureRef.current;
    const key = keyOf(ahead, size);
    const copy = (held, asSaved) => draw(held, key, size, (ctx) => drawFigurePicture(ctx, figure, size.width, size.height, asSaved));
    copy(heldRef.current, false);
    if (figure?.querySelector('video[data-preview-video]')) copy(savedRef.current, true);
  }, [cuts, draw, keyOf, figureRef]);

  const heldPicture = useCallback((cut, size, paused = false) => {
    const key = keyOf(cut, size);
    if (heldRef.current.key !== key) {
      const { img, mirror, style } = stills.get(cut.fromSceneId) || {};
      if (!img?.complete || !img.naturalWidth) return null;
      draw(heldRef.current, key, size, (ctx) => drawFitted(ctx, img, size.width, size.height, { style, mirrored: mirror }));
    }
    const saved = savedRef.current;
    return (paused && saved.key === key ? saved : heldRef.current).canvas;
  }, [stills, draw, keyOf]);

  return { stills, hold, heldPicture };
}

/** Paint again when one of `stills` loads after a paused seek has settled. */
export function useLateStillPaint(stills, paint, { clock = null, audioRef = null, time }) {
  useEffect(() => {
    const repaint = () => {
      const audio = audioRef?.current;
      if (clock?.playing || audio?.paused === false) return;
      paint(clock?.read().t ?? audio?.currentTime ?? time);
    };
    for (const { img } of stills.values()) img.onload = repaint;
    return () => { for (const { img } of stills.values()) img.onload = null; };
  }, [stills, paint, clock, audioRef, time]);
}

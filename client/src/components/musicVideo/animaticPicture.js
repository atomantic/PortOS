/**
 * Drawing what the storyboard animatic's figure shows onto a canvas, for the
 * overlays that repaint it on a cut (TransitionGlitch, WipeOverlay).
 */

import { PICTURE_ZOOM } from '../../lib/videoFrame.js';
import { copyVideoFrame } from '../../lib/videoFrameCopy.js';
import { SCENE_MIRROR_TRANSFORM } from './scene/SceneFrameFit.jsx';

/**
 * Whether the animatic shows `el` flipped left to right: the element itself or a
 * wrapper around it carries a mirrored shot's flip (sceneMirrorStyle). A canvas
 * drawImage ignores CSS transforms, so the overlays must apply it themselves.
 */
export function isMirroredPicture(el) {
  let flipped = false;
  for (let node = el; node; node = node.parentElement) {
    // A zoomed Film crop puts its enlargement beside the flip (pictureCropStyle).
    if (node.style?.transform?.includes(SCENE_MIRROR_TRANSFORM)) flipped = !flipped;
  }
  return flipped;
}

// A clip is copied with the colors it has on screen. PreviewVideo covers a paused one with the copy that Save frame
// keeps, which is `drawImage`'s (#11630).
function pictureOf(el, asSaved) {
  const saved = el.dataset?.previewVideo && (asSaved || el.style.visibility === 'hidden');
  return (el.videoWidth && !saved && copyVideoFrame(el)) || el;
}

/**
 * Reproduce a picture's CSS fit, crop position, zoom and mirror when an effect repaints the frame.
 * `asSaved` draws a clip of PreviewVideo as it looks paused, also while it plays.
 */
export function drawFitted(ctx, el, width, height, { style = getComputedStyle(el), mirrored = isMirroredPicture(el), asSaved = false } = {}) {
  const w = el.videoWidth || el.naturalWidth;
  const h = el.videoHeight || el.naturalHeight;
  if (!w || !h) return;
  const fit = style.objectFit;
  const zoom = Number(style[PICTURE_ZOOM] ?? style.getPropertyValue?.(PICTURE_ZOOM)) || 1;
  const scale = fit === 'cover' ? zoom * Math.max(width / w, height / h) : fit === 'contain' ? Math.min(width / w, height / h) : null;
  const dw = scale ? w * scale : width;
  const dh = scale ? h * scale : height;
  const [x, y] = (style.objectPosition || '').split(' ').map(value => value.endsWith('%') ? parseFloat(value) / 100 : 0.5);
  if (mirrored) { ctx.save(); ctx.translate(width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(pictureOf(el, asSaved), (width - dw) * (x ?? 0.5), (height - dh) * (y ?? 0.5), dw, dh);
  if (mirrored) ctx.restore();
}

// #14277: a stacked photo sequence, composed as the renders compose it — each
// visible layer oldest first; a laid-out one (data-layout "x,y,scale,rotation,opacity")
// fitted whole about its centre, otherwise cover-fitted.
function drawPhotoStack(ctx, stack, width, height) {
  let drawn = false;
  for (const img of stack.querySelectorAll('img')) {
    if (img.style.display === 'none' || !img.complete || !img.naturalWidth) continue;
    const [x, y, scale, rotation, opacity] = (img.dataset.layout || '').split(',').map(Number);
    if (!img.dataset.layout) { drawFitted(ctx, img, width, height); drawn = true; continue; }
    const fit = Math.min(width / img.naturalWidth, height / img.naturalHeight) * scale;
    const dw = img.naturalWidth * fit; const dh = img.naturalHeight * fit;
    ctx.save();
    ctx.globalAlpha = opacity;
    // The flip is of the whole picture, so a laid-out layer's position mirrors with it.
    if (isMirroredPicture(img)) { ctx.translate(width, 0); ctx.scale(-1, 1); }
    ctx.translate(width / 2 + x * width, height / 2 + y * height);
    if (rotation) ctx.rotate(rotation * Math.PI / 180);
    ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
    drawn = true;
  }
  return drawn;
}

/**
 * Whether the figure's clip is between frames: on screen but seeking, so it
 * cannot be copied and drawFigurePicture would fall back to the shot's still.
 * A reversed clip is stepped back by a seek on every frame, and its still is the
 * shot's LAST picture, so that fallback flashes the end of the shot.
 */
export function figureClipSettling(figure) {
  const clip = figure?.querySelector('video[data-ready="true"]:not([aria-hidden="true"])');
  return !!clip && (clip.seeking || clip.readyState < 2);
}

/**
 * Draw the figure's current picture (its photo stack or still, then a ready clip
 * over it) onto `ctx`. False when nothing has decoded yet. `asSaved` is drawFitted's.
 */
export function drawFigurePicture(ctx, figure, width, height, asSaved = false) {
  // The picture as the frame shows it: the still, then the clip over it once it has a frame.
  // The current shot's photo stack renders first; an incoming shot preloaded later is not it.
  // Its own end frame (an end-frame image effect, a sibling of the stack) replaces it once shown.
  const firstStack = figure?.querySelector('[data-photo-stack]');
  const endFrame = firstStack ? [...firstStack.parentElement.children].find(el => el.tagName === 'IMG' && el.dataset.shown === 'true') : null;
  const stack = endFrame ? null : firstStack;
  // A preloaded next still must never bleed through the bars of a fitted clip.
  const still = stack ? null : endFrame || figure?.querySelector('img[data-shown="true"]:not([aria-hidden="true"])')
    || figure?.querySelector('img:not([aria-hidden="true"])');
  const clip = figure?.querySelector('video[data-ready="true"]:not([aria-hidden="true"])');
  const stillReady = stack ? drawPhotoStack(ctx, stack, width, height) : !!still?.complete && still.naturalWidth > 0;
  const clipReady = !!clip && clip.readyState >= 2;
  if (!stillReady && !clipReady) return false;
  if (stillReady && still) drawFitted(ctx, still, width, height);
  if (clipReady) drawFitted(ctx, clip, width, height, { asSaved });
  // A Video Timeline entry's own fade is black over the picture, under every effect.
  const black = Number(figure.querySelector('[data-picture-fade]')?.style.opacity) || 0;
  if (black > 0) {
    ctx.save();
    ctx.globalAlpha = black;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }

  return true;
}

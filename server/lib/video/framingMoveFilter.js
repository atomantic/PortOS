/**
 * The FFmpeg filter that moves a crop across a picture (`to` of a Film shot's framing), at the places `framingAt` gives the previews.
 *
 * `perspective` reads each output pixel at 1/256 of a pixel. Resizing each frame and cropping it rounds the size and the
 * position to whole pixels, each on its own, so a slow move shakes and steps back (measured: 0.26 px, also when enlarged
 * four times; here 0.03 px). `perspective` is in the GPL builds of FFmpeg, as is the libx264 every export needs.
 */

import { framingCurve } from '../film/filmFrame.js';

// Resampling a picture at its own size blurs fine detail in a pattern that travels with the move. At twice the size it does not.
const WORKING_PIXELS = 3840 * 2160 * 1.5;
// Each scaler opens a thread pool of its own, and a film can hold 200 moving shots.
const SCALER_THREADS = 4;

const num = (value) => String(Number(value.toFixed(15)));

/**
 * Crop `crop` over a `w`×`h` canvas. With `frames` the frame travels over that many input frames, the length of the shot in
 * the cut. Without, it rests at the start (`at: 0`) or the end (`at: 1`) of the move, for footage outside the shot.
 */
export function framingMoveFilter(crop, w, h, { frames = null, at = 0 } = {}) {
  const enlarge = w * h * 4 <= WORKING_PIXELS ? 2 : 1;
  const [W, H] = [w * enlarge, h * enlarge];
  const { x, y, zoom = 1, to } = crop;
  const { from, to: end, first, last } = framingCurve(crop);
  // ld(1) is the share of the way, ld(2) the part of the working picture's size that shows.
  const share = frames === null ? `st(1,${at})`
    : `st(0,${num(from)}+${num(end - from)}*(in-1)/${frames});st(1,(ld(0)*ld(0)*(3-2*ld(0))-${num(first)})/${num(last - first)})`;
  const between = (a, b) => `(${num(a)}+${num(b - a)}*ld(1))`;
  const view = `${share};st(2,1/${between(zoom, to.zoom)})`;
  // The whole picture is read from the window's corner on, so the window lands at the top left at its own shape. Half a
  // pixel less than the zoom keeps pixel centres on pixel centres.
  const left = `${view};(W-${W}*ld(2))*${between(x, to.x)}/100+0.5*(ld(2)-1)`;
  const top = `${view};(H-${H}*ld(2))*${between(y, to.y)}/100+0.5*(ld(2)-1)`;
  const [right, bottom] = [`${left}+W*ld(2)`, `${top}+H*ld(2)`];
  const corners = [[left, top], [right, top], [left, bottom], [right, bottom]]
    .map(([cx, cy], i) => `x${i}='${cx}':y${i}='${cy}'`).join(':');
  return [
    // The largest window of the canvas's shape fills the working size. `sar` counts as in timelineFitFilter.
    `scale='max(${W},round(${W}*iw*sar*${h}/(ih*${w})/2)*2)':'max(${H},round(${H}*ih*${w}/(iw*sar*${h})/2)*2)':threads=${SCALER_THREADS}`,
    'format=yuv420p',
    `perspective=${corners}:interpolation=cubic${frames === null ? '' : ':eval=frame'}`,
    `crop=${W}:${H}:0:0`,
    ...(enlarge > 1 ? [`scale=${w}:${h}:threads=${SCALER_THREADS}`] : []),
    'setsar=1',
  ].join(',');
}

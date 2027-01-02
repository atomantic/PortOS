/**
 * The FFmpeg filters that move a crop across a picture (`to` of a Film shot's framing), at the places `framingAt` gives the previews.
 *
 * `perspective` reads each output pixel at 1/256 of a pixel. Resizing each frame and cropping it rounds the size and the
 * position to whole pixels, each on its own, so a slow move shakes and steps back (measured: 0.26 px, also when enlarged
 * four times; here 0.03 px). `perspective` is in the GPL builds of FFmpeg, as is the libx264 every export needs.
 */

import { FRAMING_ZOOM, framingCurve } from '../film/filmFrame.js';

// `perspective` keeps a map of 8 bytes for each pixel of the picture it gets, and the film's moving shots are all open in one
// FFmpeg process. So it gets no more than the move shows, at the source's own size: at least the canvas, and at most twice
// the canvas. With less than the source has, detail is lost and flickers during the move. More has no gain.
const WORKING_PIXELS = 3840 * 2160 * 1.5;
// Each scaler opens a thread pool of its own, and a film can hold 200 moving shots.
const SCALER_THREADS = 4;

const num = (value) => String(Number(value.toFixed(15)));
const KEYS = { x: [0, 100], y: [0, 100], zoom: [FRAMING_ZOOM.min, FRAMING_ZOOM.max] };

// The least and the most of `x`, `y` and `zoom` in the whole move that `crop` is a part of. Both halves of a split move then
// work on the same picture, rounded the same way, and the picture does not jump at the cut.
function reachOf(start, to, { first, last }) {
  return Object.fromEntries(Object.entries(KEYS).map(([key, [min, max]]) => {
    const whole = (to[key] - start[key]) / (last - first);
    const ends = [start[key] - whole * first, to[key] + whole * (1 - last)].map((value) => Math.min(max, Math.max(min, value)));
    return [key, [Math.min(...ends), Math.max(...ends)]];
  }));
}

/**
 * Crop `crop` over a `w`×`h` canvas, which travels over `frames` input frames, the length of the shot in the cut.
 * `picture` makes the working picture and is the same for every frame, so it can go before filters that hold frames.
 * `move` follows the frames it gets, so it goes after all that retimes them. With `reverse` a filter between the two holds the
 * whole clip, so the working picture is then only as large as the closest view needs to fill the canvas.
 */
export function framingMoveFilters(crop, w, h, { frames, reverse = false }) {
  const { zoom = 1, to } = crop;
  const start = { ...crop, zoom };
  const curve = framingCurve(crop);
  const reach = reachOf(start, to, curve);
  const [wide, close] = reach.zoom;
  const twice = w * h * 4 <= WORKING_PIXELS ? 2 : 1;
  const most = reverse ? Math.min(twice, close / wide) : twice;
  // Along an axis the move shows the widest window and `travel` of the picture beside it, from `least` of that on. `size` is
  // that in widest windows, on the axis that the window fills at 100%. `along` is how much of the travel lies before the window.
  const axis = (key) => {
    const [least, travel] = [reach[key][0] / 100, (reach[key][1] - reach[key][0]) / 100];
    const along = (value) => num(travel ? (value / 100 - least) / travel : 0);
    return {
      least: num(least), travel: num(travel), size: 1 + (wide - 1) * travel,
      along: `(${along(start[key])}+${num(travel ? (to[key] - start[key]) / 100 / travel : 0)}*ld(1))`,
      place: `(${num(start[key] / 100)}+${num((to[key] - start[key]) / 100)}*ld(1))`,
    };
  };
  const [x, y] = [axis('x'), axis('y')];

  // `sar` counts as in timelineFitFilter. Each edge is rounded on its own, to half a source pixel. The side that comes out
  // short also makes the widest window smaller, so the move runs within about two source pixels of its place. It never jumps,
  // as the rounding is the same for every frame. With the hundredth it is also the same in both halves of a split.
  const [fullW, fullH] = [`min(iw,ih*${w}/(${h}*sar))/${num(wide)}`, `min(ih,iw*sar*${h}/${w})/${num(wide)}`];
  const edges = (side, full, { least, travel }) => {
    const first = `(${side}-${full})*${least}+0.01`;
    return { at: `round(${first})`, size: `round(${first}+${full}+(${side}-${full})*${travel})-round(${first})` };
  };
  const [across, down] = [edges('iw', fullW, x), edges('ih', fullH, y)];
  const shown = `crop='${across.size}':'${down.size}':'${across.at}':'${down.at}':exact=1`;
  // The widest window in a picture that was cut so, by its size in square pixels.
  const widest = (width, height) => [`min(${width}/${num(x.size)},${height}*${w}/${num(y.size * h)})`, `min(${height}/${num(y.size)},${width}*${h}/${num(x.size * w)})`];
  const [, ownH] = widest('iw*sar', 'ih');
  const resize = `clip(1,${h}/${ownH},${num(h * most)}/${ownH})`;
  const even = (value) => `(2*floor(${value}/2+0.01))`;

  // ld(1) is the share of the way, ld(2) the part of the widest window that shows.
  const { from, to: end, first, last } = curve;
  const view = `st(0,${num(from)}+${num(end - from)}*(in-1)/${frames});st(1,(ld(0)*ld(0)*(3-2*ld(0))-${num(first)})/${num(last - first)})`
    + `;st(2,${num(wide)}/(${num(zoom)}+${num(to.zoom - zoom)}*ld(1)))`;
  // The picture is read from the window's corner on, so the window lands at the top left, at the widest window's size made even.
  // ld(3) is the step in the picture for one pixel of that. Half of what it lacks of a pixel keeps pixel centres on pixel centres.
  const sidesOf = (side, full, { along, place }) => {
    const near = `${view};st(3,ld(2)*${full}/${even(full)});(${side}-${full})*${along}+${full}*(1-ld(2))*${place}+0.5*(ld(3)-1)`;
    return [near, `${near}+${side}*ld(3)`];
  };
  const [windowW, windowH] = widest('W', 'H');
  const [[left, right], [top, bottom]] = [sidesOf('W', windowW, x), sidesOf('H', windowH, y)];
  const corners = [[left, top], [right, top], [left, bottom], [right, bottom]]
    .map(([cx, cy], i) => `x${i}='${cx}':y${i}='${cy}'`).join(':');

  return {
    picture: [
      shown,
      // Not to an even size, which would stretch a picture that keeps its own.
      `scale='round(iw*sar*${resize})':'round(ih*${resize})':threads=${SCALER_THREADS}`,
      'setsar=1',
      'format=yuv420p',
      // `crop` passes the whole frame of the source on, and a picture that keeps its size is not written anew.
      ...(reverse ? ['copy'] : []),
    ].join(','),
    move: [
      `perspective=${corners}:interpolation=cubic:eval=frame`,
      `crop=${widest('iw', 'ih').map((side) => `'${even(side)}'`).join(':')}:0:0`,
      `scale=${w}:${h}:threads=${SCALER_THREADS}`,
      'setsar=1',
    ].join(','),
  };
}

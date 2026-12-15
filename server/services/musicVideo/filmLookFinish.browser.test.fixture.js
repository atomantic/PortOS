import { expect } from 'vitest';
import { execFileSync } from '../../lib/childProcess.js';

// The title card cases: a frame wide enough for the look's gate weave to move the film by whole pixels.
export const [CW, CH] = [640, 360];
// A red field with a white bar down its middle. The bar shows where the weave puts the film on a
// frame; the red shows a change of colour matrix, which a grey would hide.
export const barField = (ffmpeg, path, seconds) => execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0xc82828:s=${CW}x${CH}:r=24:d=${seconds}`,
  '-vf', `drawbox=x=${CW / 2}:y=0:w=12:h=${CH}:color=white:t=fill`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
  '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', '-y', path]);
/** Frame `n` of the video as its own Y, U and V planes, undecoded to RGB. */
export const yuvFrame = (ffmpeg, path, n) => {
  const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 16 * 1024 * 1024 });
  return { y: raw.subarray(0, CW * CH), u: raw.subarray(CW * CH, CW * CH * 5 / 4), v: raw.subarray(CW * CH * 5 / 4) };
};
/** The column the film's bar starts at, on the frame's middle row. */
export const barLeft = ({ y }) => { for (let x = 0; x < CW; x++) if (y[(CH / 2) * CW + x] > 170) return x; return -1; };
/** The box around the card's cream type in its lower-left corner, and how many pixels of it there are. */
export const cardBox = ({ y }) => {
  const box = { left: CW, top: CH, right: -1, bottom: -1, count: 0 };
  for (let row = CH / 2; row < CH; row++) {
    for (let x = 0; x < CW / 2 - 24; x++) {
      if (y[row * CW + x] <= 170) continue;
      box.left = Math.min(box.left, x); box.right = Math.max(box.right, x);
      box.top = Math.min(box.top, row); box.bottom = Math.max(box.bottom, row);
      box.count += 1;
    }
  }
  return box;
};
// The encoder's noise can move one edge pixel across the threshold; the weave would move the whole box three.
export const expectSameBox = (box, other) => {
  for (const edge of ['left', 'top', 'right', 'bottom']) expect(Math.abs(box[edge] - other[edge]), edge).toBeLessThanOrEqual(1);
  expect(Math.abs(box.count - other.count)).toBeLessThanOrEqual(other.count * 0.02);
};
/** The mean Y, U and V of a patch of the red field, clear of the bar and the card. */
export const fieldLevels = ({ y, u, v }) => {
  const mean = (plane, width, [x0, y0, x1, y1]) => {
    let sum = 0;
    for (let row = y0; row < y1; row++) for (let x = x0; x < x1; x++) sum += plane[row * width + x];
    return sum / ((x1 - x0) * (y1 - y0));
  };
  return [mean(y, CW, [40, 40, 240, 140]), mean(u, CW / 2, [20, 20, 120, 70]), mean(v, CW / 2, [20, 20, 120, 70])];
};
export const TITLE_CARD = { title: 'Example Song', artist: 'Example Artist', style: 'outline', size: 150, fadeSec: 0, steady: true };

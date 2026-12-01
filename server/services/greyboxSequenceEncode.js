/** Encode a captured PNG sequence as a silent, browser-playable reference. */

import { join } from 'node:path';
import { bt709TagFilter, BT709_CONTAINER_ARGS, H264_ENCODE_ARGS, runFfmpegProcess } from '../lib/ffmpeg.js';

export const greyboxFramePath = (directory, index) => join(directory, `frame-${String(index).padStart(6, '0')}.png`);

export async function encodeGreyboxSequence(bin, directory, fps, signal) {
  signal?.throwIfAborted();
  const colorFilter = await bt709TagFilter(bin);
  const output = join(directory, 'reference.mp4');
  const result = await runFfmpegProcess({ bin, signal, args: [
    '-n', '-framerate', String(fps), '-i', join(directory, 'frame-%06d.png'),
    '-vf', ['pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0', colorFilter].filter(Boolean).join(','),
    ...H264_ENCODE_ARGS, ...BT709_CONTAINER_ARGS, '-an', output,
  ] });
  signal?.throwIfAborted();
  if (!result.ok) throw new Error(`Could not encode the greybox clip: ${result.reason}`);
  return output;
}

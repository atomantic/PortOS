/** Stage one animation cycle of an uploaded GIF as a silent H.264 clip before gallery publication. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/http/serverError.js';
import { findFfmpeg, findFfprobe, vfrSyncArgs } from '../../lib/ffmpeg/discovery.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';
import { probeVideoGeometry } from '../../lib/ffmpeg/probe.js';
import { FFMPEG_FRAME_TIMEOUT_MS, runFfmpegProcess } from '../../lib/ffmpeg/process.js';
import { H264_ENCODE_ARGS, STRIP_METADATA_ARGS } from '../../lib/ffmpeg/transforms.js';

const GIF_INPUT = ['-protocol_whitelist', 'file', '-f', 'gif', '-ignore_loop', '1', '-min_delay', '1', '-max_pixels', '16777216'];

export async function withGifClip(size, write, publish) {
  if (size > 128 * 1024 * 1024) {
    throw new ServerError('Choose an animated GIF of 128 MiB or less.', { status: 413, code: 'GIF_TOO_LARGE' });
  }
  const bin = requireFfmpeg(await findFfmpeg());
  if (!await findFfprobe()) {
    throw new ServerError('Install ffprobe alongside ffmpeg to import an animated GIF.', { status: 503, code: 'FFPROBE_MISSING' });
  }
  const dir = await mkdtemp(join(tmpdir(), 'portos-gif-clip-'));
  const input = join(dir, 'source.gif');
  const output = join(dir, 'clip.mp4');
  try {
    await write(input);
    const source = await probeVideoGeometry(input, { inputOptions: GIF_INPUT });
    if (!source || source.numFrames < 2) {
      throw new ServerError('Choose a readable animated GIF. Import a single frame as an image.', { status: 400, code: 'INVALID_ANIMATED_GIF' });
    }
    const { durationSec, numFrames, width, height } = source;
    if (durationSec > 60 || numFrames > 1800 || width > 4096 || height > 4096) {
      throw new ServerError('Choose a GIF up to 60 seconds, 1,800 frames and 4,096 pixels per side.', { status: 413, code: 'GIF_TOO_LARGE' });
    }

    // Keep the GIF's centisecond timestamps. With no reordered frames we can give
    // the final packet its actual hold, even on encoders that infer it from FPS.
    const result = await runFfmpegProcess({ bin, timeoutMs: FFMPEG_FRAME_TIMEOUT_MS, args: [
      '-nostdin', '-v', 'error', '-xerror', ...GIF_INPUT, '-i', input, '-map', '0:v:0', '-an',
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', ...H264_ENCODE_ARGS, '-threads', '2', '-bf', '0',
      ...await vfrSyncArgs(bin), '-enc_time_base', '1:100', '-bsf:v', `setts=duration='if(eq(N,${numFrames - 1}),${durationSec}/TB-PTS,DURATION)'`,
      ...STRIP_METADATA_ARGS, '-movflags', '+faststart', output,
    ] });
    const clip = result.ok && await probeVideoGeometry(output);
    if (!clip || clip.numFrames !== numFrames || Math.abs(clip.durationSec - durationSec) > 0.001) {
      throw new ServerError('Could not preserve the animation in an MP4. Try exporting the clip as a video.', { status: 422, code: 'GIF_CONVERSION_FAILED' });
    }
    return await publish(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

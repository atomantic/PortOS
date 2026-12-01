/** Bounded, silent looping export from an existing local video. */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findFfmpeg } from '../../lib/ffmpeg/discovery.js';
import { runFfmpegProcess } from '../../lib/ffmpeg/process.js';

import { GIF_DEFAULTS, GIF_LIMITS } from '../../lib/gifExportSpec.js';

const between = (n, [min, max]) => Number.isFinite(n) && n >= min && n <= max;

export async function encodeVideoGif(inputPath, outputPath, options = {}) {
  const { startSec, durationSec, width, fps, signal } = { ...GIF_DEFAULTS, ...options };
  if (!between(startSec, GIF_LIMITS.startSec) || !between(durationSec, GIF_LIMITS.durationSec)
    || !Number.isInteger(width) || !between(width, GIF_LIMITS.width)
    || !Number.isInteger(fps) || !between(fps, GIF_LIMITS.fps)) {
    throw new RangeError('Invalid GIF export timing or dimensions');
  }
  const bin = await findFfmpeg();
  if (!bin) throw Object.assign(new Error('FFmpeg is needed for GIF export'), { status: 503 });
  // Width limits horizontal resolution and height is capped independently for
  // portrait sources. Trim the filter input before palette generation so long
  // masters do not decode into memory or affect clip colors.
  const scale = `scale=w='min(iw,${width})':h='min(ih,720)':force_original_aspect_ratio=decrease:flags=lanczos`;
  const filter = `[0:v:0]trim=duration=${durationSec},setpts=PTS-STARTPTS,fps=${fps},${scale},setsar=1,split[v][p];[p]palettegen=stats_mode=diff[pal];[v][pal]paletteuse=dither=sierra2_4a:diff_mode=rectangle[out]`;
  let progress = '';
  const result = await runFfmpegProcess({ bin, signal, timeoutMs: 45000,
    onStdout: chunk => { progress = (progress + chunk.toString()).slice(-4096); }, args: [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '1',
    '-progress', 'pipe:1', '-ss', String(startSec), '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,matroska,webm', '-i', inputPath,
    '-filter_complex', filter, '-map', '[out]', '-an', '-loop', '0', '-f', 'gif', '-y', outputPath,
  ] });
  const frameCount = Number([...progress.matchAll(/^frame=\s*(\d+)$/gm)].at(-1)?.[1]);
  if (!result.ok || !(frameCount >= 2) || !(await stat(outputPath).catch(() => null))?.size) {
    throw Object.assign(new Error('Could not make a GIF from this clip. Check the start time and try again.'), { status: 422 });
  }
  return outputPath;
}

export async function createTemporaryVideoGif(inputPath, options) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-gif-'));
  const path = join(dir, 'clip.gif');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await encodeVideoGif(inputPath, path, options);
    return { path, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

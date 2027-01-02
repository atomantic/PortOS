/** Composes exact master picture with separately designed native bands. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { findFfmpeg, findFfprobe, safeUnder, runFfmpegProcess, H264_ENCODE_ARGS, BT709_CONTAINER_ARGS, STRIP_METADATA_ARGS, probeVideoDuration, probeVideoStreamInfo, probeFrameCount, probeVideoPixelAspect, probeVideoAudioPresence, FFMPEG_SCAN_TIMEOUT_MS } from '../../lib/ffmpeg.js';
import { portraitBandSvg, portraitGeometry } from '../../lib/film/portraitDesign.js';
import { readMp4TrackSize } from '../../lib/video/mp4TrackSize.js';

export const portraitError = (message, status = 422) => new ServerError(message, { status, code: 'FILM_PORTRAIT_DESIGN' });
export async function portraitFileStamp(path, parent) {
  const [root, target, info] = await Promise.all([realpath(parent), realpath(path), lstat(path, { bigint: true })]);
  if (!info.isFile() || info.size <= 0n || dirname(target) !== root) throw portraitError('A portrait input or result is missing or not a local regular file.');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(':');
}
export async function portraitFileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function audioStreamsFingerprint(path, codec) {
  const bin = await findFfmpeg();
  if (!bin) throw portraitError('FFmpeg is required to verify the source audio.');
  let output = '';
  const result = await runFfmpegProcess({ bin, args: ['-v', 'error', '-xerror', '-i', path, '-map', '0:a', '-vn',
    '-c:a', codec, '-f', 'streamhash', '-hash', 'sha256', '-'], timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
    onStdout: chunk => { output += chunk.toString(); } });
  const lines = output.trim().split(/\r?\n/);
  const hashes = lines.filter(line => !line.startsWith('#')).map(line => line.trim());
  if (!result.ok || !hashes.length || !hashes.every((line, index) => new RegExp(`^${index},(?:a,SHA256=|\\s*\\d+,\\s*)[0-9a-f]{64}$`).test(line))) throw portraitError('Cannot verify every original audio stream.');
  return [...lines.filter(line => /^#(?:sample_rate|channel_layout_name|codec_id|extradata) /.test(line)), ...hashes].join(';');
}

// Older canonical Film MP4s can omit the SPS sample-aspect field entirely.
// Accept only a successful explicit N/A report on an ordinary H.264 MP4 whose
// stored display track, decoded raster, and already verified canonical canvas
// agree. Never infer this for arbitrary uploads, candidate results, bad probes,
// non-square SAR, or display transforms.
async function omittedCanonicalSquarePixels(path, canvas, info) {
  if (!canvas || !path.endsWith('.mp4') || canvas.width !== info.width || canvas.height !== info.height) return false;
  const bin = await findFfprobe();
  if (!bin) return false;
  let output = '';
  const probe = await runFfmpegProcess({ bin, args: ['-v','error','-select_streams','v','-show_optional_fields','always',
    '-show_entries','stream=codec_name,pix_fmt,width,height,sample_aspect_ratio,display_aspect_ratio:stream_side_data=side_data_type,rotation',
    '-of','json',path], timeoutMs: 10_000, onStdout: chunk => { output += chunk.toString(); } });
  if (!probe.ok) return false;
  try {
    const { streams } = JSON.parse(output);
    if (streams?.length !== 1) return false;
    const stream = streams[0];
    if (stream.codec_name !== 'h264' || stream.pix_fmt !== 'yuv420p' || stream.sample_aspect_ratio !== 'N/A'
      || stream.width !== canvas.width || stream.height !== canvas.height
      || stream.side_data_list?.some(data => /display matrix/i.test(data.side_data_type || '') || (data.rotation != null && data.rotation !== 'N/A'))) return false;
    const dar = stream.display_aspect_ratio;
    if (dar !== 'N/A') {
      const parts = /^(\d+):(\d+)$/.exec(dar || '');
      if (!parts || Number(parts[1]) <= 0 || Number(parts[2]) <= 0 || Number(parts[1]) * canvas.height !== Number(parts[2]) * canvas.width) return false;
    }
    const track = await readMp4TrackSize(path, { strictIdentity: true });
    return track?.width === canvas.width && track?.height === canvas.height;
  } catch { return false; }
}

export async function portraitMediaFacts(path, { canonicalCanvas = null } = {}) {
  const [info, duration, frames, sar, hasAudio] = await Promise.all([
    probeVideoStreamInfo(path), probeVideoDuration(path), probeFrameCount(path), probeVideoPixelAspect(path), probeVideoAudioPresence(path),
  ]);
  const inferredSquare = !sar && await omittedCanonicalSquarePixels(path, canonicalCanvas, info);
  if (hasAudio === null || !info.width || !info.height || !info.fps || !frames || !duration || (!inferredSquare && (!sar || sar.numerator !== sar.denominator))) throw portraitError('Cannot verify the source’s dimensions, square pixels, frames, and duration.');
  const audio = hasAudio ? (await Promise.all([audioStreamsFingerprint(path, 'copy'), audioStreamsFingerprint(path, 'pcm_s16le')])).join('|') : null;
  if (hasAudio && !audio) throw portraitError('Cannot verify the original audio mix.');
  return { width: info.width, height: info.height, fps: info.fps, frames, duration, hasAudio, audio, ...(inferredSquare && { pixelAspectEvidence: 'canonical-square-canvas-omitted-sar' }) };
}

export function assertPortraitMediaMatch(source, result, geometry) {
  if (result.width !== geometry.width || result.height !== geometry.height || result.frames !== source.frames
      || Math.abs(result.fps - source.fps) > 0.001 || Math.abs(result.duration - source.duration) > 0.05
      || result.hasAudio !== source.hasAudio || result.audio !== source.audio) {
    throw portraitError('Portrait output did not preserve the source frame count, timing, and exact decoded audio mix.');
  }
}

async function artworkStrip(filename, height, preserveBytes = false) {
  const path = safeUnder(PATHS.images, filename);
  if (!path) throw portraitError('Artwork must name a gallery PNG, not a path.');
  const stamp = await portraitFileStamp(path, PATHS.images);
  const input = await sharp(path, { limitInputPixels: 10_000_000 }).metadata();
  if (input.format !== 'png' || input.width !== 1080 || input.height !== height || (input.pages ?? 1) !== 1) {
    throw portraitError(`Artwork strips must be single PNGs at exactly 1080 × ${height}.`);
  }
  const bytes = preserveBytes ? await readFile(path) : await sharp(path, { limitInputPixels: 10_000_000 }).flatten({ background: '#101010' }).png().toBuffer();
  if (stamp !== await portraitFileStamp(path, PATHS.images)) throw portraitError('Artwork changed while it was being read.');
  return bytes;
}

export async function renderPortraitPresentation({ sourcePath, source, plan, artwork, directory, output, profile = 'portos-standard' }) {
  const geometry = portraitGeometry(source);
  if (!geometry) throw portraitError('A portrait presentation requires a horizontal or square source.');
  const { width, height, pictureHeight, top, bottom } = geometry;
  const [upper, lower] = artwork ? await Promise.all([artworkStrip(artwork.top, top, profile !== 'portos-standard'), artworkStrip(artwork.bottom, bottom, profile !== 'portos-standard')])
    : await Promise.all([sharp(portraitBandSvg(plan.top, top)).png().toBuffer(), sharp(portraitBandSvg(plan.bottom, bottom)).png().toBuffer()]);
  const topImage = join(directory, 'top.png');
  const bottomImage = join(directory, 'bottom.png');
  await Promise.all([writeFile(topImage, upper, { flag: 'wx' }), writeFile(bottomImage, lower, { flag: 'wx' })]);
  const bin = await findFfmpeg();
  if (!bin) throw portraitError('FFmpeg is required to render this portrait.');
  // The source is the timeline authority: its untouched timestamps drive the
  // overlay, the background is a single image repeated by overlay framesync.
  // Map all original audio streams without decoding or remixing in the encoder.
  // Start from the master, pad only to establish its exact timeline, and use
  // the binary plan image only outside the protected central rectangle.
  // The authored export profile is a fixed audited replay, not caller-controlled
  // encoder flags. It is only used to make a disposable verification reference.
  const encoding = profile === 'h264-fast-crf17-6threads'
    ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '17', '-preset', 'fast', '-threads', '6']
    : H264_ENCODE_ARGS;
  const filter = `[0:v]scale=${width}:${pictureHeight}:flags=lanczos,setsar=1,format=yuv444p,pad=${width}:${height}:0:${top}:color=black[canvas];[1:v]format=yuv444p[upper];[2:v]format=yuv444p[lower];[canvas][upper]overlay=0:0:format=yuv444:eof_action=repeat[withTop];[withTop][lower]overlay=0:${top + pictureHeight}:format=yuv444:eof_action=repeat,format=yuv420p[v]`;
  const result = await runFfmpegProcess({ bin, args: ['-hide_banner', '-loglevel', 'error', '-xerror', '-i', sourcePath, '-i', topImage, '-i', bottomImage,
    '-filter_complex', filter, '-map', '[v]', '-map', '0:a?', '-c:a', 'copy', ...encoding, ...(profile === 'portos-standard' ? BT709_CONTAINER_ARGS : []), ...STRIP_METADATA_ARGS,
    '-fps_mode', 'passthrough', '-movflags', '+faststart', '-n', output] });
  if (!result.ok) throw portraitError('Portrait compositor could not finish the render.');
  const facts = await portraitMediaFacts(output);
  assertPortraitMediaMatch(source, facts, geometry);
  return { facts, geometry };
}

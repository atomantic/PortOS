/**
 * FFmpeg passes for video object removal / inpainting:
 *
 *  - `renderMaskVideo`     — turn a painted white-on-black mask PNG into a
 *                            matching-length MP4 (inverted to 0=remove, 255=keep
 *                            for VOID; kept as 255=erase, 0=keep for Bria).
 *  - `extractSegmentVideo` — frame-accurate sub-range extraction when the user
 *                            limits erasure to `[startFrame, startFrame+frameCount)`.
 *  - `finalizeEraseOutput` — align the cloud output back to source geometry/fps,
 *                            optionally feathered-composite ONLY inside the
 *                            painted mask over the original frames, splice any
 *                            untouched prefix/suffix back in, and copy original audio.
 */

import {
  findFfmpeg, runFfmpegProcess, bt709TagFilter,
  H264_ENCODE_ARGS, BT709_CONTAINER_ARGS, STRIP_METADATA_ARGS,
} from '../../lib/ffmpeg.js';
import { FFMPEG_MISSING_MESSAGE } from '../../lib/ffmpeg/missing.js';

const withColorTag = async (chain) => {
  const tag = await bt709TagFilter();
  return (tag ? [...chain, tag] : chain).join(',');
};

const requireFfmpeg = async () => {
  try {
    const bin = await findFfmpeg({ requiredEncoder: 'libx264' });
    return bin ? { ok: true, bin } : { ok: false, reason: FFMPEG_MISSING_MESSAGE };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
};

/** Render a static mask PNG into a video matching the target clip dimensions and frame count. */
export const renderMaskVideo = async (maskPngPath, outPath, {
  width, height, fps, frameCount, invert = false, signal,
} = {}) => {
  const ff = await requireFfmpeg();
  if (!ff.ok) return ff;
  if (!(width > 0 && height > 0 && fps > 0 && frameCount > 0)) {
    return { ok: false, reason: 'mask video geometry unknown' };
  }
  const vf = [
    `scale=${Math.round(width)}:${Math.round(height)}:flags=neighbor`,
    'setsar=1',
    'format=gray',
    ...(invert ? ['negate'] : []),
    `trim=end_frame=${Math.round(frameCount)}`,
    'setpts=PTS-STARTPTS',
    'format=yuv420p',
  ].join(',');
  return runFfmpegProcess({
    bin: ff.bin,
    signal,
    args: [
      '-loop', '1',
      '-framerate', String(fps),
      '-i', maskPngPath,
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-an',
      '-movflags', '+faststart',
      '-y', outPath,
    ],
  });
};

/** Extract a frame-accurate video-only segment `[startFrame, startFrame + frameCount)`. */
export const extractSegmentVideo = async (sourcePath, outPath, {
  startFrame = 0, frameCount, signal,
} = {}) => {
  const ff = await requireFfmpeg();
  if (!ff.ok) return ff;
  if (!(frameCount > 0)) return { ok: false, reason: 'segment frame count unknown' };
  const start = Math.max(0, Math.round(startFrame));
  const end = start + Math.round(frameCount);
  return runFfmpegProcess({
    bin: ff.bin,
    signal,
    args: [
      '-i', sourcePath,
      '-vf', await withColorTag([`trim=start_frame=${start}:end_frame=${end}`, 'setpts=PTS-STARTPTS']),
      ...H264_ENCODE_ARGS,
      ...BT709_CONTAINER_ARGS,
      ...STRIP_METADATA_ARGS,
      '-an',
      '-y', outPath,
    ],
  });
};

/**
 * Assemble the final erased deliverable from the original source and cloud output.
 *
 * When `compositeMaskOnly && maskPngPath`, the cloud output is merged through a
 * feathered alpha matte (`alphamerge` + `overlay` in RGBA) so pixels outside the
 * painted region remain faithful to the original clip across both luma and chroma.
 */
export const finalizeEraseOutput = async ({
  sourcePath,
  erasedPath,
  maskPngPath = null,
  outPath,
  width,
  height,
  fps,
  totalFrames,
  startFrame = 0,
  segmentFrames,
  compositeMaskOnly = true,
  featherPx = 6,
  signal,
} = {}) => {
  const ff = await requireFfmpeg();
  if (!ff.ok) return ff;
  if (!(width > 0 && height > 0 && fps > 0 && totalFrames > 0 && segmentFrames > 0)) {
    return { ok: false, reason: 'erase output geometry unknown' };
  }

  const w = Math.round(width);
  const h = Math.round(height);
  const total = Math.round(totalFrames);
  const start = Math.max(0, Math.min(total - 1, Math.round(startFrame)));
  const segLen = Math.max(1, Math.min(total - start, Math.round(segmentFrames)));
  const end = start + segLen;
  const hasPrefix = start > 0;
  const hasSuffix = end < total;
  const useMaskComposite = Boolean(compositeMaskOnly && maskPngPath);
  const sigma = Number.isFinite(featherPx) && featherPx > 0 ? Math.min(32, featherPx) : 0;

  const inputs = ['-i', sourcePath, '-i', erasedPath];
  if (useMaskComposite) {
    inputs.push('-loop', '1', '-framerate', String(fps), '-i', maskPngPath);
  }

  const filterParts = [];
  const srcBranches = [];
  if (hasPrefix) srcBranches.push('[src_pre]');
  if (useMaskComposite) srcBranches.push('[src_mid]');
  if (hasSuffix) srcBranches.push('[src_post]');

  if (srcBranches.length === 1) {
    filterParts.push(`[0:v]setpts=PTS-STARTPTS${srcBranches[0]}`);
  } else if (srcBranches.length > 1) {
    filterParts.push(`[0:v]split=${srcBranches.length}${srcBranches.join('')}`);
  }

  if (hasPrefix) {
    filterParts.push(`[src_pre]trim=start_frame=0:end_frame=${start},setpts=PTS-STARTPTS,format=yuv420p[seg_pre]`);
  }
  if (hasSuffix) {
    filterParts.push(`[src_post]trim=start_frame=${end}:end_frame=${total},setpts=PTS-STARTPTS,format=yuv420p[seg_post]`);
  }

  // Normalize cloud output to exact source geometry, fps and frame count.
  // Clone tail frames before trimming so a 1-2 frame provider underrun never shorts concat/overlay.
  filterParts.push(
    `[1:v]scale=${w}:${h}:flags=lanczos,setsar=1,fps=${fps},tpad=stop_mode=clone:stop=16,trim=end_frame=${segLen},setpts=PTS-STARTPTS[erased_norm]`,
  );

  if (useMaskComposite) {
    filterParts.push(`[src_mid]trim=start_frame=${start}:end_frame=${end},setpts=PTS-STARTPTS,format=rgba[orig_rgba]`);
    const blur = sigma > 0 ? `,gblur=sigma=${sigma}` : '';
    filterParts.push(
      `[2:v]scale=${w}:${h}:flags=bilinear,setsar=1,format=gray${blur},trim=end_frame=${segLen},setpts=PTS-STARTPTS[mask_gray]`,
    );
    filterParts.push('[erased_norm]format=rgba[erased_rgba]');
    filterParts.push('[erased_rgba][mask_gray]alphamerge[erased_alpha]');
    filterParts.push('[orig_rgba][erased_alpha]overlay=0:0:shortest=1,format=yuv420p[seg_mid]');
  } else {
    filterParts.push('[erased_norm]format=yuv420p[seg_mid]');
  }

  const concatInputs = [
    ...(hasPrefix ? ['[seg_pre]'] : []),
    '[seg_mid]',
    ...(hasSuffix ? ['[seg_post]'] : []),
  ];
  const colorTag = await bt709TagFilter();
  const tailTag = colorTag ? `,${colorTag}` : '';
  if (concatInputs.length === 1) {
    filterParts.push(`[seg_mid]null${tailTag}[vout]`);
  } else {
    filterParts.push(`${concatInputs.join('')}concat=n=${concatInputs.length}:v=1:a=0${tailTag}[vout]`);
  }

  return runFfmpegProcess({
    bin: ff.bin,
    signal,
    args: [
      ...inputs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-map', '0:a:0?',
      ...H264_ENCODE_ARGS,
      ...BT709_CONTAINER_ARGS,
      '-c:a', 'copy',
      ...STRIP_METADATA_ARGS,
      '-movflags', '+faststart',
      '-y', outPath,
    ],
  });
};

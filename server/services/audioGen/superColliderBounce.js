/** Bounce a validated SuperCollider part preview into stereo music-library files. */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg, findFfmpegWithLimiterLatency } from '../../lib/ffmpeg/discovery.js';
import { FFMPEG_FRAME_TIMEOUT_MS, runFfmpegProcess, safeUnder } from '../../lib/ffmpeg/process.js';
import { PATHS } from '../../lib/paths.js';
import { SUPERCOLLIDER_RENDER, SUPERCOLLIDER_RENDER_FORMAT, superColliderPartNames } from '../../lib/superColliderRuntime.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

/** Map by channel index because a SuperCollider WAV need not have a speaker layout. */
export function buildSuperColliderBounceGraph(partCount, parts) {
  const inputLabels = Array.from({ length: partCount }, (_, index) => `[pair${index}]`).join('');
  const filters = [`[0:a]asplit=${partCount}${inputLabels}`];
  for (let index = 0; index < partCount; index += 1) {
    const pan = `[pair${index}]pan=stereo|c0=c${2 * index}|c1=c${2 * index + 1}`;
    const volume = parts ? `,volume=${parts[index].muted ? 0 : parts[index].gain}` : '';
    filters.push(`${pan}${volume}[part${index}]`);
  }
  if (parts) {
    const inputs = parts.map(({ index }) => `[part${index}]`).join('');
    filters.push(`${inputs}amix=inputs=${partCount}:normalize=0,alimiter=limit=0.8414:level=disabled:latency=1[mix]`);
  }
  return filters.join(';');
}

// Requests supply mixer values only. Paths, input format, maps and codecs are
// selected here, and named parts appear only in the response.
export async function bounceSuperColliderPreview({ wavPath, preview }, { mode, parts, trackId, prompt, title }) {
  const { partCount, measurement } = preview;
  const { sampleRate } = SUPERCOLLIDER_RENDER_FORMAT;
  if (!Number.isInteger(partCount) || partCount < 2 || partCount > SUPERCOLLIDER_RENDER.maxMixParts
    || measurement?.channels !== partCount * 2 || measurement.sampleRate !== sampleRate || !(measurement.durationMs > 0)) {
    throw new ServerError('Open the part mixer before bouncing audio.', { status: 409, code: 'SUPERCOLLIDER_NOT_MULTIPART' });
  }
  if (parts && (parts.length !== partCount || parts.some(({ index }) => index >= partCount))) {
    throw new ServerError('Send one fader and mute setting per preview part.', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const input = await lstat(wavPath).catch((err) => err.code === 'ENOENT' ? null : Promise.reject(err));
  if (!input?.isFile() || input.size > SUPERCOLLIDER_RENDER.maxPartPreviewBytes) {
    throw new ServerError('Preview not found or expired. Render it again.', { status: 404, code: 'SUPERCOLLIDER_PREVIEW_NOT_FOUND' });
  }
  const isMix = mode === 'mix';
  // The mix is limited before quantization. Dry stems keep the source's float headroom.
  const codec = isMix ? 'pcm_s16le' : 'pcm_f32le';
  const partMix = parts?.toSorted((a, b) => a.index - b.index);
  const bin = await (isMix ? findFfmpegWithLimiterLatency() : findFfmpeg());
  if (!bin) {
    requireFfmpeg(await findFfmpeg());
    throw new ServerError('Install a current FFmpeg build to bounce audio.', { status: 409, code: 'FFMPEG_BUILD_UNSUPPORTED' });
  }

  await mkdir(PATHS.music, { recursive: true });
  const stage = await mkdtemp(join(PATHS.music, '.sc-bounce-'));
  const base = `music-${randomUUID()}`;
  const durationSec = measurement.durationMs / 1000;
  const names = superColliderPartNames(preview.source, partCount);
  const files = isMix ? [{ label: 'mix', audioFilename: `${base}-mix.wav` }] : names.map((name, index) => ({
    index, name, label: `part${index}`, audioFilename: `${base}-part-${index + 1}.wav`,
  }));
  const staged = files.map(({ audioFilename }) => safeUnder(stage, audioFilename));
  try {
    const { ok } = await runFfmpegProcess({
      bin,
      timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
      args: [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'wav', '-i', wavPath,
        '-filter_complex', buildSuperColliderBounceGraph(partCount, partMix),
        ...files.flatMap(({ label }, index) => [
          '-map', `[${label}]`, '-map_metadata', '-1', '-c:a', codec, '-ar', String(sampleRate), '-f', 'wav', staged[index],
        ]),
      ],
    });
    if (!ok) throw new ServerError('FFmpeg could not bounce this SuperCollider preview.', { status: 500, code: 'SUPERCOLLIDER_BOUNCE_FAILED' });

    if (isMix && trackId) {
      const { publishSuperColliderTake } = await import('../musicCode.js');
      const saved = await publishSuperColliderTake({ trackId, preview, prompt, title, wavPath: staged[0], partMix, durationMs: measurement.durationMs });
      return { ...saved, audioFilename: saved.filename };
    }

    await withBackupAssetPublication(async () => {
      const installed = [];
      try {
        for (const [index, { audioFilename }] of files.entries()) {
          const destination = safeUnder(PATHS.music, audioFilename);
          await rename(staged[index], destination);
          installed.push(destination);
        }
      } catch (error) {
        await Promise.all(installed.map((path) => rm(path, { force: true })));
        throw error;
      }
    });
    if (isMix) return { audioFilename: files[0].audioFilename, durationSec };
    return files.map(({ index, name, audioFilename }) => ({ index, name, audioFilename, durationSec }));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

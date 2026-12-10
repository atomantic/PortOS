/** Plan and run a local 2× gallery variant using the pinned Real-ESRGAN runtime. */

import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { ServerError } from '../../lib/errorHandler.js';
import { runFfmpegProcess } from '../../lib/ffmpeg/process.js';
import { assertSafeFilename, GALLERY_IMAGE_EXTENSIONS, resolveGalleryImage } from '../../lib/pathSafety.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { describeRealesrganRuntime, realesrganArgs, resolveRealesrganInvocation } from '../videoGen/realesrganRuntime.js';
import { REALESRGAN_MODELS, REALESRGAN_RUNTIME_ID } from '../videoGen/upscalePlan.js';
import { readImageSidecar } from './sidecarStore.js';
import { persistVariant, prepareVariantBaseMeta } from './variants.js';

const MODEL = REALESRGAN_MODELS['realesrgan-x4plus'];
const SCALE = 2;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
// The native model allocates a full 4× intermediate before PortOS resamples it.
const MAX_NATIVE_EDGE = 8192;
const MAX_NATIVE_PIXELS = 64 * 1024 * 1024;
const MAX_SOURCE_PIXELS = MAX_NATIVE_PIXELS / MODEL.nativeScale ** 2;
const NATIVE_TIMEOUT_MS = 4 * 60 * 1000;

const active = new Map();
const image = (path, limitInputPixels) => sharp(path, { limitInputPixels });
const sameSize = (a, b) => a.width === b?.width && a.height === b?.height;

// The PNG decoder exposes APNG as a single frame. The animation control chunk
// must come before IDAT, so inspect bounded headers without reading pixels.
async function isStillPng(path, size) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(8);
    for (let offset = 8, count = 0; count < 128 && offset + 12 <= size; count++) {
      if ((await file.read(header, 0, header.length, offset)).bytesRead !== header.length) return false;
      const type = header.toString('ascii', 4);
      if (type === 'acTL') return false;
      if (type === 'IDAT') return true;
      offset += header.readUInt32BE(0) + 12;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function readSource(filename) {
  assertSafeFilename(filename, { extensions: GALLERY_IMAGE_EXTENSIONS, subject: 'filename' });
  const path = resolveGalleryImage(filename);
  const file = path && await stat(path).catch(() => null);
  if (!file?.isFile()) {
    throw new ServerError('Download the gallery image to this machine before upscaling it.', { status: 404, code: 'IMAGE_UPSCALE_SOURCE_MISSING' });
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new ServerError('Use a source image of 64 MiB or smaller.', { status: 400, code: 'IMAGE_UPSCALE_SOURCE_TOO_LARGE' });
  }
  const metadata = await image(path, MAX_SOURCE_PIXELS).metadata().catch(() => null);
  const width = metadata?.autoOrient?.width ?? metadata?.width;
  const height = metadata?.autoOrient?.height ?? metadata?.height;
  const stillFormat = ['png', 'jpeg', 'webp', 'gif', 'heif'].includes(metadata?.format);
  const pngStill = metadata?.format !== 'png' || await isStillPng(path, file.size).catch(() => false);
  if (!width || !height || !stillFormat || metadata.pages > 1 || !pngStill) {
    throw new ServerError('Use a readable, single-frame gallery image.', { status: 400, code: 'IMAGE_UPSCALE_SOURCE_INVALID' });
  }
  if (Math.max(width, height) * MODEL.nativeScale > MAX_NATIVE_EDGE || width * height > MAX_SOURCE_PIXELS) {
    throw new ServerError('Resize the source to at most 2048 pixels per side before upscaling it.', { status: 400, code: 'IMAGE_UPSCALE_SOURCE_TOO_LARGE' });
  }
  return { path, width, height };
}

export async function planImageUpscale(filename) {
  const { width, height } = await readSource(filename);
  const runtime = await describeRealesrganRuntime(MODEL.id);
  return {
    filename,
    source: { width, height },
    target: { width: width * SCALE, height: height * SCALE },
    method: 'realesrgan',
    runtime,
  };
}

// The queue treats false as finalization already in progress. Cancellation
// remains available while waiting for file publication to be admitted.
export function cancel(jobId) {
  const controller = active.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export async function generateImage({ jobId, sourceFilename, source }) {
  const controller = new AbortController();
  const { signal } = controller;
  active.set(jobId, controller);
  let workDir;
  let result;
  let error;
  try {
    const input = await readSource(sourceFilename);
    if (!sameSize(input, source)) {
      throw new ServerError('The source dimensions changed. Reopen Upscale 2× to review the new size.', { status: 409, code: 'IMAGE_UPSCALE_SOURCE_CHANGED' });
    }
    const invocation = await resolveRealesrganInvocation(MODEL.id);
    signal.throwIfAborted();
    workDir = await mkdtemp(join(tmpdir(), 'portos-image-upscale-'));
    const normalizedPath = join(workDir, 'input.png');
    const nativePath = join(workDir, 'native.png');
    imageGenEvents.emit('started', { generationId: jobId });
    const prepared = await image(input.path, MAX_SOURCE_PIXELS).autoOrient().toColourspace('srgb').png().toFile(normalizedPath);
    if (!sameSize(prepared, input)) throw new Error('The source changed while it was being prepared. Reopen Upscale 2× and try again.');
    signal.throwIfAborted();
    imageGenEvents.emit('progress', { generationId: jobId, progress: 0.1, message: 'Upscaling image with Real-ESRGAN…' });
    const ran = await runFfmpegProcess({
      bin: invocation.bin, label: 'Real-ESRGAN', signal, timeoutMs: NATIVE_TIMEOUT_MS,
      args: realesrganArgs({ input: normalizedPath, output: nativePath, ...invocation }),
    });
    signal.throwIfAborted();
    if (!ran.ok) throw new Error(`Real-ESRGAN failed: ${ran.reason}`);

    const native = image(nativePath, MAX_NATIVE_PIXELS);
    const measured = await native.metadata().catch(() => null);
    if (measured?.format !== 'png' || !sameSize(measured, { width: input.width * MODEL.nativeScale, height: input.height * MODEL.nativeScale })) {
      throw new Error('Real-ESRGAN did not produce the expected image. Reinstall Real-ESRGAN and try again.');
    }
    imageGenEvents.emit('progress', { generationId: jobId, progress: 0.9, message: 'Saving 2× variant…' });
    const { data, info } = await native.resize(input.width * SCALE, input.height * SCALE).png().toBuffer({ resolveWithObject: true });
    const { metadata } = await readImageSidecar(sourceFilename);
    const { groupRoot, baseMeta } = prepareVariantBaseMeta(sourceFilename, metadata);
    const { width, height } = info;
    result = await persistVariant({
      sourceFilename,
      outFilename: `${randomUUID()}_upscaled.png`,
      data, width, height, sizeAfter: data.length,
      variantMeta: {
        ...baseMeta,
        cleanedFrom: groupRoot,
        upscaledFrom: sourceFilename,
        upscaleMethod: 'realesrgan',
        upscaleRuntime: REALESRGAN_RUNTIME_ID,
        upscaleModel: MODEL.id,
        width, height,
        createdAt: new Date().toISOString(),
      },
      beforeWrite: () => {
        signal.throwIfAborted();
        active.delete(jobId);
      },
      logLine: `🔍 Saved 2× image variant (${width}×${height})`,
    });
  } catch (err) {
    error = signal.aborted ? 'Canceled while running' : err.message || 'Image upscale failed';
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(err => console.error(`❌ Could not remove image upscale scratch: ${err.code}`));
    active.delete(jobId);
  }

  if (error) imageGenEvents.emit('failed', { generationId: jobId, error });
  else imageGenEvents.emit('completed', { generationId: jobId, filename: result.filename, path: result.path, width: result.width, height: result.height });
}

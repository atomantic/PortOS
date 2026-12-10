import { publishImageFiles } from './publication.js';
import { rejectDegenerateFrame } from './frameGuard.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
/**
 * Image Gen — External provider.
 *
 * Talks to a remote AUTOMATIC1111 / Forge WebUI over its /sdapi/v1/* surface.
 * Used when settings.imageGen.mode === 'external' and a sdapiUrl is configured.
 * Streams diffusion progress to imageGenEvents (bridged to Socket.IO).
 */

import { join } from 'path';
import { randomUUID } from 'crypto';
import { atomicWrite, ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { autoCleanGeneratedImage } from '../../lib/imageClean.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { IMAGE_GEN_MODE } from './modes.js';
import { writeLocalImageSidecarIfMissing } from './imageRecords.js';

const PROGRESS_POLL_INTERVAL = 500;
const IMAGE_PREVIEW_THROTTLE = 2000;
const MODEL_CACHE_TTL = 5 * 60 * 1000;

let cachedModel = { name: null, timestamp: 0, baseUrl: null };

export function validateSdUrl(rawUrl) {
  if (!rawUrl) throw new ServerError('No SD API URL configured — set it in Media Gen Settings → External', { status: 400, code: 'IMAGE_GEN_NOT_CONFIGURED' });
  let url;
  try { url = new URL(rawUrl); } catch { throw new ServerError('Invalid SD API URL — must be a valid http/https URL', { status: 400, code: 'INVALID_SD_URL' }); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ServerError('Invalid SD API URL — only http and https are allowed', { status: 400, code: 'INVALID_SD_URL' });
  }
  return url.origin;
}

async function detectModel(baseUrl) {
  if (cachedModel.name && cachedModel.baseUrl === baseUrl && Date.now() - cachedModel.timestamp < MODEL_CACHE_TTL) {
    return cachedModel.name;
  }
  const res = await fetchWithTimeout(`${baseUrl}/sdapi/v1/options`, {}, 10000).catch(() => null);
  if (!res?.ok) return 'unknown';
  const options = await res.json().catch(() => null);
  const model = options?.sd_model_checkpoint || 'unknown';
  cachedModel = { name: model, timestamp: Date.now(), baseUrl };
  return model;
}

export async function checkConnection(sdapiUrl) {
  if (!sdapiUrl) return { connected: false, reason: 'No SD API URL configured' };
  let baseUrl;
  try { baseUrl = validateSdUrl(sdapiUrl); } catch (err) { return { connected: false, reason: err.message }; }

  const res = await fetchWithTimeout(`${baseUrl}/sdapi/v1/options`, {}, 10000).catch(() => null);
  if (!res?.ok) return { connected: false, reason: 'SD API unreachable' };
  const options = await res.json().catch(() => null);
  const model = options?.sd_model_checkpoint || 'unknown';
  cachedModel = { name: model, timestamp: Date.now(), baseUrl };
  return { connected: true, model, mode: IMAGE_GEN_MODE.EXTERNAL, baseUrl };
}

function startProgressPolling(baseUrl, generationId) {
  let lastProgress = -1;
  let lastImageEmit = 0;
  let inFlight = false;
  let interval;
  const poll = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const res = await fetchWithTimeout(`${baseUrl}/sdapi/v1/progress`, {}, 5000).catch(() => null);
      if (!res?.ok) return;
      const data = await res.json().catch(() => null);
      if (!data) return;

      const progress = Math.round(data.progress * 100);
      if (progress === lastProgress) return;
      lastProgress = progress;

      const now = Date.now();
      const includeImage = data.current_image && (now - lastImageEmit >= IMAGE_PREVIEW_THROTTLE);
      if (includeImage) lastImageEmit = now;

      imageGenEvents.emit('progress', {
        generationId,
        progress: data.progress,
        eta: data.eta_relative,
        step: data.state?.sampling_step,
        totalSteps: data.state?.sampling_steps,
        currentImage: includeImage ? data.current_image : null
      });
      if (activeJob && activeJob.generationId === generationId) {
        activeJob.progress = data.progress;
        activeJob.step = data.state?.sampling_step ?? activeJob.step;
        activeJob.totalSteps = data.state?.sampling_steps ?? activeJob.totalSteps;
        if (includeImage) activeJob.currentImage = data.current_image;
      }
    } catch (err) {
      clearInterval(interval);
      console.error(`❌ External image generation progress polling failed: ${err.message}`);
    } finally {
      inFlight = false;
    }
  };
  interval = setInterval(() => { void poll(); }, PROGRESS_POLL_INTERVAL);

  return () => clearInterval(interval);
}

let activeJob = null;
export const getActiveJob = () => activeJob;

export async function generateImage({ sdapiUrl, prompt, negativePrompt, width, height, steps, cfgScale, seed, correlationId, visualProfile, visualProfileRevision, promptAdditions, cleanC2PA = false, denoise = false }) {
  const baseUrl = validateSdUrl(sdapiUrl);
  const model = await detectModel(baseUrl);
  const isFlux = model?.toLowerCase().includes('flux');

  const payload = {
    prompt,
    negative_prompt: negativePrompt || '',
    steps: steps || (isFlux ? 15 : 25),
    width: width || (isFlux ? 832 : 512),
    height: height || (isFlux ? 1216 : 768),
    cfg_scale: cfgScale ?? (isFlux ? 1 : 7),
    sampler_name: isFlux ? 'Euler' : 'Euler a',
    ...(isFlux && { scheduler: 'simple' }),
    batch_size: 1,
    ...(seed != null && seed >= 0 && { seed })
  };

  const generationId = randomUUID();
  console.log(`🎨 Generating image [${generationId.slice(0, 8)}] external (${payload.width}x${payload.height}, ${payload.steps} steps)`);
  imageGenEvents.emit('started', { generationId, totalSteps: payload.steps, ...(correlationId && { correlationId }) });
  activeJob = {
    generationId, prompt, negativePrompt,
    width: payload.width, height: payload.height, steps: payload.steps,
    cfgScale: payload.cfg_scale, seed: payload.seed,
    modelId: model, mode: IMAGE_GEN_MODE.EXTERNAL,
    step: 0, progress: 0, totalSteps: payload.steps, currentImage: null,
    createdAt: new Date().toISOString(),
  };

  const stopPolling = startProgressPolling(baseUrl, generationId);
  try {
    const res = await fetchWithTimeout(
      `${baseUrl}/sdapi/v1/txt2img`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      300000
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`SD API error ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const data = await res.json();
    if (!data.images?.length) throw new Error('SD API returned no images');

    return await withBackupAssetPublication(async () => {
      await ensureDir(PATHS.images);
      const filename = `${randomUUID()}.png`;
      const pngPath = join(PATHS.images, filename);
      const ownSidecarPath = join(PATHS.images, `${filename.slice(0, -4)}.metadata.json`);
      const sidecarPath = visualProfile ? ownSidecarPath : null;
      return publishImageFiles([pngPath, ownSidecarPath], async () => {
        await atomicWrite(pngPath, Buffer.from(data.images[0], 'base64'));
        const reason = await rejectDegenerateFrame(pngPath);
        if (reason) throw new ServerError(reason, { status: 502, code: 'DEGENERATE_FRAME' });
        if (sidecarPath) await atomicWrite(sidecarPath, JSON.stringify({ prompt, negativePrompt, width, height, steps, cfgScale, seed, model, mode: IMAGE_GEN_MODE.EXTERNAL, generationId, createdAt: new Date().toISOString(), visualProfile, visualProfileRevision, promptAdditions }, null, 2));
        // A plain render keeps its PNG-only finishing, but still records that
        // it was made here and when, for remote delete and tombstones.
        else await writeLocalImageSidecarIfMissing(filename);
        // Auto-clean BEFORE the SSE complete fires so the URL the client opens
        // serves the cleaned bytes. Profile renders also preserve their source
        // metadata; legacy renders keep the existing PNG-only behavior.
        await autoCleanGeneratedImage({ cleanC2PA, denoise, pngPath, sidecarPath, mode: IMAGE_GEN_MODE.EXTERNAL });
        const path = `/data/images/${filename}`;
        console.log(`🖼️ Image saved: ${filename}`);
        activeJob = null;
        imageGenEvents.emit('completed', { mode: IMAGE_GEN_MODE.EXTERNAL, generationId, path, filename });
        return { generationId, filename, path, mode: IMAGE_GEN_MODE.EXTERNAL, model };
      });
    });
  } catch (err) {
    if (activeJob?.generationId === generationId) activeJob = null;
    imageGenEvents.emit('failed', {
      mode: IMAGE_GEN_MODE.EXTERNAL,
      generationId,
      error: err.message === 'fetch failed' ? 'Network error contacting image generation service' : err.message,
    });
    throw err;
  } finally {
    stopPolling();
    if (activeJob?.generationId === generationId) activeJob = null;
  }
}

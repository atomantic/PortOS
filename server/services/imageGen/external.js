/**
 * Image Gen — External provider.
 *
 * Talks to a remote AUTOMATIC1111 / Forge WebUI over its generation and task progress APIs.
 * Used when settings.imageGen.mode === 'external' and a sdapiUrl is configured.
 * Streams diffusion progress to imageGenEvents (bridged to Socket.IO).
 */

import { publishImageFiles } from './publication.js';
import { rejectDegenerateFrame } from './frameGuard.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';

import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getSettings } from '../settings.js';
import { atomicWrite, ensureDir, PATHS, safeJSONParse, UUID_RE } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { requestProviderStream } from '../../lib/aiToolkit/internal/streamTransport.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { autoCleanGeneratedImage } from '../../lib/image/imageClean.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { IMAGE_GEN_MODE, configuredSdUrl } from '../../lib/generationModes.js';
import { requestTakesInputImages } from '../../lib/image/imageGenCapabilities.js';
import { withLocalImageOrigin } from './imageRecords.js';
import { renderTimingFields } from '../../lib/renderTiming.js';

const PROGRESS_POLL_INTERVAL = 500;
const IMAGE_PREVIEW_THROTTLE = 2000;
const MODEL_CACHE_TTL = 5 * 60 * 1000;

const RENDER_TIMEOUT_MS = 30 * 60 * 1000;
const PICTURE_TRANSFER_TIMEOUT_MS = 5 * 60 * 1000;
// A server that loads a model can leave progress reads unanswered for a while.
const SERVER_SILENT_MS = 3 * 60 * 1000;
// The server encodes the picture after it reports the task as finished.
const FINISHED_TASK_GRACE_MS = 60 * 1000;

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

// Bind delayed jobs to the selected origin without persisting a private URL in
// the queue. A settings change must not send a pending prompt to a different host.
export { configuredSdUrl };

export function sdTarget(url) {
  return createHash('sha256').update(validateSdUrl(url)).digest('hex');
}

export function externalImageJobParams(settings, params) {
  if (requestTakesInputImages(params) || params.loraPaths?.length || params.loraFilenames?.length) {
    throw new ServerError('External image generation supports text-to-image only. Remove input images and LoRAs or choose another backend.', {
      status: 400, code: 'EXTERNAL_IMAGE_INPUT_UNSUPPORTED',
    });
  }
  const jobParams = { ...params, mode: IMAGE_GEN_MODE.EXTERNAL, sdTarget: sdTarget(configuredSdUrl(settings)) };
  delete jobParams.sdapiUrl;
  return jobParams;
}

async function detectModel(baseUrl, signal) {
  if (cachedModel.name && cachedModel.baseUrl === baseUrl && Date.now() - cachedModel.timestamp < MODEL_CACHE_TTL) {
    return cachedModel.name;
  }
  const res = await fetchWithTimeout(`${baseUrl}/sdapi/v1/options`, { signal }, 10000).catch(() => null);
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

  // Status polls the UI, so an unresponsive address fails fast; generation timeouts are unchanged.
  const res = await fetchWithTimeout(`${baseUrl}/sdapi/v1/options`, {}, 3000).catch(() => null);
  if (!res?.ok) return { connected: false, reason: 'SD API unreachable' };
  const options = await res.json().catch(() => null);
  const model = options?.sd_model_checkpoint || 'unknown';
  cachedModel = { name: model, timestamp: Date.now(), baseUrl };
  return { connected: true, model, mode: IMAGE_GEN_MODE.EXTERNAL, baseUrl };
}

// Emits the task's progress. `onLost(reason)` runs when the server stops answering, or no longer
// reports a task that it had reported as waiting or active.
function startProgressPolling(baseUrl, generationId, signal, onLost) {
  let lastPercent = -1;
  let lastImageEmit = -Infinity;
  let lastPreviewId = -1;
  let inFlight = false;
  let stopped = false;
  let silentSince = null;
  let taskSeen = false;
  let taskGoneSince = null;
  const poll = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const now = Date.now();
      const livePreview = now - lastImageEmit >= IMAGE_PREVIEW_THROTTLE;
      // A1111 reports active only when id_task matches the running task.
      // The global progress endpoint has no such guarantee.
      const res = await fetchWithTimeout(`${baseUrl}/internal/progress`, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_task: generationId, id_live_preview: lastPreviewId, live_preview: livePreview }),
      }, 5000).catch(() => null);
      if (stopped || signal.aborted) return;
      if (!res) {
        silentSince ??= Date.now();
        if (Date.now() - silentSince >= SERVER_SILENT_MS) onLost('The external image server stopped answering during the render');
        return;
      }
      silentSince = null;
      imageGenEvents.emit('activity', { generationId });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (stopped || signal.aborted || !data || (data.id_task !== undefined && data.id_task !== generationId)) return;
      if (data.active === true || data.queued === true) {
        taskSeen = true;
        taskGoneSince = null;
      } else if (taskSeen && data.active === false) {
        taskGoneSince ??= Date.now();
        if (Date.now() - taskGoneSince >= FINISHED_TASK_GRACE_MS) onLost('The external image server ended the render without sending a picture');
      }
      if (data.active !== true) return;

      const { progress, eta, live_preview: preview, id_live_preview: previewId } = data;
      if (!Number.isFinite(progress) || progress < 0 || progress > 1) return;
      // The socket and snapshot consumers expect base64 without the data URI prefix.
      const currentImage = livePreview && typeof preview === 'string'
        ? /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=]+)$/i.exec(preview)?.[1] ?? null
        : null;
      const percent = Math.round(progress * 100);
      if (percent === lastPercent && !currentImage) return;
      lastPercent = percent;
      if (currentImage) {
        lastImageEmit = Date.now();
        if (Number.isInteger(previewId)) lastPreviewId = previewId;
      }
      const etaMs = Number.isFinite(eta) && eta >= 0 ? Math.round(eta * 1000) : null;
      imageGenEvents.emit('progress', { generationId, progress, etaMs, currentImage });
    } catch (err) {
      stop();
      console.error(`❌ External image generation progress polling failed: ${err.message}`);
    } finally {
      inFlight = false;
    }
  };
  const interval = setInterval(() => { void poll(); }, PROGRESS_POLL_INTERVAL);
  const stop = () => {
    stopped = true;
    clearInterval(interval);
  };
  return stop;
}

// The seed the server rendered with: the request's own, or the one it picked for a request without one.
const renderedSeed = (data, requested) => {
  const { seed } = safeJSONParse(typeof data.info === 'string' ? data.info : '', {}) ?? {};
  return Number.isSafeInteger(seed) && seed >= 0 ? seed : requested;
};

// Closing the request does not stop the server's render. The interrupt endpoint stops
// whatever runs, so it is called only while the server reports this task as active.
async function interruptRender(baseUrl, generationId) {
  const post = (path, body) => fetchWithTimeout(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 5000);
  try {
    const res = await post('/internal/progress', { id_task: generationId, live_preview: false });
    const task = res?.ok ? await res.json() : null;
    if (task?.active === true) await post('/sdapi/v1/interrupt', {});
  } catch (err) {
    console.log(`⚠️ External image [${generationId.slice(0, 8)}] could not be interrupted: ${err.message}`);
  }
}

/**
 * Ask for the picture. The server sends its response headers only when the render is done, and Node's `fetch`
 * gives up on headers after five minutes, so this request uses the transport without that limit. The progress
 * poll ends the wait early when the render is lost.
 */
async function requestPicture(baseUrl, generationId, payload, signal) {
  const lost = new AbortController();
  const lose = (reason) => lost.abort(new Error(reason));
  const lostReason = (err) => (lost.signal.aborted && !signal.aborted ? lost.signal.reason : err);
  const stopPolling = startProgressPolling(baseUrl, generationId, signal, lose);
  let timer = setTimeout(() => lose(`The external image server did not finish within ${RENDER_TIMEOUT_MS / 60000} minutes`), RENDER_TIMEOUT_MS);
  try {
    const res = await requestProviderStream(`${baseUrl}/sdapi/v1/txt2img`, {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.any([signal, lost.signal]),
    }).catch(async (err) => {
      stopPolling();
      // Canceled, timed out or dropped: the next render must not queue behind this one.
      await interruptRender(baseUrl, generationId);
      // A socket error names the private address of the server.
      throw typeof err.syscall === 'string' || err.code === 'ECONNRESET' ? new Error('fetch failed', { cause: err }) : lostReason(err);
    });
    stopPolling();
    clearTimeout(timer);
    timer = setTimeout(() => lose('The external image server stopped sending the picture'), PICTURE_TRANSFER_TIMEOUT_MS);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`SD API error ${res.status}: ${errBody.slice(0, 200)}`);
    }
    return await res.json().catch((err) => { throw lostReason(err); });
  } finally {
    stopPolling();
    clearTimeout(timer);
  }
}

const requests = new Map();

export function cancel(jobId) {
  const controller = requests.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export async function generateImage({ jobId = randomUUID(), ...params }) {
  if (typeof jobId !== 'string' || !UUID_RE.test(jobId)) throw new Error('Invalid external image job id');
  const controller = new AbortController();
  requests.set(jobId, controller);
  try {
    const sdapiUrl = params.sdapiUrl ?? configuredSdUrl(await getSettings());
    const baseUrl = validateSdUrl(sdapiUrl);
    if (params.sdTarget && params.sdTarget !== sdTarget(baseUrl)) {
      throw new Error('The configured SD API endpoint changed. Submit the render again.');
    }
    controller.signal.throwIfAborted();
    const model = await detectModel(baseUrl, controller.signal);
    controller.signal.throwIfAborted();
    return await render(params, jobId, baseUrl, model, controller.signal);
  } catch (err) {
    imageGenEvents.emit('failed', {
      mode: IMAGE_GEN_MODE.EXTERNAL,
      generationId: jobId,
      error: err.message === 'fetch failed' ? 'Network error contacting image generation service' : err.message,
    });
    throw err;
  } finally {
    requests.delete(jobId);
    controller.abort();
  }
}

async function render({ prompt, negativePrompt, width, height, steps, cfgScale, seed, visualProfile, visualProfileRevision, promptAdditions, cleanC2PA = false, denoise = false }, generationId, baseUrl, model, signal) {
  const renderStartedAtMs = Date.now();
  const isFlux = model?.toLowerCase().includes('flux');

  const payload = {
    force_task_id: generationId,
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

  console.log(`🎨 Generating image [${generationId.slice(0, 8)}] external (${payload.width}x${payload.height}, ${payload.steps} steps)`);
  imageGenEvents.emit('started', { generationId, totalSteps: payload.steps });
  const data = await requestPicture(baseUrl, generationId, payload, signal);
  signal.throwIfAborted();
  if (!data.images?.length) throw new Error('SD API returned no images');

  // Publication owns the outcome once the response has been accepted.
  requests.delete(generationId);
  return await withBackupAssetPublication(async () => {
    await ensureDir(PATHS.images);
    const filename = `${generationId}.png`;
    const pngPath = join(PATHS.images, filename);
    const sidecarPath = join(PATHS.images, `${filename.slice(0, -4)}.metadata.json`);
    const actualSeed = renderedSeed(data, payload.seed);
    const metadata = await withLocalImageOrigin({
      prompt, negativePrompt: payload.negative_prompt, width: payload.width, height: payload.height,
      steps: payload.steps, cfgScale: payload.cfg_scale, ...(actualSeed != null ? { seed: actualSeed } : {}),
      model, mode: IMAGE_GEN_MODE.EXTERNAL, generationId, createdAt: new Date().toISOString(),
      ...(visualProfile ? { visualProfile, visualProfileRevision } : {}), promptAdditions,
      ...renderTimingFields(renderStartedAtMs),
    });
    return publishImageFiles([pngPath, sidecarPath], async () => {
      await atomicWrite(pngPath, Buffer.from(data.images[0], 'base64'));
      const reason = await rejectDegenerateFrame(pngPath);
      if (reason) throw new ServerError(reason, { status: 502, code: 'DEGENERATE_FRAME' });
      await atomicWrite(sidecarPath, metadata);
      // Auto-clean BEFORE the SSE complete fires so the URL the client opens
      // serves the cleaned bytes.
      await autoCleanGeneratedImage({ cleanC2PA, denoise, pngPath, sidecarPath, mode: IMAGE_GEN_MODE.EXTERNAL });
      const path = `/data/images/${filename}`;
      console.log(`🖼️ Image saved: ${filename}`);
      imageGenEvents.emit('completed', { mode: IMAGE_GEN_MODE.EXTERNAL, generationId, path, filename, model });
      return { generationId, filename, path, mode: IMAGE_GEN_MODE.EXTERNAL, model };
    });
  });
}

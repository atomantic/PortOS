/**
 * Image Gen — Gemini Web provider through the signed-in PortOS Browser.
 *
 * Same job/SSE/event contract as `google.js` and `fal.js`, so `mediaJobQueue`
 * dispatches here on `params.mode === 'gemini'` on its own `cloud:image:gemini`
 * swim lane. There is no API key or Cloud billing on this route:
 * `geminiWebDriver.js` works Gemini's "Create image" tool at gemini.google.com
 * using the Google account signed in to the PortOS Browser.
 */
import { mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir, PATHS, rmGuarded } from '../../lib/fileUtils.js';
import {
  GEMINI_WEB_IMAGE_MAX_INPUT_IMAGES,
  GEMINI_WEB_IMAGE_MODEL,
  geminiWebImageAspectRatio,
  geminiWebImagePromptText,
} from '../../lib/geminiWebImage.js';
import { carriedPromptAdditions, promptAddition, sentPromptRecord } from '../../lib/modelInput.js';
import { formatRetryWait, isTransientProviderError, runWithTransientRetry, TRANSIENT_RETRY_DELAYS_MS } from '../../lib/provider/providerTransientRetry.js';
import { broadcastSse } from '../../lib/sseUtils.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { cloudPromptRequired } from './cloudProviderConfig.js';
import {
  checkPortosBrowserReady,
  closeGeminiWebImageSession,
  renderOnGeminiWebImage,
} from './geminiWebDriver.js';
import { createHostedImageJobRunner } from './hostedJobRunner.js';
import { cliPromptImageNames, resolveInputImages, stageCliPromptImages } from './inputImages.js';
import { IMAGE_GEN_MODE, attachedImageRoles } from './modes.js';
import { assertSnapshotForAdapter } from './reviewedReference.js';

const MODE = IMAGE_GEN_MODE.GEMINI;
const GEMINI_WEB_IMAGE_TIMEOUT_MS = (() => {
  const n = Number(process.env.GEMINI_WEB_IMAGE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000;
})();

const runner = createHostedImageJobRunner({ mode: MODE, provider: 'Gemini', logName: 'gemini-web' });
export const { getActiveJob, getActiveJobs, attachSseClient, cancel, cancelAll } = runner;

const PHASE_STATUS = Object.freeze({
  open: { progress: 0.05, message: 'Opening Gemini in the PortOS Browser…' },
  attach: { progress: 0.12, message: 'Uploading input images…' },
  send: { progress: 0.2, message: 'Sending prompt to Gemini…' },
  wait: { progress: 0.55, message: 'Gemini is rendering image…' },
  fetch: { progress: 0.92, message: 'Downloading image from Gemini…' },
});

const isBusyRefusal = (err) => err?.code === 'GEMINI_WEB_REFUSED' && isTransientProviderError(err);

function busyExhaustedMessage(err) {
  const retries = err?.transientRetriesExhausted;
  if (!retries || !isBusyRefusal(err)) return err?.message || String(err);
  const minutes = Math.round(TRANSIENT_RETRY_DELAYS_MS.slice(0, retries).reduce((sum, ms) => sum + ms, 0) / 60_000);
  return `${err.message} (still busy after ${retries} retries over ${minutes} min; tap Retry to try again)`;
}

/** Non-invasive probe: confirms the PortOS Browser supervisor is healthy. Never renders. */
export async function checkConnection() {
  const base = { mode: MODE, model: GEMINI_WEB_IMAGE_MODEL.label, modelId: GEMINI_WEB_IMAGE_MODEL.id };
  const probe = await checkPortosBrowserReady();
  return { ...base, connected: probe.ok, ...(probe.ok ? {} : { reason: probe.reason }) };
}

/**
 * The exact text sent to Gemini Web and the record of what PortOS added (#11317).
 * Shared by the render and the compose preview.
 */
export function geminiWebImageSentPrompt({ prompt = '', negativePrompt, inputImages, initImageStrength, promptAdditions = [] }) {
  const roles = attachedImageRoles({
    hasInitImage: Boolean(inputImages.initPath),
    initImageStrength,
    referenceCount: inputImages.referencePaths.length,
  });
  const basePrompt = [String(prompt ?? '').trim(), roles].filter(Boolean).join('\n\n');
  const fullPrompt = geminiWebImagePromptText(basePrompt, negativePrompt);
  return {
    fullPrompt,
    record: sentPromptRecord({
      sentPrompt: fullPrompt,
      carried: carriedPromptAdditions({ promptAdditions }),
      added: [
        promptAddition('image-roles', 'How to read the attached images', roles),
        promptAddition('avoid', 'Negative prompt, sent as "Avoid:"', negativePrompt),
      ],
    }),
  };
}

export const generateImage = (params) => runner.prepare(params, generateImagePrepared);

async function generateImagePrepared({
  promptAdditions = [],
  prompt = '', negativePrompt, width, height,
  initImagePath, initImageStrength, referenceImagePaths = [],
  visualConditioning = null,
  jobId, reviewedReferenceSnapshot = null,
  cleanC2PA = false,
  denoise = false,
}) {
  const renderStartedAtMs = Date.now();
  await ensureDir(PATHS.images);
  const inputImages = resolveInputImages({ mode: MODE, initImagePath, referenceImagePaths });
  if (inputImages.paths.length !== (initImagePath ? 1 : 0) + referenceImagePaths.length) {
    throw new ServerError(
      `Gemini Web takes at most ${GEMINI_WEB_IMAGE_MAX_INPUT_IMAGES} input images`,
      { status: 400, code: 'GEMINI_WEB_IMAGE_INPUT_INVALID' },
    );
  }
  if (cloudPromptRequired(MODE, inputImages.paths.length > 0) && !prompt?.trim()) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const aspectChoice = geminiWebImageAspectRatio(width, height);
  const { fullPrompt, record: sentRecord } = geminiWebImageSentPrompt({
    prompt, negativePrompt, inputImages, initImageStrength, promptAdditions,
  });
  const reviewedReferenceBytes = await assertSnapshotForAdapter(
    reviewedReferenceSnapshot, jobId, inputImages.initPath, inputImages.referencePaths,
  );
  const meta = runner.jobMeta({
    jobId, prompt, negativePrompt, width, height, inputImages, visualConditioning, sentRecord,
    modelFields: {
      model: GEMINI_WEB_IMAGE_MODEL.id,
      modelLabel: GEMINI_WEB_IMAGE_MODEL.label,
      ...(aspectChoice ? { aspectRatio: aspectChoice } : {}),
    },
  });
  return runner.start({
    meta,
    renderStartedAtMs,
    model: GEMINI_WEB_IMAGE_MODEL.id,
    status: 'Waiting for the PortOS Browser…',
    run: (job) => runGeminiWebImage({
      job, meta, fullPrompt, aspectChoice, inputImages, reviewedReferenceBytes, cleanC2PA, denoise,
    }),
  });
}

async function runGeminiWebImage({
  job, meta, fullPrompt, aspectChoice, inputImages, reviewedReferenceBytes, cleanC2PA, denoise,
}) {
  const { id: jobId } = meta;
  const entry = runner.track(jobId, { controller: new AbortController() });
  const session = {};
  let scratchDir = null;
  try {
    if (entry.aborted) return runner.finalizeCanceled(job, jobId);
    let uploadFiles = [];
    if (inputImages.paths.length) {
      scratchDir = join(tmpdir(), `portos-gemini-web-img-${jobId}`);
      await mkdir(scratchDir, { recursive: true, mode: 0o700 });
      await stageCliPromptImages({ paths: inputImages.paths, scratchDir, reviewedReferenceBytes });
      uploadFiles = cliPromptImageNames(inputImages).paths.map((name) => join(scratchDir, name));
    }
    const signal = entry.controller.signal;
    const { bytes, chatUrl } = await runWithTransientRetry(() => renderOnGeminiWebImage({
      prompt: fullPrompt,
      files: uploadFiles,
      aspectChoice,
      deadline: Date.now() + GEMINI_WEB_IMAGE_TIMEOUT_MS,
      signal,
      session,
      onPhase: (name) => {
        const info = PHASE_STATUS[name] || PHASE_STATUS.wait;
        imageGenEvents.emit('progress', { generationId: jobId, progress: info.progress, step: 0, totalSteps: 1 });
        broadcastSse(job, { type: 'status', message: info.message });
      },
    }), {
      signal,
      isTransient: isBusyRefusal,
      onRetryWait: (wait) => {
        const message = `Gemini is busy. Trying again in ${formatRetryWait(wait.remainingMs)} (retry ${wait.retry} of ${wait.retries})…`;
        if (wait.remainingMs === TRANSIENT_RETRY_DELAYS_MS[wait.retry - 1]) {
          console.log(`🔁 Gemini Web image busy [${jobId.slice(0, 8)}]: retry ${wait.retry} of ${wait.retries} in ${formatRetryWait(wait.remainingMs)}`);
        }
        imageGenEvents.emit('progress', { generationId: jobId, progress: PHASE_STATUS.open.progress, step: 0, totalSteps: 1, message });
        broadcastSse(job, { type: 'status', message });
      },
    });
    await runner.publish({
      job,
      entry,
      meta,
      bytes,
      sidecarFields: { ...(chatUrl ? { geminiChatUrl: chatUrl } : {}) },
      cleanC2PA,
      denoise,
      doneNote: GEMINI_WEB_IMAGE_MODEL.id,
    });
  } catch (err) {
    return runner.failRun(job, entry, busyExhaustedMessage(err));
  } finally {
    await closeGeminiWebImageSession(session);
    if (scratchDir) await rmGuarded(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

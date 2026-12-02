/**
 * Video Gen: Gemini Omni 1.2 Flash through the Gemini web app.
 *
 * A cloud lane with the same job-map/SSE contract as `videoGen/runway.js`, so
 * `mediaJobQueue` dispatches here on `params.mode === 'gemini'`. There is no
 * Gemini API on this route: geminiWebDriver.js works the signed-in PortOS
 * Browser, and the render counts against that Google account's plan. The prompt
 * reaches Gemini as written, with the source clip or start frame first and references after it.
 */
import { randomUUID } from 'crypto';
import { lstat, realpath, unlink } from 'fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { createMediaJobPreparation } from '../../lib/mediaJobPreparation.js';
import { ensureDir, PATHS, resolveImageInputPath } from '../../lib/fileUtils.js';
import { probeVideoGeometry } from '../../lib/ffmpeg.js';
import { attachSseClient as attachSse, closeJobAfterDelay, createJobFailureFinalizer } from '../../lib/sseUtils.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT, geminiWebAspectChoice, geminiWebSentPromptText } from '../../lib/geminiWebVideo.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { carriedPromptAdditions, sentPromptRecord } from '../../lib/modelInput.js';
import { formatRetryWait, runWithTransientRetry, TRANSIENT_RETRY_DELAYS_MS } from '../../lib/provider/providerTransientRetry.js';
import { videoGenEvents } from './events.js';
import { CLOUD_RENDER_PHASE, discardUnpublishedVideo, emitCloudRenderStatus, finalizeGeneratedVideo } from './generateVideoHelpers.js';
import { getHistoryItem, mutateVideoHistory } from './history.js';
import { closeGeminiWebSession, geminiRetryWaitBegan, isGeminiBusyRefusal as isBusyRefusal, renderOnGeminiWeb } from './geminiWebDriver.js';

const GEMINI_WEB_TIMEOUT_MS = 20 * 60 * 1000;
// The page reports no render progress, so the meter's render stretch is an estimate that
// approaches, but never reaches, its ceiling; it rests near it if a render runs long.
const RENDER_METER_FLOOR = 0.2;
const RENDER_METER_SPAN = 0.7;
const RENDER_METER_SCALE_MS = 2 * 60 * 1000;

const jobs = new Map();
const activeRequests = new Map();
const activeJobs = new Map();
const preparations = createMediaJobPreparation();

export const getActiveJob = () => {
  const entries = [...activeJobs.values()];
  return entries.length ? entries[entries.length - 1] : null;
};

export const attachSseClient = (jobId, res) => attachSse(jobs, jobId, res);

export const cancel = (jobId) => {
  if (!jobId) throw new Error('videoGen/geminiWeb.cancel requires a jobId — use cancelAll() to terminate every in-flight render');
  const pending = preparations.cancel(jobId);
  if (pending) return pending;
  const entry = activeRequests.get(jobId);
  if (!entry) return false;
  entry.aborted = true;
  entry.controller.abort();
  return true;
};

export const cancelAll = () => {
  const ids = [...preparations.ids(), ...activeRequests.keys()];
  if (ids.length === 0) return false;
  for (const id of ids) cancel(id);
  return true;
};

const isStagedUpload = (path) => {
  const rel = relative(PATHS.uploads, resolve(path));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
};

/**
 * The files the browser hands to Google, each re-anchored the way the cloud image tools
 * re-anchor theirs (imageGen/inputImages.js): an upload this job staged, or an image under
 * the approved roots. Job params are persisted queue state and can be written by a planner,
 * so a path that is neither is refused here, before the browser opens.
 */
function approvedUploadFiles(files, stagedInputs) {
  return files.map((path) => {
    const approved = stagedInputs.has(path) && isStagedUpload(path) ? path : resolveImageInputPath(path);
    if (approved) return approved;
    const name = typeof path === 'string' ? basename(path) : 'unnamed';
    throw new ServerError(`A start frame or reference for this render is unavailable or outside the allowed image roots: ${name}`, {
      status: 400, code: 'IMAGE_INPUT_UNAVAILABLE',
    });
  });
}

async function approvedRefinementImages(files) {
  return Promise.all(files.map(async (path) => {
    const approved = resolveImageInputPath(path);
    // A saved choice resolves to this exact library path, not a same-named fallback or a symlink.
    if (approved && path === approved && (await lstat(approved).catch(() => null))?.isFile()) return approved;
    throw new ServerError('A selected reference image is no longer available. Choose the reference images again.', {
      status: 409, code: 'CLIP_REFINEMENT_REFERENCE_UNAVAILABLE',
    });
  }));
}

/**
 * Queue params are persisted and aren't proof that a path is safe to hand to a
 * signed-in browser. Reopen the history record and only permit its top-level file.
 */
async function approvedSourceClip(sourcePath, refinement) {
  const fail = () => new ServerError('The source clip is unavailable or no longer matches the saved video take. Choose the clip again to refine it.', {
    status: 409, code: 'VIDEO_REFINE_SOURCE_UNAVAILABLE',
  });
  const filename = refinement?.sourceFilename;
  if (!refinement?.sourceId || !isSafeFilename(filename, ['.mp4', '.mov'])) throw fail();
  const expected = resolve(PATHS.videos, filename);
  if (sourcePath !== expected) throw fail();
  const [record, root, info, canonical] = await Promise.all([
    getHistoryItem(refinement.sourceId),
    realpath(PATHS.videos).catch(() => null),
    lstat(expected).catch(() => null),
    realpath(expected).catch(() => null),
  ]);
  if (!root || record?.filename !== filename || !info?.isFile() || canonical !== join(root, filename)) throw fail();
  return expected;
}

/** Exact prompt sent to Gemini's composer and its recorded prompt additions. */
export function geminiWebVideoSentPrompt({
  prompt = '', hasImage = false, hasEndImage = false, castReferences = [], promptAdditions = [],
} = {}) {
  const { prompt: sentPrompt, addition } = geminiWebSentPromptText({
    prompt, hasImage, hasEndImage, references: castReferences,
  });
  return {
    sentPrompt,
    record: sentPromptRecord({
      sentPrompt,
      sentNegativePrompt: null,
      carried: carriedPromptAdditions({ promptAdditions }),
      added: addition ? [addition] : [],
    }),
  };
}

export const generateVideo = (params) => preparations.run(params, generateVideoPrepared);

async function generateVideoPrepared({
  prompt = '', aspectRatio, width, height, sourceImagePath = null, lastImagePath = null, sourceVideoPath = null, castReferences = [],
  refinement = null,
  jobId: providedJobId = null, uploadedTempPath = null, uploadedTempPaths = [], frameAspect = null,
  shotInstruction = null, promptAdditions = [],
}) {
  await ensureDir(PATHS.videos);
  const jobId = providedJobId || randomUUID();
  const filename = `${jobId}.mp4`;
  const refining = Boolean(sourceVideoPath || refinement);
  if (refining && (filename === refinement?.sourceFilename || resolve(PATHS.videos, filename) === sourceVideoPath)) {
    throw new ServerError('A refinement must create a new clip.', { status: 409, code: 'VIDEO_REFINE_SOURCE_UNAVAILABLE' });
  }
  if (refining && lastImagePath) {
    throw new ServerError('Gemini refinement edits a source clip and takes no separate end frame.', {
      status: 400, code: 'VIDEO_REFINE_INPUT_INVALID',
    });
  }
  if (!refining && lastImagePath && !sourceImagePath) {
    throw new ServerError('An end frame needs a start frame — supply a source image.', {
      status: 400, code: 'VALIDATION_ERROR',
    });
  }
  const aspectChoice = refining ? null : geminiWebAspectChoice(frameAspect || aspectRatio, width, height);
  const { sentPrompt, record } = geminiWebVideoSentPrompt({
    prompt,
    hasImage: !refining && Boolean(sourceImagePath),
    hasEndImage: !refining && Boolean(lastImagePath),
    castReferences,
    promptAdditions,
  });
  const meta = {
    id: jobId,
    prompt: (prompt || '').trim(),
    negativePrompt: '',
    modelId: `gemini:${GEMINI_OMNI_WEB_MODEL.id}`,
    duration: GEMINI_OMNI_WEB_MODEL.clipSeconds,
    ...record,
    filename,
    createdAt: new Date().toISOString(),
    mode: refining ? 'video' : sourceImagePath ? 'image' : 'text',
    ...(refining ? { refinedFrom: refinement?.sourceId } : {}),
    ...(shotInstruction?.audioWindow ? { audioWindow: shotInstruction.audioWindow } : {}),
  };
  const job = { ...meta, clients: [], status: 'running', renderStartedAtMs: Date.now() };
  jobs.set(jobId, job);

  const imageCount = castReferences.length + (sourceImagePath ? 1 : 0) + (lastImagePath ? 1 : 0);
  console.log(`🎬 Generating video [${jobId.slice(0, 8)}] gemini web (${GEMINI_OMNI_WEB_MODEL.id}, ${imageCount} images${lastImagePath ? ' incl. end frame' : ''}${refining ? ' and source video' : ''})`);
  videoGenEvents.emit('started', { generationId: jobId, totalSteps: 1, ...meta });
  activeJobs.set(jobId, { ...meta, generationId: jobId, totalSteps: 1, step: 0, progress: 0 });
  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Waiting for the PortOS Browser…');

  runGeminiWebVideo(job, jobId, {
    prompt: sentPrompt, aspectChoice, filename, meta, uploadedTempPath, uploadedTempPaths,
    refining, sourceVideoPath, refinement, sourceImagePath,
    files: refining
      ? castReferences.map((ref) => ref?.path)
      : [sourceImagePath, lastImagePath, ...castReferences.map((ref) => ref.path)].filter(Boolean),
  }).catch((err) => {
    console.error(`❌ Gemini web video run failed [${jobId.slice(0, 8)}]: ${err?.message}`);
  });

  return { jobId, filename, path: `/data/videos/${filename}`, generationId: jobId, mode: 'gemini', status: 'running' };
}

// Each driver phase's place on the job's meter and the line the queue shows beside it.
const PHASE_STATUS = {
  open: { phase: CLOUD_RENDER_PHASE.SUBMIT, progress: 0.03, message: 'Opening Gemini in the PortOS Browser…' },
  attach: { phase: CLOUD_RENDER_PHASE.SUBMIT, progress: 0.08, message: 'Uploading the media and references…' },
  send: { phase: CLOUD_RENDER_PHASE.SUBMIT, progress: 0.15, message: 'Sending the prompt to Gemini…' },
  fetch: { phase: CLOUD_RENDER_PHASE.FETCH, progress: 0.95, message: 'Downloading video…' },
};

/** The wait between busy answers, on the card (structured `retry`) and in the queue (the line). */
function reportRetryWait(job, jobId, { retry, retries, remainingMs }) {
  const message = `Gemini is busy. Trying again in ${formatRetryWait(remainingMs)} (retry ${retry} of ${retries})…`;
  videoGenEvents.emit('progress', {
    generationId: jobId, progress: PHASE_STATUS.open.progress, step: 0, totalSteps: 1, message,
    retry: { attempt: retry, of: retries, inMs: remainingMs, reason: 'busy' },
  });
  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, message);
}

/** The job's error once Gemini stayed busy through every retry: what it said and that Retry is the next step. */
function busyExhaustedMessage(err) {
  const retries = err?.transientRetriesExhausted;
  if (!retries || !isBusyRefusal(err)) return err?.message || String(err);
  const minutes = Math.round(TRANSIENT_RETRY_DELAYS_MS.slice(0, retries).reduce((sum, ms) => sum + ms, 0) / 60_000);
  return `${err.message} (still busy after ${retries} retries over ${minutes} min; tap Retry to try again)`;
}

function reportPhase(job, jobId, name, sentAtMs) {
  const status = PHASE_STATUS[name] || {
    phase: CLOUD_RENDER_PHASE.RENDER,
    message: 'Gemini is rendering…',
    progress: RENDER_METER_FLOOR + RENDER_METER_SPAN * (1 - Math.exp(-(Date.now() - sentAtMs) / RENDER_METER_SCALE_MS)),
  };
  videoGenEvents.emit('progress', { generationId: jobId, progress: status.progress, step: 0, totalSteps: 1 });
  emitCloudRenderStatus(job, jobId, status.phase, status.message);
}

async function runGeminiWebVideo(job, jobId, { prompt, aspectChoice, files, filename, meta, uploadedTempPath, uploadedTempPaths, refining, sourceVideoPath, refinement, sourceImagePath }) {
  const outputPath = join(PATHS.videos, filename);
  const entry = { controller: new AbortController(), aborted: preparations.take(jobId) };
  const publication = {};
  // Holds a busy chat open between resends so each one presses Gemini's Retry there.
  const session = {};
  const stagedInputs = new Set([uploadedTempPath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])]);
  let inputCleanup;
  const settleInputs = () => (inputCleanup ??= (async () => {
    for (const path of stagedInputs) {
      if (!path || !isStagedUpload(path)) continue;
      await unlink(path).catch((error) => {
        if (error.code === 'ENOENT') return;
        maintenance.markCurrentUnsettled();
        maintenance.markResourceUnsettled('media', jobId);
        console.error(`❌ Gemini staged-input cleanup failed [${jobId.slice(0, 8)}]: ${error.message}`);
      });
    }
  })());
  const finishFailure = async (reason) => {
    await settleInputs();
    if (entry.aborted) return finalizeCanceled(job, jobId);
    return finalizeJobFailure(job, jobId, null, reason, { force: true });
  };
  activeRequests.set(jobId, entry);
  try {
    if (entry.aborted) return finishFailure('Canceled');
    if (refining && (sourceImagePath || files.length > GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT || !prompt.trim())) {
      throw new ServerError(`Gemini refinement needs an edit prompt, one source clip, and up to ${GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT} reference images (no separate start frame).`, {
        status: 400, code: 'VIDEO_REFINE_INPUT_INVALID',
      });
    }
    const images = refining ? await approvedRefinementImages(files) : approvedUploadFiles(files, stagedInputs);
    const sourceClip = refining ? await approvedSourceClip(sourceVideoPath, refinement) : null;
    const uploads = sourceClip ? [sourceClip, ...images] : images;
    let sentAtMs = Date.now();
    const signal = entry.controller.signal;
    // Gemini answers "at capacity" in the chat without rendering; each resend presses Retry in that chat.
    const { chatUrl } = await runWithTransientRetry(() => renderOnGeminiWeb({
      prompt, files: uploads, sourceClip: Boolean(sourceClip), aspectChoice, outputPath, session,
      keepTabOnSuccess: true,
      deadline: Date.now() + GEMINI_WEB_TIMEOUT_MS,
      signal,
      onPhase: (name) => {
        if (name === 'send') sentAtMs = Date.now();
        reportPhase(job, jobId, name, sentAtMs);
      },
    }), {
      signal,
      isTransient: isBusyRefusal,
      onRetryWait: (wait) => {
        if (geminiRetryWaitBegan(wait)) {
          console.log(`🔁 Gemini busy [${jobId.slice(0, 8)}]: retry ${wait.retry} of ${wait.retries} in ${formatRetryWait(wait.remainingMs)}`);
        }
        reportRetryWait(job, jobId, wait);
      },
    });
    const discardCanceledOutput = async () => {
      await discardUnpublishedVideo({ jobId, outputPath });
      return finishFailure('Canceled');
    };
    if (entry.aborted) return discardCanceledOutput();
    // The Music Video renderer trims every clip by its measured length.
    const measured = (await probeVideoGeometry(outputPath)) || {};
    await settleInputs();
    if (entry.aborted) return discardCanceledOutput();
    activeRequests.delete(jobId);
    activeJobs.delete(jobId);
    await finalizeGeneratedVideo({
      job, jobId, outputPath, filename, actualSeed: null, mutateHistory: mutateVideoHistory, publication,
      meta: { ...meta, ...measured, geminiChatUrl: chatUrl },
    });
    closeJobAfterDelay(jobs, jobId);
  } catch (err) {
    if (!publication.committed) await discardUnpublishedVideo({ jobId, outputPath }).catch((error) => {
      maintenance.markCurrentUnsettled();
      maintenance.markResourceUnsettled('media', jobId);
      console.error(`❌ Gemini video publication cleanup failed [${jobId.slice(0, 8)}]: ${error.message}`);
    });
    return finishFailure(busyExhaustedMessage(err));
  } finally {
    await closeGeminiWebSession(session);
  }
}

const finalizeJobFailure = createJobFailureFinalizer({
  jobs,
  activeJobs,
  activeSlots: activeRequests,
  label: 'Gemini video generation',
  events: videoGenEvents,
});
const finalizeCanceled = finalizeJobFailure.canceled;

/**
 * Video Gen: Gemini Omni 1.2 Flash through the Gemini web app.
 *
 * A cloud lane on the hosted video runner (`hostedJobRunner.js`), like
 * `videoGen/runway.js`, so `mediaJobQueue` dispatches here on
 * `params.mode === 'gemini'`. There is no
 * Gemini API on this route: geminiWebDriver.js works the signed-in PortOS
 * Browser, and the render counts against that Google account's plan. The prompt
 * reaches Gemini as written, with the source clip or start frame first and references after it.
 */
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { ensureDir, PATHS, resolveImageInputPath } from '../../lib/fileUtils.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT, geminiWebAspectChoice, geminiWebSentPromptText } from '../../lib/geminiWebVideo.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import { carriedPromptAdditions, sentPromptRecord } from '../../lib/modelInput.js';
import { formatRetryWait, runWithTransientRetry } from '../../lib/provider/providerTransientRetry.js';
import { cliPromptImageNames, stageCliPromptImages } from '../imageGen/inputImages.js';
import { videoGenEvents } from './events.js';
import { CLOUD_RENDER_PHASE, emitCloudRenderStatus } from './generateVideoHelpers.js';
import { getHistoryItem } from './history.js';
import { closeGeminiWebSession, geminiRetryWaitBegan, isGeminiBusyRefusal as isBusyRefusal, renderOnGeminiWeb } from './geminiWebDriver.js';
import { busyExhaustedMessage } from '../geminiWebSession.js';
import { createHostedVideoJobRunner, isStagedUpload } from './hostedJobRunner.js';

const GEMINI_WEB_TIMEOUT_MS = 20 * 60 * 1000;
// The page reports no render progress, so the meter's render stretch is an estimate that
// approaches, but never reaches, its ceiling; it rests near it if a render runs long.
const RENDER_METER_FLOOR = 0.2;
const RENDER_METER_SPAN = 0.7;
const RENDER_METER_SCALE_MS = 2 * 60 * 1000;

const runner = createHostedVideoJobRunner({
  mode: 'gemini', provider: 'Gemini', submitMessage: 'Waiting for the PortOS Browser…',
  // The driver's message reaches the job as Gemini worded it, with no backend prefix or code.
  failureReason: (err) => ({ reason: busyExhaustedMessage(err) }),
});

export const { getActiveJob, attachSseClient, cancel, cancelAll } = runner;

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

export const generateVideo = (params) => runner.prepare(params, generateVideoPrepared);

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
  const castReferenceFiles = castReferences.map((ref) => ref?.path).filter(Boolean).map((p) => basename(p));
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
    ...(sourceImagePath ? { sourceImageFile: basename(sourceImagePath) } : {}),
    ...(lastImagePath ? { lastImageFile: basename(lastImagePath) } : {}),
    ...(castReferenceFiles.length ? { castReferenceFiles } : {}),
    ...(refining ? { refinedFrom: refinement?.sourceId, ...(refinement?.intent ? { refinementIntent: refinement.intent } : {}) } : {}),
    ...(shotInstruction?.audioWindow ? { audioWindow: shotInstruction.audioWindow } : {}),
  };
  const imageCount = castReferences.length + (sourceImagePath ? 1 : 0) + (lastImagePath ? 1 : 0);
  return runner.start({
    meta, renderStartedAtMs: Date.now(),
    logDetail: `web: ${GEMINI_OMNI_WEB_MODEL.id}, ${imageCount} images${lastImagePath ? ' incl. end frame' : ''}${refining ? ' and source video' : ''}`,
    run: (job) => runGeminiWebVideo(job, {
      prompt: sentPrompt, aspectChoice, meta, uploadedTempPath, uploadedTempPaths,
      refining, sourceVideoPath, refinement, sourceImagePath,
      files: refining
        ? castReferences.map((ref) => ref?.path)
        : [sourceImagePath, lastImagePath, ...castReferences.map((ref) => ref.path)].filter(Boolean),
    }),
  });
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

function reportPhase(job, jobId, name, sentAtMs) {
  const status = PHASE_STATUS[name] || {
    phase: CLOUD_RENDER_PHASE.RENDER,
    message: 'Gemini is rendering…',
    progress: RENDER_METER_FLOOR + RENDER_METER_SPAN * (1 - Math.exp(-(Date.now() - sentAtMs) / RENDER_METER_SCALE_MS)),
  };
  videoGenEvents.emit('progress', { generationId: jobId, progress: status.progress, step: 0, totalSteps: 1 });
  emitCloudRenderStatus(job, jobId, status.phase, status.message);
}

async function runGeminiWebVideo(job, { prompt, aspectChoice, files, meta, uploadedTempPath, uploadedTempPaths, refining, sourceVideoPath, refinement, sourceImagePath }) {
  const jobId = job.id;
  const stagedInputs = new Set([uploadedTempPath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])]);
  const { entry, stageOutput, finishFailure, publish, fail } = runner.begin(job, { controller: new AbortController() }, { inputs: [...stagedInputs] });
  // Holds a busy chat open between resends so each one presses Gemini's Retry there.
  const session = {};
  let scratchDir = null;
  try {
    if (entry.aborted) return finishFailure('Canceled');
    if (refining && (sourceImagePath || files.length > GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT || !prompt.trim())) {
      throw new ServerError(`Gemini refinement needs an edit prompt, one source clip, and up to ${GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT} reference images (no separate start frame).`, {
        status: 400, code: 'VIDEO_REFINE_INPUT_INVALID',
      });
    }
    const images = refining ? await approvedRefinementImages(files) : approvedUploadFiles(files, stagedInputs);
    const sourceClip = refining ? await approvedSourceClip(sourceVideoPath, refinement) : null;
    const signal = entry.controller.signal;
    const uploads = [];
    if (sourceClip || images.length) {
      scratchDir = await mkdtemp(join(tmpdir(), 'portos-gemini-web-vid-'));
      await chmod(scratchDir, 0o700);
      if (sourceClip) {
        const ext = extname(sourceClip).toLowerCase() === '.mov' ? '.mov' : '.mp4';
        const stagedClip = join(scratchDir, `input-clip${ext}`);
        await stripMediaContainerMetadata(sourceClip, stagedClip, { kind: 'video', signal });
        uploads.push(stagedClip);
      }
      if (images.length) {
        await stageCliPromptImages({ paths: images, scratchDir });
        uploads.push(...cliPromptImageNames({ paths: images, initPath: null }).paths.map((name) => join(scratchDir, name)));
      }
    }
    const outputPath = await stageOutput();
    let sentAtMs = Date.now();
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
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      scratchDir = null;
    }
    // The driver already wrote the clip to outputPath.
    await publish({ meta: { ...meta, geminiChatUrl: chatUrl } });
  } catch (err) {
    return fail(err);
  } finally {
    await closeGeminiWebSession(session);
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

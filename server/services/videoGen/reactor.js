/** Reactor FastH3 renders one bounded SDK/WebRTC session per job. */
import { assertHeaderSafeKey } from '../../lib/headerSafeKey.js';
import { createCancelRegistry, createMediaJobPreparation } from '../../lib/mediaJobPreparation.js';
import { randomUUID } from 'node:crypto';
import { stat, rm, unlink } from 'node:fs/promises';
import { spawn } from '../../lib/childProcess.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { basename, join } from 'node:path';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { withAccountHint } from '../../lib/provider/remoteMediaJobPoll.js';
import { attachSseClient as attachSse, closeJobAfterDelay, createJobFailureFinalizer } from '../../lib/sseUtils.js';
import { videoGenEvents } from './events.js';
import { finalizeGeneratedVideo, emitCloudRenderStatus, CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import { createVideoOutputStage } from './videoOutputStage.js';
import { isStagedUpload } from './hostedJobRunner.js';
import { mutateVideoHistory } from './history.js';
import { getSettings } from '../settings.js';
import {
  REACTOR_MAX_PROMPT_LENGTH, REACTOR_MAX_CLIP_ID_LENGTH,
  REACTOR_MIN_CLIP_SECONDS, REACTOR_MAX_CLIP_SECONDS, REACTOR_DEFAULT_CLIP_LENGTH,
  REACTOR_ASPECTS, reactorCanvas,
} from '../../lib/reactorVideoClip.js';
import { extractEvaluationFrames } from '../../lib/ffmpeg.js';
import { describeFrameStats, isDegenerateFrame } from '../../lib/image/imageFrameStats.js';
import { ensureReactorRuntime } from './reactorRuntime.js';
import { prepareReactorStartingFrame } from '../../lib/reactorStartingFrame.js';

export const REACTOR_API_BASE = 'https://api.reactor.inc';
export const REACTOR_MODEL_ID = 'fast-h3';

const REACTOR_TOKEN_TIMEOUT_MS = 15_000;
const REACTOR_RENDER_TIMEOUT_MS = (() => {
  const n = Number(process.env.REACTOR_VIDEO_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 20 * 60 * 1000;
})();

// reactor-render.py's phases on each side of `enqueue`, the paid submit.
const PHASES_BEFORE_SUBMIT = ['connecting', 'canvas', 'uploading'];
const PHASES_AFTER_SUBMIT = ['generating', 'playing', 'capture', 'encoding'];

/** True once Reactor took the clip, so it may be billed. A clip that Reactor then rejected was not rendered. */
function isClipAccepted(message) {
  if (message.type === 'error') return message.code !== 'CLIP_REJECTED' && PHASES_AFTER_SUBMIT.includes(message.phase);
  return message.type === 'complete' || (message.type === 'status' && message.message === 'Rendering clip');
}

// Per-job state uses the common cloud-lane SSE contract.
const jobs = new Map();
// Cancellation terminates the SDK session process and its remote connection.
const activeRequests = new Map();
const activeJobs = new Map();

export const getActiveJob = () => {
  const entries = [...activeJobs.values()];
  return entries.length ? entries[entries.length - 1] : null;
};

export const attachSseClient = (jobId, res) => attachSse(jobs, jobId, res);

/**
 * Resolve the reactor.inc API key: settings override, else the
 * `REACTOR_API_KEY` env var (same settings-wins-over-env precedence as
 * `videoGen/fal.js`'s `resolveFalApiKey`).
 */
export function resolveReactorApiKey(settings) {
  const fromSettings = (settings?.videoGen?.reactor?.apiKey || '').trim();
  if (fromSettings) return fromSettings;
  const fromEnv = (process.env.REACTOR_API_KEY || '').trim();
  return fromEnv || null;
}

/**
 * Mint a short-lived session JWT scoped to `reactor/fast-h3`, bounded to one
 * concurrent session. Called internally before every submit — the raw API key never leaves this module.
 */
export async function mintReactorToken(apiKey) {
  if (!apiKey) {
    throw new ServerError('No reactor.inc API key configured — set it in Settings → Credentials or the REACTOR_API_KEY env var', { status: 400, code: 'REACTOR_NOT_CONFIGURED' });
  }
  const res = await fetchWithTimeout(`${REACTOR_API_BASE}/tokens`, {
    method: 'POST',
    headers: { 'Reactor-API-Key': assertHeaderSafeKey(apiKey, 'reactor.inc'), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      authorization_details: [{ type: 'session', resources: { models: { match: [`reactor/${REACTOR_MODEL_ID}`] } }, constraints: { max_sessions: 1 } }],
    }),
  }, REACTOR_TOKEN_TIMEOUT_MS);
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.jwt) {
    const reason = `HTTP ${res.status}`;
    throw new ServerError(`reactor.inc token minting failed: ${reason}`, { status: 502, code: 'REACTOR_TOKEN_FAILED' });
  }
  return { jwt: payload.jwt, expiresAt: payload.expires_at || null };
}

const preparations = createMediaJobPreparation();

export const { cancel, cancelAll } = createCancelRegistry({
  name: 'videoGen/reactor',
  preparations,
  activeRequests,
  stop: (entry) => {
    if (entry.finalizing) return false;
    entry.aborted = true;
    entry.stop?.('Canceled');
  },
});

export function validateReactorRequest({
  prompt, continueFromClipId, sourceImagePath, seconds = REACTOR_DEFAULT_CLIP_LENGTH, seed, aspect,
}) {
  const promptLength = typeof prompt === 'string' ? prompt.trim().length : 0;
  if (promptLength < 1 || promptLength > REACTOR_MAX_PROMPT_LENGTH) {
    throw new ServerError(`Reactor prompts must contain 1–${REACTOR_MAX_PROMPT_LENGTH} characters (received ${promptLength}); shorten the shot prompt before rendering`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (continueFromClipId) {
    // A clip id addresses a clip fast-h3 already rendered, so continuation and
    // a starting frame are two ways to say the same thing — accepting both
    // would leave which one wins up to the SDK.
    if (sourceImagePath) {
      throw new ServerError('Reactor renders continue from a clip OR start from an image, not both; clear one before rendering', { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (typeof continueFromClipId !== 'string' || continueFromClipId.length > REACTOR_MAX_CLIP_ID_LENGTH) {
      throw new ServerError('Reactor clip id must be a string identifying a previous Reactor render', { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
  if (!Number.isFinite(Number(seconds)) || Number(seconds) < REACTOR_MIN_CLIP_SECONDS || Number(seconds) > REACTOR_MAX_CLIP_SECONDS) {
    throw new ServerError(`Reactor duration must be between ${REACTOR_MIN_CLIP_SECONDS} and ${REACTOR_MAX_CLIP_SECONDS} seconds`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (seed != null && seed !== '' && (!Number.isSafeInteger(Number(seed)) || Number(seed) < 0)) {
    throw new ServerError('Reactor seed must be a non-negative integer', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // An absent aspect is the request to DERIVE the canvas from the starting
  // frame (see lib/reactorStartingFrame.js) — a text render falls back to the
  // default there. An unrecognized one is rejected rather than silently
  // rendered on 16:9, which is how every render used to land there.
  if (aspect != null && aspect !== '' && !REACTOR_ASPECTS.includes(aspect)) {
    throw new ServerError(`Reactor canvas aspect must be one of ${REACTOR_ASPECTS.join(', ')}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  return {
    prompt: prompt.trim(),
    seconds: Number(seconds),
    ...(continueFromClipId ? { continueFromClipId } : {}),
    ...(seed != null && seed !== '' ? { seed: Number(seed) } : {}),
    ...(aspect ? { aspect } : {}),
  };
}

function captureClip(entry, input, pythonPath, job, jobId) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath, [join(PATHS.root, 'scripts', 'ml', 'reactor-render.py')], safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'],
    }));
    let buffer = '';
    let outputBytes = 0;
    let complete = null;
    let failure = null;
    let killTimer;
    let stopping = false;
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      entry.stop = null;
      if (err) reject(err);
      else resolve(result);
    };
    const stop = (reason) => {
      if (stopping || settled) return;
      stopping = true;
      failure ||= new Error(reason);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      killTimer.unref?.();
    };
    entry.stop = stop;
    const timeout = setTimeout(() => stop('Reactor render timed out'), REACTOR_RENDER_TIMEOUT_MS);
    timeout.unref?.();
    const countOutput = (chunk) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > 1024 * 1024) stop('Reactor renderer exceeded its output limit');
    };
    child.stdout.on('data', (chunk) => {
      countOutput(chunk);
      if (failure) return;
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (isClipAccepted(message)) entry.clipAccepted = true;
          if (message.type === 'error' && message.code === 'CLIP_REJECTED') {
            entry.clipAccepted = false;
            failure = new Error('Reactor rejected the clip');
          }
          if (message.type === 'complete' && typeof message.clipId === 'string' && Number.isFinite(message.seconds)) complete = message;
          if (message.type === 'error' && message.code === 'INVALID_FRAME_BUFFER') failure = new Error('Reactor supplied an invalid video frame buffer; expected width × height × 4 bytes');
          if (message.type === 'error' && PHASES_BEFORE_SUBMIT.includes(message.phase) && /timeout/i.test(message.errorType)) {
            // Worded so that isUncertainRenderError does not take it for a render that may be billed.
            failure = new Error(`Reactor did not ${message.phase === 'connecting' ? 'connect' : 'answer'} in time, before any clip was submitted; check provider availability and network access, then retry`);
          }
          if (message.type === 'error' && message.httpStatus === 402) {
            failure = new Error('Reactor requires payment or additional credits (HTTP 402). Check the Reactor account balance before resuming.');
          }
          if (!failure && message.type === 'error' && message.phase === 'connecting' && /^[A-Za-z]+$/.test(message.errorType)) {
            const status = Number.isInteger(message.httpStatus) && message.httpStatus >= 400 && message.httpStatus <= 599
              ? `; HTTP ${message.httpStatus}` : '';
            failure = new Error(`Reactor session connection failed (${message.errorType}${status}) before any clip was submitted; check the provider account and model availability before retrying`);
          }
          if (!failure && message.type === 'error' && /^[a-z]+$/.test(message.phase) && /^[A-Za-z]+$/.test(message.errorType)) failure = new Error(`Reactor ${message.phase} failed (${message.errorType})`);
          if (message.type === 'status') {
            if (typeof message.message === 'string' && /^Captured [0-9.]+ of [0-9.]+ frames; audio=(True|False)$/.test(message.message)) console.log(`🎬 ${message.message}`);
            emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.RENDER, 'Reactor session rendering…');
          }
        } catch {
          stop('Reactor renderer returned malformed output');
        }
      }
    });
    // SDK diagnostics can contain credentials or local paths. Bound and discard them.
    child.stderr.on('data', countOutput);
    child.stdin.on('error', () => stop('Could not send request to Reactor renderer'));
    child.on('error', () => {
      failure ||= new Error('Could not start Reactor renderer; retry the render to verify its runtime');
      if (!child.pid) finish(failure);
    });
    child.on('close', (code) => {
      if (failure || code !== 0 || !complete) finish(failure || new Error('Reactor renderer failed before completing a clip; check the installed SDK runtime'));
      else finish(null, complete);
    });
    child.stdin.end(JSON.stringify(input));
    if (entry.aborted) stop('Canceled');
  });
}

export const generateVideo = (params) => preparations.run(params, generateVideoPrepared);

async function generateVideoPrepared({
  settings, prompt = '',
  continueFromClipId, seconds, seed, aspect,
  sourceImagePath = null, uploadedTempPath = null, uploadedTempPaths = [],
  jobId: providedJobId = null,
}) {
  const request = validateReactorRequest({ prompt, continueFromClipId, sourceImagePath, seconds, seed, aspect });
  await ensureDir(PATHS.videos);
  const renderStartedAtMs = Date.now();

  if (!prompt?.trim()) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // The reactor API key stays server-side: re-resolve live settings here
  // (mirrors videoGen/fal.js's precedent) rather than threading the secret
  // through job.params, where it would sit in plaintext in media-jobs.json.
  const effectiveSettings = settings || await getSettings().catch(() => null);
  const apiKey = resolveReactorApiKey(effectiveSettings);
  if (!apiKey) {
    throw new ServerError('No reactor.inc API key configured — set it in Settings → Credentials or the REACTOR_API_KEY env var', { status: 400, code: 'REACTOR_NOT_CONFIGURED' });
  }

  const jobId = providedJobId || randomUUID();
  const filename = `${jobId}.mp4`;

  const meta = {
    id: jobId,
    prompt: prompt.trim(),
    modelId: `reactor:${REACTOR_MODEL_ID}`,
    ...(continueFromClipId ? { continueFromClipId } : {}),
    ...(seconds ? { seconds } : {}),
    ...(request.seed != null ? { seed: request.seed } : {}),
    filename,
    createdAt: new Date().toISOString(),
    mode: sourceImagePath ? 'image' : 'text',
    ...(sourceImagePath ? { sourceImageFile: basename(sourceImagePath) } : {}),
  };
  const job = { ...meta, clients: [], status: 'running', renderStartedAtMs };
  jobs.set(jobId, job);

  console.log(`🎬 Generating video [${jobId.slice(0, 8)}] reactor (${REACTOR_MODEL_ID})`);
  videoGenEvents.emit('started', { generationId: jobId, totalSteps: 1, ...meta });
  activeJobs.set(jobId, { ...meta, generationId: jobId, totalSteps: 1, step: 0, progress: 0 });
  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Preparing Reactor runtime…');

  runReactorVideo(job, jobId, {
    apiKey, ...request, sourceImagePath, uploadedTempPath, uploadedTempPaths, filename, meta,
  }).catch((err) => {
    console.error(`❌ reactor video run failed [${jobId.slice(0, 8)}]: ${err?.message}`);
  });

  return {
    jobId, filename, path: `/data/videos/${filename}`, generationId: jobId,
    mode: 'reactor',
    status: 'running',
  };
}

async function runReactorVideo(job, jobId, {
  apiKey, prompt, seconds, seed, aspect, continueFromClipId, sourceImagePath, uploadedTempPath = null, uploadedTempPaths = [], filename, meta,
}) {
  const entry = { aborted: false, finalizing: false, clipAccepted: false, stop: null };
  entry.aborted = preparations.take(jobId);
  activeRequests.set(jobId, entry);
  // Declared outside the try so the finally can still delete a fitted frame
  // whose render failed after it was written.
  let frame = { aspect, canvas: reactorCanvas(aspect), framePath: sourceImagePath, fittedPath: null };
  let stage;
  try {
    stage = await createVideoOutputStage(jobId, filename);
    const outputPath = stage.path;
    // Resolved before the token is minted, so a starting frame PortOS could not
    // fit costs nothing on the reactor side.
    frame = await prepareReactorStartingFrame(sourceImagePath, aspect, outputPath);
    if (entry.aborted) return finalizeCanceled(job, jobId);
    // The shared install may finish for another job after this one is canceled.
    // Cancellation stops this job immediately, without opening a paid session.
    const pythonPath = await new Promise((resolve, reject) => {
      entry.stop = () => reject(new Error('Canceled'));
      ensureReactorRuntime().then(resolve, reject);
      if (entry.aborted) entry.stop();
    });
    entry.stop = null;
    if (entry.aborted) return finalizeCanceled(job, jobId);
    emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Minting reactor.inc session…');
    const { jwt } = await mintReactorToken(apiKey);
    if (entry.aborted) return finalizeCanceled(job, jobId);
    const result = await captureClip(entry, {
      jwt, prompt, seconds, seed, continueFromClipId, aspect: frame.aspect, sourceImagePath: frame.framePath, outputPath,
    }, pythonPath, job, jobId);
    if (entry.aborted) return finalizeCanceled(job, jobId);
    const output = await stat(outputPath).catch(() => null);
    if (!output?.isFile() || !output.size) throw new Error('Reactor completed without a playable output file');
    const samples = await extractEvaluationFrames(outputPath, `${jobId}-capture`, 5);
    try {
      const verdicts = await Promise.all(samples.map((name) => describeFrameStats(join(PATHS.videoThumbnails, name))));
      if (verdicts.length && verdicts.every(isDegenerateFrame)) {
        throw new Error(`Reactor streamed ${result.frames ?? Math.round(result.seconds * 24)} frames but every sampled frame was blank`);
      }
    } finally {
      await Promise.all(samples.map((name) => {
        const p = join(PATHS.videoThumbnails, name);
        return rm(p, { force: true }).catch((err) => { console.log(`⚠️ Reactor cleanup: could not remove sample frame ${basename(p)} (${err.code})`); });
      }));
    }
    if (entry.aborted) return finalizeCanceled(job, jobId);
    // Durable publication owns the output from this point until it settles.
    // No await may separate the last cancellation check from this boundary.
    entry.finalizing = true;
    await finalizeGeneratedVideo({ job, jobId, outputPath: join(PATHS.videos, filename), stagedPath: outputPath, filename, meta: { ...meta, aspect: frame.aspect, width: frame.canvas.width, height: frame.canvas.height, clipId: result.clipId, seconds: result.seconds, durationSec: result.seconds }, actualSeed: seed ?? null, mutateHistory: mutateVideoHistory, publication: entry });
    closeJobAfterDelay(jobs, jobId);
  } catch (err) {
    if (stage && !entry.committed) await rm(stage.path, { force: true }).catch((cleanupError) => { console.log(`⚠️ Reactor cleanup: could not remove failed output ${basename(stage.path)} (${cleanupError.code})`); });
    // A continuation names a clip reactor rendered in an EARLIER session, and
    // reactor decides whether it still holds it. Say so on the failure rather
    // than leaving the user re-reading a prompt that was never the problem.
    const continuationHint = continueFromClipId && !entry.clipAccepted
      ? ' — reactor may no longer hold that clip; clear "Continue from clip" and render fresh, or start from an image'
      : '';
    const reason = `Reactor video generation failed: ${err?.message || 'unknown error'}${continuationHint}`;
    finalizeJobFailure(job, jobId, null, entry.aborted ? 'Canceled' : entry.clipAccepted ? withAccountHint(reason, {}, 'Reactor') : reason, { force: true });
  } finally {
    if (stage) await rm(`${stage.path}.capture`, { recursive: true, force: true }).catch((err) => { console.log(`⚠️ Reactor cleanup: could not remove capture dir ${basename(`${stage.path}.capture`)} (${err.code})`); });
    if (frame.fittedPath) await rm(frame.fittedPath, { force: true }).catch((err) => { console.log(`⚠️ Reactor cleanup: could not remove fitted frame ${basename(frame.fittedPath)} (${err.code})`); });
    await stage?.cleanup();
    for (const path of new Set([uploadedTempPath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])])) {
      if (!path || !isStagedUpload(path)) continue;
      await unlink(path).catch((err) => {
        if (err.code !== 'ENOENT') console.log(`⚠️ Reactor cleanup: could not remove staged upload ${basename(path)} (${err.code})`);
      });
    }
    activeRequests.delete(jobId);
    activeJobs.delete(jobId);
  }
}

const finalizeJobFailure = createJobFailureFinalizer({
  jobs,
  activeJobs,
  activeSlots: activeRequests,
  label: 'reactor video generation',
  events: videoGenEvents,
});
const finalizeCanceled = finalizeJobFailure.canceled;

// Test-only handles.
export const _internals = { validateRequest: validateReactorRequest };

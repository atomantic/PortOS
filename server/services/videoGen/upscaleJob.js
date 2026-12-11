/**
 * Generative video upscale — the media-job lifecycle (#6511).
 *
 * The Lanczos pass is an inline ffmpeg filter, so `upscaleVideo.js` runs it
 * during the request. A generative pass is a multi-minute GPU render, so it
 * goes through `mediaJobQueue` instead: `enqueueLtxUpscale` validates and
 * queues, `runVideoUpscale` is what the queue worker invokes, and `cancel` is
 * the hook `cancelJob` reaches through `getGenModuleForJob`.
 *
 * Two contracts govern everything here:
 *
 *  - **The source is never touched.** Cancellation, a probe failure, a render
 *    failure and a mux failure all leave the source clip and its history row
 *    byte-identical and remove every partial output. That mirrors the Lanczos
 *    path's copy-then-transform shape: the deliverable is a NEW file and a NEW
 *    history row, or it does not exist at all.
 *  - **Local only.** `LTX_UPSCALE_JOB_KIND` is deliberately absent from the
 *    federation layer's kind maps, so the source video cannot be offered to a
 *    peer. See the privacy rules in AGENTS.md.
 */

import { existsSync } from 'fs';
import { randomUUID, randomInt } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createLineReader } from '../../lib/streamLines.js';
import { spawnDetached } from '../../lib/detachedSpawn.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { withGrokUnifiedPath } from '../../lib/grokUnifiedRuntime.js';
import { stripDebugMallocEnv, withoutServerSecretsEnv, withTorchCompilerCacheEnv } from '../../lib/processEnv.js';
import { PYTHON_NOISE_RE } from '../../lib/sseUtils.js';
import { resolveIcLoraWeightByKey } from '../../lib/icLoraWeights.js';
import { hfChildEnv } from '../hfToken.js';
import { createDerivedJobRunner } from '../mediaJobQueue/derivedJobRunner.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { videoGenEvents } from './events.js';
import {
  RUNTIME_LINE_PREFIX, parseRuntimeFingerprintLine, formatRuntimeFingerprint,
  LORA_STRATEGY_LINE_PREFIX, parseLoraStrategyLine,
} from './generateVideoHelpers.js';
import { getHistoryItem } from './history.js';
import {
  publishUpscaledVideo, removeOwnedUpscaleFile, resolveQueuedUpscaleSource, resolveUpscaleMusicVideo,
} from './upscaleJobHelpers.js';
import { buildArgs } from './renderArgs.js';
import { runtimeIsCacheOnly, runtimeNeedsProcessGroupKill } from './runtimes.js';
import { padSourceForUpscale, finalizeUpscaleOutput } from './upscaleFfmpeg.js';
import { planUpscaleHistoryItem } from './upscaleVideo.js';
import { ltxUpscaleAdapterBlocker, upscalePlanBlocker } from './upscalePlanBlocker.js';
import {
  LTX_UPSCALE_JOB_KIND, LTX_UPSCALE_WEIGHT_KEY, UPSCALE_SCALE,
  ltxAlignmentIsNoop,
} from './upscalePlan.js';

const MAX_SEED = 2 ** 32 - 1;
const STAGE_RE = /^STAGE:\s*(\S+)\s*(.*)$/;
// Both runners emit these once, before the pipeline loads: the runtime
// fingerprint (parsed by the same helper the render path uses) and the
// adapter's `reference_downscale_factor` read off the weight. They are
// provenance, so they are captured here and written onto the history row —
// a render can then be tied to the exact ltx/mlx/torch + chip stack and the
// factor it enforced, the way a plain render's row carries `runtime`.
const REFERENCE_DOWNSCALE_RE = /^UPSCALE_REFERENCE_DOWNSCALE:\s*(\d+)\s*$/;
const STDERR_TAIL_LINES = 20;

// Same suffix convention the Lanczos pass uses, so the gallery reads
// "<original prompt> (2×)" whichever method produced the row.
const upscaledPrompt = (prompt) => (prompt ? `${prompt} (2×)` : '(upscaled 2×)');

/**
 * Validate an upscale request and queue it. Everything that can be known
 * before a GPU is committed is checked HERE — an unsupported/uninstalled
 * runtime, a missing adapter, a missing base checkpoint, and a source the model
 * grid cannot take without losing duration — so a refusal is an immediate
 * 4xx/501 rather than a job that fails minutes later.
 */
export async function enqueueLtxUpscale(historyId, attribution = {}) {
  const plan = await planUpscaleHistoryItem(historyId, { method: 'ltx' });
  const blocker = upscalePlanBlocker(plan);
  if (blocker) throw new ServerError(blocker.message, { status: blocker.status, code: blocker.code });
  // Resolve the adapter path cache-only after planning in case the weight was removed.
  const adapter = await resolveIcLoraWeightByKey(LTX_UPSCALE_WEIGHT_KEY);
  if (!adapter?.path) {
    const missing = ltxUpscaleAdapterBlocker(plan.adapter);
    throw new ServerError(missing.message, { status: missing.status, code: missing.code });
  }
  // The plan exposes geometry and capability, while the row carries filename and attribution.
  const item = await getHistoryItem(plan.id);
  if (!item) throw new ServerError('Video not found', { status: 404, code: 'NOT_FOUND' });
  return enqueueJob({
    kind: LTX_UPSCALE_JOB_KIND,
    params: {
      historyId: plan.id,
      ...resolveUpscaleMusicVideo(item, attribution),
      // The FILENAME, not an absolute path: job params are persisted and
      // replayed, and `runVideoUpscale` re-resolves them through `safeUnder`
      // so a hand-edited media-jobs.json cannot point the render (or the
      // audio re-mux) at a file outside data/videos.
      sourceFilename: item.filename,
      method: 'ltx',
      runtime: plan.runtime.id,
      adapterKey: plan.adapter.key,
      adapterPath: adapter.path,
      // The resolved snapshot directory, not the repo id — see the refusal above.
      baseModelPath: plan.baseModel.path,
      // Explicit, from the weight registry — the Python helper is never allowed
      // to carry its own copy of these bounds (see buildLtxUpscaleArgs).
      icMinReferences: adapter.spec.minReferences,
      icMaxReferences: adapter.spec.maxReferences,
      seed: randomInt(0, MAX_SEED + 1),
      source: plan.source,
      alignment: plan.alignment,
      target: plan.target,
      // Projected by sanitizeJob, so the Render Queue names what is being
      // upscaled instead of showing an unlabeled row.
      prompt: upscaledPrompt(item.prompt),
      width: plan.target.width,
      height: plan.target.height,
      numFrames: plan.target.frameCount,
      fps: plan.source.fps,
    },
  });
}

// Build the child env for the upscale runner, mirroring the render path: no
// inherited PYTHONPATH (the venv owns its site-packages), unbuffered stdio so
// STAGE lines reach the watchdog as they happen, and no ambient HF credential
// for a cache-only runtime that must never reach the network.
const upscaleChildEnv = async (runtime) => {
  const cacheOnly = runtimeIsCacheOnly(runtime);
  const env = cacheOnly
    ? withTorchCompilerCacheEnv(stripDebugMallocEnv(withGrokUnifiedPath(withoutServerSecretsEnv(process.env))))
    : await hfChildEnv();
  delete env.PYTHONPATH;
  env.PYTHONUNBUFFERED = '1';
  if (cacheOnly) {
    delete env.HF_TOKEN;
    delete env.HUGGING_FACE_HUB_TOKEN;
    env.HF_HUB_DISABLE_IMPLICIT_TOKEN = '1';
    env.HF_HUB_OFFLINE = '1';
    env.TRANSFORMERS_OFFLINE = '1';
  }
  return env;
};

/**
 * Spawn the upscale runner and settle when it exits.
 *
 * Resolves `{ ok }` rather than rejecting so every terminal path in
 * `runVideoUpscale` converges on the same cleanup. Non-noise child output is
 * forwarded as `activity` so the queue's idle watchdog measures real silence,
 * and `STAGE:` markers become status frames the UI can name.
 */
const runUpscaleChild = async ({ jobId, bin, args, runtime, signal }) => {
  // A cancel that landed while the alignment pass was still running has no
  // child to kill yet, so it is honored HERE rather than letting the runner
  // start and burn a GPU on work nobody is waiting for.
  if (signal.aborted) return { ok: false, reason: 'canceled before the runner started' };
  const proc = await spawnDetached(bin, args, {
    env: await upscaleChildEnv(runtime),
    controlDir: join(PATHS.videos, '.detached', jobId),
    cleanup: true,
    killProcessGroup: runtimeNeedsProcessGroupKill(runtime),
  });
  const stderrTail = [];
  const provenance = { runtime: null, referenceDownscale: null, loraStrategy: null };
  const onLine = (line, isStderr) => {
    const text = String(line).trim();
    if (!text || PYTHON_NOISE_RE.test(text)) return;
    if (isStderr) {
      stderrTail.push(text);
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
    }
    videoGenEvents.emit('activity', { generationId: jobId });
    if (text.startsWith(RUNTIME_LINE_PREFIX)) {
      // A malformed payload stays in the stderr tail rather than becoming a
      // half-parsed fingerprint on the row.
      const fp = parseRuntimeFingerprintLine(text);
      if (!fp) return;
      provenance.runtime = fp;
      console.log(`🏷️ runtime [${jobId.slice(0, 8)}] ${formatRuntimeFingerprint(fp) || '?'}`);
      return;
    }
    if (text.startsWith(LORA_STRATEGY_LINE_PREFIX)) {
      const report = parseLoraStrategyLine(text);
      if (report) provenance.loraStrategy = report;
      return;
    }
    const downscale = REFERENCE_DOWNSCALE_RE.exec(text);
    if (downscale) {
      provenance.referenceDownscale = Number(downscale[1]);
      return;
    }
    const stage = STAGE_RE.exec(text);
    if (stage) {
      videoGenEvents.emit('status', { generationId: jobId, phase: stage[1], message: stage[2] || stage[1] });
    }
  };
  const outReader = createLineReader((l) => onLine(l, false));
  const errReader = createLineReader((l) => onLine(l, true));
  proc.stdout.on('data', (c) => outReader.push(c));
  proc.stderr.on('data', (c) => errReader.push(c));
  return new Promise((resolve) => {
    let settled = false;
    let processError;
    const stopChild = () => {
      try {
        killWithEscalation(proc, { label: 'video upscale child', stillRunning: () => !settled });
      } catch (err) {
        console.error(`❌ Could not stop video upscale child [${jobId.slice(0, 8)}]: ${err.message}`);
      }
    };
    const settle = (result) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', stopChild);
      outReader.flush();
      errReader.flush();
      resolve(result);
    };
    proc.on('error', (err) => {
      processError = err;
      if (!proc.pid) settle({ ok: false, reason: `spawn failed: ${err.message}` });
    });
    proc.on('close', (code, exitSignal) => {
      if (processError) { settle({ ok: false, reason: `upscale process failed: ${processError.message}` }); return; }
      if (code === 0) { settle({ ok: true, ...provenance }); return; }
      const tail = stderrTail.slice(-4).join(' | ');
      const how = exitSignal ? `killed (${exitSignal})` : `exit ${code}`;
      settle({ ok: false, reason: tail ? `upscale runner ${how}: ${tail}` : `upscale runner ${how}` });
    });
    // The abort may have arrived while the detached child was starting.
    if (signal.aborted) stopChild();
    else signal.addEventListener('abort', stopChild, { once: true });
  });
};

async function upscaleVideo({
  jobId, signal, params: {
    historyId, sourceFilename, runtime, adapterPath, adapterKey, baseModelPath,
    icMinReferences, icMaxReferences, seed, source, alignment, target, musicVideo,
  },
}) {
  const renderStartedAtMs = Date.now();
  // Every path this run might create, so a failure at ANY step removes all of
  // them. The source clip is never in this list.
  const scratch = [];
  let unpublishedPath = null;
  try {
    const { item, sourcePath } = await resolveQueuedUpscaleSource(historyId, sourceFilename);

    console.log(`🔍 Upscaling video [${historyId.slice(0, 8)}] on ${runtime}: ${source.width}×${source.height} → ${target.width}×${target.height}`);

    // Apply exactly #6509's plan: pad to the grid, never crop, never trim. A
    // conforming source skips the pass entirely and is READ in place.
    let referencePath = sourcePath;
    if (!ltxAlignmentIsNoop(alignment)) {
      referencePath = join(tmpdir(), `portos-upscale-src-${jobId}.mp4`);
      scratch.push(referencePath);
      const padded = await padSourceForUpscale(sourcePath, referencePath, {
        width: alignment.paddedSource.width,
        height: alignment.paddedSource.height,
        padFrames: alignment.padFrames,
        fps: source.fps,
        signal,
      });
      if (!padded.ok) {
        throw new ServerError(`Failed to align the source clip: ${padded.reason}`, { status: 500, code: 'UPSCALE_ALIGN_FAILED' });
      }
    }

    const renderPath = join(tmpdir(), `portos-upscale-out-${jobId}.mp4`);
    scratch.push(renderPath);
    const { bin, args } = await buildArgs({
      upscale: {
        runtime,
        sourceVideoPath: referencePath,
        baseModelPath,
        icLoraWeightPath: adapterPath,
        icMinReferences,
        icMaxReferences,
        width: target.width,
        height: target.height,
        numFrames: target.frameCount,
        fps: source.fps,
        seed,
      },
      outputPath: renderPath,
    });
    const rendered = await runUpscaleChild({ jobId, bin, args, runtime, signal });
    if (!rendered.ok) {
      throw new ServerError(rendered.reason, { status: 500, code: 'UPSCALE_RENDER_FAILED' });
    }
    if (signal.aborted) {
      throw new ServerError('Upscale canceled', { status: 499, code: 'UPSCALE_CANCELED' });
    }
    if (!existsSync(renderPath)) {
      throw new ServerError('The upscale runner exited cleanly but wrote no video.', { status: 500, code: 'UPSCALE_RENDER_FAILED' });
    }

    // Crop the alignment padding back off, trim the cloned tail frames, and
    // re-mux the ORIGINAL clip's audio at offset zero. A source with no audio
    // track yields a silent deliverable, not a failure.
    const newId = randomUUID();
    const newFilename = `${newId}.mp4`;
    const deliverablePath = join(PATHS.videos, newFilename);
    unpublishedPath = deliverablePath;
    const finalized = await finalizeUpscaleOutput(renderPath, deliverablePath, {
      width: source.width * UPSCALE_SCALE,
      height: source.height * UPSCALE_SCALE,
      frameCount: source.frameCount,
      audioSourcePath: sourcePath,
      signal,
    });
    if (!finalized.ok) {
      throw new ServerError(`Failed to finish the upscaled clip: ${finalized.reason}`, { status: 500, code: 'UPSCALE_MUX_FAILED' });
    }

    unpublishedPath = null;
    return await publishUpscaledVideo({
      jobId, newId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
      isCanceled: () => signal.aborted,
      buildFields: measured => ({
        width: measured.width ?? source.width * UPSCALE_SCALE,
        height: measured.height ?? source.height * UPSCALE_SCALE,
        fps: measured.fps ?? source.fps,
        numFrames: measured.frameCount ?? source.frameCount,
        seed,
        upscaleMethod: 'ltx',
        upscaleRuntime: runtime,
        upscaleAdapter: adapterKey,
        // Runner-reported provenance stays absent when the runner did not report it.
        ...(rendered.referenceDownscale !== null ? { upscaleReferenceDownscale: rendered.referenceDownscale } : {}),
        ...(rendered.runtime ? { runtime: rendered.runtime } : {}),
        ...(rendered.loraStrategy ? { loraStrategyApplied: rendered.loraStrategy } : {}),
        upscaleAlignment: {
          padWidth: alignment.padWidth,
          padHeight: alignment.padHeight,
          padFrames: alignment.padFrames,
          trimFrames: alignment.trimFrames,
        },
        prompt: upscaledPrompt(item.prompt),
      }),
      formatSuccessLog: row => `✅ Upscaled [${newId.slice(0, 8)}]: ${newFilename} (${row.width}×${row.height}, ${Math.round((row.renderMs ?? 0) / 1000)}s)`,
    });
  } catch (err) {
    await removeOwnedUpscaleFile(jobId, unpublishedPath);
    throw err;
  } finally {
    for (const path of scratch) await removeOwnedUpscaleFile(jobId, path);
  }
}

const runner = createDerivedJobRunner({
  label: 'Video upscale',
  events: videoGenEvents,
  started: (id, { historyId, runtime, target, source, seed }) => ({
    id,
    upscaledFrom: historyId,
    upscaleMethod: 'ltx',
    upscaleRuntime: runtime,
    width: target?.width,
    height: target?.height,
    numFrames: target?.frameCount,
    fps: source?.fps,
    seed,
    etaMs: null,
  }),
  run: upscaleVideo,
});

export const { cancel } = runner;
export const runVideoUpscale = ({ jobId, ...params }) => runner.start(jobId, params);

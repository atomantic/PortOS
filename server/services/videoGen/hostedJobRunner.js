/**
 * Job lifecycle shared by the hosted video adapters (fal.ai, Runway, Higgsfield, Google, Gemini web).
 *
 * Adds the video half of the contract to `lib/hostedJobRunner.js`: job start,
 * and per run the staged-input cleanup, failure and publication paths.
 * Adapters keep request building, polling and result mapping (#16098).
 */

import { unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { probeVideoGeometry } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { providerFailureEvidence } from '../../lib/provider/providerFailureEvidence.js';
import { isResultGone } from '../../lib/provider/remoteResultRead.js';
import { unsavedResultReason, withAccountHint } from '../../lib/provider/remoteMediaJobPoll.js';
import { createHostedJobRunner } from '../../lib/hostedJobRunner.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { broadcastSse, closeJobAfterDelay } from '../../lib/sseUtils.js';
import { videoGenEvents } from './events.js';
import { requestedVideoSpec } from '../../lib/video/deliveryShortfall.js';
import { CLOUD_RENDER_PHASE, emitCloudRenderStatus, finalizeGeneratedVideo } from './generateVideoHelpers.js';
import { createVideoOutputStage } from './videoOutputStage.js';
import { getHistoryItem, mutateVideoHistory } from './history.js';

// Only the queue's own staged copies are removed; a gallery pick is never touched.
export const isStagedUpload = (path) => {
  const rel = relative(PATHS.uploads, resolve(path));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
};

const markUnsettled = (jobId) => {
  maintenance.markCurrentUnsettled();
  maintenance.markResourceUnsettled('media', jobId);
};

export const CHECK_AGAIN = 'Retry in the Render Queue checks this render again and does not pay for a new one';

const defaultFailure = (provider) => (err) => ({
  reason: `${provider} video generation failed: ${err?.message || err}`,
  code: err instanceof ServerError ? err.code : undefined,
});

/**
 * `provider` names the backend in user-facing text ("Submitting to fal.ai…",
 * or `submitMessage`), `logName` in logs. `cancelRemote(entry)` stops a billed
 * remote request on cancel; `abandonRemote(entry)` (default: the same) runs on
 * an unanticipated failure — Google cannot cancel a Veo operation, so it only
 * marks the spend unsettled. `failureReason(err)` maps a run's error to the
 * job's `{ reason, code }`.
 */
export function createHostedVideoJobRunner({
  mode, provider, logName = provider, cancelRemote = null, abandonRemote = cancelRemote,
  submitMessage = `Submitting to ${provider}…`, failureReason = defaultFailure(provider),
}) {
  const runner = createHostedJobRunner({ name: `videoGen/${mode}`, label: `${logName} video generation`, events: videoGenEvents, cancelRemote });
  const { jobs, activeJobs, activeRequests, finalizeJobFailure, finalizeCanceled } = runner;

  /** Register the job and launch the paid `run(job)` out-of-band; returns the descriptor clients attach SSE to. */
  const start = ({ meta, renderStartedAtMs, logDetail, run }) => {
    const { id: jobId, filename } = meta;
    const job = { ...meta, clients: [], status: 'running', renderStartedAtMs };
    jobs.set(jobId, job);
    console.log(`🎬 Generating video [${jobId.slice(0, 8)}] ${logName} (${logDetail})`);
    videoGenEvents.emit('started', { generationId: jobId, totalSteps: 1, ...meta });
    activeJobs.set(jobId, { ...meta, generationId: jobId, totalSteps: 1, step: 0, progress: 0 });
    emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, submitMessage);
    run(job).catch((err) => console.error(`❌ video gen: ${logName} video run failed [${jobId.slice(0, 8)}]: ${err?.message}`));
    return { jobId, filename, path: `/data/videos/${filename}`, generationId: jobId, mode, status: 'running' };
  };

  /**
   * Install the render handle (synchronously, at the submit handoff) and return
   * the run's terminal paths. `inputs` are the queue-owned staged files the job
   * removes on every terminal path.
   */
  const begin = (job, entry, { inputs = [] } = {}) => {
    const jobId = job.id;
    const outputPath = join(PATHS.videos, job.filename);
    runner.track(jobId, entry);
    let stage;
    const stageOutput = async () => {
      stage ??= await createVideoOutputStage(jobId, job.filename);
      return stage.path;
    };
    // One cleanup attempt for every terminal path: a publication error can
    // reach the catch after the success path already settled the inputs.
    let inputCleanup;
    const settleInputs = () => (inputCleanup ??= (async () => {
      for (const path of new Set(inputs)) {
        if (!path || !isStagedUpload(path)) continue;
        await unlink(path).catch((error) => {
          if (error.code === 'ENOENT') return;
          markUnsettled(jobId);
          console.error(`❌ video gen: ${logName} staged-input cleanup failed [${jobId.slice(0, 8)}]: ${error.message}`);
        });
      }
    })());

    const finishFailure = async (reason, code, evidence) => {
      await stage?.cleanup();
      await settleInputs();
      if (entry.aborted) return finalizeCanceled(job, jobId);
      // The provider never said that the accepted render failed: the queue keeps the request for another check.
      const open = entry.canCheckAgain === true && entry.outcomeUnknown === true;
      return finalizeJobFailure(job, jobId, null, open ? `${reason}. ${CHECK_AGAIN}` : reason, {
        force: true, code, evidence: open ? { ...evidence, remoteRequestOpen: true } : evidence,
      });
    };

    /**
     * The provider accepted the request. `request` holds the ids and URLs that the entry polls and cancels with,
     * `finish` what the adapter's `collect` needs besides `meta`. Both are saved with the queue job.
     */
    const markSubmitted = (request, { meta, finish = {} } = {}) => {
      if (!request) return runner.markSubmitted(job);
      Object.assign(entry, request, { canCheckAgain: true });
      return runner.markSubmitted(job, { request, meta, finish });
    };

    /**
     * Write the delivered MP4, record its measured geometry (the Music Video
     * renderer trims every clip by its measured length) and publish it. A cancel
     * at any await keeps the take out of history. Resolves `true` once published.
     * Without `buffer`, the driver already wrote the MP4 to its private stage (and a
     * cancel may have stopped it before it did).
     */
    const publish = async ({ buffer, meta, actualSeed = null, onMeasured }) => {
      const discardIfCanceled = async () => {
        if (!entry.aborted) return false;
        await finishFailure('Canceled');
        return true;
      };
      const stagedPath = await stageOutput();
      if (buffer) await writeFile(stagedPath, buffer);
      if (await discardIfCanceled()) return false;
      // The measured size overwrites width/height in the history entry; keep what was asked beside it.
      const requested = requestedVideoSpec(meta);
      const measured = (await probeVideoGeometry(stagedPath)) || {};
      onMeasured?.(measured);
      await settleInputs();
      if (await discardIfCanceled()) return false;
      activeRequests.delete(jobId);
      activeJobs.delete(jobId);
      await finalizeGeneratedVideo({ job, jobId, outputPath, stagedPath, filename: meta.filename, meta: { ...meta, ...measured, ...(requested ? { requested } : {}) }, measured, actualSeed, mutateHistory: mutateVideoHistory });
      await stage.cleanup();
      closeJobAfterDelay(jobs, jobId);
      return true;
    };

    /**
     * The run's catch tail. A failure after the durable commit never removes the
     * committed bytes; before it, only this fresh output is cleaned. The remote
     * request may still be queued or running, so it is canceled (the transports
     * no-op once it is terminal or before a submit, #8340).
     */
    const fail = async (err) => {
      if (abandonRemote) await abandonRemote(entry);
      // A file can be missing for a moment right after the render ends, so only a later check settles the request.
      if (entry.continued && isResultGone(err)) {
        const reason = unsavedResultReason(`${provider} no longer has this clip: ${err.message}`, err, entry, provider);
        return finishFailure(`${reason}. Retry renders it again at the normal price`);
      }
      // Reading an existing result failed here, unless the error is the provider's own verdict.
      if (!err?.renderFailed && !err?.noResult) entry.outcomeUnknown = true;
      const { reason, code } = failureReason(err);
      return finishFailure(unsavedResultReason(reason, err, entry, provider), code, providerFailureEvidence(err));
    };

    return { entry, stageOutput, finishFailure, publish, fail, markSubmitted };
  };

  /** Continue a request that the provider accepted before a restart (`params.remoteRequest`): collect it, never submit. */
  const resume = async (params, { openEntry, collect }) => {
    const { jobId, remoteRequest: { request, meta, finish = {} }, uploadedTempPath, audioFilePath, uploadedTempPaths } = params;
    const entry = await openEntry(params).catch((err) => {
      throw new ServerError(`${withAccountHint(err.message, request, provider)}. ${CHECK_AGAIN}`, { status: err.status, code: err.code });
    });
    Object.assign(entry, request, { canCheckAgain: true, continued: true });
    return start({
      // No render time: the time PortOS was down would spoil the estimates that are made from it.
      meta, renderStartedAtMs: null, logDetail: 'continuing an accepted request',
      run: async (job) => {
        const run = begin(job, entry, { inputs: [uploadedTempPath, audioFilePath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])] });
        try {
          // The take can be in the history already: the restart hit between that write and the queue's.
          const saved = await getHistoryItem(jobId);
          if (saved) return finishSaved(job, saved);
          if (params.cancelRequested) runner.cancel(jobId);
          return await collect(job, run, { meta, finish });
        } catch (err) {
          return run.fail(err);
        }
      },
    });
  };

  const finishSaved = (job, { filename, thumbnail = null, firstFrameFile }) => {
    const path = `/data/videos/${filename}`;
    activeRequests.delete(job.id);
    activeJobs.delete(job.id);
    job.status = 'complete';
    broadcastSse(job, { type: 'complete', result: { filename, thumbnail, path } });
    videoGenEvents.emit('completed', { generationId: job.id, filename, path, thumbnail, ...(firstFrameFile ? { firstFrameFile } : {}) });
    closeJobAfterDelay(jobs, job.id);
  };

  /**
   * An adapter's `generateVideo`. `prepare(params)` validates and starts a new render; `openEntry(params)` makes the
   * request entry with the live credential; `collect(job, run, { meta, finish })` polls, downloads and publishes.
   */
  const createGenerate = ({ prepare, openEntry, collect }) => (params) => runner.prepare(params, params.remoteRequest
    ? (prepared) => resume(prepared, { openEntry, collect }) : prepare);

  return { ...runner, start, begin, createGenerate };
}

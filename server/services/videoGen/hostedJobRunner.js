/**
 * Job lifecycle shared by the hosted video adapters (fal.ai, Runway, Higgsfield, Google, Gemini web).
 *
 * Adds the video half of the contract to `lib/hostedJobRunner.js`: job start,
 * and per run the staged-input cleanup, failure and publication paths.
 * Adapters keep request building, polling and result mapping (#16098).
 */

import { unlink, writeFile } from 'fs/promises';
import { isAbsolute, join, relative, resolve } from 'path';
import { probeVideoGeometry } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { providerFailureEvidence } from '../../lib/provider/providerFailureEvidence.js';
import { createHostedJobRunner } from '../../lib/hostedJobRunner.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { closeJobAfterDelay } from '../../lib/sseUtils.js';
import { videoGenEvents } from './events.js';
import { requestedVideoSpec } from '../../lib/video/deliveryShortfall.js';
import { CLOUD_RENDER_PHASE, emitCloudRenderStatus, finalizeGeneratedVideo } from './generateVideoHelpers.js';
import { createVideoOutputStage } from './videoOutputStage.js';
import { mutateVideoHistory } from './history.js';

// Only the queue's own staged copies are removed; a gallery pick is never touched.
export const isStagedUpload = (path) => {
  const rel = relative(PATHS.uploads, resolve(path));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
};

const markUnsettled = (jobId) => {
  maintenance.markCurrentUnsettled();
  maintenance.markResourceUnsettled('media', jobId);
};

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

    /**
     * Stamp the moment the provider accepted the request. A job that ends failed or canceled
     * after this point was still billed, so the terminal event carries it to the spend hook (#24697).
     */
    const markSubmitted = () => { entry.remoteSubmittedAt = new Date().toISOString(); };

    const finishFailure = async (reason, code, evidence) => {
      await stage?.cleanup();
      await settleInputs();
      const submitted = entry.remoteSubmittedAt ? { remoteSubmittedAt: entry.remoteSubmittedAt } : null;
      if (entry.aborted) return finalizeCanceled(job, jobId, null, submitted);
      return finalizeJobFailure(job, jobId, null, reason, { force: true, code, evidence: { ...evidence, ...submitted } });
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
      const { reason, code } = failureReason(err);
      return finishFailure(reason, code, providerFailureEvidence(err));
    };

    return { entry, stageOutput, finishFailure, publish, fail, markSubmitted };
  };

  return { ...runner, start, begin };
}

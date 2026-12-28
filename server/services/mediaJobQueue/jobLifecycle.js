import { GROK_OUTPUT_UNAVAILABLE_CODE } from '../../lib/grok/restrictedVideo.js';
import { broadcastSse } from '../../lib/sseUtils.js';
import { submitWasRefused } from '../../lib/provider/providerFailureEvidence.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';
import { recordQuotaCooldown, recordRateLimitCooldown } from './limits.js';
import { persist, releaseStagedUploads } from './persistence.js';
import { exhaustedTransientError, isTransientFailure, planTransientRetry } from './transientRetry.js';
import { mediaJobEvents, isTopazUpscale, trackTerminalOperation, videoHolds } from './state.js';
import { loadMediaRuntimeModule } from '../bootHookRegistry.js';

// Public status remains running until the terminal outcome is durable.
// The synchronous claim is transient: neither persistence nor public job
// projections include it. Cancellation intent alone does not claim an outcome.
const hasUnclaimedRunningOutcome = (job) => job.status === 'running' && !job.terminating;

export const canReceiveProgress = (job) => hasUnclaimedRunningOutcome(job);
export const canRequestCancellation = (job) => hasUnclaimedRunningOutcome(job);

export function claimTerminalOutcome(job) {
  if (!hasUnclaimedRunningOutcome(job)) return false;
  job.terminating = true;
  return true;
}

// Keep both intent fields together: provider refusal must restore the original
// values, including an absent/legacy remote marker, without changing status.
export function snapshotCancellationIntent(job) {
  return { cancelRequested: job.cancelRequested, remoteMedia: job.params?.remoteMedia };
}

export function applyCancellationIntent(job) {
  job.cancelRequested = true;
  if (isRemoteMediaJob(job)) {
    job.params.remoteMedia = {
      ...(job.params.remoteMedia && typeof job.params.remoteMedia === 'object'
        ? job.params.remoteMedia : {}),
      cancelRequested: true,
    };
  }
}

export function restoreCancellationIntent(job, previous) {
  job.cancelRequested = previous.cancelRequested;
  if (isRemoteMediaJob(job)) job.params.remoteMedia = previous.remoteMedia;
}

// Browser startup and each CDP command have their own deadlines, but a
// multi-step finish needs an overall bound as well. Abort cooperatively and
// retain the lane until the owned browser and any publication work settle.
export const VISUAL_PROFILE_FINISH_TIMEOUT_MS = 3 * 60 * 1000;

// The highest seed every image backend accepts. A larger one is refused (Runway) or ignored (Google, Higgsfield).
const MAX_REROLL_SEED = 2_147_483_647;
const rerollSeed = (previous) => (Number.isInteger(previous) && previous >= 0 && previous < MAX_REROLL_SEED
  ? previous + 1 : Math.floor(Math.random() * MAX_REROLL_SEED));

async function verifyCompletedImage(job, result, enqueueJob, signal) {
  try {
    const { getVerifierSettings, verifyImage } = await loadMediaRuntimeModule('imageVerifier');
    const vs = await getVerifierSettings().catch(() => null);
    if (vs?.enabledForGeneration || job.params?.verifyImage === true) {
      const verification = await verifyImage({
        filename: result.filename,
        prompt: job.params?.remoteMedia?.request?.prompt ?? job.params?.reviewedReferenceRequest?.prompt ?? job.params?.prompt ?? '',
        profileId: job.params?.verificationProfileId || vs?.defaultProfileId,
        signal,
      }).catch(() => null);
      if (verification) {
        result.verification = verification;
        const maxRerolls = Number.isFinite(job.params?.maxRerolls) ? job.params.maxRerolls : (vs?.maxRerolls ?? 2);
        const rerollsDone = job.params?.verificationRerollCount || 0;
        if (verification.verdict === 'fail' && rerollsDone < maxRerolls && !signal?.aborted) {
          console.log(`⚠️ media-job [${job.id.slice(0, 8)}] verification failed: ${verification.summary}. Auto-rerolling (attempt ${rerollsDone + 1} of ${maxRerolls})...`);
          const { visualProfileSource: _source, ...rerollParams } = job.params;
          const remoteMedia = rerollParams.remoteMedia;
          const seed = rerollSeed(remoteMedia?.request?.seed ?? rerollParams.seed);
          await enqueueJob({
            kind: 'image',
            owner: job.owner,
            params: {
              ...rerollParams,
              // Re-admit the reviewed bytes into a new snapshot owned by the reroll.
              ...rerollParams.reviewedReferenceRequest,
              seed,
              ...(remoteMedia ? {
                remoteMedia: { ...remoteMedia, reconcile: false, cancelRequested: false, request: { ...remoteMedia.request, seed } },
              } : {}),
              verificationRerollCount: rerollsDone + 1,
              parentJobId: job.id,
            },
          }).catch((e) => console.error(`❌ Auto-reroll enqueue failed: ${e.message}`));
        }
      }
    }
  } catch (err) {
    console.warn(`🔍 Verification check failed on completed image job [${job.id.slice(0, 8)}]:`, err.message);
  }
}

export function createJobHandlers(job, { sseEntry, permit, terminate, requeue, enqueueJob, stopWatchdog }) {
  const handlers = {
    progress: (payload) => {
      if (!canReceiveProgress(job)) return;
      const { progress, statusMsg, etaMs } = job;
      if (payload.type === 'progress' && Number.isFinite(payload.progress)) {
        job.progress = Math.max(0, Math.min(1, payload.progress));
      }
      if (typeof payload.message === 'string' && payload.message.length > 0) {
        job.statusMsg = payload.message;
      }
      // Reloaded browsers hydrate these values from the in-memory queue.
      if (Number.isFinite(payload.etaMs)) job.etaMs = payload.etaMs;
      broadcastSse(sseEntry, payload);
      if (job.progress !== progress || job.statusMsg !== statusMsg || job.etaMs !== etaMs) {
        mediaJobEvents.emit('progress', {
          id: job.id, startedAt: job.startedAt, progress: job.progress, statusMsg: job.statusMsg, etaMs: job.etaMs,
        });
      }
    },
    // A hosted provider accepted the request (lib/hostedJobRunner.js, derivedJobRunner.js). Saved now, because a restart ends the
    // render without a terminal event and spend must still count it. `remoteRequest` lets the next process collect it.
    submitted: ({ remoteSubmittedAt, remoteRequest }) => {
      if (!canReceiveProgress(job)) return;
      job.remoteSubmittedAt = remoteSubmittedAt;
      if (remoteRequest) job.remoteRequest = remoteRequest;
      persist().catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] submit time could not be saved: ${e.message}`));
    },
    completed: (payload) => {
      const { remoteInputsDisposable, remoteRecoverySettlement, initImageFilename: _initImageFilename, referenceImageFilenames, ...result } = payload;
      const recordRefs = (j) => {
        if (Array.isArray(referenceImageFilenames)) j.referenceImageFilenames = referenceImageFilenames;
      };
      if (job.kind === 'image' && job.params?.visualProfile) {
        if (job.visualProfileFinishing || !canRequestCancellation(job)) return;
        const applyFilmFinish = !job.params.catalogAttach && !job.params.characterSheet;
        const phase = applyFilmFinish ? 'Film finishing' : 'Image metadata save';
        const controller = new AbortController();
        job.visualProfileFinishing = controller;
        const finishWatchdog = setTimeout(() => {
          controller.abort(new Error(`${phase} exceeded its 3-minute deadline`));
        }, VISUAL_PROFILE_FINISH_TIMEOUT_MS);
        finishWatchdog.unref?.();
        if (job.cancelRequested) controller.abort(new Error(`Canceled during ${phase.toLowerCase()}`));
        stopWatchdog();
        handlers.progress({ type: 'progress', progress: 0.95, message: applyFilmFinish
          ? 'Saving universe visual profile and film finish' : 'Saving image visual profile' });
        // The provider publication settles after this synchronous event.
        // Keep asynchronous post-processing under our longer-lived media owner.
        trackTerminalOperation(permit.run(async () => {
          try {
            // Retry resumes only the local finish. Persist the completed source
            // before opening a browser so a failed finish cannot buy another image.
            job.params = { ...job.params, visualProfileSource: result };
            await persist();
            controller.signal.throwIfAborted();
            const { finishVisualProfileImage } = await loadMediaRuntimeModule('finishVisualProfile');
            const finished = await finishVisualProfileImage({ result, profile: job.params.visualProfile,
              revision: job.params.visualProfileRevision, applyFilmFinish, signal: controller.signal, onCleanupFailure: () => permit.markUnsettled() });
            controller.signal.throwIfAborted();
            // The finished image is published; an abort during verification only
            // skips the reroll and must not discard it as a failed finish.
            if (finished.filename) await verifyCompletedImage(job, finished, enqueueJob, controller.signal);
            await terminate('completed', j => { recordRefs(j); j.result = finished; }, remoteInputsDisposable === true);
          } catch (error) {
            await terminate(job.cancelRequested ? 'canceled' : 'failed', j => {
              recordRefs(j);
              j.result = result;
              j.statusMsg = job.cancelRequested ? `Canceled during ${phase.toLowerCase()}; original image retained` : `${phase} failed; original image retained`;
              j.error = job.cancelRequested ? `Canceled during ${phase.toLowerCase()}; original image retained` : `${phase} failed; original image retained: ${error.message}`;
            }, remoteInputsDisposable === true);
          } finally { clearTimeout(finishWatchdog); delete job.visualProfileFinishing; }
        }).catch(e => console.error(`❌ media-job [${job.id.slice(0, 8)}] film finishing handler failed: ${e.message}`)));
        return;
      }
      // A gallery upscale already verifies its measured output. Generation
      // verification can invoke a model and reroll based on a render prompt.
      if (job.kind === 'image' && job.params?.mode !== 'realesrgan' && result?.filename) {
        if (job.verifyingImage || !canRequestCancellation(job)) return;
        // The image is already published and VLM passes emit no progress, so the
        // idle watchdog must not fail it; a bounded, cancelable controller owns the wait.
        const controller = new AbortController();
        job.verifyingImage = controller;
        const verifyTimer = setTimeout(() => {
          controller.abort(new Error('Image verification exceeded its 3-minute deadline'));
        }, VISUAL_PROFILE_FINISH_TIMEOUT_MS);
        verifyTimer.unref?.();
        if (job.cancelRequested) controller.abort(new Error('Canceled during image verification'));
        stopWatchdog();
        trackTerminalOperation(permit.run(async () => {
          try {
            await verifyCompletedImage(job, result, enqueueJob, controller.signal);
          } finally { clearTimeout(verifyTimer); delete job.verifyingImage; }
          await terminate('completed', (j) => { recordRefs(j); j.result = result; }, remoteInputsDisposable === true);
        }).catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] terminal handler failed: ${e.message}`)));
        return;
      }
      trackTerminalOperation(
        terminate('completed', (j) => { recordRefs(j); j.result = result; }, remoteInputsDisposable === true)
          .catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] terminal handler failed: ${e.message}`)),
      );
    },
    failed: (payload) => {
      if (job.visualProfileFinishing) {
        job.visualProfileFinishing.abort(new Error(payload.error || 'Image finishing interrupted'));
        return;
      }
      const recordSubmit = (j) => {
        if (typeof payload.remoteSubmittedAt === 'string') j.remoteSubmittedAt = payload.remoteSubmittedAt;
      };
      // A worker keeps the painted mask of a refused request for the next try; a job that ends here has none.
      const releaseMask = () => void releaseStagedUploads({ maskFilename: job.params?.maskFilename });
      const recordPartialOutputs = (j) => {
        recordSubmit(j);
        if (Array.isArray(payload.referenceImageFilenames)) j.referenceImageFilenames = payload.referenceImageFilenames;
        if (Array.isArray(payload.results) && payload.results.length) j.result = { ...j.result, results: payload.results };
      };
      // If cancelJob() flagged this job before the underlying gen reported
      // failure, treat the SIGTERM-induced failure as a clean cancel rather
      // than an error so /api/media-jobs?status=canceled works.
      if (job.cancelRequested && !(isTopazUpscale(job) && payload.remoteCancellationConfirmed !== true)) {
        releaseMask();
        trackTerminalOperation(
          terminate('canceled', (j) => {
            recordPartialOutputs(j);
            // Persist the reason so a late SSE reconnect after the live entry
            // is cleaned up still gets a meaningful terminal frame from the
            // archived state, rather than the generic "Canceled" fallback.
            if (j.kind === 'image' && j.params?.visualProfileSource) {
              j.result = j.params.visualProfileSource;
              j.error = 'Canceled during film finishing; original image retained';
            } else j.error = 'Canceled while running';
          }, payload.remoteInputsDisposable === true).catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] terminal handler failed: ${e.message}`)),
        );
        return;
      }
      // A busy provider that rendered nothing: back to the front of the lane,
      // which holds until the retry time (see transientRetry.js).
      const retry = planTransientRetry(job, payload);
      if (retry && requeue(retry)) return;
      if (payload.notRendered === true) releaseMask();
      // Only a render whose outcome is still open can be checked again; a settled one is retried as a new render.
      if (payload.remoteRequestOpen !== true && canReceiveProgress(job)) delete job.remoteRequest;
      trackTerminalOperation(
        terminate('failed', (j) => {
          recordPartialOutputs(j);
          j.error = exhaustedTransientError(j, payload, payload.error || 'unknown error');
          if (!j.remoteSubmittedAt && submitWasRefused(payload)) j.submitRefused = true;
          // retryMediaJob refuses a restricted render this Grok build would refuse again (#24727).
          if (payload.code === GROK_OUTPUT_UNAVAILABLE_CODE) j.errorCode = payload.code;
          // Evidence only — this job still fails through the normal terminal
          // path. What it buys is every job queued BEHIND it: they hold for the
          // provider's stated reset instead of dispatching into the same 429.
          recordQuotaCooldown(j, j.error);
          recordRateLimitCooldown(j, j.error, { ...payload, transientFailure: isTransientFailure(payload) });
          videoHolds.captureFailure(j, j.error, payload);
        }, payload.remoteInputsDisposable === true)
          .catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] terminal handler failed: ${e.message}`)),
      );
    },
  };
  return handlers;
}

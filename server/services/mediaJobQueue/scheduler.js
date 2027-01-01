/** Lane promotion, worker wakeups, and shutdown for the media queue. */

import { ServerError } from '../../lib/errorHandler.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { broadcastSse } from '../../lib/sseUtils.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';
import { jobScheduleState, jobStopBy, scheduledWaitMessage, SCHEDULED_WAIT_PATTERN, SCHEDULE_EXPIRED_ERROR } from './jobSchedule.js';
import {
  isCloudImageJob, jobLane, jobSwimlane, laneTotalLimits, getParallelLimit, getEffectiveParallelLimit, getRateLimitCooldown,
  rateLimitWaitMessage, quotaCooldownResumeAt, QUOTA_WAIT_PATTERN, quotaWaitMessage,
} from './limits.js';
import {
  queue, cloudRunning, remoteRunning, archive, videoHolds, mediaJobEvents, getRunningJob,
  setRunningJob, runningJobs, trackOperation, trackTerminalOperation, continuesRemoteRequest, isRemoteReconcile, isTopazUpscale, mustDispatchToCancel,
  dispatchOperations, laneOperations,
} from './state.js';
import { wakeWorker, workerState } from './workerSignal.js';
import {
  restoredParams, stageTerminalTransition, persistTerminalTransition, persist, releaseStagedUploads, drainMediaJobQueue,
} from './persistence.js';
import { ensureSseEntry, broadcastTerminalSse, replaceSseEntry, recomputeQueuePositions } from './sse.js';
import { decideOwnershipRelease, OWNERSHIP_RELEASE } from './recoverySettlement.js';
import { runJob } from './execution.js';
import { TRANSIENT_WAIT_PATTERN, transientRetryHoldUntil, transientRetryLimit, transientRetryMessage } from './transientRetry.js';
import { gpuReservationActive, gpuReservationEvents } from '../gpuReservation.js';
import { heavyJobClaimEvents, readHeavyLocalJobHolder } from '../../lib/heavyJobClaim.js';
import { HEAVY_CLAIM_RECHECK_MS, heavyClaimWaitMessage } from '../../lib/heavyJobClaimWait.js';
import { loadMediaRuntimeModule } from '../bootHookRegistry.js';
import { getUserTimezone } from '../userTimezone.js';

// A reservation row whose own reconcile attempt failed again is retried when a
// later job to the same peer is blocked behind it, but no faster than this.
const RESERVATION_RECONCILE_RETRY_MS = 30_000;
const PRE_START_CANCEL = 'Canceled before provider start';

export { wakeWorker };

export const MEDIA_QUEUE_SHUTTING_DOWN = 'MEDIA_QUEUE_SHUTTING_DOWN';

// A GPU-lane job waits while another workload (Image-to-3D, an assessment, an
// HTML Pages bench...) holds the machine-wide accelerator claim. A release in
// this process wakes the worker at once; a held pass also re-reads the claim on
// a bounded timer (see heavyJobClaimWait.js), and only while the hold lasts.
export { HEAVY_CLAIM_RECHECK_MS };
// Set when a kickoff lost the race to a claimant the pre-dispatch read did not
// see (a recovering trainer has no claim file). Holds the lane until a local
// release or the next recheck, so a requeued job cannot spin on refusals.
// `releases` counts local releases, so a release that lands while a refused
// job is still being requeued is not overwritten by a fresh backoff.
const heavyClaimBackoff = { until: 0, releases: 0 };
const onHeavyClaimReleased = () => {
  heavyClaimBackoff.until = 0;
  heavyClaimBackoff.releases += 1;
  wakeWorker();
};

// The accelerator hold for this pass, or null when the GPU lane is free to dispatch.
function readHeavyClaimHold() {
  let holder = null;
  try {
    holder = readHeavyLocalJobHolder();
  } catch (err) {
    // Unreadable claim state is not a known holder: the kickoff's own claim
    // still refuses a busy accelerator, and that refusal requeues the job.
    console.log(`⚠️ media-job accelerator claim unreadable, dispatching without a hold: ${err.message}`);
  }
  if (holder) return { message: heavyClaimWaitMessage(holder) };
  return heavyClaimBackoff.until > Date.now() ? { message: heavyClaimWaitMessage(null) } : null;
}

// Transient (never persisted): the queued job's reason, announced once per change.
function holdForHeavyClaim(job, hold) {
  if (job.heavyClaimHold?.message === hold.message) return;
  job.heavyClaimHold = hold;
  broadcastSse(ensureSseEntry(job.id), { type: 'status', message: hold.message });
  console.log(`⏳ media-job [${job.id.slice(0, 8)}] ${hold.message.charAt(0).toLowerCase()}${hold.message.slice(1)}`);
}

// The claim no longer blocks this job; announce the reason it falls back to.
function clearHeavyClaimHold(job) {
  if (!job.heavyClaimHold) return;
  delete job.heavyClaimHold;
  if (job.status === 'queued') broadcastSse(ensureSseEntry(job.id), { type: 'status', message: job.statusMsg || 'Queued' });
}

/**
 * How many jobs like `job` run at once here — the slot count of the swim lane
 * `jobSwimlane` would route it to.
 *
 * Exported for the same reason `getQueueCapacity` is: the lane split is private
 * to this module, so a caller asking "how fast would this drain?" must not
 * answer it by naming lanes. Summing limits by hand also gives the wrong
 * number — the lanes are alternatives, not a pool, so a machine whose parallel
 * cloud-CLI lane is wide would claim that width for GPU work that serializes.
 *
 * @param {{kind: string, params?: object}} job - a real or prospective job
 * @returns {number} the lane's configured concurrency
 */
export function laneConcurrencyFor(job) {
  const lane = jobLane(job);
  if (lane === 'gpu' || lane === 'remote') return 1;
  return getEffectiveParallelLimit(job);
}

export function startWorker(enqueueJob) {
  if (workerState.started || workerState.quiesced) return;
  workerState.started = true;
  const admissionEvents = maintenance.events;
  const onMaintenanceChanged = ({ state }) => {
    if (state === 'normal' && queue.length) wakeWorker();
  };
  admissionEvents.on('changed', onMaintenanceChanged);
  gpuReservationEvents.on('changed', wakeWorker);
  heavyJobClaimEvents.on('released', onHeavyClaimReleased);
  // Detach from awaiting so init can return; the loop runs until shutdown quiesces it.
  workerState.operation = drainLoop(enqueueJob).catch((err) => {
    console.error(`❌ mediaJobQueue worker crashed: ${err.message}`, err.stack || '');
  }).finally(() => {
    admissionEvents.off('changed', onMaintenanceChanged);
    gpuReservationEvents.off('changed', wakeWorker);
    heavyJobClaimEvents.off('released', onHeavyClaimReleased);
    workerState.started = false;
  });
}

// Transient (never persisted): why a queued remote job is not dispatching.
// Logged once per blocker so the waiting job explains why it is parked.
function holdForPeer(job, blockingJobId) {
  if (job.peerHold?.blockingJobId === blockingJobId) return;
  job.peerHold = { reason: 'peer-settling', blockingJobId };
  console.log(`⏳ media-job [${job.id.slice(0, 8)}] waiting for peer to settle earlier job [${blockingJobId.slice(0, 8)}]`);
}

// A failed/canceled remote job that kept its peer reservation (no terminal peer
// report) is reconciled in-process exactly as boot does, so the peer is not
// blocked until the next restart. Returns whether the row was re-enqueued.
function requeueRetainedReservation(entry) {
  const idx = archive.indexOf(entry);
  if (idx < 0 || entry.durabilityPending || !isRemoteMediaJob(entry)
    || entry.params?.remotePeerReservation !== true || !['failed', 'canceled'].includes(entry.status)) return false;
  const marker = entry.params?.remoteMedia;
  archive.splice(idx, 1);
  // Rebuild from persisted fields only, as boot does: the in-memory row carries
  // transient terminal state (terminating, providerInvoked, ...) that would
  // make the re-run look already settled.
  const { id, kind, owner, queuedAt, startedAt, completedAt, result, error, progress, statusMsg, etaMs } = entry;
  const reconciled = {
    id, kind, owner, queuedAt, startedAt, completedAt, result, error, progress, statusMsg, etaMs,
    status: 'queued',
    cancelRequested: marker?.cancelRequested === true,
    params: restoredParams({ ...entry, params: { ...entry.params, remoteMedia: { ...marker, reconcile: true } } }),
  };
  queue.push(reconciled);
  wakeWorker();
  recomputeQueuePositions();
  // The old terminal grace timer owns the old subscribers. A new stream for
  // this attempt keeps that timer from evicting reconciliation or its clients.
  replaceSseEntry(id, { type: 'queued', position: reconciled.position });
  console.log(`🔁 media-job [${entry.id.slice(0, 8)}] remote ${entry.kind} ended without a terminal peer report — re-enqueued for reconciliation`);
  return true;
}

/**
 * Collect the accepted render of a failed hosted job, under the same id. Its provider never said that the render
 * failed, so a new job would pay for it twice. Null when the job has no such render.
 */
export async function checkRemoteRequestAgain(jobId) {
  const idx = archive.findIndex((entry) => entry.id === jobId);
  const entry = archive[idx];
  if (!entry || entry.status !== 'failed' || entry.durabilityPending || !continuesRemoteRequest(entry)) return null;
  archive.splice(idx, 1);
  // Persisted fields only: the row still carries the transient state of its finished run.
  const { id, kind, owner, queuedAt, params, remoteSubmittedAt, remoteRequest } = entry;
  const job = { id, kind, owner, queuedAt, params, remoteSubmittedAt, remoteRequest, status: 'queued', progress: 0 };
  queue.push(job);
  recomputeQueuePositions();
  replaceSseEntry(id, { type: 'queued', position: job.position });
  mediaJobEvents.emit('enqueued', job);
  wakeWorker();
  console.log(`🔁 media-job [${id.slice(0, 8)}] checking the submitted ${params?.mode} render again`);
  await persist();
  return { jobId: id, position: job.position, status: 'queued' };
}

const heldForGpuReservation = (job, lane) => lane === 'gpu'
  && job.params?.bypassGpuQuietHours !== true && gpuReservationActive();

// Return a promoted job that never rendered to the front of its lane: the
// provider either refused before starting or turned it away for a moment.
// Throws when the job must settle instead (a cancel that landed meanwhile).
async function returnToLaneFront(job, statusMsg = '') {
  // No provider render happened; the settlement below may treat it so.
  job.providerInvoked = false;
  if (job.params?.reviewedReferenceSnapshot) {
    // Dispatch claimed the snapshot (reserved → invoked) for a render that
    // never started; return it so the next dispatch can claim it again.
    const { markSnapshotState, withReviewedSnapshotLock } = await loadMediaRuntimeModule('reviewedReference');
    try {
      await withReviewedSnapshotLock(() => markSnapshotState(job.params.reviewedReferenceSnapshot, 'reserved'));
    } catch (err) {
      await releaseStagedUploads(job.params);
      throw err;
    }
  }
  // Checked after the last await, so a cancel cannot land between it and the requeue.
  if (job.cancelRequested) {
    await releaseStagedUploads(job.params);
    throw new ServerError(PRE_START_CANCEL);
  }
  const lane = jobLane(job);
  if (lane === 'cloud') {
    const idx = cloudRunning.indexOf(job);
    if (idx >= 0) cloudRunning.splice(idx, 1);
  } else if (lane === 'gpu') setRunningJob(null);
  // The outcome claim held off cancels and late events while the job was
  // running; queued, it is cancelable again.
  delete job.terminating;
  job.status = 'queued';
  job.startedAt = undefined;
  job.statusMsg = statusMsg;
  queue.unshift(job);
}

function announceRequeue(job, message) {
  recomputeQueuePositions();
  const sseEntry = ensureSseEntry(job.id);
  broadcastSse(sseEntry, { type: 'queued', position: job.position });
  if (job.statusMsg) broadcastSse(sseEntry, { type: 'status', message: job.statusMsg });
  console.log(`🔁 media-job [${job.id.slice(0, 8)}] ${message}`);
  persist().catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] mediaJobQueue persist on requeue failed: ${e.message}`));
  wakeWorker();
}

// The kickoff refused because another workload took the accelerator after
// this job was promoted. Nothing ran, so the job returns to the front of its
// lane instead of failing. `releasesAtDispatch` is the release count when the
// job was promoted.
async function requeueRefusedJob(job, releasesAtDispatch) {
  await returnToLaneFront(job);
  // A release since dispatch already freed the accelerator; the next pass re-reads the holder.
  if (heavyClaimBackoff.releases === releasesAtDispatch) heavyClaimBackoff.until = Date.now() + HEAVY_CLAIM_RECHECK_MS;
  announceRequeue(job, `${job.kind} refused by a busy accelerator — requeued at the front of its lane`);
}

// The provider was busy and rendered nothing (transientRetry.js). The job
// waits at the front of its lane, and holds that lane, until `retryAt`.
async function requeueTransientJob(job, { attempt, retryAt }) {
  const timeZone = await getUserTimezone().catch(() => 'UTC');
  // Set before the job re-enters the queue, so no drain pass sees it unheld.
  job.transientAttempts = attempt;
  job.transientRetryAt = retryAt;
  job.progress = 0;
  await returnToLaneFront(job, transientRetryMessage(attempt, retryAt, timeZone));
  announceRequeue(job, `${job.params?.mode || job.kind} ${job.kind} provider busy — retry ${attempt} of ${transientRetryLimit()} in ${Math.round((retryAt - Date.now()) / 1000)}s, holding its lane`);
}

// Starting a job leaves the worker free to fill other lanes.
// `heavyClaimHold` is the drain pass's cached read; a direct start reads it here.
function startLaneJob(job, { lane, planWakeAt, heavyClaimHold = lane === 'gpu' ? readHeavyClaimHold() : null }, enqueueJob) {
  // The one promotion boundary every dispatch path crosses, so the shutdown
  // latch holds here even for a caller that raced past its own check.
  if (workerState.quiesced) return false;
  if (heldForGpuReservation(job, lane)) {
    // Quiet hours, not the claim, now keep this job waiting.
    clearHeavyClaimHold(job);
    return false;
  }
  if (lane === 'gpu' && heavyClaimHold) {
    holdForHeavyClaim(job, heavyClaimHold);
    planWakeAt?.(Date.now() + HEAVY_CLAIM_RECHECK_MS);
    return false;
  }
  // If the job isn't in the queue, it was already promoted (e.g. by a parallel
  // runJobNow). Skip — promoting again would double-start the job and corrupt
  // the lane (push it onto cloudRunning/running twice). Silently splice(-1)
  // would also lop the wrong job off the queue.
  const idx = queue.indexOf(job);
  if (idx < 0) {
    console.log(`⚠️ media-job [${job.id.slice(0, 8)}] startLaneJob: already removed from queue, skipping`);
    return false;
  }
  if (lane === 'remote') {
    // Reconciliation occupies the peer slot while it waits for admission. Read
    // the live queue: an in-process requeue can land mid-pass, after the
    // drain loop built its candidate list.
    const reconciling = job.params?.remoteMedia?.reconcile ? null : queue.find((pending) => pending !== job
      && pending.status === 'queued' && pending.params?.remoteMedia?.reconcile
      && pending.params.remoteMedia.peerId === job.params?.remoteMedia?.peerId);
    if (reconciling) { holdForPeer(job, reconciling.id); return false; }
    const blocker = archive.find((entry) => entry.id !== job.id && entry.params?.remotePeerReservation === true
      && entry.params?.remoteMedia?.peerId === job.params?.remoteMedia?.peerId);
    if (blocker) {
      holdForPeer(job, blocker.id);
      // The blocker settled failed/canceled without a terminal peer report;
      // only a reconcile can release it, so do not wait for a restart.
      // A prior reconcile run that failed again is retried at a bounded rate.
      // Pending terminal writes wake the worker when acknowledged.
      if (!blocker.durabilityPending) {
        const retryAt = new Date(blocker.completedAt || 0).getTime() + RESERVATION_RECONCILE_RETRY_MS;
        if (blocker.params.remoteMedia?.reconcile !== true || retryAt <= Date.now()) {
          requeueRetainedReservation(blocker);
        } else {
          planWakeAt(retryAt);
        }
      }
      return false;
    }
  }
  delete job.peerHold;
  delete job.heavyClaimHold;
  const permit = maintenance.tryAdmit('media', job.id, { reconnect: isRemoteReconcile(job) || continuesRemoteRequest(job) });
  if (!permit) return false;
  queue.splice(idx, 1);
  job.status = 'running';
  if (lane === 'remote') job.params = { ...job.params, remotePeerReservation: true };
  job.startedAt = new Date().toISOString();
  job.position = 1;
  job.progress = typeof job.progress === 'number' && Number.isFinite(job.progress) ? job.progress : 0;
  // A quota wait describes the queued state only; a persisted one also
  // survives a restart that outlasts the cooldown.
  if (QUOTA_WAIT_PATTERN.test(job.statusMsg || '') || SCHEDULED_WAIT_PATTERN.test(job.statusMsg || '')
    || TRANSIENT_WAIT_PATTERN.test(job.statusMsg || '') || /^Rate-limited \(429\)/.test(job.statusMsg || '')) job.statusMsg = '';
  // A retry that runs (on time, or by "Run now") ends its lane hold.
  delete job.transientRetryAt;
  job.statusMsg = job.statusMsg || 'Starting';
  if (lane === 'cloud') {
    cloudRunning.push(job);
  } else if (lane === 'remote') {
    remoteRunning.push(job);
  } else {
    setRunningJob(job);
  }
  recomputeQueuePositions();
  const label = lane === 'cloud'
    ? (job.params?.mode || 'cloud')
    : lane === 'remote' ? `remote ${job.kind}` : job.kind;
  let finalized = false;
  let terminalCounted = false;
  let archiveWrite;
  function finalizeLane() {
    if (!terminalCounted && ['completed', 'failed', 'canceled'].includes(job.status)) {
      terminalCounted = true;
      videoHolds.recordTerminal(job);
      videoHolds.updateQueued(queue);
    }
    if (finalized) return archiveWrite;
    finalized = true;
    if (lane === 'cloud') {
      const idx = cloudRunning.indexOf(job);
      if (idx >= 0) cloudRunning.splice(idx, 1);
    } else if (lane === 'remote') {
      const idx = remoteRunning.indexOf(job);
      if (idx >= 0) remoteRunning.splice(idx, 1);
    } else {
      setRunningJob(null);
    }
    // Archive every terminal job (completed / failed / canceled). The 24h
    // TTL prune in persistImpl keeps the file from growing unbounded, and
    // the UI's recent-reel cap (recentLimit) handles in-memory display.
    archive.push(job);
    recomputeQueuePositions();
    archiveWrite = persist();
    wakeWorker();
    archiveWrite.catch((e) => console.error(`❌ media-job [${job.id.slice(0, 8)}] mediaJobQueue persist on ${label} done failed: ${e.message}`));
    return archiveWrite;
  }
  // Null when the lifecycle threw before returning its evidence.
  let lifecycleEvidence = null;
  const releasesAtDispatch = heavyClaimBackoff.releases;
  const { promise: running, resolve: markRunning } = Promise.withResolvers();
  trackOperation(dispatchOperations, running);
  trackOperation(laneOperations, permit.run(async () => {
    let requeued = false;
    try {
      await persist();
      // Cancellation can win while the running snapshot is blocked.
      if (job.cancelRequested && !mustDispatchToCancel(job)) throw new ServerError(PRE_START_CANCEL);
      broadcastSse(ensureSseEntry(job.id), { type: 'started', kind: job.kind });
      mediaJobEvents.emit('started', job);
      console.log(`▶️  media-job [${job.id.slice(0, 8)}] ${label} started`);
      const lifecycle = runJob(job, permit, finalizeLane, enqueueJob);
      markRunning();
      lifecycleEvidence = await lifecycle;
      if (workerState.resettingForTests) return;
      if (lifecycleEvidence?.heavyClaimRefused) {
        await requeueRefusedJob(job, releasesAtDispatch);
        requeued = true;
      } else if (lifecycleEvidence?.transientRetry) {
        await requeueTransientJob(job, lifecycleEvidence.transientRetry);
        requeued = true;
      }
    } catch (err) {
      markRunning();
      // runJob threw before its own terminal handlers ran (e.g. PYTHON
      // not configured). Recover so a single bad job can't freeze its lane.
      if (err.message === PRE_START_CANCEL) console.log(`🛑 media-job [${job.id.slice(0, 8)}] ${label} canceled before provider start`);
      // A handled guard: this Grok build refuses the render before any generation is submitted (#24727).
      else if (err.code === 'GROK_MEDIA_OUTPUT_UNAVAILABLE') console.log(`⏭️ media-job [${job.id.slice(0, 8)}] ${label} refused before submission: ${err.message}`);
      else console.error(`❌ media-job [${job.id.slice(0, 8)}] ${label} runJob threw: ${err.message}`, err.stack || '');
      if (job.status === 'running') {
        stageTerminalTransition(job, (j) => {
          j.status = j.cancelRequested ? 'canceled' : 'failed';
          videoHolds.captureFailure(j, err);
          j.error = j.cancelRequested ? 'Canceled' : err instanceof ServerError ? err.message : `runJob threw: ${err.message}`;
          j.completedAt = new Date().toISOString();
        }, () => {
          broadcastTerminalSse(job.id, job.cancelRequested
            ? { type: 'canceled', reason: job.error } : { type: 'error', error: job.error });
          mediaJobEvents.emit(job.status, job);
          finalizeLane();
        });
        await trackTerminalOperation(persistTerminalTransition(job));
      }
    }
    if (requeued) {
      await permit.finish();
      return;
    }
    await finalizeLane();
    // A shutdown deadline bounds its caller, not the lifetime of this write.
    // Keep owning the reservation until the actual drain settles; timing out
    // and abandoning it would strand a blocker after a later successful write.
    const settled = await drainMediaJobQueue();
    const remoteRecoveryUnsettled = isRemoteMediaJob(job) && (job.params?.remoteMedia?.reconcile === true || job.params?.remotePeerReservation === true);
    if (settled.ok && job.params?.reviewedReferenceSnapshot && ((job.providerInvoked !== true && !remoteRecoveryUnsettled) || lifecycleEvidence?.snapshotProcessSettled === true)) {
      const { markSnapshotState, withReviewedSnapshotLock } = await loadMediaRuntimeModule('reviewedReference');
      await withReviewedSnapshotLock(() => markSnapshotState(job.params.reviewedReferenceSnapshot, 'settled')).catch(error => console.error(`❌ Reviewed image settlement retained for ${job.id}: ${error.message}`));
    }
    // Lifecycle evidence certifies recovery only together with this final flush.
    const release = decideOwnershipRelease({
      evidence: lifecycleEvidence, flushed: settled.ok, canCompleteRecovery: Boolean(permit.completeRecovery),
    });
    if (release === OWNERSHIP_RELEASE.UNSETTLED) permit.markUnsettled();
    else if (release === OWNERSHIP_RELEASE.COMPLETE_RECOVERY) await permit.completeRecovery();
    else await permit.finish();
  }).catch((error) => console.error(`❌ media-job [${job.id.slice(0, 8)}] storage settlement pending: ${error.message}`)));
  return true;
}

// Withdraw synchronously before cleanup yields: cancellation and preparation
// can race, but only the caller that removes this exact waiting job owns it.
// Shared by pre-dispatch failures and queued cancellation; no lane is claimed.
export async function settleQueuedJob(job, { status, error }) {
  const idx = queue.indexOf(job);
  if (idx < 0 || job.status !== 'queued') return false;
  queue.splice(idx, 1);
  stageTerminalTransition(job, (j) => {
    j.status = status;
    j.error = error;
    j.completedAt = new Date().toISOString();
  }, () => {
    trackTerminalOperation((async () => {
      await releaseStagedUploads(job.params);
      if (isTopazUpscale(job)) {
        const { cleanupTopazStaging } = await loadMediaRuntimeModule('topazStaging');
        await cleanupTopazStaging(job.params.preparedId);
      }
      broadcastTerminalSse(job.id, status === 'canceled'
        ? { type: 'canceled', reason: error } : { type: 'error', error });
      mediaJobEvents.emit(status, job);
    })());
  });
  archive.push(job);
  recomputeQueuePositions();
  wakeWorker();
  await trackTerminalOperation(persistTerminalTransition(job));
  if (job.params?.reviewedReferenceSnapshot && !job.durabilityPending
    && !(isRemoteMediaJob(job) && (job.params?.remoteMedia?.reconcile === true || job.params?.remotePeerReservation === true))) {
    const { markSnapshotState, withReviewedSnapshotLock } = await loadMediaRuntimeModule('reviewedReference');
    await withReviewedSnapshotLock(() => markSnapshotState(job.params.reviewedReferenceSnapshot, 'settled')).catch(error => console.error(`❌ Reviewed image settlement retained for ${job.id}: ${error.message}`));
  }
  return true;
}

export async function prepareQueuedVideos(jobs = queue.filter((job) => !job.admitting)) {
  // An admission still waiting for its durable snapshot is not eligible for
  // preparation or failure. Re-check after every await before withdrawing it.
  const results = await videoHolds.resolveCohorts(jobs);
  for (const { job, error } of results) {
    if (workerState.quiesced) break;
    if (!error || job.admitting || heldForGpuReservation(job, jobLane(job))) continue;
    await settleQueuedJob(job, { status: 'failed',
      error: `Could not prepare local video model: ${error.message || String(error)}` })
      .catch((failure) => console.error(`❌ media preparation outcome awaiting storage: ${failure.message}`));
  }
}


function waitForWorker(delayMs = Infinity) {
  if (workerState.quiesced || workerState.pendingWake) return;
  return new Promise(resolve => {
    // Node coerces larger delays to 1ms. Recheck long windows when the
    // maximum representable timer fires.
    const timer = Number.isFinite(delayMs)
      ? setTimeout(finish, Math.min(delayMs, 2_147_483_647))
      : null;
    function finish() {
      if (timer !== null) clearTimeout(timer);
      workerState.wake = null;
      resolve();
    }
    workerState.wake = finish;
  });
}

// Rewrites each held job's message, reading the user's timezone once per pass so
// a changed setting shows on the next one. True when any message changed.
async function applyWaitMessages(waits) {
  if (!waits.length) return false;
  // A failed read must not stop the worker; the message names whichever zone it used.
  const timeZone = await getUserTimezone().catch((err) => {
    console.error(`❌ media-job wait message timezone read failed: ${err.message}`);
    return 'UTC';
  });
  let changed = false;
  for (const { job, compose } of waits) {
    const waiting = compose(timeZone);
    // "Run now" or a cancel may have withdrawn the job during the read.
    if (!queue.includes(job) || job.statusMsg === waiting) continue;
    job.statusMsg = waiting;
    changed = true;
  }
  return changed;
}

async function drainLoop(enqueueJob) {
  while (!workerState.quiesced) {
    workerState.pendingWake = false;
    if (!queue.length || maintenance.held()) { await waitForWorker(); continue; }
    const candidates = queue.filter((job) => !job.admitting);
    if (!candidates.length) { await waitForWorker(); continue; }
    await prepareQueuedVideos(candidates);
    // Shutdown may have begun while cohorts resolved; exit without promoting.
    if (workerState.quiesced) break;
    videoHolds.updateQueued(queue);
    // Single queue scan, promoting work independently into each open lane.
    // Each swim lane has its own slots, and each lane its own total bound, so
    // a full swim lane only skips its own work.
    const totals = laneTotalLimits();
    const laneSlots = {
      gpu: totals.gpu - Number(Boolean(getRunningJob())),
      cloud: totals.cloud - cloudRunning.length,
      remote: totals.remote - remoteRunning.length,
    };
    const swimUsed = new Map();
    // A cooldown takes slots from new submits only; an accepted render needs just a configured slot.
    const freeSwimSlots = (job) => {
      const lane = jobLane(job);
      const limit = (lane === 'gpu' || lane === 'remote') ? 1
        : continuesRemoteRequest(job) ? getParallelLimit(job) : getEffectiveParallelLimit(job);
      return limit - (swimUsed.get(jobSwimlane(job)) ?? 0);
    };
    const takeSwimSlot = (job) => swimUsed.set(jobSwimlane(job), (swimUsed.get(jobSwimlane(job)) ?? 0) + 1);
    runningJobs().forEach(takeSwimSlot);
    // Read the accelerator claim once per pass, and only when GPU work could start.
    const heavyClaimHold = laneSlots.gpu > 0 && candidates.some((job) => job.status === 'queued' && jobLane(job) === 'gpu')
      ? readHeavyClaimHold() : null;
    // A job no longer held by the claim waits only for its lane; drop the stale reason.
    if (!heavyClaimHold) candidates.forEach(clearHeavyClaimHold);
    // Worded after the scan, so reading the user's zone never delays dispatch.
    const waits = [];
    const expired = [];
    // A job waiting out a busy provider holds its whole swim lane until its
    // retry time, so the jobs behind it do not dispatch into the same outage.
    const transientHolds = new Map();
    for (const job of candidates) {
      const holdUntil = transientRetryHoldUntil(job);
      const key = holdUntil && jobSwimlane(job);
      if (key) transientHolds.set(key, Math.max(transientHolds.get(key) || 0, holdUntil));
    }
    let nextWakeAt = Infinity;
    const planWakeAt = (deadline) => {
      if (Number.isFinite(deadline)) nextWakeAt = Math.min(nextWakeAt, deadline);
    };
    for (const job of candidates) {
      // Holds, schedules and cooldowns delay a submit. An accepted render needs none, and its result can expire.
      const continuing = continuesRemoteRequest(job);
      if (job.status !== 'queued' || (job.hold && !continuing) || job.admitting) continue;
      const scheduled = continuing ? null : jobScheduleState(job);
      if (scheduled?.expired) { expired.push(job); continue; }
      if (scheduled) {
        planWakeAt(jobStopBy(job));
        planWakeAt(scheduled.startAt);
        waits.push({ job, compose: (timeZone) => scheduledWaitMessage(scheduled.startAt, timeZone) });
        continue;
      }
      const laneHeldUntil = continuing ? 0 : transientHolds.get(jobSwimlane(job));
      if (laneHeldUntil) {
        planWakeAt(jobStopBy(job));
        planWakeAt(laneHeldUntil);
        if (transientRetryHoldUntil(job)) {
          const { transientAttempts, transientRetryAt } = job;
          waits.push({ job, compose: (timeZone) => transientRetryMessage(transientAttempts, transientRetryAt, timeZone) });
        }
        continue;
      }
      // The provider told us when it recovers; dispatching before then just
      // converts a queued job into a failed one. Hold rather than fail, and say
      // when it resumes — `statusMsg` is in the persisted field whitelist, so
      // the Render Queue shows the wait across a restart too.
      const resumeAt = continuing ? 0 : quotaCooldownResumeAt(job);
      if (resumeAt) {
        planWakeAt(jobStopBy(job));
        planWakeAt(resumeAt);
        waits.push({ job, compose: (timeZone) => quotaWaitMessage(job.params.mode, resumeAt, timeZone) });
        continue;
      }
      const rlCooldown = continuing ? null : getRateLimitCooldown(job);
      if (rlCooldown) {
        const free = freeSwimSlots(job);
        if (free <= 0) {
          planWakeAt(rlCooldown.expiresAt);
          const { effectiveLimit, expiresAt } = rlCooldown;
          waits.push({ job, compose: (timeZone) => rateLimitWaitMessage(effectiveLimit, expiresAt, timeZone) });
        }
      }
      const lane = jobLane(job);
      const free = freeSwimSlots(job);
      if (laneSlots[lane] <= 0 || free <= 0 || !startLaneJob(job, { lane, planWakeAt, heavyClaimHold }, enqueueJob)) {
        planWakeAt(jobStopBy(job));
        continue;
      }
      laneSlots[lane] -= 1;
      takeSwimSlot(job);
    }
    const waitChanged = await applyWaitMessages(waits);
    for (const job of expired) {
      await settleQueuedJob(job, { status: 'canceled', error: SCHEDULE_EXPIRED_ERROR })
        .catch((e) => console.error(`❌ media-job ${job.id} stop-by cancel failed: ${e.message}`));
    }
    // One snapshot for every hold this scan changed, not one per job.
    if (waitChanged) {
      persist().catch((e) => console.error(`❌ media-job mediaJobQueue persist on quota hold failed: ${e.message}`));
    }
    await waitForWorker(nextWakeAt - Date.now());
  }
}

// Stop dispatch for server shutdown (#8691). Synchronous and idempotent so the
// signal handler can call it before its first await. Waiting jobs are neither
// canceled nor failed — they persist as queued and the next boot restores
// them; already-running jobs keep their normal completion path, which the
// shutdown flush then captures. Returns true on the call that latched it.
export function quiesceMediaJobQueue() {
  if (workerState.quiesced) return false;
  workerState.quiesced = true;
  wakeWorker();
  console.log(`⏸️  mediaJobQueue dispatch stopped for shutdown (${queue.length} waiting job(s) kept queued)`);
  return true;
}

// "Run now" bypass — start a queued cloud-CLI image job immediately
// even if the lane is at its limit. GPU jobs are rejected (single MLX runtime
// would OOM). The rejection code stays 'NOT_CODEX' for client back-compat.
export function runJobNow(jobId, enqueueJob) {
  const job = queue.find((j) => j.id === jobId && !j.admitting);
  if (!job) return { ok: false, code: 'NOT_FOUND', error: 'Job not found in queue' };
  if (!isCloudImageJob(job)) {
    return { ok: false, code: 'NOT_CODEX', error: 'Only cloud-CLI image jobs can be run now; GPU jobs serialize on the MLX runtime' };
  }
  if (workerState.quiesced) {
    return { ok: false, code: MEDIA_QUEUE_SHUTTING_DOWN, error: 'The server is shutting down; the job stays queued and resumes after restart' };
  }
  if (!startLaneJob(job, { lane: 'cloud' }, enqueueJob)) {
    return { ok: false, code: 'MAINTENANCE_HELD', error: 'Maintenance is holding new renders; this job stays queued' };
  }
  wakeWorker();
  return { ok: true, status: 'running' };
}

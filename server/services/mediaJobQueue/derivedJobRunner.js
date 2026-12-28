/** Run derived media jobs with one cancellation handle and one terminal event per job. */

import { maintenance } from '../../lib/maintenanceAdmission.js';
import { ServerError } from '../../lib/errorHandler.js';
import { providerFailureEvidence } from '../../lib/provider/providerFailureEvidence.js';

// Imported lazily: most derived jobs never touch the accelerator.
async function claimAccelerator(kind, id) {
  const { claimHeavyLocalJob } = await import('../../lib/heavyJobClaim.js');
  const claim = await claimHeavyLocalJob({ kind, id });
  if (!claim.ok) {
    throw new ServerError(claim.message, { status: 409, code: 'HEAVY_LOCAL_JOB_BUSY', context: { holder: claim.holder } });
  }
  return claim;
}

async function prepareAccelerator(label, jobId) {
  const { prepareLocalMemory, gpuBlockersMessage } = await import('../localMemory.js');
  const { blockers, unloaded } = await prepareLocalMemory();
  if (blockers.length) {
    throw new ServerError(gpuBlockersMessage(blockers), { status: 409, code: 'GPU_BLOCKED', context: { blockers } });
  }
  if (unloaded.length) console.log(`🧹 ${label} [${jobId.slice(0, 8)}] freed ${unloaded.length} resident model(s)`);
}

const releaseAccelerator = (claim, label, jobId) => maintenance.continueSettlement(() => claim.release())
  .catch((err) => {
    maintenance.markCurrentUnsettled();
    console.error(`❌ Derived job claim release: ${label} [${jobId.slice(0, 8)}]: ${err.message}`);
  });

/**
 * `heavyJobKind` marks a job that loads a local GPU model: it holds the
 * machine-wide accelerator claim and frees resident models before `run`. A busy
 * claim rejects `start` with `HEAVY_LOCAL_JOB_BUSY`, with no event emitted, so
 * the media queue can requeue the job.
 *
 * A worker that pays a hosted provider calls `markSubmitted(remoteRequest)` once
 * the request is accepted, and throws with `remoteRequestOpen` when a failure
 * leaves the outcome open: the queue then keeps the request for another check.
 */
export function createDerivedJobRunner({ label, events, run, started, heavyJobKind }) {
  const active = new Map();

  function cancel(jobId) {
    const entry = active.get(jobId);
    if (!entry?.cancelable) return false;
    entry.controller.abort();
    return true;
  }

  async function start(jobId, params) {
    if (active.has(jobId)) return null;
    const controller = new AbortController();
    const { signal } = controller;
    const entry = { controller, cancelable: true };
    active.set(jobId, entry);
    const emit = (type, payload) => events.emit(type, { ...payload, generationId: jobId });
    let result;
    let failure;
    let evidence;
    let remoteRequestOpen = false;
    let claim;
    try {
      if (heavyJobKind) claim = await claimAccelerator(heavyJobKind, jobId);
      emit('started', started?.(jobId, params));
      if (claim) {
        signal.throwIfAborted();
        await prepareAccelerator(label, jobId);
        signal.throwIfAborted();
      }
      result = await run({
        jobId, params, signal,
        // A detached child outlives this server, so the claim must name its PID.
        handoffTo: pid => claim?.handoffTo?.(pid),
        emitProgress: payload => emit('progress', payload),
        // Saved with the queue job at once, so a restart collects this request instead of paying again.
        markSubmitted: remoteRequest => emit('submitted', { remoteSubmittedAt: new Date().toISOString(), remoteRequest }),
        // A worker can close cancellation when an admitted write must finish.
        beginPublication: () => {
          signal.throwIfAborted();
          entry.cancelable = false;
        },
      });
    } catch (err) {
      if (err?.code === 'HEAVY_LOCAL_JOB_BUSY' && !signal.aborted) throw err;
      failure = signal.aborted ? 'Canceled while running' : (err?.message || `${label} failed`);
      remoteRequestOpen = !signal.aborted && err?.remoteRequestOpen === true;
      // What lets the queue send a refused request again (transientRetry.js).
      evidence = signal.aborted ? null : providerFailureEvidence(err);
      if (signal.aborted) console.log(`🛑 ${label} canceled [${jobId.slice(0, 8)}]: ${failure}`);
    } finally {
      // Released before the terminal event, so the next job finds the GPU free.
      if (claim) await releaseAccelerator(claim, label, jobId);
      active.delete(jobId);
    }
    // The dispatcher consumes failed events for both errors and canceled runs.
    if (failure) {
      emit('failed', { error: failure, ...evidence, ...(remoteRequestOpen ? { remoteRequestOpen } : {}) });
      return null;
    }
    emit('completed', result);
    return result;
  }

  return { start, cancel, isActive: jobId => active.has(jobId) };
}

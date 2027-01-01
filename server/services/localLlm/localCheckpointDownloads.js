/** Coordinate local checkpoint downloads, progress, cancellation and removal across CLI and resumable HTTP transfers. */

import { withAbortTimeout } from '../../lib/abortTimeout.js';
import { createDownloadSlot, streamResumableDownload } from '../../lib/downloadPreflight.js';
import { ServerError } from '../../lib/errorHandler.js';
import { hfDownloadHttpError } from '../../lib/hfErrors.js';
import { anyAbortSignal } from '../../lib/requestAbort.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';

// The metadata budget includes any size lookup, never the transfer itself.
export function withCheckpointMetadata({ repo, signal, timeoutMs, code }, read) {
  return withAbortTimeout(timeoutMs, async (deadline) => {
    try {
      return await read(anyAbortSignal([signal, deadline]));
    } catch (err) {
      if (!deadline.aborted || signal?.aborted) throw err;
      throw new ServerError(`Hugging Face metadata lookup for ${repo} timed out — retry the download.`, {
        status: 504, code,
      });
    }
  });
}

// Instantiate once per manager. Directory claims also protect every shard's
// .partial from the orphan sweep via createDownloadSlot's global registry.
function createCheckpointDownloads({ removalError, ...options }) {
  const slots = createDownloadSlot(options);
  const removals = new Set();
  const scope = (key) => options.exclusive ? '*' : key;
  let activeCount = 0;

  async function remove(key, busyError, work) {
    const id = scope(key);
    if (removals.has(id)) throw removalError();
    if (options.exclusive ? activeCount : slots.get(key)) throw busyError();
    removals.add(id);
    try {
      return await work();
    } finally {
      removals.delete(id);
    }
  }

  async function download(key, { onProgress, fields, onFailure, ...claim }, work) {
    if (removals.has(scope(key))) throw removalError();
    const slot = slots.claim(key, claim);
    activeCount++;
    const emit = (event, data) => onProgress({ ...fields, event, ...data });
    const stream = ({ file, completedBytes = 0, resumedFrom = 0, totalBytes, ...request }) => {
      // Frame construction happens after throttling, even for a multi-shard
      // checkpoint whose bar includes bytes carried over from a previous run.
      const progress = slot.throttle((received, total) => emit('progress', {
        received, total, ...(file && { message: `Downloading ${file}` }),
      }));
      return streamResumableDownload({
        ...request, onHttpError: hfDownloadHttpError, ...slot.downloadOptions(),
        onBytes: (received, total) => {
          if (totalBytes != null) {
            total = totalBytes;
            received = Math.min(total, completedBytes + Math.max(0, received - resumedFrom));
          }
          slot.track(received, total);
          progress(received, total);
        },
      });
    };
    try {
      return await work({ slot, emit, stream });
    } catch (err) {
      if (!onFailure) throw err;
      return onFailure(slot.wrapError(err), slot.cancelled, emit);
    } finally {
      activeCount--;
      slot.release();
    }
  }

  return { download, remove, get: slots.get, cancel: slots.cancel, isInFlight: slots.isInFlight, reset: slots.reset };
}

// CLI progress is already line-oriented. Hold the claim through registration,
// but only accept a cancellation while the child can still be stopped.
function createCheckpointPull({ codePrefix, busyError, removalError }) {
  const jobs = createCheckpointDownloads({ codePrefix, exclusive: true, removalError });
  let running = null;
  return {
    remove: (work) => jobs.remove(codePrefix, busyError, work),
    cancel() {
      if (!running) return false;
      running = null;
      return jobs.cancel(codePrefix);
    },
    async pull({ binary, args, timeoutMs, model, label, onProgress, message, parse, isValidModel }, onSuccess) {
      if (jobs.get(codePrefix)) throw busyError();
      return jobs.download(codePrefix, { fields: { model }, onProgress }, async ({ slot, emit }) => {
        let checkpoint = model;
        running = slot;
        let result;
        try {
          emit('start', { message });
          console.log(`⬇️  ${codePrefix} pull started for ${label}`);
          result = await runStreamingCommand(binary, args, (line) => {
            if (running !== slot) return;
            const frame = parse(line, model);
            if (frame?.event === 'result' && isValidModel(frame.model)) checkpoint = frame.model;
            // The child may print its own terminal frames before exiting.
            if (frame && !['complete', 'error', 'result'].includes(frame.event)) onProgress(frame);
          }, { timeoutMs, processGroup: true, isCancelled: () => slot.cancelled });
        } finally {
          running = null;
        }
        if (result.success) {
          try {
            return await onSuccess(checkpoint, emit);
          } catch (err) {
            // Without a terminal frame the client's bar would never come down.
            emit('error', { message: err.message });
            throw err;
          }
        }
        if (slot.cancelled) {
          console.log(`🛑 ${codePrefix} pull cancelled for ${label}`);
          emit('cancelled', { message: 'Checkpoint download cancelled' });
          return { success: false, cancelled: true, model };
        }
        console.error(`❌ local LLM download: ${codePrefix} pull failed for ${label}: ${result.error}`);
        emit('error', { message: result.error });
        return { success: false, model, error: result.error };
      });
    },
  };
}

// Slotstream has one progress bar. Keep partial shards on cancel and
// exclude removals across aliases when replacing a directory with a link.
export const slotstreamDownloads = createCheckpointDownloads({
  codePrefix: 'SLOTSTREAM',
  idleStallEnvVar: 'SLOTSTREAM_IDLE_STALL_MS',
  exclusive: true,
  keepPartialOnCancel: true,
  removalError: () => new ServerError('Wait for the Slotstream checkpoint removal to finish.', {
    status: 409, code: 'SLOTSTREAM_REMOVAL_IN_PROGRESS',
  }),
});

// oMLX has one progress bar too. A cancelled transfer keeps its partial shards.
export const omlxDownloads = createCheckpointDownloads({
  codePrefix: 'OMLX',
  idleStallEnvVar: 'OMLX_IDLE_STALL_MS',
  exclusive: true,
  keepPartialOnCancel: true,
  removalError: () => new ServerError('Wait for the oMLX model removal to finish.', {
    status: 409, code: 'OMLX_REMOVAL_IN_PROGRESS',
  }),
});

// Presets sharing a resolved GGUF path share one job. Cancelling discards
// that single file’s partial. Unrelated preset downloads can run together.
export const specDownloads = createCheckpointDownloads({
  removalError: () => new ServerError('Wait for the weight removal to finish.', { status: 409, code: 'SPEC_REMOVAL_IN_PROGRESS' }),
  codePrefix: 'SPEC',
  idleStallEnvVar: 'SPEC_DECODE_IDLE_STALL_MS',
  stalledMessage: (minutes) => (
    `Download stalled — no bytes received for ${minutes} minute${minutes === 1 ? '' : 's'}; cancelled so another model can download`
  ),
});

export const mtplxPulls = createCheckpointPull({
  codePrefix: 'MTPLX',
  removalError: () => new ServerError('Wait for the MTPLX checkpoint removal to finish.', { status: 409, code: 'MTPLX_REMOVAL_IN_PROGRESS' }),
  busyError: () => new ServerError('An MTPLX checkpoint pull is already running.', { status: 409, code: 'MTPLX_PULL_BUSY' }),
});

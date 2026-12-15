// Start and stream shared, content-cached Demucs stem separation jobs.

import { ServerError } from '../../lib/errorHandler.js';
import { sha256File } from '../../lib/fileCore.js';
import { createSseJobRunner } from '../../lib/realtime/sseJobRunner.js';
import { modePlans } from '../../lib/music/demucsStemModes.js';
import { trackedRenderMap } from '../renderActivity.js';
import { publishStems, readStemCache, readStemModes } from './cache.js';
import { runDemucs } from './demucs.js';

const trackRunner = createSseJobRunner({
  label: 'Stem separation',
  onBusy: 'reuse',
  active: trackedRenderMap('stem-separation', { noun: 'stem separation' }),
  endClients: true,
});

export const attachStemSeparationSseClient = trackRunner.attachClient;
export const cancelStemSeparation = trackRunner.cancel;
export const getActiveStemJobId = trackRunner.activeJobId;

export async function listSeparatedStems(audioPath) {
  return readStemModes(await sha256File(audioPath), modePlans);
}

export async function startStemSeparation({
  audioPath, mode, ownerKey, onBeforePublish, onComplete, onFailure, onSettled,
  onProgress, isCancelled, runner = trackRunner, deps,
}) {
  if (!Object.hasOwn(modePlans, mode)) throw new ServerError('Unsupported stem separation mode', { status: 400, code: 'VALIDATION_ERROR' });
  const plan = modePlans[mode];
  let running = runner.activeJobId(ownerKey);
  if (running) return { jobId: running, reused: true };
  const hash = await sha256File(audioPath);
  const cached = await readStemCache(hash, mode, Object.keys(plan.outputs));
  // Hashing and checking the cache yield. Another request may have opened the slot.
  running = runner.activeJobId(ownerKey);
  if (running) return { jobId: running, reused: true };
  const result = runner.start(ownerKey, async ({ job, signal, broadcast }) => {
    const progress = (frame) => {
      broadcast({ type: 'progress', ...frame });
      for (const observer of job.observers) {
        try { observer(frame); } catch (err) { console.error(`❌ Stem separation progress observer failed: ${err.message}`); }
      }
    };
    const checkCancel = () => {
      if (signal.aborted || isCancelled?.()) throw Object.assign(new Error('cancelled'), { canceled: true });
    };
    const beforeCommit = () => {
      checkCancel();
      job.committing = true;
    };

    try {
      checkCancel();
      const stems = cached ?? await runDemucs({
        audioPath, plan, progress, checkCancel, signal, isCancelled, deps,
        handleOutput: async (outputs) => {
          if (await sha256File(audioPath, { signal }) !== hash) {
            throw new ServerError('The source audio changed during separation. Run it again for the new audio.', { status: 409, code: 'STEM_SOURCE_CHANGED' });
          }
          await onBeforePublish?.();
          return publishStems(hash, mode, outputs, beforeCommit);
        },
      });
      beforeCommit();
      return (await onComplete?.(stems, progress)) ?? { mode, stems };
    } catch (error) {
      await onFailure?.(error);
      throw error;
    }
  }, { fields: { observers: new Set(onProgress ? [onProgress] : []) }, cleanup: onSettled });
  return cached ? { ...result, cached: true, stems: cached } : result;
}

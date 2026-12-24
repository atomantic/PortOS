/**
 * Failure circuit breakers; diagnostics never enter peer payloads. A local video
 * cohort holds after three identical failures here; a hosted provider's swim
 * lane does the same through laneHolds.js. Both surface as `job.hold` and share
 * one resume path.
 */
import { randomUUID } from 'node:crypto';
import { z } from '../../lib/schema/index.js';
import { CLOUD_VIDEO_GEN_MODES } from '../../lib/generationModes.js';
import { normalizeVideoFailure } from '../../lib/video/videoFailure.js';
import { isRemoteMediaJob } from './remoteMediaJob.js';
import { loadMediaRuntimeModule } from '../bootHookRegistry.js';
import { createLaneHolds, isHostedJob } from './laneHolds.js';

const cohortKey = ({ modelId, runtime }) => JSON.stringify([modelId, runtime]);
const isLocalVideo = (job) => job.kind === 'video'
  && !isRemoteMediaJob(job) && !CLOUD_VIDEO_GEN_MODES.includes(job.params?.mode);

export const videoHoldSchema = z.object({
  id: z.string().uuid(),
  modelId: z.string().min(1).max(256),
  runtime: z.string().min(1).max(128),
  classification: z.string().min(1).max(128),
  cause: z.string().min(1).max(240),
  heldAt: z.string().datetime(),
});

export function createVideoHolds() {
  const holds = new Map();
  const streaks = new Map();
  const laneHolds = createLaneHolds();
  let recoveryHold = null;
  const holdFor = (cohort) => recoveryHold || (cohort && holds.get(cohortKey(cohort)));
  const holdForJob = (job) => (isLocalVideo(job) ? holdFor(job.videoCohort) : laneHolds.holdFor(job));
  const clearCohorts = () => { holds.clear(); streaks.clear(); recoveryHold = null; };
  return {
    // Lane holds persist as their own snapshot key (`laneHolds`) so an older
    // build, which only knows cohort holds, never reads them as damaged metadata.
    restoreLanes: (value) => laneHolds.restore(value),
    laneSnapshot: () => laneHolds.snapshot(),
    restore(value) {
      const entries = value ?? [];
      let readable = Array.isArray(entries);
      for (const entry of readable ? entries : []) {
        const result = videoHoldSchema.safeParse(entry);
        if (result.success) holds.set(cohortKey(result.data), result.data);
        else readable = false;
      }
      if (!readable) {
        // Unknown hold metadata cannot identify a safe local video cohort.
        // Cover all local video. The queue also disables dispatch and admission
        // because its writer is latched off to preserve the
        // original file; this recovery hold exists only in this process.
        recoveryHold = { id: randomUUID(), scope: 'local-video', modelId: '*', runtime: '*',
          classification: 'invalid-hold-metadata', heldAt: new Date().toISOString(),
          cause: 'Saved video holds are damaged. Repair the queue snapshot and restart to restore persistence and dispatch.' };
      }
      return readable;
    },
    snapshot: () => [...(recoveryHold ? [recoveryHold] : holds.values()), ...laneHolds.snapshot()],
    // Only cohort holds persist under `videoHolds`.
    cohortSnapshot: () => recoveryHold ? [recoveryHold] : [...holds.values()],
    has: (cohort) => Boolean(holdFor(cohort)),
    holdForJob,
    clear() { clearCohorts(); laneHolds.clear(); },
    async resolveCohorts(jobs) {
      const local = jobs.filter(isLocalVideo);
      if (!local.length) return [];
      // Catalog loading stays off the queue's widely imported static graph.
      // Preparation owns only local videos; an error is a per-job result,
      // never a rejection of the scheduler's mixed-lane pass.
      let models;
      try {
        const { getVideoModels } = await import('../../lib/mediaModels.js');
        models = getVideoModels();
      } catch (error) {
        return local.map((job) => ({ job, error }));
      }
      const omitted = (job) => job.params?.modelId === undefined || job.params?.modelId === '';
      let defaultModel = null;
      let defaultError;
      if (local.some(omitted)) {
        try {
          const { resolveVideoModelSelection } = await loadMediaRuntimeModule('videoModelSelection');
          ({ model: defaultModel } = await resolveVideoModelSelection());
        } catch (error) {
          defaultError = error;
        }
      }
      return local.map((job) => {
        if (omitted(job) && defaultError) return { job, error: defaultError };
        const model = omitted(job) ? defaultModel : models.find((m) => m.id === job.params.modelId);
        job.videoCohort = model ? { modelId: model.id, runtime: model.runtime || 'mlx_video' } : null;
        return { job };
      });
    },
    updateQueued(jobs) {
      const counts = new Map();
      for (const job of jobs) {
        const hold = holdForJob(job);
        if (hold) counts.set(hold.id, (counts.get(hold.id) || 0) + 1);
      }
      for (const job of jobs) {
        const hold = holdForJob(job);
        job.hold = hold ? { ...hold, heldJobCount: counts.get(hold.id) } : undefined;
      }
    },
    captureFailure(job, error, { code, failure } = {}) {
      if (isHostedJob(job)) { laneHolds.captureFailure(job, error); return; }
      if (!isLocalVideo(job)) return;
      job.videoFailure = failure !== undefined ? failure : normalizeVideoFailure(error, {
        code, prompts: [job.params?.prompt, job.params?.negativePrompt, ...(job.params?.chunkPrompts || [])],
      });
    },
    recordTerminal(job) {
      if (isHostedJob(job)) { laneHolds.recordTerminal(job); return; }
      if (!isLocalVideo(job) || !job.videoCohort || job.status === 'canceled') return;
      const key = cohortKey(job.videoCohort);
      if (job.status === 'completed') { streaks.delete(key); return; }
      if (job.status !== 'failed') return;
      const failure = job.videoFailure;
      if (!failure) { streaks.delete(key); return; }
      const signature = failure.signature;
      const previous = streaks.get(key);
      const count = previous?.signature === signature ? previous.count + 1 : 1;
      streaks.set(key, { signature, count });
      if (count >= 3 && !holds.has(key)) {
        holds.set(key, { id: randomUUID(), ...job.videoCohort, classification: failure.classification, cause: failure.cause, heldAt: new Date().toISOString() });
      }
    },
    resume(id) {
      if (recoveryHold?.id === id) { clearCohorts(); return true; }
      if (laneHolds.resume(id)) return true;
      const entry = [...holds].find(([, hold]) => hold.id === id);
      if (!entry) return false;
      holds.delete(entry[0]);
      streaks.delete(entry[0]);
      return true;
    },
  };
}

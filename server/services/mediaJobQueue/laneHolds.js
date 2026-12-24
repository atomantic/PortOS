/** Hosted-provider lane circuit breaker; diagnostics never enter peer payloads. */
import { randomUUID } from 'node:crypto';
import { z } from '../../lib/schema/index.js';
import { HOSTED_FAILURE_CLASSES, normalizeHostedFailure } from '../../lib/video/videoFailure.js';
import { jobLane, jobSwimlane } from './jobLane.js';

const FAILURE_STREAK_TO_HOLD = 3;

export const laneHoldSchema = z.object({
  id: z.string().uuid(),
  scope: z.literal('lane'),
  lane: z.string().min(1).max(256),
  kind: z.string().min(1).max(64),
  mode: z.string().min(1).max(128),
  classification: z.enum(HOSTED_FAILURE_CLASSES),
  cause: z.string().min(1).max(240),
  heldAt: z.string().datetime(),
});

// Remote peers and the local accelerator own their own failure handling.
export const isHostedJob = (job) => jobLane(job) === 'cloud';

export function createLaneHolds() {
  const holds = new Map();
  const streaks = new Map();
  return {
    // Returns false when any entry is unreadable; the caller latches persistence
    // so the original file survives. Readable entries are kept regardless.
    restore(value) {
      holds.clear();
      streaks.clear();
      if (value === undefined || value === null) return true;
      if (!Array.isArray(value)) return false;
      let readable = true;
      for (const entry of value) {
        const result = laneHoldSchema.safeParse(entry);
        if (result.success) holds.set(result.data.lane, result.data);
        else readable = false;
      }
      return readable;
    },
    snapshot: () => [...holds.values()],
    holdFor: (job) => (isHostedJob(job) ? holds.get(jobSwimlane(job)) : undefined),
    clear() { holds.clear(); streaks.clear(); },
    // Reuses the persisted `videoFailure` field: terminal receipts already carry
    // it across a restart, and a hosted job never has a local-video failure.
    captureFailure(job, error) {
      if (!isHostedJob(job)) return;
      job.videoFailure = normalizeHostedFailure(error, { prompts: [job.params?.prompt, job.params?.negativePrompt] });
    },
    recordTerminal(job) {
      if (!isHostedJob(job) || job.status === 'canceled') return;
      const lane = jobSwimlane(job);
      if (job.status === 'completed') { streaks.delete(lane); return; }
      // A transient failure or content refusal carries no failure record: it
      // neither counts toward a hold nor interrupts a streak.
      const failure = job.status === 'failed' ? job.videoFailure : null;
      if (!failure) return;
      const previous = streaks.get(lane);
      const count = previous?.signature === failure.signature ? previous.count + 1 : 1;
      streaks.set(lane, { signature: failure.signature, count });
      if (count < FAILURE_STREAK_TO_HOLD || holds.has(lane)) return;
      holds.set(lane, { id: randomUUID(), scope: 'lane', lane, kind: job.kind, mode: lane.split(':').pop(),
        classification: failure.classification, cause: failure.cause, heldAt: new Date().toISOString() });
      console.log(`⏸️ media-job: ${lane} held after ${count} matching ${failure.classification} failures`);
    },
    resume(id) {
      const entry = [...holds].find(([, hold]) => hold.id === id);
      if (!entry) return false;
      holds.delete(entry[0]);
      streaks.delete(entry[0]);
      return true;
    },
  };
}

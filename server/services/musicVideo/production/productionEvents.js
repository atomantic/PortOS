/** Advance Music Video production when owned jobs, takes or reviews complete. */

import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { getProject } from '../projects/projects.js';
import { musicVideoEvents } from '../events.js';
import { setProductionRender, findProductionRun, projectProductionRuns } from './productionRun.js';
import { settleProductionStep, stepForJob } from './productionSteps.js';
import { SONG_CHANGED_DURING_RENDER } from '../render/renderSettlement.js';
import {
  mutateProjectRecord,
  runningHere,
  deps,
  releaseSection,
  halt,
  publish,
  short,
  track,
} from './productionRunContext.js';
import { advanceProductionSafely } from './productionAdvance.js';
import { dispatchSlot } from './productionSlotDispatch.js';

/** A job this run dispatched ended: settle its step (idempotent), then continue. */
async function onProductionJobEnded(job) {
  const tag = job?.params?.musicVideo;
  if (!tag?.projectId || !tag.productionRunId) return;
  const project = await getProject(tag.projectId);
  const run = project ? projectProductionRuns(project).find((r) => r.id === tag.productionRunId) : null;
  if (!run || !stepForJob(run, job)) return;
  const status = job.status === 'completed' ? 'completed' : job.status === 'canceled' ? 'canceled' : 'failed';
  const out = await mutateProjectRecord(tag.projectId, (current) => {
    const r = findProductionRun(current, tag.productionRunId);
    const step = stepForJob(r, job);
    return step ? settleProductionStep(current, r.id, step.key, { status, jobId: job.id, error: status === 'completed' ? null : (job.error || job.status) }) : { project: current, changed: false };
  });
  if (!out.changed || status === 'completed' || !runningHere(out.run)) return;
  await advanceProductionSafely(tag.projectId, tag.productionRunId);
  // A completed repair wakes its review through the landed take; a failed one lands none.
  if (out.step.plateRepairBasis && out.run.reviewRunId) {
    await (await deps.autoReview()).onAutoReviewPlateRepairEnded({ projectId: tag.projectId, runId: out.run.reviewRunId });
  }
}

/**
 * The review run a production owns advanced: dispatch the revised sections it
 * handed out (the board never submits those), or continue when it ended.
 */
async function onOwnedReviewAdvanced({ projectId, run: review, action } = {}) {
  if (!projectId || !review?.productionRunId) return;
  const project = await getProject(projectId);
  const run = project ? projectProductionRuns(project).find((r) => r.id === review.productionRunId) : null;
  if (!runningHere(run)) return;
  if (run.pilot?.scenes?.some((pilot) => pilot.reviewRunId === review.id)) {
    if (review.status !== 'running') await advanceProductionSafely(projectId, run.id);
    return;
  }
  if (run.reviewRunId !== review.id) return;
  if (action?.type === 'revise-document' && run.authoring) {
    await advanceProductionSafely(projectId, run.id);
    return;
  }
  if (action?.type === 'generate' && review.status === 'running' && action.sections?.length) {
    await queueHandOut(run.id, () => dispatchHandOut(projectId, run.id, review.id, action));
    return;
  }
  if (review.status !== 'running') await advanceProductionSafely(projectId, run.id);
}

// One hand-out per run at a time: two overlapping ones meet each other's plate
// review, and the second reads that as a reason to halt the run.
const queueHandOut = createKeyCachedQueue();

/** Generate the sections a review revision handed out, halting both runs on a refusal or a failure. */
async function dispatchHandOut(projectId, runId, reviewId, { revisionId, sections }) {
  // A section this hand-out never submits is released, so a resume hands it out again.
  const release = (pending) => Promise.all(pending.map((section) => releaseSection(projectId, revisionId, section.sceneId)));
  let index = 0;
  let stop = null;
  try {
    // The hand-out ahead of this one may have halted the run.
    const project = await getProject(projectId);
    if (!project || !runningHere(findProductionRun(project, runId))) {
      await release(sections);
      return;
    }
    // `index` stays on the section that halted or threw: it was never submitted either.
    for (; index < sections.length; index += 1) {
      const section = sections[index];
      stop = (await dispatchSlot(projectId, runId, { stepKind: section.kind === 'image' ? 'frame' : 'clip', sceneId: section.sceneId, revisionId })).halt;
      if (stop) break;
    }
  } catch (err) {
    // Nothing else advances this run again, so a throw must not leave it running.
    console.error(`❌ Music Video production ${short(runId)} hand-out failed: ${err.message}`);
    stop = { status: 'stopped', reason: `A step failed: ${err.message}`, error: err.message };
  }
  if (!stop) return;
  await release(sections.slice(index));
  await halt(projectId, runId, stop)
    .then((out) => publish(projectId, out.project, out.run, { type: 'idle' }))
    .catch((haltErr) => console.error(`❌ Music Video production ${short(runId)} could not halt project ${projectId} after its hand-out stopped: ${haltErr.message}`));
  const { stopAutoReview } = await deps.autoReview();
  await stopAutoReview(projectId, reviewId).catch(() => {});
}

/** A take landed on a scene: a running run waiting on generation continues. */
async function onSceneTake({ projectId } = {}) {
  if (!projectId) return;
  const project = await getProject(projectId);
  const run = project ? projectProductionRuns(project).find(runningHere) : null;
  if (run) await advanceProductionSafely(projectId, run.id);
}

const guarded = (label, fn) => (payload) => {
  track(Promise.resolve().then(() => fn(payload))
    .catch((err) => console.error(`❌ Music Video production could not continue after ${label}: ${err.message}`)));
};

musicVideoEvents.on('scene-image', guarded('a frame landed', onSceneTake));
musicVideoEvents.on('scene-video', guarded('a clip landed', onSceneTake));
musicVideoEvents.on('auto-review', guarded('its review advanced', onOwnedReviewAdvanced));

/** The Cast & Sets check-in settled (approved, skipped) or failed: a run waiting on it continues or halts. */
async function onCastAndSetsAdvanced({ projectId, stage } = {}) {
  if (!projectId || !['approved', 'skipped', 'failed'].includes(stage?.status)) return;
  const project = await getProject(projectId);
  const run = project ? projectProductionRuns(project).find(runningHere) : null;
  if (run && !run.planned) await advanceProductionSafely(projectId, run.id);
}
musicVideoEvents.on('cast-and-sets', guarded('its Cast & Sets check-in advanced', onCastAndSetsAdvanced));

// The queue listener is armed on a run's first Start/Resume (never at boot);
// the queue module is deferred because only this path needs it.
let jobListenersArmed = false;
export function armJobListeners() {
  if (jobListenersArmed) return;
  jobListenersArmed = true;
  track(deps.queue().then(({ mediaJobEvents }) => {
    const onEnded = guarded('a job ended', onProductionJobEnded);
    for (const event of ['completed', 'failed', 'canceled']) mediaJobEvents.on(event, onEnded);
  }).catch((err) => {
    jobListenersArmed = false;
    console.error(`❌ Music Video production could not watch generation jobs: ${err.message}`);
  }));
}

// Internal final-render event: settle only this run, and never advance a run
// pinned to an older process after a restart.
musicVideoEvents.on('document-render', guarded('its final document rendered', async ({ projectId, runId, jobId, status, error, attemptId, abandoned }) => {
  if (!projectId || !runId) return;
  // A render the project never names (the song changed under it) is not a delivered film (#15158).
  const settled = abandoned ? { jobId, status: 'failed', error: SONG_CHANGED_DURING_RENDER, attemptId } : { jobId, status, error, attemptId };
  const out = await mutateProjectRecord(projectId, (current) => setProductionRender(current, runId, settled));
  if (runningHere(out.run)) await advanceProductionSafely(projectId, runId);
}));

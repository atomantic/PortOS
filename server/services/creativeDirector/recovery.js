/**
 * Creative Director — boot-time recovery.
 *
 * A restart aborts in-flight renders and drops runSceneRender's listeners, leaving
 * projects in `rendering` / `stitching` forever. After the media-job queue reloads, for
 * each mid-flight project (planning/rendering/stitching) we:
 *   1. Reset scenes stuck in `rendering` / `evaluating` to `pending`. A paid render is
 *      never submitted again: see `recoverPaidScene`.
 *   2. Fail persisted `running` runs[] rows: advanceAfterSceneSettled's guard treats
 *      any non-terminal run as "another worker is on it" and would refuse to resume.
 *   3. Call `advanceAfterSceneSettled` to resume from wherever the project stopped.
 */

import { listProjects, updateScene, updatePlanStep, updateProject } from './local.js';
import { listJobs, cancelJob } from '../mediaJobQueue/index.js';
import { inflightRuns, ownedLiveJobs, retireRuns } from './stopProject.js';
import { finishedJobResult } from './finishedJobResult.js';
import { failedJobHold, findSceneRenderJob, interruptedScenePatch, isMeteredBackend } from './sceneRetryPolicy.js';
import { logFailureWithStack } from '../../lib/failureLogging.js';
import { PROJECT_RUNNING_STATUSES } from '../../lib/creative/creativeDirectorPresets.js';

// cos.start() awaits this before resetOrphanedTasks(), which would otherwise respawn
// stale CD tasks before recoverInFlightProjects() retires them (two agents, one project).
let resolveRecoveryDone;
export const cdRecoveryDone = new Promise((resolve) => {
  resolveRecoveryDone = resolve;
});

// Auto-advanced on boot: the user expects them to keep running.
const RECOVERABLE_STATUSES = PROJECT_RUNNING_STATUSES;
// Stale state is cleaned but not auto-advanced: `paused` means the user pressed Pause.
const CLEANUP_ONLY_STATUSES = new Set(['paused']);
const STUCK_SCENE_STATUSES = new Set(['rendering', 'evaluating']);

/**
 * Settle a scene whose render or clip is paid for, so recovery does not buy it twice.
 * A job that is still live gets its listener back, a finished clip goes to the picture
 * check, and a render that may have reached the provider waits for the user. Null when
 * the scene is free to render again.
 */
async function recoverPaidScene(project, scene) {
  const job = findSceneRenderJob(listJobs(), project.id, scene);
  if (scene.status === 'evaluating') {
    const paidClip = scene.renderedJobId
      && (scene.renderAttempt?.jobId === scene.renderedJobId || (job?.id === scene.renderedJobId && isMeteredBackend(job.params?.mode)));
    return paidClip ? {} : null;
  }
  const isPaidJob = isMeteredBackend(job?.params?.mode);
  // A queued job of a paused project is canceled below, unless its provider accepted it before the restart.
  if (isPaidJob && (job.status === 'running' || (job.status === 'queued' && (project.status !== 'paused' || job.remoteSubmittedAt)))) {
    const { adoptSceneRender } = await import('./sceneRunner.js');
    adoptSceneRender(project, scene, job.id);
    console.log(`🔄 CD recovery: ${project.id} scene ${scene.sceneId} keeps its live render ${job.id.slice(0, 8)}`);
    return { adoptedJobId: job.id };
  }
  const patch = interruptedScenePatch(scene, job, 'PortOS restarted while it was running');
  if (patch.status === 'pending') return null;
  await updateScene(project.id, scene.sceneId, patch);
  return { holdReason: patch.renderHold?.reason ?? null };
}

/** A plan step's metered media job, found by owner and start time. */
function planStepJob(step, projectId) {
  const startedAt = Date.parse(step.startedAt ?? '') || 0;
  return listJobs().find((j) => j.owner === `creative-director:${projectId}` && isMeteredBackend(j.params?.mode)
    && startedAt > 0 && (Date.parse(j.queuedAt ?? '') || 0) >= startedAt);
}

// Its provider accepted it before the restart, and the media queue goes on collecting it.
const isContinuedRender = (job) => Boolean(job?.remoteSubmittedAt) && ['queued', 'running'].includes(job.status);

/** Give the plan steps whose accepted render continues their listener back. Returns the ids they own. */
async function adoptPlanStepRenders(project) {
  const adopted = { stepIds: new Set(), jobIds: new Set(), runIds: new Set() };
  for (const step of (project.plan?.steps || []).filter((s) => s.status === 'running')) {
    const job = planStepJob(step, project.id);
    if (!isContinuedRender(job)) continue;
    const runId = project.runs?.findLast((run) => run.kind === 'plan-step' && run.stepId === step.stepId)?.runId;
    const { adoptPlanStepJob } = await import('./planAdvance.js');
    adoptPlanStepJob(project, step.stepId, job.id, runId);
    adopted.stepIds.add(step.stepId);
    adopted.jobIds.add(job.id);
    if (runId) adopted.runIds.add(runId);
    console.log(`🔄 CD recovery: ${project.id} step ${step.stepId} keeps its live render ${job.id.slice(0, 8)}`);
  }
  return adopted;
}

/** The same rule for a plan step without a live render. */
async function interruptedPlanStepPatch(step, projectId) {
  const job = planStepJob(step, projectId);
  if (!job || job.status === 'queued') return { status: 'pending' };
  if (job.status === 'completed') return { status: 'done', result: await finishedJobResult(job) };
  const hold = failedJobHold({ job, subject: 'This step', error: job.error || 'PortOS restarted while it was running' });
  return hold ? { status: 'blocked', result: { jobId: job.id, jobStatus: job.status, reason: hold.reason } } : { status: 'pending' };
}

async function recoverLegacyProject(project, { recoveryStartedAt, completedAt, advanceAfterSceneSettled, advanceAfterPlanStepSettled }) {
  // CDO Phase 2 (#2184): plan steps stuck in `running` lost their listener; reset to
  // `pending` for re-dispatch (their `plan-step` run rows are reaped by staleRuns below).
  const planSteps = Array.isArray(project.plan?.steps) ? project.plan.steps : [];
  const adoptedSteps = await adoptPlanStepRenders(project);
  const stuckPlanSteps = planSteps.filter((s) => s.status === 'running' && !adoptedSteps.stepIds.has(s.stepId));
  for (const step of stuckPlanSteps) {
    await updatePlanStep(project.id, step.stepId, await interruptedPlanStepPatch(step, project.id))
      .catch((e) => console.log(`⚠️ CD recovery: reset plan step ${step.stepId} of ${project.id} failed: ${e.message}`));
  }
  if (stuckPlanSteps.length) {
    console.log(`🔄 CD recovery: ${project.id} settled ${stuckPlanSteps.length} stuck plan step(s)`);
  }

  const scenes = project.treatment?.scenes || [];
  const stuckScenes = scenes.filter((s) => STUCK_SCENE_STATUSES.has(s.status));
  const stuck = [];
  const adoptedJobs = new Set(adoptedSteps.jobIds);
  let holdReason = null;
  for (const scene of stuckScenes) {
    const paid = await recoverPaidScene(project, scene);
    if (!paid) stuck.push(scene);
    if (paid?.adoptedJobId) adoptedJobs.add(paid.adoptedJobId);
    holdReason ??= paid?.holdReason ?? null;
  }
  for (const scene of stuck) {
    // A paused project's finished render keeps `evaluating` so resume re-evaluates the existing clip.
    if (project.status === 'paused' && scene.renderedJobId) continue;
    await updateScene(project.id, scene.sceneId, { status: 'pending' })
      .catch((e) => console.log(`⚠️ CD recovery: reset scene ${scene.sceneId} of ${project.id} failed: ${e.message}`));
  }
  const resetCount = stuck.filter(
    (s) => !(project.status === 'paused' && s.renderedJobId),
  ).length;
  if (resetCount) {
    console.log(`🔄 CD recovery: ${project.id} reset ${resetCount} stuck scene(s) to pending`);
  }
  // Reap stale `running` runs AND retire their CoS tasks: resetOrphanedTasks would
  // otherwise respawn them, racing the fresh task recovery enqueues. `retireRuns` owns
  // that contract; nothing can be alive to kill, since this runs at boot.
  const staleRuns = inflightRuns(project).filter((r) => r.status === 'running' && !adoptedSteps.runIds.has(r.runId));
  if (staleRuns.length) {
    await retireRuns(project.id, {
      runs: staleRuns,
      reason: 'interrupted by restart',
      taskMetadata: { interruptedByRestart: 'true', recoveredAt: completedAt },
    });
    console.log(`🔄 CD recovery: ${project.id} reaped ${staleRuns.length} stale running run(s)`);
  }
  // Cancel media-queue jobs this project owns that initMediaJobQueue() restored, so a
  // doomed render neither burns GPU nor races the fresh render for the same owner.
  // Cancel BOTH queued AND running: the queue worker dequeues restored jobs at once, so
  // a disk-`queued` job may already be `running`. Only jobs queued BEFORE recovery
  // started: recovery is fire-and-forget, so a later queuedAt is the user's own
  // Resume and must not be canceled. (Jobs the queue already marked failed are terminal.)
  const orphaned = ownedLiveJobs(listJobs(), project.id)
    .filter((j) => {
      if (adoptedJobs.has(j.id)) return false;
      const qa = new Date(j.queuedAt || 0).getTime();
      return qa > 0 && qa < recoveryStartedAt;
    });
  for (const job of orphaned) {
    await cancelJob(job.id)
      .catch((e) => console.log(`⚠️ CD recovery: cancel orphaned ${job.status} job ${job.id} for ${project.id} failed: ${e.message}`));
  }
  if (orphaned.length) {
    console.log(`🔄 CD recovery: ${project.id} canceled ${orphaned.length} orphaned job(s) (mix of queued + already-dequeued, all from pre-recovery snapshot)`);
  }
  if (holdReason) {
    await updateProject(project.id, { status: 'paused', failureReason: holdReason });
    console.log(`⏸️  CD recovery: ${project.id} paused: ${holdReason}`);
    return false;
  }
  // The adopted render advances the project when it settles; a pass now would render beside it.
  if (adoptedJobs.size) return RECOVERABLE_STATUSES.has(project.status);
  // Only auto-advance projects the user expects to be running; `paused` ones just needed the cleanup.
  if (RECOVERABLE_STATUSES.has(project.status)) {
    // CDO Phase 2 (#2184): a directive-driven project resumes via the plan advance loop; legacy video projects use the scene loop.
    if (project.directive) {
      advanceAfterPlanStepSettled(project.id)
        .catch((e) => logFailureWithStack(`❌ CD recovery: plan advance for ${project.id} failed`, e));
      return true;
    }
    // A mid-stitch project still has status='stitching', which advanceAfterSceneSettled's
    // dedup guard exits on; flip to 'rendering' so it re-evaluates and re-fires runStitch.
    if (project.status === 'stitching' && !project.finalVideoId) {
      await updateProject(project.id, { status: 'rendering' })
        .catch((e) => console.log(`⚠️ CD recovery: reset stitching→rendering for ${project.id} failed: ${e.message}`));
    }
    advanceAfterSceneSettled(project.id)
      .catch((e) => logFailureWithStack(`❌ CD recovery: advance for ${project.id} failed`, e));
    return true;
  }
  return false;
}

export async function recoverInFlightProjects() {
  try {
    // Jobs the user enqueues after this snapshot must survive boot recovery.
    const recoveryStartedAt = Date.now();
    const projects = await listProjects();
    const needsCleanup = projects.filter(
      (p) => RECOVERABLE_STATUSES.has(p.status) || CLEANUP_ONLY_STATUSES.has(p.status),
    );
    if (!needsCleanup.length) return { resumed: 0 };

    const { advanceAfterSceneSettled } = await import('./completionHook.js');
    const { advanceAfterPlanStepSettled } = await import('./planAdvance.js');
    const completedAt = new Date().toISOString();
    let localInstanceIdPromise;
    let resumed = 0;
    for (const project of needsCleanup) {
      try {
        if (project.workspace === 'video') {
          if (project.videoReplica || !project.videoOwnerInstanceId) continue;
          localInstanceIdPromise ??= import('../instanceIdentity.js').then(({ getInstanceId }) => getInstanceId());
          if (project.videoOwnerInstanceId !== await localInstanceIdPromise) continue;

          const { reconcileVideoExecution } = await import('./videoExecution.js');
          const { runIds } = await adoptPlanStepRenders(project);
          await retireRuns(project.id, { runs: inflightRuns(project).filter((run) => !runIds.has(run.runId)), reason: 'Video production paused after restart', taskMetadata: { interruptedByRestart: 'true' } });
          await reconcileVideoExecution(project.id, { restarting: true });
          for (const scene of (project.treatment?.scenes || []).filter((s) => s.status === 'rendering')) {
            const job = findSceneRenderJob(listJobs(), project.id, scene);
            if (!isContinuedRender(job)) continue;
            const { adoptSceneRender } = await import('./sceneRunner.js');
            adoptSceneRender(project, scene, job.id);
          }
          continue;
        }
        // A peer replica carries another install's run state.
        if (project.peerReplica) continue;
        const didResume = await recoverLegacyProject(project, {
          recoveryStartedAt, completedAt, advanceAfterSceneSettled, advanceAfterPlanStepSettled,
        });
        if (didResume) resumed += 1;
      } catch (error) {
        logFailureWithStack(`❌ CD recovery: project ${project.id} failed`, error);
      }
    }
    console.log(`🔄 CD recovery: resumed ${resumed} in-flight project(s)`);
    return { resumed };
  } finally {
    resolveRecoveryDone();
  }
}

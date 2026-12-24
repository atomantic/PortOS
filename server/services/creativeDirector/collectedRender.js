/**
 * Creative Director: an accepted render that a Retry in the Render Queue checks again goes back to the scene or plan
 * step that waits for it. The failed run removed its listener, and the queue keeps the job id. The Video workspace
 * finds the finished job by itself on Resume.
 */

import { getProject, updatePlanStep, updateProject, updateRun, updateScene } from './local.js';
import { adoptPlanStepJob } from './planAdvance.js';
import { adoptSceneRender } from './sceneRunner.js';

const OWNER = /^(?:cd|creative-director):([^:]+)/;

/** `job` is the queue job as it was before the check. */
export async function returnCheckedRender({ id: jobId, owner }) {
  const projectId = OWNER.exec(owner ?? '')?.[1];
  const project = projectId && await getProject(projectId);
  if (!project || project.workspace === 'video') return;

  const scene = project.treatment?.scenes?.find((s) => s.renderHold?.jobId === jobId);
  const step = project.plan?.steps?.find((s) => s.status === 'blocked' && s.result?.jobId === jobId);
  if (!scene && !step) return;
  // Paused only for this render: it goes on. A project that the user paused or stopped has another reason or none.
  if (project.status === 'paused' && project.failureReason?.includes(scene?.renderHold.reason ?? step.result.reason)) {
    await updateProject(projectId, { status: 'rendering', failureReason: null });
  }
  if (scene) {
    await updateScene(projectId, scene.sceneId, { status: 'rendering', renderHold: null });
    adoptSceneRender(project, scene, jobId);
    return;
  }
  const runId = project.runs?.findLast((run) => run.kind === 'plan-step' && run.stepId === step.stepId)?.runId;
  if (runId) await updateRun(projectId, runId, { status: 'running', completedAt: null, failureReason: null });
  await updatePlanStep(projectId, step.stepId, { status: 'running', result: null });
  adoptPlanStepJob(project, step.stepId, jobId, runId);
}

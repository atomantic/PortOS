/**
 * Per-shot approval and upgrade of draft clips to the final tier (#16136).
 *
 * `approveFinal` ticks or clears shots; `upgradeApproved` plans (always) and, unless `dryRun`, runs the
 * upgrade by one of two methods per shot: `upscale` processes the approved draft with the configured
 * upscaler and selects the resulting take when it lands; `rerender`
 * submits a final-tier clip from the same prompt and references. A re-render has no seed to repeat, so
 * it lands beside the draft as an unselected take for the director to compare and pick.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { finalApprovalPatch, finalTierCounts, sceneClipIsFinal, sceneFinalApproved, selectedVideoTake } from '../../lib/musicVideo/musicVideoFinalApproval.js';
import { sceneRenderTierChoices } from '../../lib/musicVideo/musicVideoRenderTier.js';
import { musicVideoUpscaleSettings } from '../../lib/musicVideo/musicVideoUpscale.js';
import { resolveFalApiKey } from '../falQueue.js';
import { getSettings } from '../settings.js';
import { upscalePlanBlocker } from '../videoGen/upscalePlanBlocker.js';
import { mutateProjectRecord } from './projects/projects.js';
import { submitShotUpscale } from './shots/shotUpscale.js';
import { requireProject } from './requireProject.js';
import { renderSceneClips } from './sceneCardRender.js';
import { listInFlightSceneJobs } from './sceneJobs.js';

// Shots on their way to the queue, where a second request cannot see them yet.
const submitting = new Set();
const submitKey = (projectId, sceneId) => `${projectId}/${sceneId}`;
const finalIsRendering = (projectId, sceneId) => submitting.has(submitKey(projectId, sceneId))
  || listInFlightSceneJobs(projectId).some((job) => job.sceneId === sceneId && job.lane === 'video' && job.tier === 'final');

const findScene = (project, sceneId) => {
  const scene = project.scenes?.find((entry) => entry.sceneId === sceneId);
  if (!scene) throw new ServerError(`Shot ${sceneId} not found`, { status: 404, code: 'NOT_FOUND' });
  return scene;
};

/**
 * Approve or clear `sceneIds`; returns the project's tier counts and the changed shots, and with
 * `{ edit: true }` the edit result (editResult.js) between the record before and after.
 */
export async function approveFinal(projectId, { sceneIds, approved }, { edit = false } = {}) {
  const { applySceneUpdate } = await import('./projects/projectsLogic.js');
  const editWindow = edit ? {} : null;
  const { project, scenes } = await mutateProjectRecord(projectId, (current) => {
    let project = current;
    const scenes = sceneIds.map((sceneId) => {
      const outcome = finalApprovalPatch(findScene(current, sceneId), approved);
      if (outcome.problem) throw new ServerError(`${outcome.problem} (${sceneId})`, { status: 422, code: 'MUSIC_VIDEO_FINAL_NEEDS_CLIP' });
      const { project: next, updated } = applySceneUpdate(project, sceneId, outcome.patch);
      project = next;
      return updated;
    });
    return { project, scenes };
  }, { presentProject: false, edit: editWindow });
  const counts = finalTierCounts(project.scenes);
  if (!editWindow) return { scenes, counts };
  const { presentEditResult } = await import('./editResult.js');
  return { scenes, counts, edit: await presentEditResult(editWindow) };
}

/** One shot's upgrade plan: `{ sceneId, status, ... }` where `status` is `ready` or the reason it is skipped. */
async function planShot(project, scene, method, upscale) {
  if (!selectedVideoTake(scene)) return { sceneId: scene.sceneId, status: 'no-clip' };
  if (sceneClipIsFinal(scene)) return { sceneId: scene.sceneId, status: 'already-final' };
  if (!sceneFinalApproved(scene)) return { sceneId: scene.sceneId, status: 'not-approved' };
  if (method === 'upscale') {
    const shot = { sceneId: scene.sceneId, status: 'ready', method, ...upscale };
    const { upscaleMethod, upscaleTargetResolution } = upscale;
    if (upscaleMethod === 'fal-topaz') return { ...shot, historyId: scene.videoHistoryId, costUsd: null };
    if (!['realesrgan', 'fal-seedvr2', 'local-ltx25'].includes(upscaleMethod)) return { ...shot, costUsd: 0 };
    const planMethod = upscaleMethod === 'local-ltx25' ? 'ltx' : upscaleMethod;
    const requireCost = planMethod === 'fal-seedvr2';
    const { planUpscaleHistoryItem } = await import('../videoGen/upscaleVideo.js');
    const plan = await planUpscaleHistoryItem(scene.videoHistoryId, {
      method: planMethod,
      ...(requireCost ? { targetResolution: upscaleTargetResolution } : {}),
    }).catch((error) => ({ error: error.message }));
    if ('error' in plan) return { ...shot, status: 'upscale-blocked', reason: plan.error };
    const blocker = upscalePlanBlocker(plan, { requireCost });
    if (blocker) {
      // The panel offers an install action whenever a target is present.
      const install = planMethod === 'realesrgan'
        ? {
          upscalerSupported: plan.runtime.supported,
          upscalerInstallTarget: blocker.code === 'REALESRGAN_NOT_READY' ? plan.runtime.installTarget ?? null : null,
        }
        : {};
      return { ...shot, status: 'upscale-blocked', reason: blocker.message, ...install };
    }
    return { ...shot, costUsd: requireCost ? plan.estimatedCostUsd : 0 };
  }
  const choices = sceneRenderTierChoices(project.videoSettings?.backend, { scene, scenes: project.scenes, videoSettings: project.videoSettings, songDurationSec: project.audioAnalysis?.durationSec ?? null });
  const final = choices?.find((choice) => choice.tier === 'final');
  if (!final) return { sceneId: scene.sceneId, status: 'no-final-tier' };
  if (finalIsRendering(project.id, scene.sceneId)) return { sceneId: scene.sceneId, status: 'rendering' };
  return { sceneId: scene.sceneId, status: 'ready', method, resolution: final.resolution, costUsd: final.costUsd };
}

async function planUpgrade(project, { sceneIds, method, ...overrides }) {
  const settings = { ...project.videoSettings, ...overrides };
  const falConfigured = method === 'upscale' && !settings.upscaleMethod && Boolean(resolveFalApiKey(await getSettings()));
  const upscale = method === 'upscale' ? musicVideoUpscaleSettings(settings, falConfigured) : null;
  const scenes = sceneIds ? sceneIds.map((id) => findScene(project, id)) : (project.scenes || []).filter(sceneFinalApproved);
  const shots = [];
  for (const scene of scenes) shots.push(await planShot(project, scene, method, upscale));
  const priced = shots.filter((shot) => shot.status === 'ready');
  // A lane PortOS cannot price leaves the total unknown rather than understated.
  const totalCostUsd = priced.some((shot) => shot.costUsd == null) ? null : priced.reduce((sum, shot) => sum + shot.costUsd, 0);
  return { method, ...upscale, shots, totalCostUsd };
}

/** Submit one final clip, or none while an earlier one of the shot is on its way: each is paid for. */
async function submitRerender(project, sceneId) {
  if (finalIsRendering(project.id, sceneId)) return { ok: false, status: 'rendering' };
  const key = submitKey(project.id, sceneId);
  submitting.add(key);
  try {
    return await renderSceneClips(project, { sceneId, tier: 'final' });
  } finally {
    submitting.delete(key);
  }
}

/** Plan the upgrade and, unless `dryRun`, run it; each shot reports its own `ok` or error. */
export async function upgradeApproved(projectId, { sceneIds, method, dryRun = false, topazQuotes, ...overrides }) {
  const project = await requireProject(projectId);
  const plan = await planUpgrade(project, { sceneIds, method, ...overrides });
  if (dryRun) return { dryRun: true, ...plan, counts: finalTierCounts(project.scenes) };
  const results = [];
  for (const shot of plan.shots) {
    if (shot.status !== 'ready') {
      results.push({ sceneId: shot.sceneId, ok: false, status: shot.status, ...(shot.reason ? { error: shot.reason } : {}) });
      continue;
    }
    try {
      const scene = findScene(project, shot.sceneId);
      const outcome = method === 'upscale'
        ? await submitShotUpscale(projectId, shot.sceneId, scene.videoHistoryId, {
          method: shot.upscaleMethod, targetResolution: shot.upscaleTargetResolution,
          topazToken: topazQuotes?.[shot.sceneId], requireApproval: true,
        }).then(({ job, takeId }) => job ? { jobId: job.jobId, status: job.status } : { takeId })
        : await submitRerender(project, shot.sceneId);
      results.push({ sceneId: shot.sceneId, ok: true, method, ...outcome });
    } catch (error) {
      results.push({ sceneId: shot.sceneId, ok: false, error: error.message, code: error.code || null });
    }
  }
  const latest = await requireProject(projectId);
  return { dryRun: false, ...plan, results, counts: finalTierCounts(latest.scenes) };
}

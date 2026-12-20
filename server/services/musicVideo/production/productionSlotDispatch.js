/** Reserve and submit a generation slot for Music Video production. */

import { selectedVideoTake } from '../../../lib/musicVideo/musicVideoFinalApproval.js';
import { grokUnattendedClipsMessage } from '../../../lib/grok/restrictedVideo.js';
import { requireProject } from '../requireProject.js';
import { PRODUCTION_PROCESS_ID as PROCESS_ID } from '../processPins.js';
import { quoteProductionSpend, findProductionRun } from './productionRun.js';
import { assertProductionPilotRoute, pendingStillRepair } from './productionPlan.js';
import { reserveProductionStep, settleProductionStep } from './productionSteps.js';
import {
  assertRouteAllowed,
  stepCostModelId,
  stepPriceUsd,
  sceneRequirement,
} from './productionPool.js';
import { loadSceneCastMedia } from '../cast/castGuideMedia.js';
import { admitClipPlates } from './productionPlatePreflight.js';
import {
  releaseSection,
  deps,
  mutateProjectRecord,
  LIMIT_CODES,
  short,
  cancelOwnedJobs,
} from './productionRunContext.js';

// ---- dispatching one generation ----------------------------------------------

/**
 * Choose a pool route for one scene slot, enforce it, reserve the step, and
 * enqueue. Returns `{ ok: true }`, or `{ halt: {status, reason} }` when the
 * run cannot continue as configured, or `{ ok: false }` when the slot is
 * simply busy (another advance got there first).
 */
export async function dispatchSlot(projectId, runId, { stepKind, sceneId, revisionId = null, plateRepairBasis = null }) {
  let project = await requireProject(projectId);
  let run = findProductionRun(project, runId);
  let scene = (project.scenes || []).find((s) => s.sceneId === sceneId);
  if (!scene) return { ok: false };
  const repair = stepKind === 'frame' && !revisionId ? pendingStillRepair(scene) : null;
  const stillRepair = repair ? { at: repair.at, replaces: repair.replaces } : null;
  // A director can choose a different frame after the scheduler inspected the board.
  if (stepKind === 'frame' && scene.referenceImageId && !stillRepair && !plateRepairBasis && !revisionId) return { ok: false };
  if (stepKind === 'clip') {
    const held = await admitClipPlates(projectId, runId, scene, revisionId, dispatchSlot);
    if (held) {
      // No clip was submitted, so a revision's claim would hide this section from the
      // hand-out that follows the plate repair (#20709). A halt releases it in the caller.
      if (revisionId && !held.halt) await releaseSection(projectId, revisionId, sceneId);
      return held;
    }
    project = await requireProject(projectId);
    run = findProductionRun(project, runId);
    scene = project.scenes.find((entry) => entry.sceneId === sceneId);
  }
  const requirement = sceneRequirement(project, scene, stepKind, stepKind === 'frame' ? await loadSceneCastMedia(scene, { project }) : null);
  const env = await deps.loadEnv();
  const choice = await deps.chooseRoute(run, requirement, env);
  if (!choice?.route) {
    // Grok clips this build cannot save: one line naming every shot still waiting on a clip (#24727).
    const grok = stepKind === 'clip' ? env.grokRestrictedVideo : null;
    if (grok?.imageToVideo === 'unavailable' && (run.pool || []).some((r) => r.kind === 'video' && r.mode === 'grok')
      && (choice?.reasons || []).some((reason) => reason.startsWith(`Grok ${grok.version} on this Mac`))) {
      const shots = (project.scenes || []).filter((s) => s.referenceImageId && !selectedVideoTake(s)).length || 1;
      return { halt: { status: 'blocked', code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE', reason: grokUnattendedClipsMessage({ version: grok.version, shots }) } };
    }
    return { halt: { status: 'blocked', reason: `No allowed route can generate the ${stepKind} for "${scene.label || sceneId}": ${(choice?.reasons || []).join('; ')}` } };
  }
  // Enforced for ANY chooser — a model's pick outside the pool never reaches the queue.
  const refused = await assertRouteAllowed(run, choice.route, requirement, env).then(() => null, (err) => err);
  if (refused) return { halt: { status: 'blocked', reason: refused.message } };
  try { assertProductionPilotRoute(project, run, sceneId, stepKind, choice.route); }
  catch (error) { return { halt: { status: 'blocked', reason: error.message } }; }
  const costUsd = stepPriceUsd({ route: choice.route, project, scene, stepKind });
  await mutateProjectRecord(projectId, (current) => quoteProductionSpend(current, runId, { kind: stepKind, sceneId, costUsd }));

  const reserved = await mutateProjectRecord(projectId, (current) => reserveProductionStep(current, runId, {
    kind: stepKind, sceneId, revisionId, plateRepairBasis, stillRepair, route: choice.route, rationale: choice.rationale, processId: PROCESS_ID,
    costUsd: stepPriceUsd({ route: choice.route, project: current, scene: (current.scenes || []).find((s) => s.sceneId === sceneId), stepKind }),
    costModelId: stepCostModelId({ route: choice.route, project: current, scene: (current.scenes || []).find((s) => s.sceneId === sceneId), stepKind }),
  })).catch((err) => ({ error: err }));
  if (reserved.error) {
    const code = reserved.error.code;
    if (LIMIT_CODES.has(code)) return { halt: { status: 'limit-reached', reason: reserved.error.message } };
    if (code === 'PRODUCTION_STEP_IN_FLIGHT' || code === 'PRODUCTION_NOT_RUNNING' || code === 'PRODUCTION_INTERRUPTED' || code === 'PRODUCTION_PLATE_CHANGED') return { ok: false };
    throw reserved.error;
  }
  const { step } = reserved;
  const tag = { projectId, sceneId, productionRunId: runId, productionStepKey: step.key, ...(revisionId ? { revisionId } : {}),
    ...(step.stillRepair ? { replaceSelection: true, expectedSelection: step.stillRepair.replaces, stillRepairAt: step.stillRepair.at } : {}) };
  const sent = await deps.dispatch({ stepKind, project: reserved.project, scene: reserved.project.scenes.find((s) => s.sceneId === sceneId), route: choice.route, tag, settings: env.settings })
    .catch((err) => ({ error: err }));
  if (sent.error) {
    await mutateProjectRecord(projectId, (current) => settleProductionStep(current, runId, step.key, { status: 'refused', error: sent.error.message,
      errorCode: sent.error.code || 'PRODUCTION_INVALID_REQUEST',
      // Invalid input/capability refusals cannot heal by repeating the request.
      // Availability and transport errors remain explicitly resumable.
      retryBlocked: [400, 422].includes(sent.error.status) || /(?:UNSUPPORTED|INCAPABLE)$/.test(sent.error.code || ''),
    }));
    if (revisionId) await releaseSection(projectId, revisionId, sceneId);
    console.warn(`⚠️ Music Video production ${short(runId)} ${stepKind} for ${sceneId} refused: ${sent.error.message}`);
    return { halt: { status: 'blocked', reason: `The ${stepKind} for "${scene.label || sceneId}" was refused: ${sent.error.message}` } };
  }
  const linked = await mutateProjectRecord(projectId, (current) => settleProductionStep(current, runId, step.key, { status: 'queued', jobId: sent.jobId }));
  console.log(`🎬 Music Video production ${short(runId)} ${stepKind} ${sceneId} → ${choice.route.mode}${choice.route.model ? `/${choice.route.model}` : ''} job ${String(sent.jobId).slice(0, 8)}`);
  // Stopped while this submission was in flight: its job must not run.
  if (linked.run.status !== 'running') await cancelOwnedJobs(runId, { includeRunning: false, jobIds: [sent.jobId] });
  return { ok: true };
}

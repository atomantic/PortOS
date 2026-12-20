/** Preflight selected Music Video plates and repair stale plate evidence. */

import { currentAdjacency, currentPlateEvidence, footagePlateScenes, plateAdjacencyFailed, plateRequirementBasis, selectedPlateTake, selectedPlatePasses } from '../../../lib/musicVideo/musicVideoPlateEvidence.js';
import { ensureSceneTakes, selectSceneTake } from '../takes.js';
import { musicVideoTakeChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { requireProject } from '../requireProject.js';
import { PRODUCTION_PROCESS_ID as PROCESS_ID } from '../processPins.js';
import { assertProductionActive, findProductionRun, stalePlateReason } from './productionRun.js';
import { assertProductionStepOpen } from './productionPlan.js';
import { reserveProductionStep, settleProductionStep } from './productionSteps.js';
import { deps, mutateProjectRecord, LIMIT_CODES } from './productionRunContext.js';

/**
 * Preflight candidates once per run and shot basis; one repair, then a resumable stop.
 * `forClip` (this shot is about to be animated) also rules out a plate made for an
 * earlier version of the shot: its clip would land unselected.
 */
async function preflightPlate(projectId, runId, sceneId, { forClip = false } = {}) {
  const project = await requireProject(projectId);
  const run = assertProductionActive(project, runId, PROCESS_ID);
  const original = project.scenes.find((scene) => scene.sceneId === sceneId);
  const basis = plateRequirementBasis(original, 'start', project);
  const repairSteps = run.steps.filter((step) => step.sceneId === sceneId && step.plateRepairBasis === basis);
  if (repairSteps.some((step) => ['reserved', 'queued'].includes(step.status))) return { ok: false };
  const plates = ensureSceneTakes(original).filter((take) => take.kind === 'image' && take.status !== 'rejected' && take.use !== 'motion-reference');
  const outdated = (take) => forClip && musicVideoTakeChanges(project, original, take).length > 0;
  const stale = plates.some((take) => take.assetId === original.referenceImageId && outdated(take));
  const takes = plates.filter((take) => !outdated(take))
    .sort((a, b) => Number(b.assetId === original.referenceImageId) - Number(a.assetId === original.referenceImageId));
  let reviewer;
  for (const take of takes) {
    let evidence = currentPlateEvidence(original, take, project);
    if (evidence?.runId !== runId || (evidence.verdict === 'unverified' && evidence.reviewedAt < run.resumedAt)) evidence = null;
    if (!evidence) {
      const prepared = reviewer || await deps.resolvePlateReviewer(run.reviewer).catch((error) => ({ error }));
      if (prepared.error) return { halt: { status: 'blocked', reason: `Plate review needed: ${prepared.error.message}` } };
      reviewer = prepared;
      const reserved = await mutateProjectRecord(projectId, (current) => {
        const scene = current.scenes.find((entry) => entry.sceneId === sceneId);
        if (plateRequirementBasis(scene, 'start', current) !== basis || scene.referenceImageId !== original.referenceImageId) throw new ServerError('Plate selection or intent changed during preflight', { code: 'PRODUCTION_PLATE_CHANGED' });
        return reserveProductionStep(current, runId, { kind: 'plate', sceneId, rationale: 'Inspect the saved still prompt and rendering quality before animation', route: { kind: 'plate', mode: reviewer.provider.id, model: reviewer.model }, costUsd: reviewer.costUsd, processId: PROCESS_ID });
      }).catch((error) => ({ error }));
      if (reserved.error) return { halt: { status: LIMIT_CODES.has(reserved.error.code) ? 'limit-reached' : 'blocked', reason: `Plate review needed: ${reserved.error.message}` } };
      const verifyCurrent = async (execution) => {
        if (execution?.provider && (execution.provider.id !== reviewer.provider.id || (reviewer.model && execution.model !== reviewer.model))) throw new ServerError('The selected plate reviewer changed before execution', { code: 'PRODUCTION_ROUTE_NOT_ALLOWED' });
        const current = await requireProject(projectId);
        assertProductionStepOpen(current, runId, reserved.step.key, { sceneId, kind: 'plate', processId: PROCESS_ID });
        const scene = current.scenes.find((entry) => entry.sceneId === sceneId);
        if (plateRequirementBasis(scene, 'start', current) !== basis || scene.referenceImageId !== original.referenceImageId
          || !ensureSceneTakes(scene).some((entry) => entry.assetId === take.assetId && entry.status !== 'rejected')) throw new ServerError('Plate changed during preflight', { code: 'PRODUCTION_PLATE_CHANGED' });
      };
      const result = await deps.reviewPlate({ scene: original, subjects: project.concept?.subjects || [], project, assetId: take.assetId, prompt: take.prompt ?? original.framePrompt ?? original.prompt ?? '', runId, reviewer, beforeExecute: verifyCurrent }).catch((error) => ({ error }));
      await mutateProjectRecord(projectId, (current) => settleProductionStep(current, runId, reserved.step.key, { status: result.error ? 'failed' : 'completed', error: result.error?.message }));
      if (result.error) return { halt: { status: 'blocked', reason: `Plate review needed: ${result.error.message}` } };
      evidence = result;
      const saved = await mutateProjectRecord(projectId, (current) => {
        assertProductionActive(current, runId, PROCESS_ID);
        const scene = current.scenes.find((entry) => entry.sceneId === sceneId);
        if (plateRequirementBasis(scene, 'start', current) !== basis || scene.referenceImageId !== original.referenceImageId) throw new ServerError('Plate changed during review', { code: 'PRODUCTION_PLATE_CHANGED' });
        const sceneTakes = ensureSceneTakes(scene);
        if (!sceneTakes.some((entry) => entry.assetId === take.assetId && entry.status !== 'rejected')) throw new ServerError('Plate was removed or rejected during review', { code: 'PRODUCTION_PLATE_CHANGED' });
        return { project: { ...current, scenes: current.scenes.map((entry) => entry.sceneId === sceneId ? { ...entry, takes: sceneTakes.map((candidate) => candidate.assetId === take.assetId && candidate.kind === 'image' ? { ...candidate, plateEvidence: evidence } : candidate) } : entry) } };
      }).catch((error) => ({ error }));
      if (saved.error) return { halt: { status: 'blocked', reason: `Plate review needed: ${saved.error.message}` } };
    }
    if (evidence.verdict === 'unverified') return { halt: { status: 'blocked', reason: 'Plate review needed: inconclusive evidence. Select or repair a plate, then resume.' } };
    if (selectedPlatePasses({ ...original, referenceImageId: take.assetId, takes: [{ ...take, plateEvidence: evidence }] }, runId, project)) {
      const selected = await mutateProjectRecord(projectId, (current) => {
        assertProductionActive(current, runId, PROCESS_ID);
        const scene = current.scenes.find((entry) => entry.sceneId === sceneId);
        if (plateRequirementBasis(scene, 'start', current) !== basis || scene.referenceImageId !== original.referenceImageId) throw new ServerError('Plate changed before selection', { code: 'PRODUCTION_PLATE_CHANGED' });
        const liveTake = ensureSceneTakes(scene).find((entry) => entry.assetId === take.assetId && entry.kind === 'image');
        if (!liveTake || liveTake.status === 'rejected') throw new ServerError('The qualifying plate was rejected', { code: 'PRODUCTION_PLATE_CHANGED' });
        const out = selectSceneTake(current, sceneId, liveTake.takeId);
        if (!selectedPlatePasses(out.scene, runId, out.project)) throw new ServerError('Plate evidence is stale', { code: 'PRODUCTION_PLATE_CHANGED' });
        return out;
      }).catch((error) => ({ error }));
      return selected.error ? { halt: { status: 'blocked', reason: `Plate review needed: ${selected.error.message}` } } : { ok: true };
    }
  }
  if (repairSteps.length) return { halt: { status: 'blocked', reason: stale ? stalePlateReason(original) : 'No plate satisfies the shot requirements after one budgeted repair. Review candidates and resume after a manual correction.' } };
  return { repair: true, basis, stale };
}

/**
 * One strip call over every footage plate once each passes alone, before any video
 * step is reserved. Returns `{ failed }` (scene ids that disagree with their
 * predecessor) or `{ stop }`, the dispatch result that must be returned instead.
 */
async function checkPlateAdjacency(projectId, runId, dispatchSlot) {
  let project = await requireProject(projectId);
  let run = assertProductionActive(project, runId, PROCESS_ID);
  for (const { sceneId } of footagePlateScenes(project)) {
    const scene = project.scenes.find((entry) => entry.sceneId === sceneId);
    if (!scene.referenceImageId) {
      if (run.steps.some((step) => step.sceneId === sceneId && step.kind === 'frame' && ['reserved', 'queued'].includes(step.status))) return { stop: { ok: false } };
      continue;
    }
    if (selectedPlatePasses(scene, runId, project) || plateAdjacencyFailed(selectedPlateTake(scene)?.plateEvidence, runId)) continue;
    const admission = await preflightPlate(projectId, runId, sceneId);
    if (admission.repair) return { stop: await dispatchSlot(projectId, runId, { stepKind: 'frame', sceneId, plateRepairBasis: admission.basis }) };
    if (!admission.ok) return { stop: admission };
  }
  project = await requireProject(projectId);
  run = assertProductionActive(project, runId, PROCESS_ID);
  const strip = footagePlateScenes(project).filter((scene) => scene.referenceImageId);
  if (strip.length < 2) return { failed: [] };
  const assetIds = strip.map((scene) => scene.referenceImageId).join();
  const verdicts = () => strip.slice(1).map((scene, i) => ({ scene, adjacency: currentAdjacency(strip, i + 1, runId, run.resumedAt) }));
  const blocked = (reason) => ({ stop: { halt: { status: 'blocked', reason: `Plate review needed: ${reason}` } } });
  if (verdicts().some(({ adjacency }) => !adjacency)) {
    const prepared = await deps.resolvePlateReviewer(run.reviewer).catch((error) => ({ error }));
    if (prepared.error) return blocked(prepared.error.message);
    const unchanged = (current) => footagePlateScenes(current).filter((scene) => scene.referenceImageId).map((scene) => scene.referenceImageId).join() === assetIds;
    const reserved = await mutateProjectRecord(projectId, (current) => {
      if (!unchanged(current)) throw new ServerError('Plate selection changed during adjacency review', { code: 'PRODUCTION_PLATE_CHANGED' });
      return reserveProductionStep(current, runId, { kind: 'plate', sceneId: strip[1].sceneId, route: { kind: 'plate', mode: prepared.provider.id, model: prepared.model }, costUsd: prepared.costUsd, processId: PROCESS_ID });
    }).catch((error) => ({ error }));
    if (reserved.error) return { stop: { halt: { status: LIMIT_CODES.has(reserved.error.code) ? 'limit-reached' : 'blocked', reason: `Plate review needed: ${reserved.error.message}` } } };
    const verifyCurrent = async (execution) => {
      if (execution?.provider && (execution.provider.id !== prepared.provider.id || (prepared.model && execution.model !== prepared.model))) throw new ServerError('The selected plate reviewer changed before execution', { code: 'PRODUCTION_ROUTE_NOT_ALLOWED' });
      const current = await requireProject(projectId);
      assertProductionStepOpen(current, runId, reserved.step.key, { sceneId: strip[1].sceneId, kind: 'plate', processId: PROCESS_ID });
      if (!unchanged(current)) throw new ServerError('Plate selection changed during adjacency review', { code: 'PRODUCTION_PLATE_CHANGED' });
    };
    const result = await deps.reviewPlateStrip({ strip, runId, reviewer: prepared, beforeExecute: verifyCurrent }).catch((error) => ({ error }));
    await mutateProjectRecord(projectId, (current) => settleProductionStep(current, runId, reserved.step.key, { status: result.error ? 'failed' : 'completed', error: result.error?.message }));
    if (result.error) return blocked(result.error.message);
    const reviewedAt = new Date().toISOString();
    const saved = await mutateProjectRecord(projectId, (current) => {
      assertProductionActive(current, runId, PROCESS_ID);
      if (!unchanged(current)) throw new ServerError('Plate selection changed during adjacency review', { code: 'PRODUCTION_PLATE_CHANGED' });
      const adjacencies = new Map(result.findings.map((finding) => {
        const index = strip.findIndex((scene) => scene.sceneId === finding.sceneId);
        return [finding.sceneId, { runId, key: `${strip[index - 1].referenceImageId}>${strip[index].referenceImageId}`, verdict: finding.verdict, note: finding.note,
          providerId: result.providerId, model: result.model, providerRunId: result.providerRunId, reviewedAt }];
      }));
      return { project: { ...current, scenes: current.scenes.map((scene) => !adjacencies.has(scene.sceneId) ? scene
        : { ...scene, takes: scene.takes.map((take) => take === selectedPlateTake(scene) ? { ...take, plateEvidence: { ...take.plateEvidence, adjacency: adjacencies.get(scene.sceneId) } } : take) }) } };
    }).catch((error) => ({ error }));
    if (saved.error) return blocked(saved.error.message);
    project = await requireProject(projectId);
    strip.splice(0, strip.length, ...footagePlateScenes(project).filter((scene) => scene.referenceImageId));
  }
  const settled = verdicts();
  const inconclusive = settled.find(({ adjacency }) => adjacency?.verdict === 'unverified');
  if (inconclusive || settled.some(({ adjacency }) => !adjacency)) return blocked('inconclusive adjacent-plate evidence. Select or repair a plate, then resume.');
  return { failed: settled.filter(({ adjacency }) => adjacency.verdict === 'fail').map(({ scene }) => scene.sceneId) };
}

/**
 * The plate gate in front of a clip. Returns null once the shot may be animated,
 * otherwise the dispatch result that stands in for the clip: a repair of this or
 * another shot's plate, a wait on one in flight, or a halt.
 */
export async function admitClipPlates(projectId, runId, scene, revisionId, dispatchSlot) {
  const { sceneId } = scene;
  // A plate that fails against its neighbor gets the same single repair as one that fails alone.
  for (let pass = 0; ; pass++) {
    const admission = await preflightPlate(projectId, runId, sceneId, { forClip: true });
    // A review's revision waits on this clip, which a frame repair would not make: stop and say why.
    if (admission.stale && revisionId) return { halt: { status: 'blocked', reason: stalePlateReason(scene) } };
    if (admission.repair) return dispatchSlot(projectId, runId, { stepKind: 'frame', sceneId, plateRepairBasis: admission.basis });
    if (!admission.ok) {
      const current = await requireProject(projectId);
      if (findProductionRun(current, runId).status !== 'running') return { ok: false };
      return admission;
    }
    const adjacency = await checkPlateAdjacency(projectId, runId, dispatchSlot);
    if (adjacency.stop) return adjacency.stop;
    if (!adjacency.failed.includes(sceneId)) return null;
    if (pass) return { halt: { status: 'blocked', reason: `"${scene.label || sceneId}" still disagrees with the previous shot after one repair. Review candidates and resume after a manual correction.` } };
  }
}

/** Vision work belongs only to an explicitly initiated, process-owned check-in. */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { CAST_SETS_VISION_UNAVAILABLE_PREFIX, castSetsInspectionInputs, currentCastSetsInspection, sameCastSetsInspectionInputs } from '../../../lib/musicVideo/musicVideoCastSetsInspection.js';
import { MAX_LOOKALIKE_FACES, lookalikeFaces, buildLookalikePrompt, acceptLookalikePairs, applyLookalikes } from '../../../lib/musicVideo/musicVideoCastLookalike.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import { extractJson } from '../../../lib/jsonExtract.js';
import { requireProject } from '../requireProject.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { findProductionRun, assertProductionActive, reserveProductionReview } from '../production/productionRun.js';
import { matchesCastAndSetsStage } from './castAndSets.js';
import { maintenance, refusedByHold } from '../../../lib/maintenanceAdmission.js';

const MAX_ATTEMPTS = 2;
export { reviewRenderedImage as reviewCastSetsImage } from '../../imageRenderInspection.js';

// A failed vision call is recorded as an unreviewed verdict naming why, never thrown.
function unavailableOutcome(error, reviewer, run) {
  const providerId = reviewer?.provider?.id || run?.reviewer?.providerId || null;
  const model = reviewer?.model || run?.reviewer?.model || null;
  const message = String(error?.message || error || 'Unknown inspection failure');
  const reason = (reviewer?.provider?.apiKey ? message.split(reviewer.provider.apiKey).join('[redacted]') : message)
    .replace(/\s+/g, ' ').slice(0, 300);
  const refused = error?.status >= 400 && error.status < 500;
  const log = refused ? console.log : console.error;
  log(`${refused ? '🚫' : '❌'} Cast & Sets vision inspection failed (provider: ${providerId || 'unresolved'}, model: ${model || 'default'}): ${reason}`);
  return { verdict: 'unreviewed', discrepancy: `${CAST_SETS_VISION_UNAVAILABLE_PREFIX}${reason}`, providerId, model };
}

/**
 * One vision call over every cast member's face image: which pairs could be mistaken for the same person.
 * Returns the exact prompt sent so the check-in can show and copy it.
 */
export async function reviewCastSetsLookalikes({ faces, reviewer, beforeExecute }) {
  const { runPromptThroughProvider, assertVisionRunUsedImages } = await import('../../promptRunner.js');
  const prompt = buildLookalikePrompt(faces);
  const result = await runPromptThroughProvider({ provider: { ...reviewer.provider, thinking: false }, model: reviewer.model, prompt,
    screenshots: faces.map((face) => resolveGalleryImage(face.imageId)), source: 'music-video-cast-sets-lookalike',
    timeout: Math.min(reviewer.provider.timeout || 120000, 120000), toolFree: true, allowFallback: false, beforeExecute });
  assertVisionRunUsedImages(result, reviewer.provider);
  if (result.provider?.id !== reviewer.provider.id || (reviewer.model && result.model !== reviewer.model)) throw new Error('The selected vision reviewer changed');
  const parsed = extractJson(String(result.text || ''), { shapePredicate: (value) => value && typeof value === 'object' && 'pairs' in value }).value;
  return { pairs: acceptLookalikePairs(parsed, faces), prompt, providerId: reviewer.provider.id, model: result.model || reviewer.model, providerRunId: result.runId || null };
}

/**
 * Runs inside the user-started check-in only. A failed call is logged and recorded on the stage, never thrown,
 * and never blocks approval: the per-image verdicts stand.
 */
async function checkLookalikes(projectId, { owned, resolveReviewer, reviewLookalikes, publish, chargeRun = true }) {
  const project = await requireProject(projectId);
  if (!owned(project)) return;
  const { faces, notCompared } = lookalikeFaces(project.castAndSets);
  const still = (current) => owned(current) && faces.every((face) => current.castAndSets.images?.[face.key]?.imageId === face.imageId);
  const settle = async (pairs, record) => {
    const out = await mutateProjectRecord(projectId, (current) => {
      if (!still(current)) return { project: current, changed: false };
      const stage = applyLookalikes(current.castAndSets, { faces, pairs });
      return { project: { ...current, castAndSets: { ...stage, lookalikeCheck: record } }, changed: true };
    });
    if (out.changed) publish(projectId, out.project);
  };
  if (faces.length < 2) {
    if (project.castAndSets.lookalikeCheck || Object.values(project.castAndSets.images || {}).some((image) => image?.inspection?.lookalikes?.length)) await settle([], null);
    return;
  }
  // A re-check after the production run finished is operator-started and is not billed to that run.
  const runId = chargeRun ? project.castAndSets.productionRunId : null;
  const run = runId ? findProductionRun(project, runId) : null;
  const at = new Date().toISOString();
  const comparedKeys = faces.map((face) => face.key);
  let reviewer;
  try {
    reviewer = await resolveReviewer(run?.reviewer || {});
    let charged = false;
    const beforeExecute = async (execution) => {
      if (execution?.provider && (execution.provider.id !== reviewer.provider.id || (reviewer.model && execution.model !== reviewer.model))) throw new Error('The selected vision reviewer changed');
      await mutateProjectRecord(projectId, (current) => {
        if (!still(current)) throw new Error('Cast & Sets image changed during the look-alike check');
        if (!runId) return { project: current };
        assertProductionActive(current, runId, run.processId);
        if (charged) return { project: current };
        charged = true;
        return reserveProductionReview(current, runId, { reviewRunId: `cast-sets-lookalike:${randomUUID()}`, attemptN: 1, costUsd: reviewer.costUsd, processId: run.processId });
      });
    };
    const { pairs, prompt, providerId, model, providerRunId } = await reviewLookalikes({ faces, reviewer, beforeExecute });
    console.log(`👥 Cast & Sets look-alike check compared ${faces.length} faces and found ${pairs.length} pairs`);
    await settle(pairs, { at, prompt, comparedKeys, notCompared, maxFaces: MAX_LOOKALIKE_FACES, providerId, model, providerRunId, pairs: pairs.length });
  } catch (error) {
    // Inside the check-in the whole step waits; an operator's re-check reports the refusal.
    if (chargeRun && refusedByHold(maintenance, error)) throw error;
    const reason = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 300);
    console.log(`🚫 Cast & Sets look-alike check skipped (provider: ${reviewer?.provider?.id || 'unresolved'}): ${reason}`);
    const out = await mutateProjectRecord(projectId, (current) => owned(current)
      ? { project: { ...current, castAndSets: { ...current.castAndSets, lookalikeCheck: { at, error: reason, comparedKeys, notCompared } } }, changed: true }
      : { project: current, changed: false });
    if (out.changed) publish(projectId, out.project);
  }
}

export async function inspectCastAndSetsImages(projectId, { stage, resolveReviewer, reviewImage, reviewLookalikes, publish, retryImage }) {
  const original = await requireProject(projectId);
  const revision = stage.revision;
  const owned = (p) => matchesCastAndSetsStage(p.castAndSets, stage);
  if (!owned(original)) return;
  for (const key of Object.keys(original.castAndSets.plan || {})) {
    for (;;) {
      const project = await requireProject(projectId);
      if (!owned(project)) return;
      const inputs = castSetsInspectionInputs(project.castAndSets, key);
      if (!inputs) break;
      const previous = currentCastSetsInspection(project.castAndSets, key);
      if (previous && (['pass', 'mismatch'].includes(previous.verdict) || previous.attempts >= MAX_ATTEMPTS)) break;
      const attempts = (previous?.attempts || 0) + 1;
      const id = randomUUID();
      const pending = await mutateProjectRecord(projectId, (current) => {
        if (!owned(current) || !sameCastSetsInspectionInputs(inputs, castSetsInspectionInputs(current.castAndSets, key))) return { project: current, changed: false };
        return { project: { ...current, castAndSets: { ...current.castAndSets, images: { ...current.castAndSets.images,
          [key]: { ...current.castAndSets.images[key], inspection: { id, inputs, stageRevision: revision, verdict: 'pending', attempts } } } } }, changed: true };
      });
      if (!pending.changed) return;
      publish(projectId, pending.project);
      const runId = project.castAndSets.productionRunId;
      const run = runId ? findProductionRun(project, runId) : null;
      let reviewer;
      let held = null;
      const outcome = await (async () => {
        reviewer = await resolveReviewer(run?.reviewer || {});
        let charged = false;
        const beforeExecute = async (execution) => {
          if (execution?.provider && (execution.provider.id !== reviewer.provider.id || (reviewer.model && execution.model !== reviewer.model))) throw new Error('The selected vision reviewer changed');
          await mutateProjectRecord(projectId, (current) => {
            if (!owned(current) || !sameCastSetsInspectionInputs(inputs, castSetsInspectionInputs(current.castAndSets, key))
              || current.castAndSets.images[key].inspection?.id !== id) throw new Error('Cast & Sets image changed during inspection');
            if (!runId) return { project: current };
            assertProductionActive(current, runId, run.processId);
            if (charged) return { project: current };
            const reserved = reserveProductionReview(current, runId, { reviewRunId: `cast-sets:${id}`, attemptN: attempts, costUsd: reviewer.costUsd, processId: run.processId });
            charged = true;
            return reserved;
          });
        };
        return reviewImage({ inputs, reviewer, beforeExecute });
      })().catch((error) => {
        if (!refusedByHold(maintenance, error)) return unavailableOutcome(error, reviewer, run);
        held = error;
        return null;
      });
      const settled = await mutateProjectRecord(projectId, (current) => {
        const image = current.castAndSets?.images?.[key];
        if (!owned(current) || image?.inspection?.id !== id || !sameCastSetsInspectionInputs(inputs, castSetsInspectionInputs(current.castAndSets, key))) return { project: current, changed: false };
        return { project: { ...current, castAndSets: { ...current.castAndSets, images: { ...current.castAndSets.images,
          // A review a hold refused never happened: the verdict and attempt count stay as they were.
          [key]: { ...image, inspection: held ? project.castAndSets.images[key].inspection ?? null
            : { ...image.inspection, ...outcome, inspectedAt: new Date().toISOString() } } } } }, changed: true };
      });
      if (held) throw held;
      if (!settled.changed) return;
      publish(projectId, settled.project);
      const checks = outcome.checks || [];
      const defect = checks.find((check) => check.id === 'render-quality' && check.status === 'fail');
      if (project.castAndSets.productionRunId && outcome.verdict === 'mismatch' && !outcome.advisory
        && defect
        && ['subject', 'setting', 'empty-set'].every((checkId) => checks.some((check) => check.id === checkId && check.status === 'pass'))) {
        await retryImage({ key, inputs, inspectionId: id,
          note: `avoid: ${defect.note}` });
      }
      if (outcome.verdict !== 'unreviewed' || attempts >= MAX_ATTEMPTS) break;
    }
  }
  if (reviewLookalikes) await checkLookalikes(projectId, { owned, resolveReviewer, reviewLookalikes, publish });
}

/**
 * Re-run vision on images already in the stage (review or approved) — for a verdict left
 * stale by an infrastructure failure. Replaces only `inspection`; status, image ids and
 * project references are untouched, so an approved stage stays approved.
 */
export async function reinspectCastAndSetsImages(projectId, { keys, resolveReviewer, reviewImage, reviewLookalikes, publish }) {
  const original = await requireProject(projectId);
  const stage = original.castAndSets;
  if (!stage || !['review', 'approved'].includes(stage.status)) throw new ServerError('Wait for the check-in to finish before re-checking images', { status: 409, code: 'CAST_SETS_NOT_IN_REVIEW' });
  const known = Object.keys(stage.plan || {});
  const unknown = (keys || []).filter((key) => !known.includes(key));
  if (unknown.length) throw new ServerError(`Unknown image slot: ${unknown.join(', ')}`, { status: 404, code: 'NOT_FOUND' });
  const targets = (keys || known).filter((key) => castSetsInspectionInputs(stage, key)
    && (keys || currentCastSetsInspection(stage, key)?.verdict !== 'pass'));
  const revision = stage.revision;
  const live = (p, inputs) => p.castAndSets?.revision === revision && ['review', 'approved'].includes(p.castAndSets.status)
    && sameCastSetsInspectionInputs(inputs, castSetsInspectionInputs(p.castAndSets, inputs.key));
  for (const key of targets) {
    const inputs = castSetsInspectionInputs((await requireProject(projectId)).castAndSets, key);
    if (!inputs) continue;
    const id = randomUUID();
    const pending = await mutateProjectRecord(projectId, (current) => {
      if (!live(current, inputs)) return { project: current, changed: false };
      const image = current.castAndSets.images[key];
      return { project: { ...current, castAndSets: { ...current.castAndSets, images: { ...current.castAndSets.images,
        [key]: { ...image, inspection: { id, inputs, stageRevision: revision, verdict: 'pending', attempts: 1 } } } } }, changed: true };
    });
    if (!pending.changed) continue;
    publish(projectId, pending.project);
    let reviewer;
    const outcome = await (async () => {
      reviewer = await resolveReviewer({});
      const beforeExecute = async (execution) => {
        if (execution?.provider && (execution.provider.id !== reviewer.provider.id || (reviewer.model && execution.model !== reviewer.model))) throw new Error('The selected vision reviewer changed');
        const current = await requireProject(projectId);
        if (!live(current, inputs) || current.castAndSets.images[key].inspection?.id !== id) throw new Error('Cast & Sets image changed during inspection');
      };
      return reviewImage({ inputs, reviewer, beforeExecute });
    })().catch((error) => unavailableOutcome(error, reviewer));
    const settled = await mutateProjectRecord(projectId, (current) => {
      const image = current.castAndSets?.images?.[key];
      if (!live(current, inputs) || image?.inspection?.id !== id) return { project: current, changed: false };
      return { project: { ...current, castAndSets: { ...current.castAndSets, images: { ...current.castAndSets.images,
        [key]: { ...image, inspection: { ...image.inspection, ...outcome, inspectedAt: new Date().toISOString() } } } } }, changed: true };
    });
    if (settled.changed) publish(projectId, settled.project);
  }
  // Re-inspecting a face replaces its inspection and drops its look-alike flags, leaving the paired card's flag
  // stale; a previously failed look-alike check also needs its retry. Set/prop-only retries skip the extra call.
  const touchesFace = targets.some((key) => ['cast', 'face'].includes(stage.plan[key]?.kind) && stage.plan[key].castId);
  if (reviewLookalikes && (touchesFace || stage.lookalikeCheck?.error)) {
    const owned = (p) => p.castAndSets?.revision === revision && ['review', 'approved'].includes(p.castAndSets.status);
    await checkLookalikes(projectId, { owned, resolveReviewer, reviewLookalikes, publish, chargeRun: false });
  }
  const fresh = await requireProject(projectId);
  return { project: fresh, reinspected: targets };
}

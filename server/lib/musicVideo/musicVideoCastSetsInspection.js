/**
 * Exact saved Cast & Sets image inputs, current vision evidence and acknowledged approval admission.
 */

/**
 * The plan prompt an image's inspection is bound to. A words-only correction rewords the stored plan prompt
 * (`promptCorrection.from` -> `.to`) without re-rendering, so while the plan still holds the corrected prompt the
 * image answers with the prompt it was rendered from and keeps its inspection and acknowledgement. Any later plan
 * change no longer matches `.to` and invalidates the evidence as usual.
 */
const boundPlanPrompt = (image, plan) => (image?.promptCorrection?.to === plan.prompt ? image.promptCorrection.from : plan.prompt);

/** Exact saved inputs for one generated Cast & Sets image; shared by cards and admission. */
export function castSetsInspectionInputs(stage, key) {
  const image = stage?.images?.[key];
  const plan = stage?.plan?.[key];
  if (!plan || image?.status !== 'done' || !image.imageId) return null;
  return { key, imageId: image.imageId, jobId: image.jobId || null,
    imageRevision: image.submittedRevision ?? stage.revision, planPrompt: boundPlanPrompt(image, plan),
    submittedPrompt: image.submittedPrompt ?? null };
}

/**
 * Inputs an image edit is judged against. An image that never recorded its own `submittedRevision`
 * pins `null` instead of the stage revision, so accepting another slot's edit cannot change this comparison.
 */
export function castSetsImageEditInputs(stage, key) {
  const inputs = castSetsInspectionInputs(stage, key);
  return inputs && { ...inputs, imageRevision: stage.images[key].submittedRevision ?? null };
}

export const sameCastSetsInspectionInputs = (a, b) => !!a && !!b
  && ['key', 'imageId', 'jobId', 'imageRevision', 'planPrompt', 'submittedPrompt'].every((key) => a[key] === b[key]);

export function currentCastSetsInspection(stage, key) {
  const evidence = stage?.images?.[key]?.inspection;
  return sameCastSetsInspectionInputs(evidence?.inputs, castSetsInspectionInputs(stage, key)) ? evidence : null;
}

export function castSetsImageAccepted(stage, key) {
  const inputs = castSetsInspectionInputs(stage, key);
  if (!inputs) return false;
  const evidence = currentCastSetsInspection(stage, key);
  const acknowledgement = stage.images[key].inspectionAcknowledgement;
  return evidence?.verdict === 'pass' || (sameCastSetsInspectionInputs(acknowledgement?.inputs, inputs)
    && acknowledgement.inspectionId === (evidence?.id || null));
}

export const castSetsInspectionBlockers = (stage) => Object.keys(stage?.plan || {}).filter((key) => !castSetsImageAccepted(stage, key));

export const CAST_SETS_VISION_UNAVAILABLE_PREFIX = 'Vision unavailable: ';

/** An outage may park the run only when it explains every current approval blocker. */
export function castSetsVisionOutage(stage) {
  const blockers = castSetsInspectionBlockers(stage).map((key) => currentCastSetsInspection(stage, key));
  if (!blockers.every((inspection) => inspection?.verdict === 'unreviewed'
    && typeof inspection.discrepancy === 'string'
    && inspection.discrepancy.startsWith(CAST_SETS_VISION_UNAVAILABLE_PREFIX))) return null;
  return blockers[0]?.discrepancy ?? null;
}

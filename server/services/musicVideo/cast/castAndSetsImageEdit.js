/** A preview edits one saved image; only an explicit accept replaces the stage image. */
import { CAST_SETS_MAX_KEY_NOTES, CAST_SETS_MAX_IMAGE_HISTORY } from './castAndSets.js';
import { randomUUID } from 'node:crypto';
import { buildCastSetsImageEditPrompt } from '../../../lib/musicVideo/musicVideoCastSetsImageEdit.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import { castSetsInspectionInputs, castSetsImageEditInputs, sameCastSetsInspectionInputs } from '../../../lib/musicVideo/musicVideoCastSetsInspection.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { findProductionRun } from '../production/productionRun.js';
import { reserveProductionStep, settleProductionStep } from '../production/productionSteps.js';

const editError = (message) => new ServerError(message, { status: 409, code: 'CAST_SETS_EDIT_STALE' });
const editable = (stage) => stage && stage.source !== 'catalog' && !stage.feedbackRenderPlan && ['review', 'approved'].includes(stage.status);
const ownEdit = (stage, key, id) => {
  const edit = stage?.images?.[key]?.edit;
  return edit?.requestId === id ? edit : null;
};
/** An edit is current while its own slot is unchanged; another slot's accept bumps the stage revision without staling it. */
const slotUnchanged = (stage, key, edit) => sameCastSetsInspectionInputs(edit.inputs, castSetsImageEditInputs(stage, key));
const currentCandidate = (stage, key, id) => {
  const edit = ownEdit(stage, key, id);
  return edit && slotUnchanged(stage, key, edit) ? edit : null;
};
const withEdit = (project, key, edit) => ({ ...project, castAndSets: { ...project.castAndSets,
  images: { ...project.castAndSets.images, [key]: { ...project.castAndSets.images[key], edit } } } });

/** The stored model input names the renderer the edit was sent on. */
const withRenderer = (record, route) => ({ ...record, route: { mode: route.mode, model: route.model || null } });

async function prepareImageEdit(projectId, input, { getSettings, imageParams, resolveEditRoute }) {
  const project = await requireProject(projectId);
  const stage = project.castAndSets;
  if (!editable(stage) || stage.revision !== input.revision || stage.images?.[input.key]?.imageId !== input.imageId
    || !castSetsInspectionInputs(stage, input.key)) throw editError('This image changed. Refresh the check-in before editing it.');
  const path = resolveGalleryImage(input.imageId);
  if (!path) throw editError('The source image is missing. Restore it before editing.');
  const settings = await getSettings();
  // A tool the director switched off since the check-in was built is not used; the stored route stays as built.
  const route = await resolveEditRoute(project, settings);
  if (!route) {
    const tools = (project.automation?.tools || []).filter((t) => typeof t === 'string' && t.startsWith('image:')).map((t) => t.slice('image:'.length));
    throw new ServerError(`None of this project's enabled image tools (${tools.join(', ') || 'default renderers'}) can edit an input image. Enable an image-edit renderer in the project's tools and try again.`, { status: 409, code: 'CAST_SETS_EDIT_UNSUPPORTED' });
  }
  const composed = buildCastSetsImageEditPrompt(input.instruction);
  const requestId = randomUUID();
  const params = await imageParams(settings, route, { ...composed, width: 1536, height: 1024,
    initImagePath: path, initImageStrength: 0.15,
    musicVideo: { projectId, castAndSets: { key: input.key, revision: stage.revision, editRequestId: requestId } } });
  return { stage, settings, composed, requestId, params, route };
}

export async function previewCastSetsImageEdit(projectId, input, deps) {
  const { settings, params, route } = await prepareImageEdit(projectId, input, deps);
  return deps.previewPrompt({ params, mode: route.mode, settings });
}

export async function requestCastSetsImageEdit(projectId, input, deps) {
  const { processId, enqueue, publish } = deps;
  const { stage, settings, composed, requestId, params, route } = await prepareImageEdit(projectId, input, deps);
  const modelInput = withRenderer(await deps.previewPrompt({ params, mode: route.mode, settings }), route);
  const reserved = await mutateProjectRecord(projectId, (current) => {
    const live = current.castAndSets;
    if (!editable(live)
      || !sameCastSetsInspectionInputs(castSetsImageEditInputs(stage, input.key), castSetsImageEditInputs(live, input.key))) throw editError('This image changed. Refresh the check-in before editing it.');
    if (live.images[input.key].edit?.status === 'queued' && live.images[input.key].edit.processId === processId) {
      throw editError('An edit of this image is already rendering. Discard it before requesting another.');
    }
    let next = current;
    let productionRunId = null;
    let productionStepKey = null;
    const run = live.productionRunId ? findProductionRun(current, live.productionRunId) : null;
    if (run?.status === 'running') {
      const reserved = reserveProductionStep(current, run.id, { kind: 'checkin', sceneId: input.key,
        revisionId: `image-edit:${requestId}`, route: { kind: 'image', ...route }, processId: run.processId });
      next = reserved.project;
      productionRunId = run.id;
      productionStepKey = reserved.step.key;
    }
    const edit = { requestId, processId, revision: live.revision, inputs: castSetsImageEditInputs(live, input.key),
      instruction: input.instruction, ...composed, modelInput, status: 'queued', jobId: null, imageId: null, error: null,
      productionRunId, productionStepKey };
    return { project: withEdit(next, input.key, edit), edit };
  });
  publish(projectId, reserved.project);
  const edit = reserved.edit;
  const sent = await enqueue({ kind: 'image', params: { ...params, musicVideo: { ...params.musicVideo,
    ...(edit.productionRunId ? { productionRunId: edit.productionRunId, productionStepKey: edit.productionStepKey } : {}) } },
    owner: `music-video-cast-sets:${projectId}` }).catch((error) => ({ error }));
  const out = await mutateProjectRecord(projectId, (current) => {
    let next = current;
    const failed = !!sent?.error || !sent?.jobId;
    if (edit.productionRunId) next = settleProductionStep(next, edit.productionRunId, edit.productionStepKey, {
      status: failed ? 'refused' : 'queued', jobId: sent?.jobId, error: failed ? 'The image edit was not queued' : null }).project;
    const candidate = currentCandidate(next.castAndSets, input.key, requestId);
    if (!candidate) return { project: next };
    return { project: withEdit(next, input.key, { ...candidate, jobId: sent?.jobId || candidate.jobId,
      ...(failed ? { status: 'failed', error: 'The image edit could not be queued. Try again.' } : {}) }) };
  });
  publish(projectId, out.project);
  return { project: out.project };
}

export async function settleCastSetsImageEdit({ projectId, key, editRequestId, jobId, filename, error, status, productionRunId, productionStepKey }, publish) {
  const out = await mutateProjectRecord(projectId, (current) => {
    if (current.castAndSets?.source === 'catalog') return { project: current, changed: false };
    const queued = ownEdit(current.castAndSets, key, editRequestId);
    const candidate = queued && slotUnchanged(current.castAndSets, key, queued) ? queued : null;
    const available = filename && resolveGalleryImage(filename);
    let next = current;
    const step = productionRunId ? (current.productionRuns || []).find((run) => run.id === productionRunId)?.steps?.find((step) => step.key === productionStepKey) : null;
    if (step?.kind === 'checkin' && step.sceneId === key && step.revisionId === `image-edit:${editRequestId}` && (!step.jobId || step.jobId === jobId)) {
      next = settleProductionStep(next, productionRunId, productionStepKey, {
        status: available ? 'completed' : status === 'canceled' ? 'canceled' : 'failed', jobId, error: error || (filename && !available ? 'Image edit output is missing' : null) }).project;
    }
    if (!queued || queued.status !== 'queued' || (queued.jobId && queued.jobId !== jobId)) return { project: next, changed: next !== current };
    // The slot changed while this edit rendered (e.g. another image was chosen): fail it instead of leaving it queued forever.
    if (!candidate) return { project: withEdit(next, key, { ...queued, jobId, status: 'failed', imageId: null, error: 'The image changed while this edit rendered.' }), changed: true };
    return { project: withEdit(next, key, { ...candidate, jobId, status: available ? 'done' : 'failed', imageId: available ? filename : null,
      error: available ? null : 'The image edit failed or its output is missing. Try again.' }), changed: true };
  });
  if (out.changed) publish(projectId, out.project);
  return out.changed;
}

export async function discardCastSetsImageEdit(projectId, { key, requestId }, publish) {
  const out = await mutateProjectRecord(projectId, (current) => {
    if (current.castAndSets?.source === 'catalog') throw editError('Historical check-in images are read-only. Edit current catalog items in the catalog.');
    if (current.castAndSets?.images?.[key]?.edit?.requestId !== requestId) throw editError('This image edit changed. Refresh the check-in.');
    return { project: withEdit(current, key, null) };
  });
  publish(projectId, out.project);
  return { project: out.project };
}

/**
 * The plan entry a later rebuild will carry for this slot: key notes (the edit
 * instruction included) feed the prompt as `Revision: …`, so storing it keeps
 * the accepted slot out of every later render comparison (#24571).
 */
async function rebuiltEditItem(projectId, key, requestId, planFor) {
  const project = await requireProject(projectId);
  const stage = project.castAndSets;
  const edit = currentCandidate(stage, key, requestId);
  if (!edit || !stage?.direction) return null;
  const keyNotes = { ...stage.keyNotes, [key]: [...(stage.keyNotes?.[key] || []), edit.instruction].slice(-CAST_SETS_MAX_KEY_NOTES) };
  const { plan } = await planFor({ ...project, castAndSets: { ...stage, keyNotes } }, stage.direction);
  return plan[key] ? { item: plan[key], basis: JSON.stringify(stage.keyNotes?.[key] || []) } : null;
}

/** `planFor(project, direction)` is the dispatcher's `currentImagePlan`; it is injected because the dispatcher imports this module. */
export async function acceptCastSetsImageEdit(projectId, { key, requestId }, processId, planFor = null) {
  const rebuilt = planFor ? await rebuiltEditItem(projectId, key, requestId, planFor) : null;
  return mutateProjectRecord(projectId, (current) => {
    const stage = current.castAndSets;
    const edit = currentCandidate(stage, key, requestId);
    if (!editable(stage) || edit?.status !== 'done' || !resolveGalleryImage(edit.imageId)) throw editError('This edit or its source changed. Render and review a new edit.');
    if (rebuilt && rebuilt.basis !== JSON.stringify(stage.keyNotes?.[key] || [])) throw editError('This image changed. Refresh the check-in before accepting the edit.');
    const old = stage.images[key];
    const revision = stage.revision + 1;
    // `updatedAt` is when this slot took its image: a frame rendered before it did not use it (#16473).
    const image = { ...old, edit: null, imageId: edit.imageId, jobId: edit.jobId, status: 'done', error: null, updatedAt: new Date().toISOString(),
      pinned: 'edit', inspection: null, inspectionAcknowledgement: null,
      history: [...(old.history || []).filter((id) => id !== old.imageId), old.imageId].slice(-CAST_SETS_MAX_IMAGE_HISTORY),
      submittedRevision: revision, submittedPrompt: edit.modelInput.sentPrompt, promptAdditions: edit.modelInput.promptAdditions || [], submittedPromptTruncated: false,
      submittedReferences: [{ kind: 'image', filename: old.imageId }], submittedReferencesTruncated: false };
    const next = { ...stage, revision, processId, status: 'imaging', manualImageEditReview: true,
      productionRunId: edit.productionRunId,
      approvedAt: null, approvedInputs: null, approvedValues: null,
      images: { ...stage.images, [key]: image },
      plan: { ...stage.plan, [key]: rebuilt?.item || stage.plan[key] },
      keyNotes: { ...stage.keyNotes, [key]: [...(stage.keyNotes?.[key] || []), edit.instruction].slice(-CAST_SETS_MAX_KEY_NOTES) },
      changeSummary: { revision, changes: [`Edited ${stage.plan[key].label || key} image`], rerendered: [key], at: new Date().toISOString() } };
    return { project: { ...current, castAndSets: next }, stage: next };
  });
}

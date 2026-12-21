// Music Video production review service: readiness, drafts, approvals, feedback and shot binding on the review record.
import { currentPlateEvidence, selectedPlateTake, renderQualityAcknowledged } from '../../../lib/musicVideo/musicVideoPlateEvidence.js';
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { requireProject } from '../requireProject.js';
import { musicVideoEvents } from '../events.js';
import { withoutReviewHistory } from '../projects/withoutReviewHistory.js';
import { applyStoryboardReviewRevision } from './productionReviewRevisions.js';
import { productionReadiness, boardStoryboard, seedArtDraft, productionReviewBasis, productionAlignmentBasis, alignmentBasisMatches, documentStoryboardBasis, approveProductionStage, assertProductionApproval, recordProductionFeedback, resolveProductionFeedback, revertApprovedInput, anchorShotsToSungLyrics, dropStaleStoryboardRows, carryStoryboardApproval } from '../productionReview.js';
import { sungLyricTextWithin } from '../../../lib/musicVideo/musicVideoLyricAnchors.js';

import { musicVideoMediaMode } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { musicVideoDependencyChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
const reviewProcessId = randomUUID();

const present = project => ({ project, readiness: productionReadiness(project) });
function changed(project) {
  // Reuse the existing project-bearing development-artifact notification.
  musicVideoEvents.emit('dev-artifact', { projectId: project.id, artifactId: null, project });
  return present(project);
}

export const getProductionReview = async id => {
  const project = await requireProject(id);
  return { project: withoutReviewHistory(project), readiness: productionReadiness(project) };
};
/** The archived review evidence the open-project read leaves out (#24738); empty only when none is stored. */
export async function getProductionReviewHistory(id) {
  const review = (await requireProject(id)).productionReview;
  return { reviewedRevisions: review?.reviewedRevisions ?? {}, approvalHistory: review?.approvalHistory ?? [] };
}
export const getProductionReadiness = async id => ({ readiness: productionReadiness(await requireProject(id)) });

/**
 * A review action's one write. Service callers (autopilot, production runs) get `{ project, readiness }`.
 * With `answerEdit` (the routes) the reply is `{ readiness, edit }` instead, where `edit` is the board
 * edit result (editResult.js): the open board patches it in rather than replacing the whole project,
 * reading it again for readiness, and reloading on its change broadcast (#16210). It skips the
 * project-bearing notification too: every tab already hears the write's `project:changed`.
 */
async function reviewWrite(id, transform, { answerEdit = false, ...options } = {}) {
  if (!answerEdit) {
    const outcome = await mutateProjectRecord(id, transform, options);
    return { outcome, reply: changed(outcome.project) };
  }
  const edit = {};
  const outcome = await mutateProjectRecord(id, transform, { ...options, presentProject: false, edit });
  const { presentEditResult } = await import('../editResult.js');
  return { outcome, reply: { readiness: productionReadiness(edit.after), edit: await presentEditResult({ before: edit.before, after: edit.after }) } };
}

/**
 * A director's own shot still or clip is never gated on an approval: the owner
 * edits prompts and renders shots whenever they choose. Review state (art
 * direction, a flagged rendering defect) stays advice shown in Production
 * review and on the take. Production runs still wait for the reviewed
 * storyboard, and their bulk work also waits for the animated proof, except the
 * stills of a run that stops before clips: the proof is made from clips.
 */
export async function assertMusicVideoSceneReview(tag, kind = null) {
  if (!tag?.projectId || !tag.sceneId || !tag.productionRunId) return;
  const project = await requireProject(tag.projectId);
  const scene = project.scenes?.find((entry) => entry.sceneId === tag.sceneId);
  const take = scene && selectedPlateTake(scene);
  if (kind === 'video' && currentPlateEvidence(scene, take, project)?.checks.some((check) => check.id === 'render-quality' && check.status === 'fail')
    && !renderQualityAcknowledged(scene, take, project)) throw new ServerError('Rendering defect: regenerate this still or explicitly acknowledge its defect before animation.', { status: 409, code: 'MUSIC_VIDEO_RENDER_QUALITY_REQUIRED' });
  assertProductionApproval(project, 'storyboard');
  const run = project.productionRuns?.find(r => r.id === tag.productionRunId);
  const stillsOnly = kind === 'image' && run?.stopBefore === 'clips';
  if (!stillsOnly && !run?.pilot?.scenes?.some(scene => scene.sceneId === tag.sceneId)) assertProductionApproval(project, 'proof');
}

/** Preserve the original handoff verbatim in an immutable artifact, never its approvals. */
export async function importProductionPlanning(id, source) {
  let input;
  try { input = JSON.parse(source); } catch { throw new ServerError('Choose a valid planning JSON document.', { status: 422, code: 'VALIDATION_ERROR' }); }
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new ServerError('The planning document must be an object.', { status: 422, code: 'VALIDATION_ERROR' });
  const { musicVideoProductionDraftSchema } = await import('../../../lib/musicVideo/musicVideoValidation.js');
  const prose = value => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const draft = musicVideoProductionDraftSchema.parse({
    cast: prose(input.cast), environments: prose(input.environments), visualLanguage: prose(input.visualLanguage),
    motionLanguage: prose(input.motionLanguage), implementationPlan: prose(input.implementationPlan || input.feasibility), guideArtifactId: null, lyricsMode: 'vocal',
    timingStatus: 'provisional', timingNotes: prose(input.timing),
    storyboard: (Array.isArray(input.storyboard) ? input.storyboard : []).map((shot, index) => ({
      id: shot.id || `draft-${index + 1}`, sceneId: shot.sceneId || null,
      startSec: shot.startSec, endSec: shot.endSec, lyricCueIds: shot.lyricCueIds || [],
      action: prose(shot.action), staging: prose(shot.staging), camera: prose(shot.camera), transition: prose(shot.transition),
    })),
  });
  const { saveGeneratedDevArtifact } = await import('../devArtifactService.js');
  const { escapeHtml } = await import('../cast/castAndSetsSheet.js');
  const { artifact } = await saveGeneratedDevArtifact(id, { kind: 'other', title: 'Original planning import — unapproved',
    html: `<!doctype html><html><head><meta charset="utf-8"><title>Original planning import</title></head><body><h1>Original planning import — unapproved</h1><pre style="white-space:pre-wrap">${escapeHtml(source)}</pre></body></html>`, source: 'planning-import' });
  const { reply } = await reviewWrite(id, current => ({ project: { ...current,
    productionReview: { ...current.productionReview, draft: { ...draft, sourceArtifactId: artifact.id }, approvals: {}, proof: null } } }));
  return reply;
}

/** A director supplies source-authored shot IDs/times; never infer shots from a generic Board row. */
export async function importDocumentShots(id, input, { edit: answerEdit = false } = {}) {
  const before = await requireProject(id);
  if (!before.productionReview?.draft) throw new ServerError('Save a planning draft before importing document shots.', { status: 409, code: 'PLANNING_DRAFT_REQUIRED' });
  if (before.composition?.mode !== 'document' || before.composition.document?.directory !== input.documentDirectory || !alignmentBasisMatches(before, input.audioBasis)) {
    throw new ServerError('The composition version changed. Export its source and import a matching shot manifest.', { status: 409, code: 'DOCUMENT_STORYBOARD_STALE' });
  }
  const { resolveDocumentFile } = await import('../composition/compositionDocument.js');
  await resolveDocumentFile(before, input.sourceFile);
  const alignment = productionAlignmentBasis(before);
  const { reply } = await reviewWrite(id, current => {
    if (current.composition?.document?.directory !== input.documentDirectory || productionAlignmentBasis(current) !== alignment) {
      throw new ServerError('Document or audio changed during import.', { status: 409, code: 'DOCUMENT_STORYBOARD_STALE' });
    }
    const next = { ...current, productionReview: { ...current.productionReview,
      draft: { ...current.productionReview?.draft, storyboardSource: 'document', storyboard: input.shots } } };
    next.productionReview.documentStoryboard = { directory: input.documentDirectory, sourceFile: input.sourceFile,
      basis: documentStoryboardBasis(next), importedAt: new Date().toISOString() };
    return { project: next };
  }, { answerEdit });
  return reply;
}

/** Stills render from framePrompt alone, so it must carry who and what, not only where.
 * Cast is free prose; structured entries (JSON array of {id|name, age, description}) are
 * attached only when the shot text names them, never guessed from prose. */
function composeShotFramePrompt(shot, cast) {
  const action = (shot.action || '').trim();
  const staging = (shot.staging || '').trim();
  const text = `${action} ${staging}`.toLowerCase();
  let entries = [];
  try { const parsed = JSON.parse(cast || ''); entries = Array.isArray(parsed) ? parsed : []; } catch { /* prose cast: nothing structured to match */ }
  const named = entries.filter(e => e && typeof e === 'object').flatMap(e => {
    const name = String(e.name || e.id || '').trim();
    if (!name || !text.includes(name.toLowerCase())) return [];
    const detail = [e.age != null && e.age !== '' ? `age ${e.age}` : '', typeof e.description === 'string' ? e.description.trim() : ''].filter(Boolean).join(', ');
    return [detail ? `${name} (${detail})` : name];
  });
  const parts = [];
  if (action) parts.push(action);
  if (staging && !action.toLowerCase().includes(staging.toLowerCase())) {
    if (action && staging.toLowerCase().includes(action.toLowerCase())) parts.pop();
    parts.push(staging);
  }
  if (named.length) parts.push(`In frame: ${named.join('; ')}`);
  return parts.join(' ');
}

/** Explicitly create and bind an unbound draft shot, under the project write lock. */
export async function bindProductionShot(id, shotId, { edit: answerEdit = false } = {}) {
  const { addScene } = await import('../projects/projectsLogic.js');
  const { reply } = await reviewWrite(id, current => {
    const draft = current.productionReview?.draft;
    if (draft?.storyboardSource === 'document') throw new ServerError('Document shots are edited in their authored source, not bound to Board scenes.', { status: 409, code: 'DOCUMENT_STORYBOARD' });
    const shot = draft?.storyboard.find(s => s.id === shotId);
    if (!shot) throw new ServerError('Draft shot not found', { status: 404, code: 'NOT_FOUND' });
    if (shot.sceneId) throw new ServerError('This draft shot is already bound. Edit its existing Board scene.', { status: 409, code: 'SHOT_ALREADY_BOUND' });
    const out = addScene(current, { label: shot.id, startSec: shot.startSec ?? null, endSec: shot.endSec ?? null,
      visualIntent: shot.action, prompt: [shot.action, shot.camera, shot.transition].join('\n'), framePrompt: composeShotFramePrompt(shot, draft.cast) });
    out.project.productionReview = { ...current.productionReview, draft: { ...draft,
      storyboard: draft.storyboard.map(s => s === shot ? { ...s, sceneId: out.scene.sceneId } : s) } };
    return { project: out.project };
  }, { answerEdit });
  return reply;
}

// Creative decisions require the operator's verified session or password-free
// local host authority. The stored identity records who approved the revision.
export async function requireProductionReviewer(req) {
  const { isAuthEnabled, verifyRequestSessionIdentity } = await import('../../auth.js');
  if (await isAuthEnabled()) {
    const reviewer = await verifyRequestSessionIdentity(req);
    if (reviewer) return reviewer;
  } else {
    const { requestHasHostControl } = await import('../../authGate.js');
    if (requestHasHostControl(req)) return { kind: 'local', label: 'Local operator' };
  }
  throw new ServerError('Production review requires an operator session, or a local connection when no password is set.', { status: 401, code: 'AUTH_REQUIRED' });
}

export async function saveProductionDraft(id, draft, { edit: answerEdit = false } = {}) {
  const guard = await validateGuideSelection(await requireProject(id), () => draft.guideArtifactId);
  const { reply } = await reviewWrite(id, current => {
    guard(current);
    // An editor copy saved after a shot was cut must not bring that shot's row back.
    return { project: dropStaleStoryboardRows({ ...current,
    productionReview: { ...current.productionReview, draft,
      alignmentBasis: draft.timingStatus === 'verified'
        ? (current.productionReview?.draft?.timingStatus !== 'verified' ? productionAlignmentBasis(current) : current.productionReview?.alignmentBasis)
        : null } }) };
  }, { answerEdit });
  return reply;
}

/** Only the explicit authenticated action can rebind already-verified timings. */
export async function reverifyProductionAlignment(id, { basis, notes, reviewer }, { edit: answerEdit = false } = {}) {
  const { reply } = await reviewWrite(id, current => {
    if (!alignmentBasisMatches(current, basis)) throw new ServerError('The word timings changed while you were reviewing. Inspect them again.', { status: 409, code: 'MUSIC_VIDEO_REVIEW_STALE' });
    const draft = current.productionReview?.draft;
    if (!draft || draft.lyricsMode !== 'vocal') throw new ServerError('Save a vocal planning draft before verifying alignment.', { status: 409, code: 'PLANNING_DRAFT_REQUIRED' });
    return { project: { ...current, productionReview: { ...current.productionReview,
      draft: { ...draft, timingStatus: 'verified', timingNotes: notes }, alignmentBasis: productionAlignmentBasis(current),
      alignmentReview: { basis: productionAlignmentBasis(current), reviewer, reviewedAt: new Date().toISOString() } } } };
  }, { answerEdit });
  return reply;
}

/** Restore one changed input to the value its approval was granted on (#10241). */
export async function revertProductionInput(id, input, { edit: answerEdit = false } = {}) {
  await requireProject(id);
  const { reply } = await reviewWrite(id, current => ({ project: revertApprovedInput(current, input) }), { answerEdit });
  return reply;
}

export async function approveProductionReview(id, input, { edit: answerEdit = false } = {}) {
  const guard = await validateGuideSelection(await requireProject(id), current => current.productionReview?.draft?.guideArtifactId);
  const { reply } = await reviewWrite(id, current => {
    guard(current);
    return { project: approveProductionStage(current, input) };
  }, { answerEdit });
  return reply;
}

// Historical guides remain readable. Selecting or approving one validates its
// immutable bytes under today's policy, including HTML saved before narrowing.
async function validateGuideSelection(project, selectedId) {
  const signature = current => {
    const id = selectedId(current);
    const artifact = current.devArtifacts?.find(entry => entry.id === id && !entry.deleted);
    return JSON.stringify([musicVideoMediaMode(current), id || null, artifact?.file, artifact?.version]);
  };
  const initial = signature(project);
  const id = selectedId(project);
  if (id) {
    const { findDevArtifact } = await import('../devArtifacts.js');
    const { resolveDevArtifactFile } = await import('../devArtifactStore.js');
    const { assertDocumentMediaPolicy } = await import('../composition/documentMediaPolicy.js');
    const artifact = findDevArtifact(project, id);
    const abs = resolveDevArtifactFile(artifact.file);
    if (!abs) throw new ServerError('Guide artifact file path is invalid', { status: 422, code: 'VALIDATION_ERROR' });
    await assertDocumentMediaPolicy(project, [{ rel: artifact.file, abs }]);
  }
  return current => {
    if (signature(current) !== initial) throw new ServerError('The guide or media mode changed while it was being checked — review it again.', { status: 409, code: 'MUSIC_VIDEO_REVIEW_STALE' });
  };
}

/** Prepare ordinary editable artifacts; never mark any stage approved. */
export async function prepareProductionReview(id, { seedMediumPlan = true, ...options } = {}) {
  let project = await requireProject(id);
  if (project.productionReview?.draft?.storyboardSource === 'document') return present(project);
  const stage = project.castAndSets;
  const hasManualGuide = !productionReadiness(project).art.problems.length;
  if (stage?.source === 'catalog' && !stage.catalogCheckin?.approved) return present(project);
  if (stage?.source !== 'catalog' && !hasManualGuide && (!stage?.direction || !stage.artifactId)) {
    if (!stage || ['failed', 'skipped'].includes(stage.status)) {
      const { startCastAndSets } = await import('../cast/castAndSetsService.js');
      await startCastAndSets(id, options);
    }
    return present(await requireProject(id));
  }
  // Applying references does not grant production approval. That lives only in
  // productionReview.approvals and requires the operator route.
  if (stage?.source !== 'catalog' && !hasManualGuide && stage?.status === 'review') {
    const { approveCastAndSets } = await import('../cast/castAndSetsService.js');
    await approveCastAndSets(id);
    project = await requireProject(id);
  }
  // Merge against the latest draft while holding the write lock: a guide job
  // may finish while the operator is editing its text.
  if (stage?.source !== 'catalog') await mutateProjectRecord(id, current => ({ project: seedArtDraft(current, stage) }));
  project = await requireProject(id);
  if (project.productionReview?.draft?.storyboardSource === 'document' || !productionReadiness(project).art.approved) return present(project);
  if (!project.scenes?.length) {
    const { planProject } = await import('../planner.js');
    await planProject(id, { ...options, seedPrompts: true });
    project = await requireProject(id);
  }
  // New code-first projects need an executable medium plan as well as scenes.
  // Manual preparation supplies deterministic defaults before storyboard review.
  // Autopilot compiles with its own treatment model after settling lyric timing.
  if (seedMediumPlan && project.productionPolicy?.strategy === 'code-first' && !project.treatment) {
    const { buildTreatmentDraft } = await import('../treatmentDraft.js');
    const { treatmentBasis, writeCompiledTreatment, applyTreatmentToProject } = await import('../treatment.js');
    ({ project } = await mutateProjectRecord(id, current => {
      if (current.productionPolicy?.strategy !== 'code-first' || current.treatment
        || !productionReadiness(current).art.approved) return { project: current };
      const compiled = writeCompiledTreatment(current, { baseRevision: 0, basis: treatmentBasis(current),
        draft: buildTreatmentDraft(current), compiledWith: { source: 'deterministic', providerId: null, model: null } });
      const applied = applyTreatmentToProject(compiled, { revision: compiled.treatment.revision }).project;
      const original = new Map(current.scenes.map(scene => [scene.sceneId, scene]));
      return { project: { ...applied, scenes: applied.scenes.map(scene => ({ ...scene,
        ...(original.get(scene.sceneId)?.direction ? { direction: original.get(scene.sceneId).direction } : {}) })) } };
    }));
  }
  const { project: planned } = await mutateProjectRecord(id, current => {
    const latest = current.productionReview.draft;
    if (latest.storyboardSource === 'document') return { project: current };
    return { project: { ...current, productionReview: { ...current.productionReview, draft: { ...latest, storyboard: boardStoryboard(current, latest.storyboard) } } } };
  });
  return changed(planned);
}

export async function renderProductionProof(id, { startSec, endSec, kind = 'proof' }) {
  let project = await requireProject(id);
  if (kind === 'proof') assertProductionApproval(project, 'storyboard');
  const minDuration = kind === 'prototype' ? 1 : 10;
  if (!(endSec - startSec >= minDuration && endSec - startSec <= 45 && endSec <= project.audioAnalysis?.durationSec)) throw new ServerError(`Choose a ${minDuration}–45 second window within the current master song.`, { status: 422, code: 'PROOF_WINDOW_REQUIRED' });
  const requestId = randomUUID();
  let previous;
  ({ project } = await mutateProjectRecord(id, current => {
    for (const key of ['proof', 'prototype']) {
      const evidence = current.productionReview?.[key];
      if ((evidence?.requestId && evidence.requestOwner === reviewProcessId) || current.excerpts?.some(e => e.id === evidence?.excerptId && e.status === 'rendering')) throw new ServerError('An evidence render is already starting or running.', { status: 409, code: 'EXCERPT_RENDER_IN_PROGRESS' });
    }
    previous = current.productionReview?.[kind] || null;
    return { project: { ...current, productionReview: { ...current.productionReview, [kind]: { startSec, endSec, excerptId: null, requestId, requestOwner: reviewProcessId } } } };
  }));
  const basis = productionReviewBasis(project).proof;
  const { startExcerptRender } = await import('../render/excerptRender.js');
  let result;
  try {
    result = await startExcerptRender(id, { startSec, endSec }, { verifyCurrent: current => {
      if (kind === 'proof') assertProductionApproval(current, 'storyboard');
      if (productionReviewBasis(current).proof !== basis) throw new ServerError('The proof inputs changed', { status: 409, code: 'MUSIC_VIDEO_REVIEW_STALE' });
    } });
  } catch (error) {
    await mutateProjectRecord(id, current => ({ project: current.productionReview?.[kind]?.requestId === requestId
      ? { ...current, productionReview: { ...current.productionReview, [kind]: previous } } : current }));
    throw error;
  }
  const { project: next } = await mutateProjectRecord(id, current => ({ project: { ...current,
    productionReview: { ...current.productionReview, [kind]: { startSec, endSec, excerptId: result.excerptId, basis } } } }));
  return { ...changed(next), ...result };
}

/** An existing, dependency-checked asset pilot becomes a human review candidate. */
export async function attachProductionPilotProof(id, excerptId) {
  const { project } = await mutateProjectRecord(id, current => {
    const excerpt = current.excerpts?.find(e => e.id === excerptId);
    if (excerpt?.status !== 'complete' || !excerpt.filename || musicVideoDependencyChanges(current, excerpt.dependencies).length) {
      throw new ServerError('The pilot evidence is missing or stale. Render it again.', { status: 409, code: 'MUSIC_VIDEO_REVIEW_STALE' });
    }
    const next = { ...current, productionReview: { ...current.productionReview,
      proof: { excerptId, startSec: excerpt.startSec, endSec: excerpt.endSec } } };
    next.productionReview.proof.basis = productionReviewBasis(next).proof;
    return { project: next };
  });
  return changed(project);
}

export async function addProductionFeedback(id, input, { edit: answerEdit = false } = {}) {
  const { outcome, reply } = await reviewWrite(id, current => {
    const next = recordProductionFeedback(current, input);
    return { project: next, feedbackId: next.productionReview.feedback.at(-1).id };
  }, { answerEdit });
  return { ...reply, feedbackId: outcome.feedbackId };
}
/**
 * Anchor shots to the lyric lines sung over them: the shots named, else every
 * shot the storyboard check flags. Each also shows those lines as its lyric.
 */
export async function syncLyricAnchors(id, { sceneIds = null } = {}, { edit: answerEdit = false } = {}) {
  const { reply } = await reviewWrite(id, current => {
    const ids = sceneIds || productionReadiness(current).storyboard.lyricAnchors.map(entry => entry.sceneId);
    if (!ids.length) return { project: current };
    const anchored = anchorShotsToSungLyrics(current, ids);
    const scenes = (anchored.scenes || []).map(scene => {
      if (!ids.includes(scene.sceneId)) return scene;
      return { ...scene, lyricText: sungLyricTextWithin(anchored.lyricCues, scene.startSec, scene.endSec) };
    });
    return { project: { ...anchored, scenes, updatedAt: new Date().toISOString() } };
  }, { answerEdit });
  return reply;
}

/** Remove the storyboard rows left from deleted shots, keeping a current storyboard approval. */
export async function removeStaleStoryboardRows(id, { edit: answerEdit = false } = {}) {
  const { reply } = await reviewWrite(id, current => {
    const pruned = dropStaleStoryboardRows(current);
    if (pruned === current) return { project: current };
    return { project: carryStoryboardApproval(current, { ...pruned, updatedAt: new Date().toISOString() }, 'Removed rows left from deleted shots') };
  }, { answerEdit });
  return reply;
}

export async function closeProductionFeedback(id, input, { edit: answerEdit = false } = {}) {
  const { reply } = await reviewWrite(id, current => ({ project: resolveProductionFeedback(current, input) }), { answerEdit });
  return reply;
}

const openChangeRequests = (project, stage) => (project.productionReview?.feedback || [])
  .filter(f => f.stage === stage && f.decision === 'request-changes' && !f.resolvedAt);

/**
 * One explicit click acts on a stage's open change requests: art regenerates
 * the Cast & Sets direction, the storyboard re-plans the shots the notes name
 * in place, and the proof re-authors its code or generated composition. The
 * result lands on a new basis; the requests stay open until a reviewer
 * resolves them, so approval remains blocked until then.
 */
export async function reviseProductionFromFeedback(id, { stage, ...route }) {
  const project = await requireProject(id);
  const requests = openChangeRequests(project, stage);
  if (!requests.length) throw new ServerError('There are no open change requests for this stage.', { status: 409, code: 'MUSIC_VIDEO_NO_FEEDBACK' });
  const refuse = message => new ServerError(message, { status: 409, code: 'MUSIC_VIDEO_REVISION_UNSUPPORTED' });
  if (stage === 'art') {
    if (!project.castAndSets?.direction) throw refuse('This art direction has no Cast & Sets direction to regenerate. Edit the guide, then resolve each request.');
    const { regenerateCastAndSets } = await import('../cast/castAndSetsService.js');
    const { project: next } = await regenerateCastAndSets(id, { notes: [], ...route });
    return { ...changed(next), revision: { stage } };
  }
  if (stage === 'storyboard') {
    if (project.productionReview?.draft?.storyboardSource === 'document') throw refuse('Document shots come from the authored source. Revise it, reimport its shot manifest, then resolve each request.');
    const { proposeShotRevisions } = await import('../planner.js');
    const basis = productionReviewBasis(project).storyboard;
    const updates = await proposeShotRevisions(project, requests, route);
    const { project: next } = await mutateProjectRecord(id, current => {
      if (productionReviewBasis(current).storyboard !== basis) throw new ServerError('The storyboard changed while it was being revised. Review it and try again.', { status: 409, code: 'MUSIC_VIDEO_REVIEW_STALE' });
      return { project: applyStoryboardReviewRevision(current, updates) };
    }, { source: 'storyboard-revision' });
    return { ...changed(next), revision: { stage, sceneIds: [...updates.keys()] } };
  }
  const mode = project.composition?.mode;
  if (mode === 'code') {
    const { generateMusicVideoCode } = await import('../composition/codeGeneration.js');
    await generateMusicVideoCode(id, route);
  } else if (mode === 'document') {
    const kind = project.composition?.document?.source?.kind;
    if (kind && !['generated', 'template'].includes(kind)) throw refuse('This composition was imported from its own source. Revise that source and reimport it, then resolve each request.');
    const { generateMixedMediaDocument } = await import('../composition/documentGeneration.js');
    await generateMixedMediaDocument(id, route);
  } else if (mode === 'blender') {
    // The film is the operator's scripts: nothing here can rewrite them from review notes.
    throw refuse('This proof is cut from the Blender film\'s shots. Revise the film scripts, render the affected shots again, then render a new proof.');
  } else {
    throw refuse('This proof is assembled from Board footage. Revise the affected storyboard shots or takes, then render a new proof.');
  }
  return { ...changed(await requireProject(id)), revision: { stage } };
}

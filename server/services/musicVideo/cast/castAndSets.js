/**
 * Music Video — Cast & Sets check-in stage: pure record transforms over
 * `project.castAndSets`.
 *
 * The stage runs before the shot plan: a creative-direction call, then the
 * reference images (character sheet first; see castAndSetsPlan.js), then a
 * self-contained check-in sheet saved as a `cast-sets` development artifact.
 * With `automation.checkins.castAndSets === 'review'` (the default) it stops
 * at `review` until the director approves; with `auto` it approves itself.
 *
 *   {
 *     revision, status, stopReason, error,
 *     processId,            // the server process that may dispatch for it
 *     productionRunId,      // the production run that started it, if any
 *     route: { mode, model },
 *     direction,            // castAndSetsDirection.js shape (`medium`: absent = photographic)
 *     plan:   { [key]: { key, kind, label, prompt, deps, refKeys, refImages?, setId?, testIndex? } },
 *     images: { [key]: { status, jobId, imageId, history, failures, error, updatedAt,
 *       submittedPrompt?, submittedPromptTruncated?, submittedReferences?, submittedRevision?,
 *       promptCorrection?,    // { from, to }: a words-only edit reworded this image's plan prompt `from` -> `to`; the image keeps its render and inspection
 *       inspection?, inspectionAcknowledgement?,
 *       pinned? } },   // `pinned`: 'edit' | 'picked' = the director's accepted edit / chosen image; Regenerate with no target keeps it
 *     artifactId, artifactVersion, notesApplied,
 *     feedback,             // [{ id, text, at, revision }]: standing sheet feedback every direction call honors
 *     feedbackRenderPlan,   // paused feedback revision and image keys awaiting explicit render
 *     changeSummary,        // { revision, changes: [string], rerendered, at }: what the last revision changed
 *     createdAt, updatedAt, approvedAt,
 *     approvedInputs,       // labeled input hashes the approval rests on (productionReview.js); absent on legacy approvals
 *     approvedValues,       // capped approved values of the revertible inputs, keyed like approvedInputs; absent = not revertible
 *     directedInputs,       // story/guide hashes the direction was written from (productionReview.js); absent before they were recorded
 *   }
 *
 * Status: `directing` → `imaging` → `assembling` → `review` → `approved`, or
 * `failed` / `skipped`. A stage in one of the three working states whose
 * `processId` is not this process was interrupted by a restart: completions of
 * jobs already queued still land, but nothing new is dispatched (and no
 * provider is called) until the director resumes it.
 *
 * Peer sync: `castAndSets` is WIRE-LOCAL like `productionRuns` — it names this
 * install's jobs, processes and development files. What an approval produces
 * (visual-spec references, concept subjects) is ordinary project content and
 * syncs as usual.
 */

import { castSetsInspectionBlockers } from '../../../lib/musicVideo/musicVideoCastSetsInspection.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { trimTo } from '../../../lib/textUtils.js';

export const CAST_SETS_STATUSES = Object.freeze(['directing', 'imaging', 'assembling', 'review', 'approved', 'failed', 'skipped']);
export const CAST_SETS_WORKING = Object.freeze(['directing', 'imaging', 'assembling']);
// Settled = the autopilot may continue past the stage.
export const CAST_SETS_SETTLED = Object.freeze(['approved', 'skipped']);
// A key whose render failed this many times in a row stops the stage.
const MAX_IMAGE_FAILURES = 2;
export const CAST_SETS_MAX_KEY_NOTES = 8;
export const CAST_SETS_MAX_IMAGE_HISTORY = 20;
const MAX_REASON = 500;

const stageError = (status, code, message) => new ServerError(message, { status, code });

/** The check-in mode for a project (default: review). */
export const castAndSetsCheckinMode = (project) => (project?.automation?.checkins?.castAndSets === 'auto' ? 'auto' : 'review');

/** The direction a code-authoring request may reuse: only an APPROVED stage's. */
export const approvedCastAndSetsDirection = (project) => (project?.castAndSets?.status === 'approved' && project.castAndSets.source !== 'catalog' ? (project.castAndSets.direction || null) : null);

export const castAndSetsSettled = (stage) => CAST_SETS_SETTLED.includes(stage?.status);

/** The stage as the director sees it: `interrupted` when a restart unpinned a working stage. */
export const presentCastAndSets = (stage, processId) => (stage
  ? { ...stage, interrupted: CAST_SETS_WORKING.includes(stage.status) && stage.processId !== processId,
    queuedImagesToCheck: Object.values(stage.images || {}).filter((img) => img.status === 'queued' && (img.jobId || stage.processId === processId)).length }
  : null);

function requireStage(project) {
  const stage = project?.castAndSets;
  if (!stage) throw stageError(404, 'NOT_FOUND', 'This project has no Cast & Sets check-in yet');
  if (stage.source === 'catalog') throw stageError(409, 'CAST_SETS_CATALOG_ONLY', 'Edit catalog-linked check-in items in the catalog.');
  return stage;
}

// Stage updates within a phase can change timestamps, images and inspection evidence.
// Creation time distinguishes a discarded check-in from a fresh one at revision 1.
export function matchesCastAndSetsStage(stage, expected) {
  return !!stage && !!expected && stage.source !== 'catalog'
    && stage.processId === expected.processId && stage.revision === expected.revision
    && stage.createdAt === expected.createdAt && stage.status === expected.status
    && stage.productionRunId === expected.productionRunId
    && stage.feedbackRenderPlan?.phase === expected.feedbackRenderPlan?.phase;
}

export const releaseCastAndSetsImage = (image) => ({ ...image, status: 'pending', jobId: null });

export const releaseQueuedCastAndSetsImages = (images) => Object.fromEntries(Object.entries(images || {}).map(([key, image]) =>
  [key, image.status === 'queued' ? releaseCastAndSetsImage(image) : image]));

function write(project, stage, now) {
  return { project: { ...project, castAndSets: { ...stage, updatedAt: now }, updatedAt: now }, stage: { ...stage, updatedAt: now } };
}

/**
 * Begin (or restart) the stage. Refuses while a working stage is live in
 * this process, and while a sheet awaits review (regenerate instead). A
 * skipped or approved stage restarts as a Rebuild: the prior sheet's artifact
 * keeps its versions, so the earlier sheet stays in history. Returns `{ project, stage }`.
 */
export function startCastAndSetsOnProject(project, { processId, productionRunId = null }, now = new Date().toISOString()) {
  const current = project?.castAndSets || null;
  if (current?.source === 'catalog') throw stageError(409, 'CAST_SETS_CATALOG_ONLY', 'Edit catalog-linked check-in items in the catalog.');
  if (current?.feedbackRenderPlan) throw stageError(409, 'CAST_SETS_FEEDBACK_PENDING', 'Finish or discard the feedback plan before rebuilding the check-in');
  if (current && CAST_SETS_WORKING.includes(current.status) && current.processId === processId) {
    throw stageError(409, 'CAST_SETS_IN_PROGRESS', 'The Cast & Sets check-in is already being prepared');
  }
  if (current?.status === 'review') {
    throw stageError(409, 'CAST_SETS_EXISTS', 'This project already has a Cast & Sets sheet awaiting review — regenerate it instead');
  }
  const stage = {
    revision: (current?.revision || 0) + 1,
    status: 'directing',
    stopReason: null,
    error: null,
    failedFromStatus: null,
    processId,
    productionRunId,
    route: current?.route || null,
    direction: current?.direction || null,
    plan: current?.plan || {},
    images: current?.status === 'skipped' ? releaseQueuedCastAndSetsImages(current.images) : current?.images || {},
    artifactId: current?.artifactId || null,
    artifactVersion: current?.artifactVersion || null,
    notesApplied: [],
    // Standing feedback outlives a rebuild: the fresh direction still honors it.
    feedback: current?.feedback || [],
    createdAt: current?.createdAt || now,
    approvedAt: null,
  };
  return write(project, stage, now);
}

/**
 * Re-open an existing sheet for a revision (Regenerate with notes). The stage
 * goes back to `directing` when the direction itself must change, else
 * straight to `imaging`. Returns `{ project, stage }`.
 */
export function reviseCastAndSetsOnProject(project, { processId, notesApplied = [], redirect, feedbackRevision = false }, now = new Date().toISOString()) {
  const stage = requireStage(project);
  if (stage.feedbackRenderPlan && !feedbackRevision) throw stageError(409, 'CAST_SETS_FEEDBACK_PENDING', 'Finish or discard the feedback plan before revising the check-in');
  if (CAST_SETS_WORKING.includes(stage.status) && stage.processId === processId) {
    throw stageError(409, 'CAST_SETS_IN_PROGRESS', 'The Cast & Sets check-in is already being prepared');
  }
  if (!stage.direction) throw stageError(409, 'CAST_SETS_NO_DIRECTION', 'There is no direction to revise yet — start the check-in first');
  return write(project, {
    ...stage,
    revision: stage.revision + 1,
    status: redirect ? 'directing' : 'imaging',
    stopReason: null,
    error: null,
    failedFromStatus: null,
    processId,
    manualImageEditReview: false,
    notesApplied: notesApplied.map((n) => ({ id: n.id || null, target: n.target || null, text: trimTo(n.text, 2000) })),
    legacyFeedbackRemoved: false,
    approvedAt: null,
    approvedInputs: null,
    approvedValues: null,
  }, now);
}

const MAX_FEEDBACK = 12;

/**
 * Add one piece of standing sheet feedback (newest last, capped). Returns
 * `{ project, stage, entry }`; the caller revises the stage in the same write.
 */
export function addCastAndSetsFeedback(project, { id, text }, now = new Date().toISOString()) {
  const stage = requireStage(project);
  const entry = { id, text: trimTo(String(text || ''), 2000), at: now, revision: (stage.revision || 0) + 1 };
  const feedback = [...(stage.feedback || []), entry].slice(-MAX_FEEDBACK);
  return { ...write(project, { ...stage, feedback }, now), entry };
}

/** Stop honoring one piece of standing feedback. Nothing re-renders. Returns `{ project, stage }`. */
export function removeCastAndSetsFeedback(project, feedbackId, now = new Date().toISOString()) {
  const stage = requireStage(project);
  const removed = (stage.feedback || []).find((f) => f.id === feedbackId);
  if (!removed) throw stageError(404, 'NOT_FOUND', 'That feedback is not on this check-in');
  const pending = stage.feedbackRenderPlan?.phase === 'planning'
    || (!stage.feedbackRenderPlan && stage.status === 'failed' && stage.changeSummary?.revision !== stage.revision);
  const notesApplied = pending ? (stage.notesApplied || []).filter((note) => note.id !== feedbackId
    && !(note.id == null && note.target === 'sheet' && note.text === removed.text && removed.revision === stage.revision)) : stage.notesApplied;
  const legacyFeedbackRemoved = !stage.feedbackRenderPlan && pending && notesApplied.length < (stage.notesApplied || []).length;
  return write(project, { ...stage, feedback: stage.feedback.filter((f) => f.id !== feedbackId), notesApplied,
    ...(legacyFeedbackRemoved ? { legacyFeedbackRemoved: true } : {}) }, now);
}

/** Remove an exact per-image note without changing a previously prepared plan. */
export function removeCastAndSetsImageNote(project, { key, index, text, processId }, now = new Date().toISOString()) {
  const stage = requireStage(project);
  if (CAST_SETS_WORKING.includes(stage.status) && stage.processId === processId) throw stageError(409, 'CAST_SETS_IN_PROGRESS', 'Wait for feedback planning to stop');
  const notes = stage.keyNotes?.[key] || [];
  if (notes[index] !== text) throw stageError(409, 'CAST_SETS_NOTE_STALE', 'This image note changed. Review it again.');
  const keyNotes = { ...stage.keyNotes, [key]: notes.filter((_, i) => i !== index) };
  const heldPending = stage.feedbackRenderPlan?.phase === 'planning' && stage.feedbackRenderPlan.kind === 'image'
    && stage.feedbackRenderPlan.forceKeys?.includes(key);
  const legacyPending = !stage.feedbackRenderPlan && stage.status === 'failed' && !stage.plan?.[key]?.prompt?.includes(text);
  const pending = (heldPending || legacyPending) && index === notes.length - 1 && (stage.notesApplied || []).some((note) => note.text === text);
  const feedbackRenderPlan = pending && heldPending ? { ...stage.feedbackRenderPlan, forceKeys: stage.feedbackRenderPlan.forceKeys.filter((item) => item !== key) } : stage.feedbackRenderPlan;
  const notesApplied = pending ? (stage.notesApplied || []).filter((note) => note.text !== text) : stage.notesApplied;
  return write(project, { ...stage, keyNotes, feedbackRenderPlan, notesApplied,
    ...(pending && legacyPending ? { legacyFeedbackRemoved: true } : {}) }, now);
}

/** Re-pin an interrupted working stage to this process. Returns `{ project, stage }`. */
export function resumeCastAndSetsOnProject(project, { processId, resolveNoteKeys = (target, plan) => plan[target] ? [target] : null }, now = new Date().toISOString()) {
  const stage = requireStage(project);
  const queued = Object.values(stage.images || {}).some((img) => img.status === 'queued' && (img.jobId || stage.processId === processId));
  if (queued) throw stageError(409, 'CAST_SETS_JOBS_IN_FLIGHT', 'Wait for previously queued images to finish before resuming the check-in');
  if (stage.feedbackRenderPlan) {
    if (stage.feedbackRenderPlan.phase !== 'planning' || (!CAST_SETS_WORKING.includes(stage.status) && stage.status !== 'failed')) {
      throw stageError(409, 'CAST_SETS_FEEDBACK_PENDING', 'Review the feedback plan before rendering its images');
    }
    if (CAST_SETS_WORKING.includes(stage.status) && stage.processId === processId) throw stageError(409, 'CAST_SETS_IN_PROGRESS', 'The feedback plan is already being prepared');
    const status = ['direction', 'legacy-direction'].includes(stage.feedbackRenderPlan.kind) ? 'directing' : 'imaging';
    return write(project, { ...stage, status, processId, stopReason: null, error: null, failedFromStatus: null }, now);
  }
  if (!CAST_SETS_WORKING.includes(stage.status) && stage.status !== 'failed') {
    throw stageError(409, 'CAST_SETS_NOT_RESUMABLE', `The Cast & Sets check-in is ${stage.status}`);
  }
  if (CAST_SETS_WORKING.includes(stage.status) && stage.processId === processId) throw stageError(409, 'CAST_SETS_IN_PROGRESS', 'The Cast & Sets check-in is already being prepared');
  // Older interrupted or failed revisions predate feedback holds. Gather their
  // remaining images for review instead of silently restarting a batch.
  if (stage.status !== 'assembling') {
    const pending = [];
    const images = Object.fromEntries(Object.entries(stage.images || {}).map(([key, img]) => {
      const orphaned = img.status === 'queued' && !img.jobId && stage.processId !== processId;
      if (img.status === 'pending' || img.status === 'failed' || orphaned) {
        if (stage.plan?.[key]) pending.push(key);
        return [key, { ...img, status: 'pending', jobId: orphaned ? null : (img.jobId || null), failures: 0 }];
      }
      return [key, img];
    }));
    const pendingDirection = !(stage.legacyFeedbackRemoved && stage.direction && !(stage.notesApplied || []).length) && (stage.status === 'directing' || !stage.direction || (stage.status === 'failed'
      && (stage.failedFromStatus === 'directing' || /creative direction/i.test(`${stage.stopReason || ''} ${stage.error || ''}`))) || (stage.status === 'failed'
      && stage.changeSummary?.revision !== stage.revision
      && (stage.notesApplied || []).some((note) => !resolveNoteKeys(note.target, stage.plan || {}))));
    const unplanned = stage.status === 'failed' ? (stage.notesApplied || [])
      .flatMap((note) => (resolveNoteKeys(note.target, stage.plan || {}) || [])
        .filter((key) => !stage.plan[key].prompt?.includes(note.text))) : [];
    const kind = pendingDirection ? 'legacy-direction' : unplanned.length ? 'image' : 'resume';
    // A plain resume with no images left to gather is a restart, not feedback:
    // an empty plan would block review actions and only clear by rendering it.
    const holdsPlan = kind !== 'resume' || pending.length > 0;
    const feedbackRenderPlan = holdsPlan ? { phase: pendingDirection || unplanned.length ? 'planning' : 'ready', kind, keys: pending, forceKeys: unplanned } : null;
    return write(project, { ...stage, status: pendingDirection ? 'directing' : unplanned.length ? 'imaging' : 'review', feedbackRenderPlan,
      images, processId, stopReason: null, error: null }, now);
  }
  // An interrupted assembly has no image jobs to restart.
  const images = Object.fromEntries(Object.entries(stage.images || {}).map(([key, img]) => [key,
    img.status === 'failed' || (img.status === 'queued' && !img.jobId) ? { ...img, status: 'pending', failures: 0, error: null } : img]));
  const status = stage.status === 'failed' ? (stage.direction ? 'imaging' : 'directing') : stage.status;
  return write(project, { ...stage, status, images, processId, stopReason: null, error: null }, now);
}

/**
 * Record the direction and its image plan. `renderKeys` are the plan keys to
 * (re)render; every other key keeps its image. Keys no longer in the plan are
 * dropped. Returns `{ project, stage }`.
 */
export function setCastAndSetsDirection(project, { direction, plan, route, renderKeys }, now = new Date().toISOString()) {
  // `moodImages` (mood board images once sent as references) is dropped from a
  // pre-fix stage: outside images never condition generation.
  const { moodImages: _legacyMoodImages, ...stage } = requireStage(project);
  const rerender = new Set(renderKeys);
  const images = {};
  for (const key of Object.keys(plan)) {
    const prev = stage.images?.[key];
    // A new render replaces what the director edited or chose, so it drops the pin.
    images[key] = !prev || rerender.has(key)
      ? { ...(stage.feedbackRenderPlan && prev ? { ...prev, pinned: undefined } : {}), status: 'pending', jobId: stage.feedbackRenderPlan ? (prev?.jobId || null) : null, imageId: prev?.imageId || null, history: prev?.history || [], failures: 0, error: null, updatedAt: now }
      : prev;
  }
  return write(project, {
    ...stage,
    status: 'imaging',
    failedFromStatus: null,
    direction,
    plan,
    route: route ?? stage.route ?? null,
    images,
  }, now);
}

/** Keys whose image may be dispatched now: pending, with every dependency done. */
export function dispatchableImageKeys(stage) {
  const images = stage?.images || {};
  return Object.values(stage?.plan || {})
    .filter((item) => images[item.key]?.status === 'pending' && item.deps.every((d) => images[d]?.status === 'done'))
    .map((item) => item.key);
}

// A procedural direction with no planned images (a code-only project) has
// nothing to render: its characters and worlds are code, so the sheet can go
// straight to review.
export const allCastAndSetsImagesDone = (stage) => {
  const keys = Object.keys(stage?.plan || {});
  if (!keys.length) return stage?.direction?.medium === 'procedural';
  return keys.every((key) => stage.images?.[key]?.status === 'done');
};

/**
 * Reserve one key for dispatch in a serialized write, so two advances cannot
 * enqueue it twice. Throws 409 when it is not pending or the stage is not
 * dispatching in this process. Returns `{ project, stage }`.
 */
export function reserveCastAndSetsImage(project, key, { processId }, now = new Date().toISOString()) {
  const stage = requireStage(project);
  if (stage.feedbackRenderPlan) throw stageError(409, 'CAST_SETS_FEEDBACK_PENDING', 'Review the feedback plan before rendering its images');
  if (stage.status !== 'imaging' || stage.processId !== processId) throw stageError(409, 'CAST_SETS_NOT_RUNNING', 'The Cast & Sets check-in is not generating images in this process');
  const img = stage.images?.[key];
  if (!img || img.status !== 'pending') throw stageError(409, 'CAST_SETS_IMAGE_BUSY', `The ${key} image is not waiting to render`);
  return write(project, { ...stage, images: { ...stage.images, [key]: { ...img, status: 'queued', jobId: null, updatedAt: now } } }, now);
}

/** Link the queued job to its key. */
export function linkCastAndSetsJob(project, key, jobId, submission = {}, now = new Date().toISOString()) {
  const stage = requireStage(project);
  const img = stage.images?.[key];
  if (!img || (submission.submittedRevision != null && submission.submittedRevision !== stage.revision)) return { project, stage };
  return write(project, { ...stage, images: { ...stage.images, [key]: { ...img, ...submission, jobId, updatedAt: now } } }, now);
}

/**
 * Settle a key's render. `filename` = it landed; otherwise `error`. A job that
 * is not the key's current one (a superseded render) is ignored. A failure is
 * retried once (back to pending); the second consecutive failure stops the
 * stage `failed`. A deterministic submission refusal can stop it immediately
 * with `retryable: false`, and so does an image that may be billed: only a
 * Resume pays for that one again. Returns `{ project, stage, changed }`.
 */
export function settleCastAndSetsImage(project, key, { jobId = null, filename = null, error = null, revision = null, retryable = true }, now = new Date().toISOString()) {
  const stage = project?.castAndSets;
  const img = stage?.images?.[key];
  if (!img || img.status !== 'queued' || (jobId && img.renderQualityRetry?.jobId === jobId) || (revision != null && revision !== stage.revision)
    || (jobId && img.jobId && img.jobId !== jobId)) return { project, stage, changed: false };
  if (filename) {
    const history = img.imageId && img.imageId !== filename ? [...(img.history || []), img.imageId].slice(-CAST_SETS_MAX_IMAGE_HISTORY) : (img.history || []);
    const next = { ...img, inspection: null, inspectionAcknowledgement: null, status: 'done', jobId: jobId || img.jobId, imageId: filename, history, failures: 0, error: null, updatedAt: now };
    return { ...write(project, { ...stage, images: { ...stage.images, [key]: next } }, now), changed: true };
  }
  const failures = (img.failures || 0) + 1;
  const reason = trimTo(String(error || 'The render failed'), MAX_REASON);
  const billed = /may be billed/i.test(error || '');
  const next = { ...img, status: billed || !retryable || failures >= MAX_IMAGE_FAILURES ? 'failed' : 'pending', jobId: null, failures, error: reason, updatedAt: now };
  const failed = next.status === 'failed';
  return {
    ...write(project, {
      ...stage,
      images: { ...stage.images, [key]: next },
      ...(failed ? { status: 'failed', failedFromStatus: 'imaging', stopReason: `The ${stage.plan?.[key]?.label || key} image ${billed ? 'did not arrive' : retryable ? 'failed twice' : 'could not be queued'}: ${reason}` } : {}),
    }, now),
    changed: true,
  };
}

/** Enter a new working/terminal status with an optional reason. */
export function setCastAndSetsStatus(project, status, { reason = null, error = null, extra = {} } = {}, now = new Date().toISOString()) {
  if (!CAST_SETS_STATUSES.includes(status)) throw new Error(`setCastAndSetsStatus: invalid status ${status}`);
  const stage = requireStage(project);
  return write(project, {
    ...stage,
    ...extra,
    status,
    stopReason: reason ? trimTo(String(reason), MAX_REASON) : null,
    error: error ? trimTo(String(error), MAX_REASON) : null,
    ...(status === 'approved' ? { approvedAt: now } : {}),
  }, now);
}

/**
 * Keep an approved check-in approved on its current inputs ("Keep approved"):
 * re-stamps `approvedInputs` without re-applying the sheet, so the director's
 * later concept/style edits stand. Returns `{ project, stage }`.
 */
export function reconfirmCastAndSetsOnProject(project, approvedInputs, approvedValues = null, now = new Date().toISOString()) {
  const stage = requireStage(project);
  if (stage.status !== 'approved') throw stageError(409, 'CAST_SETS_NOT_APPROVED', `The Cast & Sets check-in is ${stage.status}, not approved`);
  return write(project, { ...stage, approvedInputs, approvedValues, approvedAt: now }, now);
}

/** Refuse an approval that has nothing to approve. */
export function assertCastAndSetsApprovable(project) {
  const stage = requireStage(project);
  if (stage.feedbackRenderPlan) throw stageError(409, 'CAST_SETS_FEEDBACK_PENDING', 'Finish the feedback plan before approving the check-in');
  if (stage.status !== 'review') throw stageError(409, 'CAST_SETS_NOT_IN_REVIEW', `The Cast & Sets check-in is ${stage.status}, not waiting for review`);
  if (castSetsInspectionBlockers(stage).length) throw stageError(409, 'CAST_SETS_INSPECTION_REQUIRED', 'Retry vision, regenerate, or accept each flagged or unchecked image before approving.');
  return stage;
}

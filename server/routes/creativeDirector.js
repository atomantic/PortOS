/**
 * Creative Director Routes — REST surface for project CRUD + agent bridge.
 *
 * The agent (running as a CoS task) calls into here to: read a project's
 * state, write a treatment, mark a scene accepted/failed, and update the
 * project status. The user's UI calls in to: list/create/delete projects
 * and start/pause/resume the agent pipeline.
 */

import { voiceOverPreviewSchema } from '../lib/projectVoiceOver.js';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { resolveGalleryImage } from '../lib/fileUtils.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { logFailureWithStack } from '../lib/failureLogging.js';
import { validateRequest } from '../lib/validateRequest.js';
import { creativeDirectorCompositionGenerateSchema, creativeDirectorCompositionVersionSchema, creativeDirectorProjectCreateSchema, creativeDirectorProjectUpdateSchema, creativeDirectorTreatmentSchema, creativeDirectorVideoReviewActionSchema, creativeDirectorVideoStartSchema, creativeDirectorPlanSchema, creativeDirectorPlanStepActionSchema, creativeDirectorDirectiveSchema, creativeDirectorSceneActionSchema, creativeDirectorSceneUpdateSchema, creativeDirectorAutoCastApplySchema, creativeDirectorProjectQuerySchema, creativeDirectorProjectSlimQuerySchema, creativeDirectorToolsQuerySchema } from '../lib/creative/creativeDirectorValidation.js';
import {
  listProjects,
  listProjectSummaries,
  listProjectPage,
  getProjectsByIds,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  setTreatment,
  setPlan,
  updatePlanStep,
  updateScene,
} from '../services/creativeDirector/local.js';
import { applyAutoCastToProject } from '../services/creativeDirector/autoCast.js';
import { enqueueFirstPassPortraits } from '../services/creativeDirector/firstPassGen.js';
import { enqueueFirstPassMusicBed } from '../services/creativeDirector/firstPassMusicGen.js';
import { startCreativeDirectorProject, advanceAfterSceneSettled } from '../services/creativeDirector/completionHook.js';
import { createSmokeTestProject } from '../services/creativeDirector/smokeTest.js';
import { stopProject } from '../services/creativeDirector/stopProject.js';
import { resolveCreativeDirectorProjectCommand } from '../services/creativeDirector/projectCommands.js';
import { answerHeldScene, holdRejectedClip } from '../services/creativeDirector/sceneHolds.js';
import { isHeldScene, resumeBlockedByHeldScenes } from '../lib/creative/creativeDirectorHeldScenes.js';

import { getCommissionPlanError, getAllCreativeToolMetadata, getProjectBudgetStatus } from '../services/creative/toolRegistry.js';
import { advanceAfterPlanStepSettled } from '../services/creativeDirector/planAdvance.js';
import { getCreativeAutonomyMode } from '../lib/domainAutonomy.js';
import { getDomainBudgetStatus } from '../services/domainUsage.js';
import { loadState } from '../services/cos/cosState.js';
import { emptyQuerySchema, isPaginationRequested, paginateArray, parsePagination } from '../lib/queryValidation.js';
const router = Router();

function assertVideoDispatchAvailable(project) {
  if (project?.workspace === 'video') {
    throw new ServerError('Commission actions (auto-cast, directive, replan, plan-step) are not used for a video project. Start and resume it through the video execution controls on the project Overview.', {
      status: 409, code: 'VIDEO_DISPATCH_UNAVAILABLE',
    });
  }
}

// A commission's directive can quote Digital Twin taste and listening history, and the
// planner can repeat it in step args. Every project is stripped, not only those with a
// commissionId: sync drops that field, so a paired machine's copy has none.
const withoutStepArgs = (plan) => ({
  ...plan,
  ...(plan.steps && { steps: plan.steps.map(({ args: _args, ...step }) => step) }),
  ...(plan.history && { history: plan.history.map(withoutStepArgs) }),
});

function presentProject(req, project) {
  if (requestHasHostControl(req)) return project;
  const { directive, plan } = project;
  const { goal: _goal, ...openDirective } = directive || {};
  return {
    ...project,
    ...(directive && { directive: openDirective }),
    ...(plan && { plan: withoutStepArgs(plan) }),
  };
}

// Backward-compatible by default: returns the full projects array. When a client
// passes `limit`/`offset`, the response becomes the bounded
// `{ items, total, limit, offset }` envelope every paginated PortOS list shares.
//
// `?ids=a,b,c` (#4148) narrows to a known id set in one round trip — a caller
// that needs a handful of projects (the Creative Commission detail page
// resolving its runs' renders) no longer pays for every project on the install.
// Ids that don't resolve are simply absent, so the response is never padded with
// placeholders the client would have to filter. Mirrors the catalog's
// `GET /catalog/ingredients?ids=` batch filter.
function sortProjectsByUpdatedDesc(projects) {
  return [...projects].sort((a, b) => {
    const aTime = Date.parse(a?.updatedAt || a?.createdAt || '') || 0;
    const bTime = Date.parse(b?.updatedAt || b?.createdAt || '') || 0;
    if (aTime !== bTime) return bTime - aTime;
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });
}

router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(creativeDirectorProjectQuerySchema, req.query);
  const { ids, view, sort, statusFilter } = query;
  // A caller naming ids gets those records in full unless it asks for cards.
  const summary = view ? view === 'summary' : !ids;
  const paginated = isPaginationRequested(query);
  const present = (project) => presentProject(req, project);
  if (paginated && !ids) {
    // No id filter: slice in storage so only this page's projects are hydrated.
    const page = await listProjectPage({
      ...parsePagination(query, { defaultLimit: 50, maxLimit: 500 }),
      summary,
      ...(sort ? { sort } : {}),
      ...(statusFilter ? { statusFilter } : {}),
    });
    return res.json({ ...page, items: page.items.map(present) });
  }
  const listOptions = statusFilter ? { statusFilter } : undefined;
  const found = summary
    ? (listOptions ? await listProjectSummaries(ids, listOptions) : await listProjectSummaries(ids))
    : await (ids ? getProjectsByIds(ids) : (listOptions ? listProjects(listOptions) : listProjects()));
  const filtered = ids && statusFilter === 'in-progress'
    ? found.filter((project) => project?.status !== 'complete' && project?.status !== 'archived')
    : found;
  const ordered = sort === 'updated' ? sortProjectsByUpdatedDesc(filtered) : filtered;
  const projects = ordered.map(present);
  res.json(paginated ? paginateArray(projects, query, { defaultLimit: 50, maxLimit: 500 }) : projects);
}));

// Creative tool catalog (CDO Phase 4, #2186) — the studio Plan board + directive
// composer hydrate per-step cost-class badges + approval affordances from this
// (mirrors the palette hydrating from the voice-tool registry). Also returns the
// current `creative` autonomy mode (off | dry-run | execute) and the shared cos
// action-budget status so the board can render a dry-run banner and flag steps
// the gate would block (over budget). Registered before `/:id` so the literal
// path can't be shadowed by the param route. Pure read — no LLM, no mutation.
router.get('/tools', asyncHandler(async (req, res) => {
  const { projectId } = validateRequest(creativeDirectorToolsQuerySchema, req.query);
  const state = await loadState().catch(() => ({ config: {} }));
  const mode = getCreativeAutonomyMode(state.config);
  const cosBudget = await getDomainBudgetStatus('cos').catch(() => ({ withinBudget: true, exceeded: null }));
  let projectBudget = null;
  if (projectId) {
    const project = await getProject(projectId).catch(() => null);
    const budgetCap = project?.directive?.constraints?.budgetCap;
    if (budgetCap != null) {
      projectBudget = await getProjectBudgetStatus(projectId, budgetCap)
        .catch(() => ({ withinBudget: true, exceeded: null, budgetCap, used: 0 }));
    }
  }
  const projectExhausted = projectBudget ? !projectBudget.withinBudget : false;
  const withinBudget = cosBudget.withinBudget && !projectExhausted;
  const exceeded = projectExhausted ? 'actions' : cosBudget.exceeded;
  const reason = projectExhausted ? 'project-budget' : (!cosBudget.withinBudget ? 'budget' : null);
  res.json({
    tools: getAllCreativeToolMetadata(),
    mode,
    budget: {
      withinBudget,
      exceeded,
      ...(projectBudget ? { reason, project: projectBudget } : {}),
    },
  });
}));

// Slim projection of a project for polling consumers (pipeline EpisodeVideoStage
// polls every 4s; the full project carries `runs[]` history and the full
// treatment text the poll doesn't need). The shape covers exactly what the
// polling UI consumes: status, updatedAt (change-detect key), per-scene
// sceneId/order/status, finalVideoId, failureReason. `sceneId` (not `id`) is
// the canonical scene identifier per services/creativeDirector/local.js.
function slimProject(p) {
  return {
    id: p.id,
    status: p.status,
    updatedAt: p.updatedAt,
    finalVideoId: p.finalVideoId || null,
    failureReason: p.failureReason || null,
    treatment: {
      scenes: (p.treatment?.scenes || []).map((s) => ({
        sceneId: s.sceneId,
        order: s.order,
        status: s.status,
      })),
    },
  };
}

router.get('/:id', asyncHandler(async (req, res) => {
  const { slim, view } = validateRequest(creativeDirectorProjectSlimQuerySchema, req.query);
  const p = await getProject(req.params.id);
  if (!p) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  res.json((view ? view === 'summary' : slim === '1') ? slimProject(p) : presentProject(req, p));
}));

router.post('/:id/voice-over/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { startSec } = validateRequest(voiceOverPreviewSchema, req.body);
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const { previewDirectorVoices } = await import('../services/creativeDirector/voiceOverPreview.js');
  const bytes = await previewDirectorVoices(project, { startSec, signal: controller.signal });
  res.type('audio/mp4').send(bytes);
}));

router.get('/:id/sources', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  if (project.workspace !== 'video') throw new ServerError('Source checks require a Video project', { status: 400, code: 'INVALID_STATE' });
  const { getVideoSourceStatus } = await import('../services/creativeDirector/videoSources.js');
  res.json(await getVideoSourceStatus(project));
}));

router.post('/:id/composition/generate', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(creativeDirectorCompositionGenerateSchema, req.body);
  const { startVideoComposition } = await import('../services/creativeDirector/videoComposition.js');
  res.status(202).json(await startVideoComposition(req.params.id, input));
}));

router.get('/:id/composition/preview', asyncHandler(async (req, res) => {
  const { version } = validateRequest(creativeDirectorCompositionVersionSchema, req.query);
  const { videoCompositionProof } = await import('../services/creativeDirector/videoComposition.js');
  const path = await videoCompositionProof(req.params.id, version);
  res.set('Cache-Control', 'private, no-store');
  res.sendFile(path);
}));

router.post('/:id/composition/accept', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { version } = validateRequest(creativeDirectorCompositionVersionSchema, req.body);
  const { acceptVideoComposition } = await import('../services/creativeDirector/videoComposition.js');
  res.json(await acceptVideoComposition(req.params.id, version));
}));

router.get('/:id/review', asyncHandler(async (req, res) => {
  const { getVideoReview } = await import('../services/creativeDirector/videoReview.js');
  res.json(await getVideoReview(req.params.id));
}));

router.post('/:id/review', asyncHandler(async (req, res) => {
  const input = validateRequest(creativeDirectorVideoReviewActionSchema, req.body);
  const { reviewVideo } = await import('../services/creativeDirector/videoReview.js');
  res.json(await reviewVideo(req.params.id, input));
}));

router.post('/', asyncHandler(async (req, res) => {
  const data = validateRequest(creativeDirectorProjectCreateSchema, req.body);
  const project = await createProject(data);
  res.status(201).json(project);
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(creativeDirectorProjectUpdateSchema, req.body);
  const draftFields = ['videoDraft', 'aspectRatio', 'quality', 'modelId', 'targetDurationSeconds', 'renderBackend'];
  if (draftFields.some((key) => key in data)) {
    const project = await getProject(req.params.id);
    if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    if (project.workspace !== 'video' || !['draft', 'paused', 'failed'].includes(project.status)) {
      throw new ServerError('Pause Video production before editing production settings', { status: 409, code: 'INVALID_STATE' });
    }
  }
  const updated = await updateProject(req.params.id, data);
  res.json(updated);
}));

// Stop: the hard counterpart to pause. Kills the live agent, retires the CoS
// tasks behind the in-flight runs (otherwise the orphan sweep respawns them
// every 15 minutes, forever), settles the run rows, and cancels the queued
// renders — then parks the project as `paused` with the reason. Pause is still
// the soft gesture ("stop queueing more, let the current render finish"); this
// is the one to reach for when a project is wedged in a re-dispatch loop.
router.post('/:id/stop', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const result = await stopProject(project.id, { reason: 'Stopped by user' });
  res.json({ ...result, project: await getProject(project.id) });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  // Stop before tombstoning. A tombstoned project keeps its `in_progress` CoS
  // tasks and queued renders, and the orphan sweep happily respawns agents for a
  // project the user just deleted.
  await stopProject(req.params.id, { reason: 'Project deleted' });
  await deleteProject(req.params.id);
  res.json({ ok: true });
}));

// Autonomous auto-cast (#1810) — apply to a project: derive a brief from the
// project (or accept an explicit one), search the catalog, APPEND the fresh
// candidates to the project cast, and link them as creative-director refs.
// Returns the updated project plus what was added/considered.
//
// Auto-compose (#1817): with `compose: true`, once the cast is seeded the
// director autonomously writes a treatment + scene plan grounded in that cast.
// We only kick off when the project ends up with a non-empty cast and has no
// treatment yet — never clobber an existing treatment or trip the render/stitch
// path. Fire-and-forget like /start; the UI's polling reflects the agent run +
// treatment as they land. The response carries `composing` so the UI can tell
// the user the director took over.
router.post('/:id/auto-cast', asyncHandler(async (req, res) => {
  assertVideoDispatchAvailable(await getProject(req.params.id));
  const { brief, types, limit, compose, generateFirstPass, generateFirstPassMusicBed } = validateRequest(creativeDirectorAutoCastApplySchema, req.body);
  // Scene reference frames (#1867) depend on a treatment existing, which may
  // land well after THIS request — either because `compose` kicks it off
  // asynchronously below, or because the user opted into `generateFirstPass`
  // without `compose` and only starts the project later via a separate
  // `/:id/start` call (the OverviewTab toggles are independent, per its own
  // "Independent of the treatment toggle" copy). Persist the user's opt-in on
  // the project record — NOT gated on `composing` — so the `/:id/treatment`
  // handler (the only place the agent's scene plan actually lands) can find it
  // regardless of which path triggered composition. Folded into the auto-cast
  // write itself (#1938) so this is one read-modify-write, not two; because it
  // resolves before the compose kickoff below, there's no ordering ambiguity
  // between this write and a same-request compose's first read.
  const result = await applyAutoCastToProject(req.params.id, { brief, types, limit, generateFirstPass });
  const project = result.project;
  const cast = project?.cast;
  // `advanceAfterSceneSettled` (what startCreativeDirectorProject calls) bails
  // immediately for paused/failed projects, so kicking off there would no-op
  // while we falsely report `composing` to the UI. Auto-compose deliberately
  // does NOT do /start's failed-scene recovery — it's only the first-pass
  // treatment path — so we simply skip those statuses.
  const composable = project && project.status !== 'paused' && project.status !== 'failed';
  const composing = Boolean(compose) && composable && Array.isArray(cast) && cast.length > 0 && !project.treatment;
  if (composing) {
    startCreativeDirectorProject(req.params.id).catch((e) => logFailureWithStack(`❌ CD auto-compose failed for ${req.params.id}`, e));
  }
  // First-pass gen (#1818): when opted in, kick off a catalog portrait render
  // for each member auto-cast just added that has no portrait yet. The renders
  // are enqueued onto the media-job queue and land via the durable catalog
  // attach hook (#1359). We await the enqueue (which resolves each member's
  // render decision concurrently, then queues synchronously) so the response can
  // report how many were queued; the renders themselves run in the background.
  let firstPass = null;
  if (generateFirstPass && Array.isArray(result.added) && result.added.length > 0) {
    firstPass = await enqueueFirstPassPortraits(result.added, project)
      .catch((e) => {
        console.warn(`⚠️ CD first-pass portraits failed for ${req.params.id}: ${e.message}`);
        return null;
      });
  }
  // First-pass music bed (#1928, split from #1867): optional sibling step —
  // enqueue one background audio render for the project itself (not a catalog
  // ingredient, see firstPassMusicGen.js doc comment). Gated only on the
  // project existing (unlike portraits, it doesn't depend on auto-cast having
  // added new members — a re-running director may want a bed even when the
  // cast was already seeded).
  let firstPassMusicBed = null;
  if (generateFirstPassMusicBed && project) {
    firstPassMusicBed = await enqueueFirstPassMusicBed(project)
      .catch((e) => {
        console.warn(`⚠️ CD first-pass music bed failed for ${req.params.id}: ${e.message}`);
        return null;
      });
  }
  res.json({
    ...result,
    composing,
    ...(firstPass ? { firstPass } : {}),
    ...(firstPassMusicBed ? { firstPassMusicBed } : {}),
  });
}));

// Agent-callable: write the treatment doc.
router.patch('/:id/treatment', asyncHandler(async (req, res) => {
  const treatment = validateRequest(creativeDirectorTreatmentSchema, req.body);
  // Scene reference frames (#1867): seeding a first reference frame per scene
  // when the project opted into first-pass gen now fires from `setTreatment`
  // itself (#1938) — the domain write — so every treatment path honors the
  // opt-in, not just this route.
  const updated = await setTreatment(req.params.id, treatment);
  res.json(updated);
}));

// Agent-callable (CDO Phase 2, #2184): write the production plan. The planner
// agent (cd-plan) PATCHes a validated step list here; the server then executes
// it step-by-step through the gated tool registry. Idempotent re-PATCH (a
// re-plan) preserves already-completed steps by stepId (see applyPlan). Nudges
// the plan advance loop so execution begins on the returned plan.
router.patch('/:id/plan', asyncHandler(async (req, res) => {
  const plan = validateRequest(creativeDirectorPlanSchema, req.body);
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const commissionPlanError = getCommissionPlanError(plan, project.directive);
  if (commissionPlanError) {
    throw new ServerError(commissionPlanError, { status: 400, code: 'INVALID_COMMISSION_PLAN' });
  }
  const updated = await setPlan(req.params.id, plan);
  advanceAfterPlanStepSettled(req.params.id)
    .catch((e) => logFailureWithStack(`❌ CD plan advance failed for ${req.params.id}`, e));
  res.json(updated);
}));

// User-callable (CDO Phase 4, #2186): attach a directive to an EXISTING project
// ("convert to directive") or replace one. Validates the directive, clears any
// prior plan so the planner re-derives one from the new brief, flips the project
// to `planning`, and nudges the generalized advance loop — which enqueues the
// planner agent (the project now has a directive but no plan). A paused/failed
// project is left parked (the user re-runs it explicitly). Reactive: returns the
// updated project so the UI swaps state without a refetch.
router.post('/:id/directive', asyncHandler(async (req, res) => {
  const directive = validateRequest(creativeDirectorDirectiveSchema, req.body);
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  assertVideoDispatchAvailable(project);
  const parked = project.status === 'paused' || project.status === 'failed';
  const updated = await updateProject(req.params.id, {
    directive,
    plan: null,
    ...(parked ? {} : { status: 'planning', failureReason: null }),
  });
  if (!parked) {
    advanceAfterPlanStepSettled(req.params.id)
      .catch((e) => logFailureWithStack(`❌ CD directive advance failed for ${req.params.id}`, e));
  }
  res.json(updated);
}));

// User-callable (CDO Phase 4, #2186): request a fresh plan. Drops the current
// plan (preserving the directive) and re-runs the planner via the advance loop.
// Blocked-step triage "re-plan" action. No-op on a project without a directive.
router.post('/:id/replan', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  assertVideoDispatchAvailable(project);
  if (!project.directive) throw new ServerError('Project has no directive to re-plan', { status: 400, code: 'NO_DIRECTIVE' });
  const updated = await updateProject(req.params.id, { plan: null, status: 'planning', failureReason: null });
  advanceAfterPlanStepSettled(req.params.id)
    .catch((e) => logFailureWithStack(`❌ CD replan advance failed for ${req.params.id}`, e));
  res.json(updated);
}));

// User-callable (CDO Phase 4, #2186): blocked-step triage. `skip` marks a step
// `skipped` (terminal-success — unblocks dependents); `retry` resets a
// blocked/failed step to `pending` (clearing its result + retryCount) so the
// advance loop re-dispatches it — also the "approve" affordance for a gate-blocked
// step. Either way we clear a plan-level pause (paused → rendering) and nudge the
// advance loop. Returns the updated project for reactive state swap; 404 when the
// step is unknown (updatePlanStep returns the project unchanged).
router.post('/:id/plan/step/:stepId', asyncHandler(async (req, res) => {
  const { action } = validateRequest(creativeDirectorPlanStepActionSchema, req.body);
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  assertVideoDispatchAvailable(project);
  const step = (project.plan?.steps || []).find((s) => s.stepId === req.params.stepId);
  if (!step) throw new ServerError('Plan step not found', { status: 404, code: 'NOT_FOUND' });
  const patch = action === 'skip'
    ? { status: 'skipped', result: { skippedByUser: true } }
    : { status: 'pending', retryCount: 0, result: null };
  await updatePlanStep(req.params.id, req.params.stepId, patch);
  // Clear a plan-level pause so the advance loop isn't short-circuited by the
  // paused guard; a still-blocked project stays parked otherwise.
  if (project.status === 'paused') {
    await updateProject(req.params.id, { status: 'rendering', failureReason: null });
  }
  advanceAfterPlanStepSettled(req.params.id)
    .catch((e) => logFailureWithStack(`❌ CD plan step ${action} advance failed for ${req.params.id}`, e));
  res.json(await getProject(req.params.id));
}));

// Agent-callable: update a single scene's status / evaluation / retry count.
router.patch('/:id/scene/:sceneId', asyncHandler(async (req, res) => {
  const data = validateRequest(creativeDirectorSceneUpdateSchema, req.body);
  const project = await getProject(req.params.id);
  if (data.sourceImageFile && !resolveGalleryImage(data.sourceImageFile)) {
    throw new ServerError('The selected reference image is no longer available. Choose another gallery image.', { status: 400, code: 'IMAGE_NOT_FOUND' });
  }
  if (project?.workspace === 'video' && data.expectedWorkRevision === undefined) {
    throw new ServerError('Include the displayed shot work revision with this update.', { status: 409, code: 'VIDEO_WORK_STALE' });
  }
  const current = project?.workspace === 'video' ? null : project?.treatment?.scenes?.find((s) => s.sceneId === req.params.sceneId);
  // Only the user's click on Render again may pay for a held scene a second time.
  if (data.status === 'pending' && isHeldScene(current)) {
    throw new ServerError(`${current.renderHold.reason} Choose Render again or Skip this scene.`, { status: 409, code: 'SCENE_NEEDS_DECISION' });
  }
  const rejected = current?.status === 'evaluating' && (data.status === 'pending' || data.status === 'failed');
  if (rejected && await holdRejectedClip(project, current, data)) {
    // The agent's own completion re-fires the advance loop.
    const held = (await getProject(req.params.id))?.treatment?.scenes?.find((s) => s.sceneId === req.params.sceneId);
    return res.json(held);
  }
  const updated = await updateScene(req.params.id, req.params.sceneId, data);
  if (data.status === 'accepted' || data.status === 'failed') {
    // Fire-and-forget — agent or user just settled a scene; nudge the
    // orchestrator so the next scene (or stitch) starts.
    advanceAfterSceneSettled(req.params.id).catch((e) => logFailureWithStack(`❌ CD scene advance failed for ${req.params.id}`, e));
  }
  res.json(updated);
}));

// User-callable: answer a scene that waits for a decision because another render
// may be billed: render it again, skip it, or use the clip the picture check rejected.
router.post('/:id/scene/:sceneId/action', asyncHandler(async (req, res) => {
  const { action } = validateRequest(creativeDirectorSceneActionSchema, req.body);
  assertVideoDispatchAvailable(await getProject(req.params.id));
  res.json(await answerHeldScene(req.params.id, req.params.sceneId, action));
}));

router.get('/:id/execution', asyncHandler(async (req, res) => {
  const { getVideoExecutionPreview } = await import('../services/creativeDirector/videoExecution.js');
  res.json(await getVideoExecutionPreview(req.params.id));
}));

// Start / pause / resume of a non-video project: the command table decides
// whether the current status allows it (#15153). A refused command writes
// nothing, so it also leaves a peer replica's held run state alone.
async function runProjectCommand(project, event) {
  const command = resolveCreativeDirectorProjectCommand(project, event);
  if (command.outcome === 'reject') throw new ServerError(command.message, { status: command.httpStatus, code: command.code });
  if (command.outcome !== 'apply') return command;
  // Resuming would only pause again on the same scene, so say what it waits for.
  const waitingFor = project.status === 'paused' ? resumeBlockedByHeldScenes(project) : null;
  if (command.advance && waitingFor) {
    throw new ServerError(`${waitingFor} Choose Render again or Skip this scene in Segments.`, { status: 409, code: 'SCENE_NEEDS_DECISION' });
  }
  if (command.resetFailedScenes) {
    // A single failed scene would otherwise leave Start a no-op. A held one keeps waiting for the user.
    for (const s of project.treatment?.scenes || []) {
      if (s.status === 'failed' && !isHeldScene(s)) await updateScene(project.id, s.sceneId, { status: 'pending', retryCount: 0 });
    }
  }
  if (command.patch) await updateProject(project.id, command.patch);
  // Fire-and-forget — the orchestrator runs server-side and may spawn an
  // agent (treatment / evaluate) or kick off a render directly.
  if (command.advance) startCreativeDirectorProject(project.id).catch((e) => logFailureWithStack(`❌ CD ${event} failed for ${project.id}`, e));
  return command;
}

// User-callable: kick off (or resume) the agent pipeline. Server inspects
// project state, decides what kind of task is next, and enqueues it via the
// CoS task queue. Idempotent on an already-running project — it advances
// whatever the next-task-kind is, which may be nothing. Failed projects are
// recoverable: failed scenes reset to pending and the status flips back to
// planning/rendering. A complete project with its final video is left alone.
router.post('/:id/start', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (project?.workspace === 'video') {
    const input = validateRequest(creativeDirectorVideoStartSchema, req.body);
    const { startVideoExecution } = await import('../services/creativeDirector/videoExecution.js');
    return res.json(await startVideoExecution(project.id, input));
  }
  await runProjectCommand(project, 'start');
  res.json({ ok: true, project: await getProject(project.id) });
}));

// User-callable: pause. Stops the server from auto-enqueueing follow-up
// work. The currently running render (if any) keeps going to completion —
// canceling that is a separate gesture (POST /api/media-jobs/:id/cancel).
router.post('/:id/pause', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (project?.workspace === 'video') {
    const { pauseVideoExecution } = await import('../services/creativeDirector/videoExecution.js');
    await pauseVideoExecution(project.id, 'Paused by the user.');
    return res.json(await getProject(project.id));
  }
  await runProjectCommand(project, 'pause');
  res.json(await getProject(project.id));
}));

// Dev/test fixture: create a deterministic 3-scene "colored ball" project
// (autoAcceptScenes + disableAudio) and immediately kick it off. Used as
// the fast E2E health check after pipeline changes — completes in render
// time only, no Claude in the loop.
router.post('/smoke-test', asyncHandler(async (_req, res) => {
  const project = await createSmokeTestProject();
  startCreativeDirectorProject(project.id).catch((e) => logFailureWithStack(`❌ CD smoke start failed for ${project.id}`, e));
  res.status(201).json(project);
}));

router.post('/:id/resume', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (project?.workspace === 'video') {
    const input = validateRequest(creativeDirectorVideoStartSchema, req.body);
    const { startVideoExecution } = await import('../services/creativeDirector/videoExecution.js');
    return res.json(await startVideoExecution(project.id, input));
  }
  await runProjectCommand(project, 'resume');
  res.json({ ok: true, project: await getProject(project.id) });
}));

export default router;

/**
 * Video Timeline Routes — non-linear editor backend.
 *
 * Project CRUD + render pipeline. Render emits SSE progress on the same
 * pattern as videoGen so the client can reuse EventSource wiring. Output
 * lands in the existing video-history.json with a `timelineProjectId` flag.
 */

import { timelineAdoptionSchema, timelineDeleteQuerySchema, retireEarlierRendersSchema, keepRenderSchema, createBodySchema, projectListQuerySchema, renderBodySchema, updateBodySchema, releaseSongSchema, releaseArchiveSchema, releaseNameSchema, releaseCurrentFilmSchema, releaseNativeEditSchema, releaseNativeRenderSchema, releaseListQuerySchema, waveformQuerySchema } from '../lib/video/videoTimelineValidation.js';
import { musicFitApplySchema, musicFitPlanSchema } from '../lib/musicFitValidation.js';
import { Router } from '../lib/http/index.js';
import { emptyQuerySchema, paginationQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import {
  listProjects,
  listProjectSummaries,
  getProject,
  createProject,
  duplicateProject,
  updateProject,
  keepProjectRender,
  retireEarlierFilmRenders,
  retireFilmReleaseRenderStorage,
  deleteProject,
  projectRenderState,
  withTimelineFrame,
  renderProject,
  cancelRender,
  attachSseClient,
} from '../services/videoTimeline/local.js';
import videoTimelineProposals from './videoTimelineProposals.js';

const router = Router();
router.use(videoTimelineProposals);

// Publishing reads one immutable history item. The existing kit, artwork and browser routes
// use that same owner id, so no parallel path can skip their posting and review checks.
router.get('/releases', asyncHandler(async (req, res) => {
  const { archived, view, search, ...page } = validateRequest(releaseListQuerySchema, req.query);
  const { listReleases } = await import('../services/mediaPublish/releases.js');
  res.json(paginateArray(await listReleases({ archived: archived === 'true', view, search }), page, { defaultLimit: 50, maxLimit: 100 }));
}));

router.get('/releases/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { reconcileInterruptedImageRenders } = await import('../services/musicVideo/interruptedImageRenders.js');
  const { readRelease, retiredFilmReleaseOwner } = await import('../services/mediaPublish/releases.js');
  let project;
  try { project = await readRelease(req.params.id); }
  catch (error) {
    if (error.code !== 'RELEASE_NOT_FOUND') throw error;
    const redirectReleaseId = await retiredFilmReleaseOwner(req.params.id);
    if (!redirectReleaseId) throw error;
    res.json({ redirectReleaseId });
    return;
  }
  const release = project.filmVersion && !project.filmVersion.canPublish ? project : await reconcileInterruptedImageRenders(project);
  const { getActivePublishKitBuild } = await import('../services/musicVideo/publishKit.js');
  const { activeDcp } = await import('../services/musicVideo/dcp.js');
  const { findEarlierRelease } = await import('../services/mediaPublish/releaseCarry.js');
  const { partialReleaseFills } = await import('../services/musicVideo/publish/index.js');
  res.json({ ...release, ...(release.filmVersion && { partialReleaseFills: partialReleaseFills(release.id) }), earlierRelease: await findEarlierRelease(release),
    activePublishKitBuild: getActivePublishKitBuild(release.id), activeDcpBuild: activeDcp(release.id) });
}));

// One click, never automatic: a new render can be a different cut that needs other words.
router.post('/releases/:id/carry', asyncHandler(async (req, res) => {
  const { carryEarlierRelease } = await import('../services/mediaPublish/releaseCarry.js');
  const { reserveFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
  const release = await reserveFilmReleaseRequest(req.params.id, req.get('x-portos-release-render'));
  try { res.json(await carryEarlierRelease(req.params.id)); }
  finally { release(); }
}));

router.patch('/releases/:id/archive', asyncHandler(async (req, res) => {
  const { archived, source } = validateRequest(releaseArchiveSchema, req.body);
  const { setReleaseArchived } = await import('../services/mediaPublish/releases.js');
  res.json(await setReleaseArchived(req.params.id, archived, source));
}));

router.post('/releases/:id/select-film-release', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { selectFilmRelease } = await import('../services/mediaPublish/releases.js');
  res.json(await selectFilmRelease(req.params.id));
}));

router.post('/releases/:id/acknowledge-partial-fill', asyncHandler(async (req, res) => {
  const { releasePartialFillSchema } = await import('../lib/video/videoTimelineValidation.js');
  const { target, expectedRenderHistoryId } = validateRequest(releasePartialFillSchema, req.body);
  const { acknowledgePartialFilmFill } = await import('../services/mediaPublish/releases.js');
  res.json(await acknowledgePartialFilmFill(req.params.id, target, expectedRenderHistoryId));
}));

router.post('/releases/:id/update-film-render', asyncHandler(async (req, res) => {
  const { expectedRenderHistoryId, latestReleaseId, expected } = validateRequest(releaseCurrentFilmSchema, req.body);
  const { adoptCurrentFilmRender } = await import('../services/mediaPublish/releases.js');
  const result = await adoptCurrentFilmRender(req.params.id, expectedRenderHistoryId, latestReleaseId, expected);
  await retireFilmReleaseRenderStorage(req.params.id, latestReleaseId.slice(3), expectedRenderHistoryId).catch(error => {
    console.log(`⚠️ Earlier Film render cleanup deferred: ${error.code || 'RENDER_CLEANUP_FAILED'}`);
  });
  res.json(result);
}));

router.patch('/releases/:id/name', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { name, source } = validateRequest(releaseNameSchema, req.body);
  const { setReleaseName } = await import('../services/mediaPublish/releases.js');
  res.json(await setReleaseName(req.params.id, name, source));
}));

router.get('/releases/:id/native-renders', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listReleaseNativeCandidates } = await import('../services/mediaPublish/releases.js');
  res.json(await listReleaseNativeCandidates(req.params.id));
}));

router.post('/releases/:id/native-edit', asyncHandler(async (req, res) => {
  const { orientation } = validateRequest(releaseNativeEditSchema, req.body);
  const { createReleaseNativeEdit } = await import('../services/mediaPublish/releases.js');
  res.status(201).json(await createReleaseNativeEdit(req.params.id, orientation, req.get('x-portos-release-render')));
}));

// A designed presentation is a separate, explicitly reviewed candidate, never
// a rewritten native timeline or a publish operation.
router.get('/releases/:id/portrait-design', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { getLatestPortraitDesign } = await import('../services/mediaPublish/portraitDesign.js');
  res.json(await getLatestPortraitDesign(req.params.id));
}));

router.post('/releases/:id/portrait-design', asyncHandler(async (req, res) => {
  const { portraitDesignInputSchema } = await import('../lib/film/portraitDesign.js');
  const input = validateRequest(portraitDesignInputSchema, req.body);
  const { startPortraitDesign } = await import('../services/mediaPublish/portraitDesign.js');
  res.status(202).json(await startPortraitDesign(req.params.id, req.get('x-portos-release-render'), input));
}));

router.post('/releases/:id/native-renders', asyncHandler(async (req, res) => {
  const { renderHistoryId, expected } = validateRequest(releaseNativeRenderSchema, req.body);
  const { attachReleaseNativeRender } = await import('../services/mediaPublish/releases.js');
  res.json(await attachReleaseNativeRender(req.params.id, renderHistoryId, req.get('x-portos-release-render'), expected));
}));

router.patch('/releases/:id/song', asyncHandler(async (req, res) => {
  const { trackId } = validateRequest(releaseSongSchema, req.body);
  const { setReleaseSong } = await import('../services/mediaPublish/releases.js');
  const { reserveFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
  const release = await reserveFilmReleaseRequest(req.params.id, req.get('x-portos-release-render'));
  try { res.json(await setReleaseSong(req.params.id, trackId)); }
  finally { release(); }
}));

// Peaks of one source window for a timeline lane. A client that goes away cancels its decode.
router.get('/waveform', asyncHandler(async (req, res) => {
  const query = validateRequest(waveformQuerySchema, req.query);
  const signal = abortSignalFromResponse(res);
  const { readWaveform } = await import('../services/mediaWaveform.js');
  const waveform = await readWaveform(query, { signal });
  if (!signal.aborted) res.json(waveform);
}));

// Backward-compatible by default: returns the full projects array. Pass `view=summary`
// for lightweight card rows, and `limit`/`offset` for the bounded `{ items, total, limit, offset }` envelope.
router.get('/projects', asyncHandler(async (req, res) => {
  const { view, ...page } = validateRequest(projectListQuerySchema, req.query);
  const projects = view === 'summary' ? await listProjectSummaries() : await listProjects();
  if (!isPaginationRequested(page)) {
    return res.json(projects);
  }
  res.json(paginateArray(projects, page, { defaultLimit: 50, maxLimit: 500 }));
}));

router.post('/projects', asyncHandler(async (req, res) => {
  const data = validateRequest(createBodySchema, req.body);
  res.status(201).json(await createProject(data.name));
}));

router.get('/projects/:id', asyncHandler(async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  // With the size and rate its next save stores, so the editor keeps to them from the first edit. Reading writes nothing.
  const [shown, renders] = await Promise.all([withTimelineFrame(project), projectRenderState(project.id, project)]);
  res.json({ ...shown, ...renders });
}));

router.post('/projects/:id/duplicate', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.body ?? {});
  res.status(201).json(await duplicateProject(req.params.id));
}));

router.get('/projects/:id/film-adoption', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { previewTimelineAdoption } = await import('../services/videoTimeline/filmAdoption.js');
  res.json(await previewTimelineAdoption(req.params.id));
}));

router.post('/projects/:id/film-adoption', asyncHandler(async (req, res) => {
  const { revision } = validateRequest(timelineAdoptionSchema, req.body);
  const { adoptTimelineAsFilm } = await import('../services/videoTimeline/filmAdoption.js');
  res.json(await adoptTimelineAsFilm(req.params.id, revision));
}));

// A Film made by "Move to Film" follows its timeline. The timeline write already landed, so a
// failure here is logged and the result kept. Runs outside the project write queue.
const followAdoptedFilm = (id, action) => import('../services/videoTimeline/filmAdoption.js').then(action)
  .catch(error => console.error(`❌ Could not update the Film of timeline ${id.slice(0, 8)}: ${error.message}`));

router.patch('/projects/:id', asyncHandler(async (req, res) => {
  const { expectedUpdatedAt, ...patch } = validateRequest(updateBodySchema, req.body);
  const project = await updateProject(req.params.id, patch, expectedUpdatedAt);
  if (patch.name != null && project.source?.adoptedTimeline) {
    await followAdoptedFilm(project.id, adoption => adoption.renameAdoptedFilm(project.id, project.name));
  }
  res.json(project);
}));

router.get('/earlier-exports', asyncHandler(async (req, res) => {
  const page = validateRequest(paginationQuerySchema, req.query);
  const { earlierExports } = await import('../services/videoTimeline/renderStorage.js');
  const rows = await earlierExports(await listProjects());
  res.json({ ...paginateArray(rows, page, { defaultLimit: 25, maxLimit: 100 }), bytes: rows.reduce((sum, row) => sum + (row.bytes ?? 0), 0) });
}));

router.get('/projects/:id/storage', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const { renderInventory } = await import('../services/videoTimeline/renderStorage.js');
  res.json(await renderInventory(project));
}));

router.get('/projects/:id/storage/earlier', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const project = await getProject(req.params.id);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const { renderInventory } = await import('../services/videoTimeline/renderStorage.js');
  res.json(await renderInventory(project, null, { earlierOnly: true }));
}));

router.post('/projects/:id/storage/earlier', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { preview } = validateRequest(retireEarlierRendersSchema, req.body);
  res.json(await retireEarlierFilmRenders(req.params.id, preview));
}));

router.put('/projects/:id/renders/:historyId/keep', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { keep } = validateRequest(keepRenderSchema, req.body);
  res.json(await keepProjectRender(req.params.id, req.params.historyId, keep));
}));

router.delete('/projects/:id', asyncHandler(async (req, res) => {
  const { preview } = validateRequest(timelineDeleteQuerySchema, req.query);
  const result = await (preview ? deleteProject(req.params.id, preview) : deleteProject(req.params.id));
  await followAdoptedFilm(req.params.id, adoption => adoption.removeAdoptedFilm(req.params.id));
  res.json(result);
}));

router.post('/projects/:id/render', asyncHandler(async (req, res) => {
  const { again = false } = validateRequest(renderBodySchema, req.body ?? {});
  res.json(await renderProject(req.params.id, { refuseUnchanged: !again }));
}));

// Fit music to cut. The plan writes nothing; apply writes one library file and leaves the project alone. A closed request cancels either.
router.post('/projects/:id/music-fit/plan', asyncHandler(async (req, res) => {
  const input = validateRequest(musicFitPlanSchema, req.body);
  const { planTimelineMusicFit } = await import('../services/videoTimeline/musicFit.js');
  res.json(await planTimelineMusicFit(req.params.id, input, { signal: abortSignalFromResponse(res) }));
}));

router.post('/projects/:id/music-fit/apply', asyncHandler(async (req, res) => {
  const input = validateRequest(musicFitApplySchema, req.body);
  const { applyTimelineMusicFit } = await import('../services/videoTimeline/musicFit.js');
  res.status(201).json(await applyTimelineMusicFit(req.params.id, input, { signal: abortSignalFromResponse(res) }));
}));

router.post('/:jobId/cancel', (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(assertCancelResult(cancelRender(req.params.jobId)));
});

router.get('/:jobId/events', (req, res) => {
  const ok = attachSseClient(req.params.jobId, res);
  if (!ok) throw new ServerError('Job not found or expired', { status: 404 });
});

export default router;

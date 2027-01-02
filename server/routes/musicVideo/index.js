/**
 * Music Video Routes (`/api/music-video`) — core project CRUD plus domain sub-routers
 * (`lyrics`, `mediaPool`, `treatment`, `render`) and existing feature routers.
 *
 * Static one-segment GET routes (`/picker`, `/catalog-completion`, `/names`, `/midi-sources`)
 * are registered before `GET /:id` so they are never captured as a project id.
 */

import {
  musicVideoCatalogCompletionSchema,
  musicVideoCompletionSchema,
  musicVideoFromTrackSchema,
  musicVideoLibraryArchiveSchema,
  musicVideoProjectCloneSchema,
  musicVideoProjectCreateRequestSchema,
  musicVideoProjectListQuerySchema,
  musicVideoProjectPatchQuerySchema,
  musicVideoProjectPickerQuerySchema,
  musicVideoProjectReadQuerySchema,
  musicVideoProjectRevisionSchema,
  musicVideoProjectUpdateRequestSchema,
} from '../../lib/musicVideo/routeValidation/project.js';
import { activeDcp } from '../../services/musicVideo/dcp.js';
import { musicVideoReferenceBreakdownSchema } from '../../lib/musicVideo/routeValidation/misc.js';
import { Router } from '../../lib/http/index.js';
import { unlink } from 'node:fs/promises';
import { trustImportedFilmSchema } from '../../lib/codeAnimation/films.js';
import { bundleSpaceError, bundleUpload, isStoredZip64 } from '../../lib/projectBundles/bundleUpload.js';
import { musicVideoCompletionBlocker } from '../../lib/musicVideo/musicVideoCompletion.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { writeOriginScope } from '../../lib/writeOrigin.js';
import { emptyQuerySchema, isPaginationRequested, parsePagination, projectBundleStreamQuerySchema } from '../../lib/queryValidation.js';
import {
  listProjectPickerPage,
  listMidiSourceRows,
  listProjects,
  listProjectPage,
  listProjectVersionPage,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  mutateProjectRecord,
} from '../../services/musicVideo/projects/projects.js';
import { updateProject as updateProjectEdit, previewProjectPacingRecut, recutProjectToPacing } from '../../services/musicVideo/projects/projectBoardEdits.js';
import { listProjectCompletion, cloneProject } from '../../services/musicVideo/projects/projectFilmActions.js';
import { requireProject } from '../../services/musicVideo/requireProject.js';
import { associateAdoptedFinal, resolveRenderVideoFile } from '../../services/musicVideo/render/finalRenderFile.js';
import { labelProjectReferences } from '../../services/musicVideo/referenceLabels.js';
import { getActiveMidiTranscriptionJobId } from '../../services/audioMidiTranscription.js';
import { getActivePublishKitBuild } from '../../services/musicVideo/publishKit.js';
import { createCatalogReads } from '../../services/musicVideo/catalogCheckin.js';
import { presentProjectForRead } from '../../services/musicVideo/projects/projectPresentation.js';
import { openProjectView, withoutReviewHistory } from '../../services/musicVideo/projects/openProjectView.js';
import { listProjectCards, listProjectCardPage, listProjectNavRows, readProjectCard } from '../../services/musicVideo/projects/projectCards.js';
import { getMusicVideoOutroStats } from '../../services/musicVideo/statsOutro.js';
import lyricsRoutes from './lyrics.js';
import treatmentRoutes from './treatment.js';
import mediaPoolRoutes from './mediaPool.js';
import renderRoutes from './render.js';
import storyRoutes from '../musicVideoStory.js';
import festivalPacketRoutes from '../musicVideoFestivalPacket.js';
import festivalVariantRoutes from '../musicVideoFestivalVariants.js';
import makingOfStoryRoutes from '../musicVideoMakingOfStory.js';
import researchSeedRoutes from '../musicVideoResearchSeed.js';
import blenderRoutes from '../musicVideoBlender.js';
import spendRoutes from '../musicVideoSpend.js';
import cutRoutes from '../musicVideoCuts.js';
import productionReviewRoutes from '../musicVideoProductionReview.js';
import compositionRoutes from '../musicVideoComposition.js';
import sceneRoutes from '../musicVideoScenes.js';
import deliveryRoutes from '../musicVideoDelivery.js';
import publishRoutes from '../musicVideoPublish.js';
import runRoutes from '../musicVideoRuns.js';
import devArtifactRoutes from '../musicVideoDevArtifacts.js';
import shotCodeRoutes from '../musicVideoShotCode.js';
import castAndSetsRoutes from '../musicVideoCastAndSets.js';

const router = Router();
// A take decision's reply carries the change, so its own tab can skip the refetch its broadcast asks for.
router.use(writeOriginScope);

const withProjectCursor = (page) => ({
  ...page, nextCursor: page.offset + page.limit < page.total ? String(page.offset + page.limit) : null,
});
const projectPaging = (query, useCursor) => {
  const cursor = parseInt(query.cursor, 10);
  return parsePagination(useCursor && Number.isInteger(cursor) && cursor >= 0 ? { ...query, offset: String(cursor) } : query,
    { defaultLimit: 50, maxLimit: 500 });
};

// Native bundles are separate from editorial timeline interchange.
router.post('/import-bundle', bundleUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('Upload a Music Video bundle', { status: 400, code: 'VALIDATION_ERROR' });
  const abort = new AbortController(), onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try {
    if (!await isStoredZip64(req.file.path)) throw new ServerError('Unsupported Music Video bundle format', { status: 400, code: 'MUSIC_VIDEO_BUNDLE_INVALID' });
    res.status(201).json(await (await import('../../services/musicVideo/bundle.js')).importMusicVideoBundle(req.file.path, { signal: abort.signal }));
  } catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); await unlink(req.file.path).catch(() => {}); }
}));
// The export's own refusals and left-out list, without copying media, so the page can show them first.
router.get('/:id/bundle-check', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await (await import('../../services/musicVideo/bundle.js')).checkMusicVideoBundle(req.params.id));
}));
router.get('/:id/bundle-stream', asyncHandler(async (req, res) => {
  const { locations } = validateRequest(projectBundleStreamQuerySchema, req.query);
  const abort = new AbortController(), onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try { await (await import('../../services/musicVideo/bundle.js')).streamMusicVideoBundle(req.params.id, res, { signal: abort.signal, omitLocations: locations === 'omit' }); }
  catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); }
}));

// Trust changes only this installation's execution boundary; it does not start a preview or render.
router.post('/:id/trust-imported-source', asyncHandler(async (req, res) => {
  validateRequest(trustImportedFilmSchema, req.body ?? {});
  const { project } = await mutateProjectRecord(req.params.id, current => {
    if (current.importedCodeInert !== true || current.bundleImport?.requiresCodeTrust !== true) {
      throw new ServerError('This project has no inert imported source to trust', { status: 409, code: 'MUSIC_VIDEO_SOURCE_NOT_INERT' });
    }
    const { importedCodeInert: _inert, ...next } = current;
    return { project: { ...next, bundleImport: { ...current.bundleImport, trustedAt: new Date().toISOString() } } };
  });
  res.json(project);
}));

// Unpaged requests return cards in store order; `view=full` or pagination without summary=1 returns full records.
router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(musicVideoProjectListQuerySchema, req.query);
  if (query.view ? query.view === 'summary' : query.summary === '1' || query.summary === 'true') {
    const paging = projectPaging(query, true);
    if (query.versionRoot) return res.json(withProjectCursor(await listProjectVersionPage(query.versionRoot, paging)));
    return res.json(withProjectCursor(await listProjectCardPage({ ...paging, q: query.q, statusFilter: query.statusFilter, sort: query.sort })));
  }
  if (isPaginationRequested(query)) {
    const page = await listProjectPage(projectPaging(query, false));
    const reads = createCatalogReads();
    return res.json({ ...page, items: await Promise.all(page.items.map((project) => presentProjectForRead(project, { reads }))) });
  }
  if (query.view === 'full') {
    const reads = createCatalogReads();
    return res.json(await Promise.all((await listProjects()).map((project) => presentProjectForRead(project, { reads }))));
  }
  res.json(await listProjectCards());
}));

router.get('/picker', asyncHandler(async (req, res) => {
  const query = validateRequest(musicVideoProjectPickerQuerySchema, req.query);
  res.json(withProjectCursor(await listProjectPickerPage(projectPaging(query, true))));
}));

router.get('/catalog-completion', asyncHandler(async (req, res) => {
  const { ingredientId } = validateRequest(musicVideoCatalogCompletionSchema, req.query);
  res.json(await listProjectCompletion({ ingredientIds: [...new Set(ingredientId)] }));
}));

// Sidebar sub-nav rows; registered before /:id so "names" is not read as an id.
router.get('/names', asyncHandler(async (_req, res) => {
  res.json(await listProjectNavRows({ excludeArchived: true }));
}));

// Newest MIDI transcription per linked track for the Tracks page read-through.
router.get('/midi-sources', asyncHandler(async (_req, res) => {
  const newest = new Map();
  for (const p of await listMidiSourceRows()) {
    const midi = p.midiTranscription;
    if (!p.trackId || !midi?.filename) continue;
    const prev = newest.get(p.trackId);
    if (!prev || (midi.createdAt || '') > (prev.midiTranscription.createdAt || '')) {
      newest.set(p.trackId, p);
    }
  }
  res.json([...newest.values()]);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  // Read on demand, not shipped with every open: the review's archived history (`/:id/review-history`)
  // and the prompts of takes a shot does not use (`/:id/scenes/:sceneId/takes`, or all of them with `view=full`).
  const { view } = validateRequest(musicVideoProjectReadQuerySchema, req.query);
  // A listed card refreshes from the list's own card cache, never from the whole record.
  if (view === 'card') {
    const card = await readProjectCard(req.params.id);
    if (!card) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    return res.json(card);
  }
  const p = await requireProject(req.params.id, { summary: true });
  const activePublishKitBuild = getActivePublishKitBuild(p.id);
  const project = await presentProjectForRead(p, { catalogCheckinResolved: true });
  const presented = view === 'full' ? withoutReviewHistory(project) : openProjectView(project);
  const activeDcpBuild = activeDcp(p.id);
  const activeMidiJob = getActiveMidiTranscriptionJobId(p.id);
  res.json({ ...presented, ...(activePublishKitBuild ? { activePublishKitBuild } : {}), ...(activeDcpBuild ? { activeDcpBuild } : {}), ...(activeMidiJob ? { activeMidiJob } : {}) });
}));

router.post('/', asyncHandler(async (req, res) => {
  const data = validateRequest(musicVideoProjectCreateRequestSchema, req.body);
  const project = await createProject(data);
  res.status(201).json(project);
}));

// Static path: a POST `/from-track` never reaches a `/:id/...` route.
router.post('/from-track', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoFromTrackSchema, req.body);
  const { createProjectFromTrack } = await import('../../services/musicVideo/projects/projectFromTrack.js');
  res.status(201).json(await createProjectFromTrack(input));
}));

router.post('/:id/clone', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoProjectCloneSchema, req.body || {});
  res.status(201).json(await cloneProject(req.params.id, options));
}));

router.get('/:id/film-copy', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { previewFilmCopy } = await import('../../services/musicVideo/filmCopy.js');
  res.json(await previewFilmCopy(req.params.id));
}));

router.post('/:id/film-copy', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { revision } = validateRequest(musicVideoProjectRevisionSchema, req.body ?? {});
  const { createFilmCopy } = await import('../../services/musicVideo/filmCopy.js');
  const abort = new AbortController(), onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try {
    const copy = await createFilmCopy(req.params.id, revision, { signal: abort.signal });
    res.status(copy.created ? 201 : 200).json(copy);
  } finally { res.off('close', onClose); }
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(musicVideoProjectUpdateRequestSchema, req.body);
  if (data.renderHistoryId !== undefined && data.renderHistoryId !== null) {
    const current = await requireProject(req.params.id);
    if (data.renderHistoryId !== current.renderHistoryId) {
      const resolved = await resolveRenderVideoFile(data.renderHistoryId);
      if (!resolved) {
        throw new ServerError("That render is not in this machine's video history.", {
          status: 422,
          code: 'MUSIC_VIDEO_RENDER_NOT_FOUND',
        });
      }
      // Staleness is judged against the evidence the swapped-in final was rendered from; a final
      // with none recorded (rendered before evidence travelled with it) reads as unflagged, not stale.
      const own = resolved.entry.musicVideoProjectId === req.params.id;
      data.renderDependencies = (own && resolved.entry.musicVideoRenderDependencies) || null;
    }
  }
  const answerEdit = validateRequest(musicVideoProjectPatchQuerySchema, req.query).edit === '1';
  // A PATCH of `audioLayers` removes the layers it leaves out; their stored files go once no layer names them.
  const layerEdits = 'audioLayers' in data ? await import('../../services/musicVideo/audioLayerEdits/audioLayerEdits.js') : null;
  const layersBefore = await layerEdits?.layersBeforePatch(req.params.id, data);
  const saved = await (answerEdit ? updateProjectEdit(req.params.id, data) : updateProject(req.params.id, data));
  await layerEdits?.releaseAfterPatch(req.params.id, layersBefore);
  if (data.renderHistoryId) await associateAdoptedFinal(req.params.id, data.renderHistoryId);
  res.json(saved);
}));

// Names references saved before catalog naming existed; answers only the labels it filled.
router.post('/:id/references/catalog-labels', asyncHandler(async (req, res) => {
  await requireProject(req.params.id);
  res.json({ labels: (await labelProjectReferences(req.params.id, { backfill: true, getProject, mutateProjectRecord }))?.labels || {} });
}));

// Director's own word on whether the video is finished (`complete`, `in-progress`, or `auto`).
router.put('/:id/completion', asyncHandler(async (req, res) => {
  const { state } = validateRequest(musicVideoCompletionSchema, req.body);
  if (state !== 'auto') {
    const blocker = musicVideoCompletionBlocker(await requireProject(req.params.id), state);
    if (blocker) throw new ServerError(blocker, { status: 409, code: 'MUSIC_VIDEO_NO_FINAL_RENDER' });
  }
  await updateProject(req.params.id, { completion: state === 'auto' ? null : { state, markedAt: new Date().toISOString() } });
  res.json(openProjectView(await presentProjectForRead(await getProject(req.params.id))));
}));

// Library organization only: keep the render, progress, and manual completion mark.
router.put('/:id/library-archive', asyncHandler(async (req, res) => {
  const { archived } = validateRequest(musicVideoLibraryArchiveSchema, req.body);
  await updateProject(req.params.id, { libraryArchived: archived });
  res.json(openProjectView(await presentProjectForRead(await getProject(req.params.id))));
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  await deleteProject(req.params.id, { requireArchived: true });
  const { dropLinksTo } = await import('../../services/brain/threadLinks.js');
  await dropLinksTo({ kind: 'music-video', id: req.params.id });
  res.json({ ok: true });
}));

router.get('/:id/pacing-recut', asyncHandler(async (req, res) => {
  res.json(await previewProjectPacingRecut(req.params.id));
}));

router.post('/:id/pacing-recut', asyncHandler(async (req, res) => {
  const { revision } = validateRequest(musicVideoProjectRevisionSchema, req.body ?? {});
  res.json(await recutProjectToPacing(req.params.id, revision));
}));

router.get('/:id/stats-outro', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  res.json({ stats: await getMusicVideoOutroStats(project) });
}));

router.get('/:id/credits-prefill', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const { getMusicVideoCreditsPrefill } = await import('../../services/musicVideo/creditsOutro.js');
  res.json({ credits: await getMusicVideoCreditsPrefill(project) });
}));

router.post('/:id/reference-breakdown', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { filename } = validateRequest(musicVideoReferenceBreakdownSchema, req.body ?? {});
  await requireProject(req.params.id);
  const { inspectMusicVideoReference } = await import('../../services/musicVideo/referenceBreakdown.js');
  res.json(await inspectMusicVideoReference(filename));
}));

router.use('/', lyricsRoutes);
router.use('/', treatmentRoutes);
router.use('/', storyRoutes);
router.use('/', festivalPacketRoutes);
router.use('/', festivalVariantRoutes);
router.use('/', makingOfStoryRoutes);
router.use('/', researchSeedRoutes);
router.use('/', blenderRoutes);
router.use('/', spendRoutes);
router.use('/', cutRoutes);
router.use('/', mediaPoolRoutes);
router.use('/', renderRoutes);
router.use('/', productionReviewRoutes);
router.use('/', compositionRoutes);
router.use('/', sceneRoutes);
router.use('/', deliveryRoutes);
router.use('/', publishRoutes);
router.use('/', runRoutes);
router.use('/', devArtifactRoutes);
router.use('/', shotCodeRoutes);
router.use('/', castAndSetsRoutes);

export default router;

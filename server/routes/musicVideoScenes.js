/**
 * Scene-slot routes of the Music Video surface: scene CRUD, ordering, splits and merges, frame/clip renders, and the take lifecycle (#16097).
 * Mounted from musicVideo/index.js at the position of its first route so match order
 * against the remaining routes is unchanged.
 */

import {
  musicVideoApproveFinalSchema,
  musicVideoColorMatchTakePatchSchema,
  musicVideoContinueShotSchema,
  musicVideoFramePriceSchema,
  musicVideoLyricCutSchema,
  musicVideoPerformanceRepairSchema,
  musicVideoPoolUseSchema,
  musicVideoSceneClipRenderSchema,
  musicVideoSceneCreateSchema,
  musicVideoSceneEndSchema,
  musicVideoSceneFrameRenderSchema,
  musicVideoSceneReorderSchema,
  musicVideoSceneSplitSchema,
  musicVideoSceneStartSchema,
  musicVideoSceneUpdateSchema,
  musicVideoTakeInputSchema,
  musicVideoTakeMoveSchema,
  musicVideoTakeReviewSchema,
  musicVideoTakeSelectSchema,
  musicVideoTrimToShotSchema,
  musicVideoUpgradeSchema,
  musicVideoVaryWipesSchema,
  musicVideoColorMatchBasisSchema,
} from '../lib/musicVideo/routeValidation/scenes.js';
import { musicVideoShotTestSchema, musicVideoShotTestSuggestSchema, shotTestRecordSchema } from '../lib/shotTest/shotTestValidation.js';
import { renderShotDownload } from '../services/musicVideo/shots/shotDownload.js';
import { Router } from '../lib/http/index.js';
import { musicVideoImageTreatmentQuerySchema } from '../lib/musicVideo/musicVideoImageTreatmentValidation.js';
import { shotImageTreatmentAspect, shotTreatmentImages } from '../lib/musicVideo/musicVideoImageTreatments.js';
import { resolveGalleryImage } from '../lib/pathSafety.js';
import { readFile } from 'node:fs/promises';
import { getStoredProjectRecord } from '../services/musicVideo/projects/projects.js';
import { requireProductionReviewer } from '../services/musicVideo/production/productionReviewService.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { mediaDeleteQuerySchema } from '../lib/mediaGenerationValidation.js';
import { greyboxMotionRequestSchema } from '../lib/musicVideo/routeValidation/greyboxMotion.js';
import { clipRefinementBodySchema, clipRefinementSourceIdSchema } from '../lib/musicVideo/routeValidation/clipRefinement.js';
import { addProjectScene, updateScene, deleteScene, reorderProjectScenes, varyProjectWipes, splitProjectScene, cutProjectScenesOnLyrics, mergeProjectNextScene, mergeProjectPreviousScene, moveProjectSceneStart, moveProjectSceneEnd, undoProjectBoardEdit, appendSceneTakes, selectSceneTake, placeMediaPoolItem, reviewSceneTake, checkSceneTakePlate, rejectUnusedSceneTakes, swapProjectSceneFrames, moveSceneTake } from '../services/musicVideo/projects/projectBoardEdits.js';
import { requireProject } from '../services/musicVideo/requireProject.js';
import { approveFinal, upgradeApproved } from '../services/musicVideo/finalUpgrade.js';
import { priceSceneFrames, renderSceneClips, renderSceneFrames } from '../services/musicVideo/sceneCardRender.js';
import { takeAssetExists } from '../services/musicVideo/takeAsset.js';
import { announceRunwayTakeSpend, renderedTakeCost } from '../services/musicVideo/render/renderSpend.js';
import { takeRepairCheckSchema, takeRepairCompareSchema, takeRepairPinWriteSchema } from '../lib/film/takeRepair/takeRepairPinValidation.js';
import { compareTakeRepairPin, readTakeRepairPins, recordTakeRepairCheck, writeTakeRepairPin } from '../services/musicVideo/shots/takeRepairPins.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';

const router = Router();

router.post('/:id/scenes/:sceneId/greybox-motion', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(greyboxMotionRequestSchema, req.body);
  const { startGreyboxMotion } = await import('../services/musicVideo/greyboxMotionReference.js');
  const result = await startGreyboxMotion(req.params.id, req.params.sceneId, input);
  res.status(result.refusal ? 200 : 202).json(result);
}));

router.get('/:id/scenes/:sceneId/greybox-motion', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { activeGreyboxMotionJob } = await import('../services/musicVideo/greyboxMotionReference.js');
  res.json({ jobId: activeGreyboxMotionJob(req.params.id, req.params.sceneId) });
}));

router.get('/:id/scenes/:sceneId/greybox-motion/:jobId/events', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { attachGreyboxMotionEvents } = await import('../services/musicVideo/greyboxMotionReference.js');
  const { id, sceneId, jobId } = req.params;
  if (!attachGreyboxMotionEvents(id, sceneId, jobId, res)) throw new ServerError('Motion guide job not found or expired', { status: 404, code: 'NOT_FOUND' });
}));

router.delete('/:id/scenes/:sceneId/greybox-motion/:jobId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelGreyboxMotion } = await import('../services/musicVideo/greyboxMotionReference.js');
  const { id, sceneId, jobId } = req.params;
  res.json(assertCancelResult(cancelGreyboxMotion(id, sceneId, jobId)));
}));

// A refinement starts from an existing take, not this shot's current frame settings.
router.get('/:id/scenes/:sceneId/clips/:sourceId/refine', asyncHandler(async (req, res) => {
  const sourceId = validateRequest(clipRefinementSourceIdSchema, req.params.sourceId);
  const { getClipRefinementOptions } = await import('../services/musicVideo/clipRefinement.js');
  res.json(await getClipRefinementOptions(req.params.id, req.params.sceneId, sourceId));
}));

// Dry run of the submit below (#25120): the same body answers what would be sent and cost; nothing is uploaded or queued.
router.post('/:id/scenes/:sceneId/clips/:sourceId/refine/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const sourceId = validateRequest(clipRefinementSourceIdSchema, req.params.sourceId);
  const data = validateRequest(clipRefinementBodySchema, req.body);
  const { previewClipRefinement } = await import('../services/musicVideo/clipRefinement.js');
  res.json(await previewClipRefinement(req.params.id, req.params.sceneId, sourceId, data));
}));

router.post('/:id/scenes/:sceneId/clips/:sourceId/refine', asyncHandler(async (req, res) => {
  const sourceId = validateRequest(clipRefinementSourceIdSchema, req.params.sourceId);
  const data = validateRequest(clipRefinementBodySchema, req.body);
  const { refineClip } = await import('../services/musicVideo/clipRefinement.js');
  res.status(202).json({ job: await refineClip(req.params.id, req.params.sceneId, sourceId, data) });
}));

// Cut the selected clip down to the frames the shot plays, so later passes (upscales) bill only those.
router.post('/:id/scenes/:sceneId/clips/:sourceId/trim-to-shot', asyncHandler(async (req, res) => {
  const sourceId = validateRequest(clipRefinementSourceIdSchema, req.params.sourceId);
  validateRequest(musicVideoTrimToShotSchema, req.body ?? {});
  const { trimShotClipToSpan } = await import('../services/musicVideo/shots/shotClipTrim.js');
  res.json(await trimShotClipToSpan(req.params.id, req.params.sceneId, sourceId));
}));

// --- Draft excerpt render (#8986) ---
// This temporary export does not create a project excerpt or video history entry.
router.post('/:id/scenes/:sceneId/download', asyncHandler(async (req, res, next) => {
  const { basis } = validateRequest(musicVideoColorMatchBasisSchema, req.body);
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  const result = await renderShotDownload(req.params.id, req.params.sceneId, controller.signal, basis);
  if (controller.signal.aborted) { await result.cleanup(); return; }
  res.download(result.path, 'music-video-shot.mp4', (err) => {
    result.cleanup().catch(() => {});
    if (err && !res.headersSent && !controller.signal.aborted) next(err);
  });
}));

router.get('/:id/scenes/:sceneId/final-preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { getShotFinalPreview } = await import('../services/musicVideo/shots/shotFinalPreview.js');
  res.json(await getShotFinalPreview(req.params.id, req.params.sceneId, { extract: requestHasHostControl(req) }));
}));

router.post('/:id/scenes/:sceneId/final-preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { renderShotFinalPreview } = await import('../services/musicVideo/shots/shotFinalPreview.js');
  res.json(await renderShotFinalPreview(req.params.id, req.params.sceneId));
}));

router.post('/:id/scenes/:sceneId/performance-repair', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoPerformanceRepairSchema, req.body || {});
  const { startPerformanceRepair } = await import('../services/musicVideo/performanceRepair.js');
  res.status(201).json(await startPerformanceRepair(req.params.id, req.params.sceneId, input));
}));

// The same deterministic processor feeds the draft preview and the final still.
router.get('/:id/scenes/:sceneId/image-treatment', asyncHandler(async (req, res) => {
  const { treatment, size } = validateRequest(musicVideoImageTreatmentQuerySchema, req.query);
  const project = await getStoredProjectRecord(req.params.id);
  const scene = project?.scenes?.find(shot => shot.sceneId === req.params.sceneId);
  const original = shotTreatmentImages(scene).some(image => image.id === treatment.imageId) ? resolveGalleryImage(treatment.imageId) : null;
  if (!original) throw new ServerError('This shot image is unavailable on this machine', { status: 404, code: 'NOT_FOUND' });
  const { renderImageTreatment } = await import('../services/musicVideo/imageTreatments.js');
  const cover = size === 'cover';
  const preview = await renderImageTreatment(await readFile(original), treatment, { maxEdge: cover ? 1920 : 1280, aspect: shotImageTreatmentAspect(project, scene, treatment.imageId) });
  if (!cover) return res.set('Cache-Control', 'private, max-age=300').type('png').send(preview);
  const { default: sharp } = await import('sharp');
  const webp = await sharp(preview).webp({ quality: 82 }).toBuffer();
  res.set('Cache-Control', 'private, max-age=300').type('webp').send(webp);
}));

// --- Director scene board ---
// Board edits answer with `edit`, the edit result (services/musicVideo/editResult.js): the shots and
// read-time state (take staleness, readiness, approvals) the edit changed, so the editing tab patches
// its copy and skips reading the whole project again (#16247). A full record is GET /:id.

// Draft-to-final upgrade (#16136): approve shots, then price or run the upgrade.
router.post('/:id/scenes/approve-final', asyncHandler(async (req, res) => {
  res.json(await approveFinal(req.params.id, validateRequest(musicVideoApproveFinalSchema, req.body ?? {}), { edit: true }));
}));

router.post('/:id/upgrade', asyncHandler(async (req, res) => {
  res.json(await upgradeApproved(req.params.id, validateRequest(musicVideoUpgradeSchema, req.body ?? {})));
}));

router.post('/:id/scenes', asyncHandler(async (req, res) => {
  const data = validateRequest(musicVideoSceneCreateSchema, req.body);
  // The reply is the new scene, as before, with the edit result beside its fields.
  const { scene, edit } = await addProjectScene(req.params.id, data);
  res.status(201).json({ ...scene, edit });
}));

router.patch('/:id/scenes/:sceneId', asyncHandler(async (req, res) => {
  const data = validateRequest(musicVideoSceneUpdateSchema, req.body);
  // The reply is the saved scene, as before, with the edit result beside its fields.
  const { scene, edit } = await updateScene(req.params.id, req.params.sceneId, data);
  res.json({ ...scene, edit });
}));

router.delete('/:id/scenes/:sceneId', asyncHandler(async (req, res) => {
  const { edit } = await deleteScene(req.params.id, req.params.sceneId);
  res.json({ edit });
}));

// A non-repeating run of wipes over the cuts out of `count` shots from `fromSceneId` (musicVideoWipes.js).
router.post('/:id/scenes/vary-wipes', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoVaryWipesSchema, req.body ?? {});
  const { project, scenes, edit } = await varyProjectWipes(req.params.id, options);
  res.json({ scenes: scenes.map(({ sceneId, wipeOut, transitionOut }) => ({ sceneId, wipeOut, transitionOut: transitionOut ?? null })), updatedAt: project.updatedAt, edit });
}));

router.post('/:id/scenes/reorder', asyncHandler(async (req, res) => {
  const { sceneIds } = validateRequest(musicVideoSceneReorderSchema, req.body);
  const { edit } = await reorderProjectScenes(req.params.id, sceneIds);
  res.json({ edit });
}));

// No body: restore the most recent structural or timing board edit (merge, split, delete, reorder, retime).
router.post('/:id/scenes/undo', asyncHandler(async (req, res) => {
  const { undone, edit } = await undoProjectBoardEdit(req.params.id);
  res.json({ undone, edit });
}));

// Split a shot its backend cannot render in one take (#8977): a performance
// longer than the lip-sync window, a Grok cutaway longer than its longest clip.
// A manual cut uses film seconds for an opening shot and song seconds for a song shot.
router.post('/:id/scenes/:sceneId/split', asyncHandler(async (req, res) => {
  const { backend, atSec } = validateRequest(musicVideoSceneSplitSchema, req.body ?? {});
  const { scenes, edit } = await splitProjectScene(req.params.id, req.params.sceneId, { backend, atSec });
  res.json({ scenes, edit });
}));

// Cut the board on sung words: one shot per phrase or per word over the chosen lyric lines (#14820).
router.post('/:id/scenes/cut-on-lyrics', asyncHandler(async (req, res) => {
  const { cueIds, mode } = validateRequest(musicVideoLyricCutSchema, req.body ?? {});
  const { scenes, skipped, laidOut, edit } = await cutProjectScenesOnLyrics(req.params.id, { cueIds, mode });
  res.json({ scenes, skipped, laidOut, edit });
}));

// Merge a scene with the next one — the inverse of split.
router.post('/:id/scenes/:sceneId/merge-next', asyncHandler(async (req, res) => {
  const { backend } = validateRequest(musicVideoSceneSplitSchema, req.body ?? {});
  const { scene, edit } = await mergeProjectNextScene(req.params.id, req.params.sceneId, { backend });
  res.json({ scene, edit });
}));

// Merge a scene over the previous one: it starts where the previous one did, which is removed.
router.post('/:id/scenes/:sceneId/merge-previous', asyncHandler(async (req, res) => {
  const { backend } = validateRequest(musicVideoSceneSplitSchema, req.body ?? {});
  const { scene, edit } = await mergeProjectPreviousScene(req.params.id, req.params.sceneId, { backend });
  res.json({ scene, edit });
}));

// "Test this shot first" (#25125): preview the one test, queue only it, record what the director saw.
router.get('/:id/shot-tests', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listMusicVideoShotTests } = await import('../services/musicVideo/shots/shotTests.js');
  res.json(await listMusicVideoShotTests(req.params.id));
}));

router.post('/:id/shot-tests/suggest', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(musicVideoShotTestSuggestSchema, req.body ?? {});
  const { suggestMusicVideoShotTest } = await import('../services/musicVideo/shots/shotTests.js');
  res.json(await suggestMusicVideoShotTest(req.params.id, input));
}));

router.post('/:id/shot-tests/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(musicVideoShotTestSchema, req.body ?? {});
  const { previewMusicVideoShotTest } = await import('../services/musicVideo/shots/shotTests.js');
  res.json(await previewMusicVideoShotTest(req.params.id, input));
}));

router.post('/:id/shot-tests', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(musicVideoShotTestSchema, req.body ?? {});
  const { submitMusicVideoShotTest } = await import('../services/musicVideo/shots/shotTests.js');
  res.status(202).json(await submitMusicVideoShotTest(req.params.id, input));
}));

router.post('/:id/shot-tests/:testId/record', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(shotTestRecordSchema, req.body ?? {});
  const { recordMusicVideoShotTest } = await import('../services/musicVideo/shots/shotTests.js');
  res.json(await recordMusicVideoShotTest(req.params.id, req.params.testId, input));
}));

router.post('/:id/scenes/:sceneId/frame', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const options = validateRequest(musicVideoSceneFrameRenderSchema, req.body ?? {});
  res.json(await renderSceneFrames(project, { sceneId: req.params.sceneId, ...options }));
}));

router.post('/:id/scenes/frame-price', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const { sceneIds } = validateRequest(musicVideoFramePriceSchema, req.body ?? {});
  res.json(await priceSceneFrames(project, sceneIds));
}));

router.post('/:id/scenes/:sceneId/clip', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const options = validateRequest(musicVideoSceneClipRenderSchema, req.body ?? {});
  res.json(await renderSceneClips(project, { sceneId: req.params.sceneId, ...options }));
}));

// Move a shot's start; the shot before it ends at the same time, so the cut between them moves.
router.post('/:id/scenes/:sceneId/start', asyncHandler(async (req, res) => {
  const { startSec } = validateRequest(musicVideoSceneStartSchema, req.body ?? {});
  const { scene, previous, edit } = await moveProjectSceneStart(req.params.id, req.params.sceneId, { startSec });
  res.json({ scene, previous, edit });
}));

// Move a shot's end; the next shot starts at the same time, so it grows or shrinks to meet it.
router.post('/:id/scenes/:sceneId/end', asyncHandler(async (req, res) => {
  const { endSec } = validateRequest(musicVideoSceneEndSchema, req.body ?? {});
  const { scene, next, edit } = await moveProjectSceneEnd(req.params.id, req.params.sceneId, { endSec });
  res.json({ scene, next, edit });
}));

// The take is already saved; a spend push that fails only leaves the panel to the next read.
const pushRunwayTakeSpend = (projectId, assetIds) => void announceRunwayTakeSpend(projectId, assetIds)
  .catch((err) => console.error(`❌ Runway credit spend push failed for ${projectId}: ${err.message}`));

// A shot's takes in full: the open project leaves out the prompt of takes the shot does not use (#25799).
router.get('/:id/scenes/:sceneId/takes', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { scenes } = await requireProject(req.params.id, { summary: true });
  const scene = scenes?.find(({ sceneId }) => sceneId === req.params.sceneId);
  if (!scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  res.json({ takes: scene.takes ?? [] });
}));

// Add one candidate take to a scene: the synchronous image lane's inline
// render, or an asset the director imports from the gallery.
router.post('/:id/scenes/:sceneId/takes', asyncHandler(async (req, res) => {
  const { kind, assetId, source = 'imported', provider, originalName, use, sourceImageId, inputAssets, castInputs, replaceSelection, expectedSelection } = validateRequest(musicVideoTakeInputSchema, req.body);
  if (!(await takeAssetExists(kind, assetId))) {
    throw new ServerError(`${kind === 'video' ? 'Video' : 'Image'} not found in this install's media library`, { status: 400, code: 'TAKE_ASSET_NOT_FOUND' });
  }
  for (const imageId of [sourceImageId, ...(inputAssets || []).map((input) => input.assetId)].filter(Boolean)) {
    if (!(await takeAssetExists('image', imageId))) throw new ServerError('Dependency image not found', { status: 400, code: 'TAKE_ASSET_NOT_FOUND' });
  }
  const { scene, appended, edit } = await appendSceneTakes(req.params.id, req.params.sceneId, [{
    kind, assetId, source, provider: provider ?? (source === 'generated' ? 'portos' : null), originalName, use, sourceImageId, inputAssets, castInputs, replaceSelection, expectedSelection,
    ...(await renderedTakeCost(req.params.id, kind, assetId)),
  }]);
  res.status(201).json({ scene, take: appended[0], edit });
  pushRunwayTakeSpend(req.params.id, [assetId, sourceImageId]);
}));

// Continuing shot: the previous shot's last on-screen frame becomes this scene's start frame.
router.post('/:id/scenes/:sceneId/continue-from-previous', asyncHandler(async (req, res) => {
  const { keepStillAsEnd } = validateRequest(musicVideoContinueShotSchema, req.body ?? {});
  const { continueFromPreviousShot } = await import('../services/musicVideo/continueShot.js');
  res.json(await continueFromPreviousShot(req.params.id, req.params.sceneId, { keepStillAsEnd }));
}));

// The next shot's first on-screen frame becomes this scene's end frame.
router.post('/:id/scenes/:sceneId/end-from-next', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { endFromNextShot } = await import('../services/musicVideo/continueShot.js');
  res.json(await endFromNextShot(req.params.id, req.params.sceneId));
}));

router.post('/:id/scenes/:sceneId/takes/use', asyncHandler(async (req, res) => {
  const { kind, assetId, withAssetId } = validateRequest(musicVideoPoolUseSchema, req.body);
  const otherKind = kind === 'video' ? 'image' : 'video';
  for (const [assetKind, id] of [[kind, assetId], [otherKind, withAssetId]]) {
    if (id && !(await takeAssetExists(assetKind, id))) {
      throw new ServerError(`${assetKind === 'video' ? 'Video' : 'Image'} not found in this install's media library`, { status: 400, code: 'TAKE_ASSET_NOT_FOUND' });
    }
  }
  res.json(await placeMediaPoolItem(req.params.id, req.params.sceneId, { kind, assetId, withAssetId }));
  pushRunwayTakeSpend(req.params.id, [assetId, withAssetId]);
}));

router.post('/:id/scenes/:sceneId/takes/:takeId/select', asyncHandler(async (req, res) => {
  const options = validateRequest(musicVideoTakeSelectSchema, req.body ?? {});
  // The saved scene with the edit result beside its fields (see the scene PATCH).
  const { scene, edit } = await selectSceneTake(req.params.id, req.params.sceneId, req.params.takeId, options);
  res.json({ ...scene, edit });
}));

// Move one of the shot's unselected takes to another shot, to organize takes → { scene, target, take, edit }.
router.post('/:id/scenes/:sceneId/takes/:takeId/move', asyncHandler(async (req, res) => {
  const { toSceneId } = validateRequest(musicVideoTakeMoveSchema, req.body ?? {});
  res.json(await moveSceneTake(req.params.id, req.params.sceneId, req.params.takeId, { toSceneId }));
}));

// Delete the take's file from the media library → the delete status, with { scene, edit } once the take is off the shot.
router.delete('/:id/scenes/:sceneId/takes/:takeId', asyncHandler(async (req, res) => {
  const { force } = validateRequest(mediaDeleteQuerySchema, req.query ?? {});
  const { deleteSceneTakeMedia } = await import('../services/musicVideo/mediaPoolDelete.js');
  res.json(await deleteSceneTakeMedia(req.params.id, req.params.sceneId, req.params.takeId, { force: force === '1' }));
}));

// No body: marks the shot's unselected takes rejected, keeping their files.
router.post('/:id/scenes/:sceneId/takes/reject-unused', asyncHandler(async (req, res) => {
  res.json(await rejectUnusedSceneTakes(req.params.id, req.params.sceneId));
}));

// No body: the shot's start frame becomes its end frame and the end frame its start, prompts included.
router.post('/:id/scenes/:sceneId/swap-frames', asyncHandler(async (req, res) => {
  const { scene, edit } = await swapProjectSceneFrames(req.params.id, req.params.sceneId);
  res.json({ ...scene, edit });
}));

// No body: a vision model checks this frame take against its shot (user-started) → the scene.
router.post('/:id/scenes/:sceneId/takes/:takeId/check', asyncHandler(async (req, res) => {
  const { scene, edit } = await checkSceneTakePlate(req.params.id, req.params.sceneId, req.params.takeId);
  res.json({ ...scene, edit });
}));

router.patch('/:id/scenes/:sceneId/takes/:takeId/color-match', asyncHandler(async (req, res) => {
  const patch = validateRequest(musicVideoColorMatchTakePatchSchema, req.body ?? {});
  const { updateTakeColorMatch } = await import('../services/musicVideo/shots/shotColorMatch.js');
  res.json(await updateTakeColorMatch(req.params.id, req.params.sceneId, req.params.takeId, patch));
}));

router.patch('/:id/scenes/:sceneId/takes/:takeId', asyncHandler(async (req, res) => {
  const review = validateRequest(musicVideoTakeReviewSchema, req.body);
  if (review.acknowledgeRenderQuality || review.confirmFrame || review.acceptCharacterReferences) review.reviewer = req.portosAuthContext.enabled ? await requireProductionReviewer(req) : { kind: 'local', label: 'Local operator' };
  const { scene, edit } = await reviewSceneTake(req.params.id, req.params.sceneId, req.params.takeId, review);
  res.json({ ...scene, edit });
}));

// Repair pins (#25126): one saved take per shot that later repairs are compared against. Writes
// carry the pin's revision (409 when stale) and change nothing but the pin.
router.get('/:id/take-repair-pins', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await readTakeRepairPins('musicVideo', req.params.id));
}));

router.put('/:id/scenes/:sceneId/take-repair-pin', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairPinWriteSchema, req.body ?? {});
  res.json(await writeTakeRepairPin('musicVideo', req.params.id, req.params.sceneId, body));
}));

router.post('/:id/scenes/:sceneId/take-repair-pin/checks', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairCheckSchema, req.body ?? {});
  res.json(await recordTakeRepairCheck('musicVideo', req.params.id, req.params.sceneId, body));
}));

// Read-only: compares a proposed request (and a candidate's recorded check) with the pin; starts no render.
router.post('/:id/scenes/:sceneId/take-repair-pin/compare', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairCompareSchema, req.body ?? {});
  res.json(await compareTakeRepairPin('musicVideo', req.params.id, req.params.sceneId, body));
}));

export default router;

/**
 * Film work routes (mounted inside the Writers Room router, `/api/writers-room/works/:id/...`):
 * chapter cut, OTIO export, cuts list, the stills and clips batches, and per-version
 * soundtrack, voice-line render, finishing and previz. Handlers live in
 * services/writersRoom/film*.js.
 */

import { Router } from '../../lib/http/index.js';
import { assertCancelResult } from '../../lib/cancelResponse.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { abortSignalFromResponse } from '../../lib/requestAbort.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { currentWriteOrigin, writeOriginScope } from '../../lib/writeOrigin.js';
import { filmShotTestSchema, filmShotTestSuggestSchema, shotTestRecordSchema } from '../../lib/shotTest/shotTestValidation.js';
import { writersRoomFilmStillsSchema, writersRoomFilmStillCheckSchema, writersRoomFilmClipsSchema, writersRoomFilmStartFrameSchema, writersRoomFilmLoopSchema, writersRoomFilmBlockingRenderSchema, writersRoomFilmNextFrameSchema, writersRoomFilmTradeFramesSchema, writersRoomFilmTreatmentPreviewSchema, writersRoomFilmTreatmentSchema, filmIngredientRatingSchema, filmVersionChangesQuerySchema, filmShotListQuerySchema, writersRoomFinishingPatchSchema } from '../../lib/writersRoomValidation.js';
import { writersRoomSoundtrackSchema, writersRoomFinishingSchema, filmVoiceLinesRenderSchema } from '../../lib/pipeline/pipelineValidation.js';
import { elevenLabsReadSchema } from '../../lib/film/soundtrack/elevenLabsValidation.js';
import { filmCuePreviewSchema, filmCueActionSchema, filmVoiceReadSchema } from '../../lib/film/soundtrack/cueGenerationValidation.js';
import { filmCreditsShotSchema } from '../../lib/film/filmCreditsValidation.js';
import { filmChapterCutSchema, filmCopyQuerySchema, filmCutUpdateSchema, filmEditableCutSchema, filmPreviewSchema } from '../../lib/film/filmChapterValidation.js';
import { writersRoomPrevizSchema } from '../../lib/film/filmPrevizValidation.js';
import { filmShotEditsSchema } from '../../lib/film/shotEditsValidation.js';
import { takeRepairCheckSchema, takeRepairCompareSchema, takeRepairPinWriteSchema } from '../../lib/film/takeRepair/takeRepairPinValidation.js';
import { compareTakeRepairPin, readTakeRepairPins, recordTakeRepairCheck, writeTakeRepairPin } from '../../services/musicVideo/shots/takeRepairPins.js';
import { filmClipProvenanceQuerySchema, filmClipRefinementQuerySchema, filmClipRefinementSchema, filmShotIdParamSchema } from '../../lib/video/clipRefinementValidation.js';
import {
  filmReferenceRunActionSchema, filmReferenceRunIdSchema, filmReferenceTakePreviewSchema, filmReferenceTakeQuerySchema, filmReferenceTakeSchema,
} from '../../lib/film/reference/referenceTakeValidation.js';
import { filmTitleDesignSchema, filmTitleShotSchema } from '../../lib/film/title/titleDesignValidation.js';
import { saveDraftSoundtrack, saveDraftFinishing, patchDraftFinishing, saveDraftPreviz } from '../../services/writersRoom/local.js';

const router = Router();

router.get('/works/:id/film/ingredients', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmIngredients } = await import('../../services/writersRoom/film/ingredients.js');
  res.json(await listFilmIngredients(req.params.id));
}));

router.patch('/works/:id/film/ingredients', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmIngredientRatingSchema, req.body);
  const { rateFilmIngredient } = await import('../../services/writersRoom/film/ingredients.js');
  res.json(await rateFilmIngredient(req.params.id, input));
}));

// Film versions (#25769): every version's one-line change summary, then one version's changed shots.
router.get('/works/:id/versions', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmVersions } = await import('../../services/writersRoom/film/versionChanges.js');
  res.json(await listFilmVersions(req.params.id));
}));

router.get('/works/:id/versions/:draftId/changes', asyncHandler(async (req, res) => {
  const query = validateRequest(filmVersionChangesQuerySchema, req.query);
  const { getFilmVersionChanges } = await import('../../services/writersRoom/film/versionChanges.js');
  res.json(await getFilmVersionChanges(req.params.id, req.params.draftId, query));
}));

router.get('/works/:id/versions/:draftId/shots', asyncHandler(async (req, res) => {
  const query = validateRequest(filmShotListQuerySchema, req.query);
  const { getFilmShotList } = await import('../../services/writersRoom/film/versionChanges.js');
  res.json(await getFilmShotList(req.params.id, req.params.draftId, query));
}));

router.put('/works/:id/film/credits-shot', asyncHandler(async (req, res) => {
  const input = validateRequest(filmCreditsShotSchema, req.body);
  const signal = abortSignalFromResponse(res);
  const { saveFilmCreditsShot } = await import('../../services/writersRoom/filmCredits.js');
  res.json(await saveFilmCreditsShot(req.params.id, input, signal));
}));

router.post('/works/:id/film-render', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmChapterCutSchema, req.body);
  const { renderFilm } = await import('../../services/writersRoom/filmOutput.js');
  res.json(await renderFilm(req.params.id, input));
}));

// A few shots with their effects, as a temporary clip and contact sheet an agent can open.
router.post('/works/:id/film/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmPreviewSchema, req.body);
  const signal = abortSignalFromResponse(res);
  const { previewFilmShots } = await import('../../services/writersRoom/film/preview.js');
  res.json(await previewFilmShots(req.params.id, input, { signal }));
}));

router.post('/works/:id/film-chapter-cut', asyncHandler(async (req, res) => {
  const { independent } = validateRequest(filmCopyQuerySchema, req.query);
  const input = validateRequest(filmEditableCutSchema, req.body);
  // A teaser is never the film's own cut, so the caller says it is making a separate one.
  if (input.target === 'shots' && independent !== 'true') {
    throw new ServerError('A cut of chosen shots is a separate timeline: add ?independent=true to the request.', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const { createFilmChapterCut } = await import('../../services/writersRoom/filmChapterCut.js');
  res.status(201).json(await createFilmChapterCut(req.params.id, input, { independent: independent === 'true' }));
}));

// Editable timeline for another editor: the same plan and refusals as the cut above, streamed as a zip.
router.post('/works/:id/film-otio-export', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmChapterCutSchema, req.body);
  const signal = abortSignalFromResponse(res);
  const { streamFilmOtioExport } = await import('../../services/writersRoom/filmOtioExport.js');
  try {
    await streamFilmOtioExport(req.params.id, input, res, { signal });
  } catch (err) {
    // Before the first byte, a bake killed by the cancel reports its own failure; the cancel is the cause.
    if (!res.headersSent) signal.throwIfAborted();
    throw err;
  }
}));

// Re-prepare a stale cut in place: Film's lanes are replaced, overlays and extra audio stay.
router.post('/works/:id/film-cuts/:projectId/update', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmCutUpdateSchema, req.body);
  const { updateFilmChapterCut } = await import('../../services/writersRoom/filmChapterCut.js');
  res.json(await updateFilmChapterCut(req.params.id, req.params.projectId, input));
}));

router.get('/works/:id/film-cuts', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmCuts } = await import('../../services/writersRoom/filmChapterCut.js');
  res.json(await listFilmCuts(req.params.id));
}));

// What the film's paid stills and clips cost (#24999): the Music Video spend summary, keyed by work.
router.get('/works/:id/film/spend', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { readFilmSpend } = await import('../../services/musicVideo/render/renderSpend.js');
  res.json(await readFilmSpend(req.params.id));
}));

// Film stills batch (#24606): stills in flight, a no-queue preview for the confirm panel, then the queue.
router.get('/works/:id/film/stills', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmStillJobs } = await import('../../services/writersRoom/filmStills.js');
  res.json(await listFilmStillJobs(req.params.id));
}));

// Only this work's queued stills are canceled (running ones finish); a failed still is re-queued as it ran.
router.post('/works/:id/film/stills/cancel-queued', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelQueuedFilmStills } = await import('../../services/writersRoom/filmStills.js');
  res.json(await cancelQueuedFilmStills(req.params.id));
}));

router.post('/works/:id/film/stills/retry-failed', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { retryFailedFilmStills } = await import('../../services/writersRoom/filmStills.js');
  res.json(await retryFailedFilmStills(req.params.id));
}));

router.post('/works/:id/film/stills/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmStillsSchema, req.body ?? {});
  const { previewFilmStills } = await import('../../services/writersRoom/filmStills.js');
  res.json(await previewFilmStills(req.params.id, input));
}));

router.post('/works/:id/film/stills', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmStillsSchema, req.body ?? {});
  const { queueFilmStills } = await import('../../services/writersRoom/filmStills.js');
  res.status(202).json(await queueFilmStills(req.params.id, input));
}));

// One vision check, only when the director asks for it.
router.post('/works/:id/film/stills/check', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmStillCheckSchema, req.body ?? {});
  const { checkFilmStill } = await import('../../services/writersRoom/film/stillCheck.js');
  res.json(await checkFilmStill(req.params.id, input));
}));

// Film clips batch (#24730): the same list / cancel / retry / preview / queue shape for clips made from stills.
router.get('/works/:id/film/clips', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmClipJobs } = await import('../../services/writersRoom/filmClips.js');
  res.json(await listFilmClipJobs(req.params.id));
}));

router.post('/works/:id/film/clips/cancel-queued', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelQueuedFilmClips } = await import('../../services/writersRoom/filmClips.js');
  res.json(await cancelQueuedFilmClips(req.params.id));
}));

router.post('/works/:id/film/clips/retry-failed', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { retryFailedFilmClips } = await import('../../services/writersRoom/filmClips.js');
  res.json(await retryFailedFilmClips(req.params.id));
}));

router.post('/works/:id/film/clips/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmClipsSchema, req.body ?? {});
  const { previewFilmClips } = await import('../../services/writersRoom/filmClips.js');
  res.json(await previewFilmClips(req.params.id, input));
}));

router.post('/works/:id/film/clips', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmClipsSchema, req.body ?? {});
  const { queueFilmClips } = await import('../../services/writersRoom/filmClips.js');
  res.status(202).json(await queueFilmClips(req.params.id, input));
}));

// Film "Test this shot first" (#25125): preview the one test, queue only it, record what the director saw.
router.get('/works/:id/film/shot-tests', asyncHandler(async (req, res) => {
  const input = validateRequest(filmShotTestSuggestSchema, req.query);
  const { listFilmShotTests } = await import('../../services/writersRoom/film/shotTests.js');
  res.json(await listFilmShotTests(req.params.id, input));
}));

router.post('/works/:id/film/shot-tests/suggest', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmShotTestSuggestSchema, req.body ?? {});
  const { suggestFilmShotTest } = await import('../../services/writersRoom/film/shotTests.js');
  res.json(await suggestFilmShotTest(req.params.id, input));
}));

router.post('/works/:id/film/shot-tests/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmShotTestSchema, req.body ?? {});
  const { previewFilmShotTest } = await import('../../services/writersRoom/film/shotTests.js');
  res.json(await previewFilmShotTest(req.params.id, input));
}));

router.post('/works/:id/film/shot-tests', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmShotTestSchema, req.body ?? {});
  const { submitFilmShotTest } = await import('../../services/writersRoom/film/shotTests.js');
  res.status(202).json(await submitFilmShotTest(req.params.id, input));
}));

router.post('/works/:id/film/shot-tests/:testId/record', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(shotTestRecordSchema, req.body ?? {});
  const { recordFilmShotTest } = await import('../../services/writersRoom/film/shotTests.js');
  res.json(await recordFilmShotTest(req.params.id, req.params.testId, input));
}));

// Film "Start from previous shot" (#24998): the previous shot's last frame, extracted into the gallery as a still for this shot.
router.post('/works/:id/film/shots/:shotId/handoff-frame', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { createFilmHandoffFrame } = await import('../../services/writersRoom/film/handoff.js');
  res.json(await createFilmHandoffFrame(req.params.id, req.params.shotId));
}));

// Join shots by their frames (#27770): the next shot's opening picture becomes this shot's end frame, or the two frames trade places.
router.post('/works/:id/film/shots/:shotId/end-from-next', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmNextFrameSchema, req.body ?? {});
  const { setFilmEndFrameFromNextShot } = await import('../../services/writersRoom/film/handoff.js');
  res.json(await setFilmEndFrameFromNextShot(req.params.id, shotId, input));
}));

router.post('/works/:id/film/shots/:shotId/trade-frames', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmTradeFramesSchema, req.body ?? {});
  const { tradeFilmShotFrames } = await import('../../services/writersRoom/film/handoff.js');
  res.json(await tradeFilmShotFrames(req.params.id, shotId, input));
}));

// Film start check (#27727): compare each played clip's first picture with its start still. Local and read-only.
router.get('/works/:id/film/start-check', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { checkFilmStarts } = await import('../../services/writersRoom/film/startCheck.js');
  res.json(await checkFilmStarts(req.params.id));
}));

// Save that first picture to the gallery as the shot's start still, behind the clip the cut plays.
router.post('/works/:id/film/shots/:shotId/start-frame', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmStartFrameSchema, req.body ?? {});
  const { saveFilmStartFrame } = await import('../../services/writersRoom/film/startCheck.js');
  res.json(await saveFilmStartFrame(req.params.id, shotId, input));
}));

// A silent looping clip made from the shot's own stills, encoded here and filed as its last take. No provider is called.
router.post('/works/:id/film/shots/:shotId/frame-loop', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmLoopSchema, req.body ?? {});
  const signal = abortSignalFromResponse(res);
  const { createFilmFrameLoop } = await import('../../services/writersRoom/film/frameLoop.js');
  res.status(201).json(await createFilmFrameLoop(req.params.id, shotId, input, signal));
}));

// The shot's 3D blocking as a layout still or a rehearsal clip (#28668), drawn here as a job with progress. No provider is called.
router.post('/works/:id/film/shots/:shotId/blocking-render', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmBlockingRenderSchema, req.body ?? {});
  const { startBlockingRender } = await import('../../services/writersRoom/film/blockingRender.js');
  res.status(202).json(await startBlockingRender(req.params.id, shotId, input));
}));

router.get('/works/:id/film/shots/:shotId/blocking-render', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { activeBlockingRender } = await import('../../services/writersRoom/film/blockingRender.js');
  res.json({ jobId: activeBlockingRender(req.params.id, req.params.shotId) });
}));

router.get('/works/:id/film/shots/:shotId/blocking-render/:jobId/events', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { attachBlockingRenderEvents } = await import('../../services/writersRoom/film/blockingRender.js');
  const { id, shotId, jobId } = req.params;
  if (!attachBlockingRenderEvents(id, shotId, jobId, res)) throw new ServerError('This 3D render was not found or is over', { status: 404, code: 'NOT_FOUND' });
}));

router.delete('/works/:id/film/shots/:shotId/blocking-render/:jobId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelBlockingRender } = await import('../../services/writersRoom/film/blockingRender.js');
  const { id, shotId, jobId } = req.params;
  res.json(assertCancelResult(cancelBlockingRender(id, shotId, jobId)));
}));

// Treat one still of the shot, such as a date stamp (#27768): the preview image, and the treated copy filed as another take. Local, with no model.
router.get('/works/:id/film/shots/:shotId/image-treatment', asyncHandler(async (req, res) => {
  const { treatment } = validateRequest(writersRoomFilmTreatmentPreviewSchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const { previewFilmStillTreatment } = await import('../../services/writersRoom/film/stillTreatment.js');
  res.set('Cache-Control', 'private, max-age=300').type('png').send(await previewFilmStillTreatment(req.params.id, shotId, treatment));
}));

router.post('/works/:id/film/shots/:shotId/image-treatment', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(writersRoomFilmTreatmentSchema, req.body ?? {});
  const { treatFilmStill } = await import('../../services/writersRoom/film/stillTreatment.js');
  res.status(201).json(await treatFilmStill(req.params.id, shotId, input));
}));

router.get('/works/:id/film/shots/:shotId/clip-provenance', asyncHandler(async (req, res) => {
  const query = validateRequest(filmClipProvenanceQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const { getFilmClipProvenance } = await import('../../services/writersRoom/filmClips.js');
  res.json(await getFilmClipProvenance(req.params.id, shotId, query.source));
}));

// Refine one saved clip take (#25120): options, a dry-run preview and the explicit submit share one body.
router.get('/works/:id/film/shots/:shotId/refine', asyncHandler(async (req, res) => {
  const query = validateRequest(filmClipRefinementQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const { getFilmClipRefinementOptions } = await import('../../services/writersRoom/film/clipRefinement.js');
  res.json(await getFilmClipRefinementOptions(req.params.id, shotId, query));
}));

router.post('/works/:id/film/shots/:shotId/refine/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(filmClipRefinementSchema, req.body ?? {});
  const { previewFilmClipRefinement } = await import('../../services/writersRoom/film/clipRefinement.js');
  res.json(await previewFilmClipRefinement(req.params.id, shotId, input));
}));

router.post('/works/:id/film/shots/:shotId/refine', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(filmClipRefinementSchema, req.body ?? {});
  const { queueFilmClipRefinement } = await import('../../services/writersRoom/film/clipRefinement.js');
  res.status(202).json(await queueFilmClipRefinement(req.params.id, shotId, input));
}));

// Borrow a rehearsal's motion with identity stills through Runway Creative: local choices, live models, a dry run, one paid submit, then its run.
router.get('/works/:id/film/shots/:shotId/refine/reference', asyncHandler(async (req, res) => {
  const query = validateRequest(filmReferenceTakeQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const { getFilmReferenceOptions } = await import('../../services/writersRoom/film/referenceTake.js');
  res.json(await getFilmReferenceOptions(req.params.id, shotId, query));
}));

router.post('/works/:id/film/shots/:shotId/refine/reference/models', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(filmShotIdParamSchema, req.params.shotId);
  const { inspectFilmReferenceModels } = await import('../../services/writersRoom/film/referenceTake.js');
  res.json(await inspectFilmReferenceModels());
}));

router.post('/works/:id/film/shots/:shotId/refine/reference/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(filmReferenceTakePreviewSchema, req.body ?? {});
  const { previewFilmReferenceTake } = await import('../../services/writersRoom/film/referenceTake.js');
  res.json(await previewFilmReferenceTake(req.params.id, shotId, input));
}));

router.post('/works/:id/film/shots/:shotId/refine/reference', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const input = validateRequest(filmReferenceTakeSchema, req.body ?? {});
  const { submitFilmReferenceTake } = await import('../../services/writersRoom/film/referenceTake.js');
  res.status(202).json(await submitFilmReferenceTake(req.params.id, shotId, input));
}));

router.post('/works/:id/film/shots/:shotId/refine/reference/runs/:runId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const shotId = validateRequest(filmShotIdParamSchema, req.params.shotId);
  const runId = validateRequest(filmReferenceRunIdSchema, req.params.runId);
  const input = validateRequest(filmReferenceRunActionSchema, req.body ?? {});
  const { actOnFilmReferenceRun } = await import('../../services/writersRoom/film/referenceTake.js');
  res.json(await actOnFilmReferenceRun(req.params.id, shotId, runId, input));
}));

router.put('/works/:id/versions/:draftId/soundtrack', writeOriginScope, asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomSoundtrackSchema, req.body ?? {});
  res.json(await saveDraftSoundtrack(req.params.id, req.params.draftId, data, currentWriteOrigin()));
}));

// The built files a version's Follow shots tracks play in rehearsal, made now when its shots changed since the last build.
router.post('/works/:id/versions/:draftId/soundtrack/follow-shots', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { buildFollowShots } = await import('../../services/writersRoom/film/followShotsBuild.js');
  res.json(await buildFollowShots(req.params.id, req.params.draftId));
}));

router.post('/works/:id/versions/:draftId/soundtrack/audio-cue/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmCuePreviewSchema, req.body);
  const { previewFilmCue } = await import('../../services/writersRoom/film/audioCueGeneration.js');
  res.json(await previewFilmCue(req.params.id, req.params.draftId, input));
}));

router.post('/works/:id/versions/:draftId/soundtrack/audio-cue/action', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmCueActionSchema, req.body);
  const { actOnFilmCue } = await import('../../services/writersRoom/film/audioCueGeneration.js');
  res.json(await actOnFilmCue(req.params.id, req.params.draftId, input));
}));

// Speak the saved draft's lines with local voices and bind one stem as its Dialogue track.
router.post('/works/:id/versions/:draftId/soundtrack/voice-lines', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmVoiceLinesRenderSchema, req.body ?? {});
  const { renderFilmVoiceLines } = await import('../../services/writersRoom/filmVoiceLines.js');
  res.json(await renderFilmVoiceLines(req.params.id, req.params.draftId, input));
}));

// Speak one line with a local voice into the audio library. Binding it is a separate soundtrack save.
router.post('/works/:id/film/voice-read', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmVoiceReadSchema, req.body ?? {});
  const { readFilmLine } = await import('../../services/writersRoom/film/voiceRead.js');
  res.status(201).json(await readFilmLine(input, abortSignalFromResponse(res)));
}));

// A direct ElevenLabs account. Listing spends nothing; a read is one paid request per click and binds nothing.
router.get('/works/:id/film/elevenlabs', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { readElevenLabsAccount } = await import('../../services/writersRoom/film/elevenLabs.js');
  res.json(await readElevenLabsAccount());
}));

router.post('/works/:id/film/elevenlabs/read', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(elevenLabsReadSchema, req.body ?? {});
  const { speakWithElevenLabs } = await import('../../services/writersRoom/film/elevenLabs.js');
  res.status(201).json(await speakWithElevenLabs(input));
}));

router.put('/works/:id/versions/:draftId/finishing', writeOriginScope, asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomFinishingSchema, req.body ?? {});
  res.json(await saveDraftFinishing(req.params.id, req.params.draftId, data, currentWriteOrigin()));
}));

// Change only the sent settings, so one shot's effect needs no copy of the whole record.
router.patch('/works/:id/versions/:draftId/finishing', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomFinishingPatchSchema, req.body ?? {});
  res.json(await patchDraftFinishing(req.params.id, req.params.draftId, data));
}));

// Cut edits to the active version: its script and everything set on those shots, all together or none (#28334).
router.post('/works/:id/versions/:draftId/shot-edits', asyncHandler(async (req, res) => {
  const input = validateRequest(filmShotEditsSchema, req.body ?? {});
  const { editFilmShots } = await import('../../services/writersRoom/film/shotEdits.js');
  res.json(await editFilmShots(req.params.id, req.params.draftId, input));
}));

// Agent-designed titles over a shot. Preview calls no model; a design is one request per click (and one correction when
// its check fails). It answers as soon as the run starts; the result arrives with the shot's finishing.
router.get('/works/:id/film/title-designs', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listTitleDesignRuns } = await import('../../services/writersRoom/filmTitle/designs.js');
  res.json({ runs: listTitleDesignRuns(req.params.id) });
}));

router.post('/works/:id/versions/:draftId/title-design/preview', asyncHandler(async (req, res) => {
  const input = validateRequest(filmTitleDesignSchema, req.body ?? {});
  const { previewTitleDesign } = await import('../../services/writersRoom/filmTitle/designs.js');
  res.json(await previewTitleDesign(req.params.id, req.params.draftId, input));
}));

router.post('/works/:id/versions/:draftId/title-design', asyncHandler(async (req, res) => {
  const input = validateRequest(filmTitleDesignSchema, req.body ?? {});
  const { startTitleDesign } = await import('../../services/writersRoom/filmTitle/designs.js');
  res.status(202).json({ runs: await startTitleDesign(req.params.id, req.params.draftId, input) });
}));

router.post('/works/:id/versions/:draftId/title-design/cancel', asyncHandler(async (req, res) => {
  const { shotId } = validateRequest(filmTitleShotSchema, req.body ?? {});
  const { cancelTitleDesign } = await import('../../services/writersRoom/filmTitle/designs.js');
  res.json({ runs: cancelTitleDesign(req.params.id, req.params.draftId, shotId) });
}));

router.post('/works/:id/versions/:draftId/title-design/dismiss', asyncHandler(async (req, res) => {
  const { shotId } = validateRequest(filmTitleShotSchema, req.body ?? {});
  const { dismissTitleDesignFailure } = await import('../../services/writersRoom/filmTitle/designs.js');
  res.json({ runs: dismissTitleDesignFailure(req.params.id, req.params.draftId, shotId) });
}));

router.put('/works/:id/versions/:draftId/previz', writeOriginScope, asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomPrevizSchema, req.body ?? {});
  res.json(await saveDraftPreviz(req.params.id, req.params.draftId, data, currentWriteOrigin()));
}));

// Repair pins (#25126), shared with Music Video (services/takeRepairPins.js). Pins are kept on the
// work by shot ID, so they survive version switches; each records the version it was pinned from.
router.get('/works/:id/film/take-repair-pins', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await readTakeRepairPins('film', req.params.id));
}));

router.put('/works/:id/film/shots/:shotId/take-repair-pin', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairPinWriteSchema, req.body ?? {});
  res.json(await writeTakeRepairPin('film', req.params.id, req.params.shotId, body));
}));

router.post('/works/:id/film/shots/:shotId/take-repair-pin/checks', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairCheckSchema, req.body ?? {});
  res.json(await recordTakeRepairCheck('film', req.params.id, req.params.shotId, body));
}));

router.post('/works/:id/film/shots/:shotId/take-repair-pin/compare', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(takeRepairCompareSchema, req.body ?? {});
  res.json(await compareTakeRepairPin('film', req.params.id, req.params.shotId, body));
}));

export default router;

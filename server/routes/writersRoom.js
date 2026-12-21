/**
 * Writers Room routes — folder/work CRUD, draft body I/O, version snapshots,
 * exercise sessions. AI analysis + Creative Director handoff land in Phase 2/3.
 */

import { promoteSchema, writersRoomFilmClipsSchema, writersRoomFilmStillsSchema } from '../lib/writersRoomValidation.js';
import { Router } from '../lib/http/index.js';
import { emptyQuerySchema, writersRoomExercisesQuerySchema } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { requestHasOperatorHostControl } from '../lib/requestOrigin.js';
import {
  writersRoomFolderCreateSchema, writersRoomWorkCreateSchema, writersRoomWorkUpdateSchema,
  writersRoomDraftSaveSchema, writersRoomSnapshotSchema, writersRoomExerciseCreateSchema,
  writersRoomExerciseFinishSchema, writersRoomAnalysisCreateSchema, writersRoomPolishStartSchema,
  writersRoomPolishRevertSchema, writersRoomLiveSuggestSchema, writersRoomLiveRenderPreviewSchema,
  writersRoomCdBridgeSuggestSchema, writersRoomCdBridgeSendSchema, writersRoomCharacterCreateSchema,
  writersRoomCharacterUpdateSchema, writersRoomPlaceCreateSchema, writersRoomPlaceUpdateSchema,
  writersRoomObjectCreateSchema, writersRoomObjectUpdateSchema, writersRoomWorksQuerySchema,
  writersRoomSceneImageBodySchema, writersRoomSoundtrackSchema, writersRoomFinishingSchema, filmVoiceLinesRenderSchema
} from '../lib/pipeline/pipelineValidation.js';
import { filmChapterCutSchema, filmCutUpdateSchema } from '../lib/film/filmChapterValidation.js';
import { writersRoomPrevizSchema } from '../lib/film/filmPrevizValidation.js';
import {
  listFolders, createFolder, deleteFolder,
  listWorks, listWorksPage, getWorkWithBody, createWork, updateWork, deleteWork,
  saveDraftBody, snapshotDraft, saveDraftSoundtrack, saveDraftFinishing, saveDraftPreviz, setActiveDraft,
  listExercises, createExercise, finishExercise, discardExercise, promoteExercise,
} from '../services/writersRoom/local.js';
import {
  runAnalysis, listAnalyses, getAnalysis, persistSceneImage,
} from '../services/writersRoom/evaluator.js';
import {
  startPolish,
  attachClient as attachPolishClient,
  cancelPolish,
  isPolishActive,
  listSnapshots,
  revertToSnapshot,
} from '../services/writersRoom/polish.js';
import { getSyncedReview } from '../services/writersRoom/syncedReview.js';
import {
  suggestContinuation, reserveRenderPreview, suggestCdBridge, sendToCreativeDirector,
} from '../services/writersRoom/liveDirector.js';
import {
  listCharacters, createCharacter, updateCharacter, deleteCharacter,
} from '../services/writersRoom/characters.js';
import {
  proposeWorkCharacterAugmentation, applyWorkCharacterAugmentation,
} from '../services/writersRoom/castAugment.js';
import {
  characterAugmentProposeSchema, characterAugmentApplySchema,
} from '../lib/characterAugmentValidation.js';
import {
  listPlaces, createPlace, updatePlace, deletePlace,
} from '../services/writersRoom/places.js';
import {
  listObjects, createObject, updateObject, deleteObject,
} from '../services/writersRoom/objects.js';
import { promoteWorkToPipeline, ERR_NO_DRAFT_BODY } from '../services/writersRoom/promoteToPipeline.js';
import { scanProseForIngredientRefs } from '../services/catalog/catalogExtraction.js';
import filmBundleRoutes from './filmBundle.js';
import filmDevelopmentRoutes from './film/filmDevelopment.js';

const router = Router();
router.use(filmBundleRoutes);
router.use(filmDevelopmentRoutes);

// ---------- folders ----------

router.get('/folders', asyncHandler(async (_req, res) => {
  res.json(await listFolders());
}));

router.post('/folders', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomFolderCreateSchema, req.body);
  res.status(201).json(await createFolder(data));
}));

router.delete('/folders/:id', asyncHandler(async (req, res) => {
  res.json(await deleteFolder(req.params.id));
}));

// ---------- works ----------

// No paging query preserves the legacy response for older callers.
router.get('/works', asyncHandler(async (req, res) => {
  const query = req.query;
  const page = validateRequest(writersRoomWorksQuerySchema, query);
  if (query.limit === undefined && query.offset === undefined && !page.cursor && !page.kind && !page.q && !page.sort && !page.status) {
    return res.json(await listWorks());
  }
  res.json(await listWorksPage(page));
}));

router.post('/works', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomWorkCreateSchema, req.body);
  res.status(201).json(await createWork(data));
}));

router.get('/works/:id', asyncHandler(async (req, res) => {
  const { manifest, body } = await getWorkWithBody(req.params.id);
  res.json({ ...manifest, activeDraftBody: body });
}));

router.patch('/works/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomWorkUpdateSchema, req.body);
  res.json(await updateWork(req.params.id, data));
}));

router.delete('/works/:id', asyncHandler(async (req, res) => {
  res.json(await deleteWork(req.params.id));
}));

// ---------- pipeline bridge (item 6 of the WR↔Pipeline DRY unification) ----------

router.post('/works/:id/promote-to-pipeline', asyncHandler(async (req, res) => {
  const body = validateRequest(promoteSchema, req.body ?? {});
  const result = await promoteWorkToPipeline(req.params.id, body).catch((err) => {
    if (err?.code === ERR_NO_DRAFT_BODY) {
      throw new ServerError(err.message, { status: 400, code: ERR_NO_DRAFT_BODY });
    }
    throw err;
  });
  res.status(result.reused ? 200 : 201).json(result);
}));

// ---------- draft body / versions ----------

router.post('/works/:id/film-chapter-cut', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmChapterCutSchema, req.body);
  const { createFilmChapterCut } = await import('../services/writersRoom/filmChapterCut.js');
  res.status(201).json(await createFilmChapterCut(req.params.id, input));
}));

// Editable timeline for another editor: the same plan and refusals as the cut above, streamed as a zip.
router.post('/works/:id/film-otio-export', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmChapterCutSchema, req.body);
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try {
    const { streamFilmOtioExport } = await import('../services/writersRoom/filmOtioExport.js');
    await streamFilmOtioExport(req.params.id, input, res, { signal: abort.signal });
  } finally { res.off('close', onClose); }
}));

// Re-prepare a stale cut in place: Film's lanes are replaced, overlays and extra audio stay.
router.post('/works/:id/film-cuts/:projectId/update', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmCutUpdateSchema, req.body);
  const { updateFilmChapterCut } = await import('../services/writersRoom/filmChapterCut.js');
  res.json(await updateFilmChapterCut(req.params.id, req.params.projectId, input));
}));

router.get('/works/:id/film-cuts', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmCuts } = await import('../services/writersRoom/filmChapterCut.js');
  res.json(await listFilmCuts(req.params.id));
}));

// Film stills batch (#24606): stills in flight, a no-queue preview for the confirm panel, then the queue.
router.get('/works/:id/film/stills', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmStillJobs } = await import('../services/writersRoom/filmStills.js');
  res.json(await listFilmStillJobs(req.params.id));
}));

// Only this work's queued stills are canceled (running ones finish); a failed still is re-queued as it ran.
router.post('/works/:id/film/stills/cancel-queued', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelQueuedFilmStills } = await import('../services/writersRoom/filmStills.js');
  res.json(await cancelQueuedFilmStills(req.params.id));
}));

router.post('/works/:id/film/stills/retry-failed', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { retryFailedFilmStills } = await import('../services/writersRoom/filmStills.js');
  res.json(await retryFailedFilmStills(req.params.id, { operatorHostControl: requestHasOperatorHostControl(req) }));
}));

router.post('/works/:id/film/stills/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmStillsSchema, req.body ?? {});
  const { previewFilmStills } = await import('../services/writersRoom/filmStills.js');
  res.json(await previewFilmStills(req.params.id, input));
}));

router.post('/works/:id/film/stills', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmStillsSchema, req.body ?? {});
  const { queueFilmStills } = await import('../services/writersRoom/filmStills.js');
  res.status(202).json(await queueFilmStills(req.params.id, input));
}));

// Film clips batch (#24730): the same list / cancel / retry / preview / queue shape for clips made from stills.
router.get('/works/:id/film/clips', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { listFilmClipJobs } = await import('../services/writersRoom/filmClips.js');
  res.json(await listFilmClipJobs(req.params.id));
}));

router.post('/works/:id/film/clips/cancel-queued', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelQueuedFilmClips } = await import('../services/writersRoom/filmClips.js');
  res.json(await cancelQueuedFilmClips(req.params.id));
}));

router.post('/works/:id/film/clips/retry-failed', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { retryFailedFilmClips } = await import('../services/writersRoom/filmClips.js');
  res.json(await retryFailedFilmClips(req.params.id, { operatorHostControl: requestHasOperatorHostControl(req) }));
}));

router.post('/works/:id/film/clips/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmClipsSchema, req.body ?? {});
  const { previewFilmClips } = await import('../services/writersRoom/filmClips.js');
  res.json(await previewFilmClips(req.params.id, input));
}));

router.post('/works/:id/film/clips', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(writersRoomFilmClipsSchema, req.body ?? {});
  const { queueFilmClips } = await import('../services/writersRoom/filmClips.js');
  res.status(202).json(await queueFilmClips(req.params.id, input));
}));

router.put('/works/:id/draft', asyncHandler(async (req, res) => {
  const { body, referencedIngredientIds, baseDraft } = validateRequest(writersRoomDraftSaveSchema, req.body);
  // Capture which catalog ingredients this version references. The client may
  // pass the set explicitly; otherwise derive it by scanning the prose against
  // the cast linked to this work. Best-effort — a catalog DB hiccup must not
  // block a writer from saving prose, so a scan failure falls through to "no
  // refs computed" (omitting the field preserves the prior version's snapshot).
  const refs = Array.isArray(referencedIngredientIds)
    ? referencedIngredientIds
    : await scanProseForIngredientRefs(body, { workId: req.params.id }).catch((err) => {
        console.error(`❌ wr: ingredient-ref scan failed: ${err.message}`);
        return undefined;
      });
  const { manifest, body: persisted } = await saveDraftBody(
    req.params.id, body, { referencedIngredientIds: refs, baseDraft },
  );
  res.json({ ...manifest, activeDraftBody: persisted });
}));

router.post('/works/:id/versions', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomSnapshotSchema, req.body || {});
  res.status(201).json(await snapshotDraft(req.params.id, data));
}));

router.patch('/works/:id/versions/:draftId', asyncHandler(async (req, res) => {
  // Set the active draft pointer AND return the new active body in the same
  // response. This collapses what used to be a PATCH-then-GET round-trip on
  // the client and eliminates the inconsistency window where the server's
  // active pointer had advanced but the client still showed the old body.
  await setActiveDraft(req.params.id, req.params.draftId);
  const { manifest, body } = await getWorkWithBody(req.params.id);
  res.json({ ...manifest, activeDraftBody: body });
}));

router.put('/works/:id/versions/:draftId/soundtrack', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomSoundtrackSchema, req.body ?? {});
  res.json(await saveDraftSoundtrack(req.params.id, req.params.draftId, data));
}));

// Speak the saved draft's lines with local voices and bind one stem as its Dialogue track.
router.post('/works/:id/versions/:draftId/soundtrack/voice-lines', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(filmVoiceLinesRenderSchema, req.body ?? {});
  const { renderFilmVoiceLines } = await import('../services/writersRoom/filmVoiceLines.js');
  res.json(await renderFilmVoiceLines(req.params.id, req.params.draftId, input));
}));

router.put('/works/:id/versions/:draftId/finishing', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomFinishingSchema, req.body ?? {});
  res.json(await saveDraftFinishing(req.params.id, req.params.draftId, data));
}));

router.put('/works/:id/versions/:draftId/previz', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomPrevizSchema, req.body ?? {});
  res.json(await saveDraftPreviz(req.params.id, req.params.draftId, data));
}));

// ---------- exercises ----------

router.get('/exercises', asyncHandler(async (req, res) => {
  // Coerce ?workId to a single string. Express parses repeated keys as an
  // array; previously we dropped the filter entirely in that case, which
  // turned a filtered request into an unfiltered one (data leakage). Now we
  // pick the first non-empty string and ignore the rest, so a duplicated
  // param degrades to "filter by the first value" instead of "show all".
  const { workId: raw } = validateRequest(writersRoomExercisesQuerySchema, req.query);
  const candidate = Array.isArray(raw) ? raw.find((v) => typeof v === 'string' && v) : raw;
  const workId = typeof candidate === 'string' && candidate ? candidate : undefined;
  res.json(await listExercises({ workId }));
}));

router.post('/exercises', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomExerciseCreateSchema, req.body || {});
  res.status(201).json(await createExercise(data));
}));

router.post('/exercises/:id/finish', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomExerciseFinishSchema, req.body || {});
  res.json(await finishExercise(req.params.id, data));
}));

router.post('/exercises/:id/discard', asyncHandler(async (req, res) => {
  res.json(await discardExercise(req.params.id));
}));

router.post('/exercises/:id/promote', asyncHandler(async (req, res) => {
  res.json(await promoteExercise(req.params.id));
}));

// ---------- analysis ----------

router.get('/works/:id/analysis', asyncHandler(async (req, res) => {
  res.json(await listAnalyses(req.params.id));
}));

router.post('/works/:id/analysis', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomAnalysisCreateSchema, req.body || {});
  const snapshot = await runAnalysis(req.params.id, data);
  res.status(snapshot.status === 'succeeded' ? 201 : 200).json(snapshot);
}));

router.get('/works/:id/analysis/:analysisId', asyncHandler(async (req, res) => {
  res.json(await getAnalysis(req.params.id, req.params.analysisId));
}));

// ---------- polish loop (#2173): cuts → revise → keep/revert, multi-pass ----------

// Start an autonomous Polish run. Explicit user action (satisfies the AI
// provider policy — no boot/background invocation). Pre-validate the work has a
// non-empty body so an empty draft gets a clean 400 rather than an SSE error
// frame, then hand off to the streaming runner and return the SSE URL.
router.post('/works/:id/polish/start', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomPolishStartSchema, req.body || {});
  const { body } = await getWorkWithBody(req.params.id);
  if (!body || !body.trim()) {
    throw new ServerError('Cannot polish an empty draft — write some prose first', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const result = startPolish(req.params.id, data);
  res.json({ ...result, sseUrl: `/api/writers-room/works/${req.params.id}/polish/progress` });
}));

router.get('/works/:id/polish/progress', (req, res) => {
  const attached = attachPolishClient(req.params.id, res);
  if (!attached) {
    throw new ServerError('No active polish run for this work', { status: 404 });
  }
});

router.post('/works/:id/polish/cancel', asyncHandler(async (req, res) => {
  res.json({ canceled: cancelPolish(req.params.id) });
}));

router.get('/works/:id/polish/status', asyncHandler(async (req, res) => {
  res.json({ active: isPolishActive(req.params.id) });
}));

router.get('/works/:id/polish/snapshots', asyncHandler(async (req, res) => {
  res.json(await listSnapshots(req.params.id));
}));

router.post('/works/:id/polish/revert', asyncHandler(async (req, res) => {
  const { snapshotId } = validateRequest(writersRoomPolishRevertSchema, req.body || {});
  res.json(await revertToSnapshot(req.params.id, snapshotId));
}));

// ---------- live continuation (Phase 5: opt-in Creative Director feedback) ----------

// Throttled, opt-in live suggestions from the cursor context. The service
// enforces both the per-work opt-in (409 if off) and the daily budget (429 if
// spent) — the editor debounce is a convenience, not the gate. Stateless apart
// from the daily budget counter the service bumps on a productive call.
router.post('/works/:id/live-suggest', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomLiveSuggestSchema, req.body || {});
  res.json(await suggestContinuation(req.params.id, data));
}));

// Reserve one live render preview against the per-work render budget. The
// client kicks off the actual render via the existing /image-gen route + media
// queue AFTER this succeeds — the service enforces opt-in (409 if off) and the
// daily render budget (429 if spent), distinct from the text-suggest budget.
router.post('/works/:id/live-render-preview', asyncHandler(async (req, res) => {
  validateRequest(writersRoomLiveRenderPreviewSchema, req.body || {});
  res.json(await reserveRenderPreview(req.params.id));
}));

// Propose a Creative Director treatment (logline + synopsis + visual treatment
// + 2–6 filmable scenes) from the cursor context. Draws on the SAME daily
// call budget + opt-in as live-suggest (409 if off, 429 if spent). Returns
// { proposal, usage, budget } — proposal is null when the model couldn't
// produce a usable treatment.
router.post('/works/:id/cd-bridge/suggest', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomCdBridgeSuggestSchema, req.body || {});
  res.json(await suggestCdBridge(req.params.id, data));
}));

// Send a reviewed proposal into a NEW Creative Director project (non-destructive),
// seeding its treatment + styleSpec and recording the bridge link on the work
// manifest. No budget — the proposal was already generated + charged by the
// suggest call. Returns { project }.
router.post('/works/:id/cd-bridge/send', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomCdBridgeSendSchema, req.body || {});
  res.status(201).json(await sendToCreativeDirector(req.params.id, data));
}));

// ---------- synced review (Phase 4: prose ↔ script ↔ media) ----------

// Read-model assembled on demand from the active draft's segment index and the
// `script` analysis snapshot (scenes + scene images). No new persistence — see
// services/writersRoom/syncedReview.js for why this derives rather than stores.
router.get('/works/:id/synced-review', asyncHandler(async (req, res) => {
  res.json(await getSyncedReview(req.params.id));
}));

// ---------- characters ----------

// The cast a Film work composes prompts from: its bible merged with the Catalog cast linked in Film's Cast tab.
router.get('/works/:id/cast', asyncHandler(async (req, res) => {
  const { loadWorkCast } = await import('../services/writersRoom/workCast.js');
  res.json(await loadWorkCast(req.params.id));
}));

router.get('/works/:id/characters', asyncHandler(async (req, res) => {
  res.json(await listCharacters(req.params.id));
}));

router.post('/works/:id/characters', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomCharacterCreateSchema, req.body || {});
  res.status(201).json(await createCharacter(req.params.id, data));
}));

router.patch('/works/:id/characters/:characterId', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomCharacterUpdateSchema, req.body || {});
  res.json(await updateCharacter(req.params.id, req.params.characterId, data));
}));

router.delete('/works/:id/characters/:characterId', asyncHandler(async (req, res) => {
  res.json(await deleteCharacter(req.params.id, req.params.characterId));
}));

// ---------- cast augmentation (#6417) ----------
//
// The write half of the Cast pane's integrity report: sharpen a framework field
// that is populated but too generic to predict behavior. Same contract as the
// Universe cast editor (services/characterAugmentation.js) — propose writes
// nothing and returns before/after per field; apply takes back only the paths
// the author ticked, and refuses (409) when the character moved underneath the
// proposal. Both are explicit user actions; nothing here runs on a page load.

router.post('/works/:id/characters/:characterId/augment', asyncHandler(async (req, res) => {
  const data = validateRequest(characterAugmentProposeSchema, req.body || {});
  res.json(await proposeWorkCharacterAugmentation(req.params.id, req.params.characterId, data));
}));

router.post('/works/:id/characters/:characterId/augment/apply', asyncHandler(async (req, res) => {
  const data = validateRequest(characterAugmentApplySchema, req.body || {});
  res.json(await applyWorkCharacterAugmentation(req.params.id, req.params.characterId, data));
}));

// ---------- places (locations / universe bible) ----------

router.get('/works/:id/places', asyncHandler(async (req, res) => {
  res.json(await listPlaces(req.params.id));
}));

router.post('/works/:id/places', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomPlaceCreateSchema, req.body || {});
  res.status(201).json(await createPlace(req.params.id, data));
}));

router.patch('/works/:id/places/:placeId', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomPlaceUpdateSchema, req.body || {});
  res.json(await updatePlace(req.params.id, req.params.placeId, data));
}));

router.delete('/works/:id/places/:placeId', asyncHandler(async (req, res) => {
  res.json(await deletePlace(req.params.id, req.params.placeId));
}));

// ---------- objects (recurring symbolic items) ----------

router.get('/works/:id/objects', asyncHandler(async (req, res) => {
  res.json(await listObjects(req.params.id));
}));

router.post('/works/:id/objects', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomObjectCreateSchema, req.body || {});
  res.status(201).json(await createObject(req.params.id, data));
}));

router.patch('/works/:id/objects/:objectId', asyncHandler(async (req, res) => {
  const data = validateRequest(writersRoomObjectUpdateSchema, req.body || {});
  res.json(await updateObject(req.params.id, req.params.objectId, data));
}));

router.delete('/works/:id/objects/:objectId', asyncHandler(async (req, res) => {
  res.json(await deleteObject(req.params.id, req.params.objectId));
}));

// Persist a scene→generated-image link on the analysis snapshot, AND mirror
// the image into the work's auto-collection so it appears in MediaGen's
// Collections view. Retained for the synchronous (external SD-API) render lane,
// which returns its filename inline and never rides the media-job queue the
// `writersRoomSceneImageHook` listens to (#1363); the async local/Codex lanes
// now file durably via that hook instead.
router.post('/works/:id/analysis/:analysisId/scene-image', asyncHandler(async (req, res) => {
  const { sceneId, filename, jobId, prompt } = validateRequest(writersRoomSceneImageBodySchema, req.body ?? {});
  const { analysis, collectionId } = await persistSceneImage(
    req.params.id, req.params.analysisId, { sceneId, filename, jobId, prompt },
  );
  res.json({ analysis, collectionId });
}));

export default router;

/** Read and manage Video Gen gallery history and uploads. */

import { withMediaFileSizes } from '../lib/mediaFileInfo.js';
import { historyListQuerySchema, isHistoryListQuery, listVideoHistoryQuery } from '../services/videoGen/historyList.js';
import { Router } from '../lib/http/index.js';
import { updateVideoPoster, createSharingCopy } from '../services/videoGen/poster.js';
import { asyncHandler, failValidation } from '../lib/errorHandler.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import { createVideoHistoryItemRead, historyRecordIdSchema } from './videoHistoryRead.js';
import { optionalUpload } from '../lib/multipart.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { deleteVideoHostedCopy } from '../services/hostedRenderRemoteDelete.js';
import { loadHistory, getHistoryItem, setHistoryItemHidden, updateHistoryItemPrompt, extractLastFrame } from '../services/videoGen/local.js';
import { readHistorySnapshot } from '../services/videoGen/history.js';
import { clipTravelByIds } from '../services/videoGen/clipTravel.js';
import { compareLook } from '../services/film/lookCompare.js';
import { lookCompareBodySchema } from '../lib/film/lookCompare/lookCompareValidation.js';
import { cleanupMultipartTemp } from '../services/videoGen/prepareParams.js';
import { saveUploadedGalleryVideo, saveUploadedGalleryVideoFile } from '../services/videoUpload.js';
import { originFields } from '../services/mediaPlacement/originFields.js';
import { placeUpload } from '../services/mediaPlacement/placeUpload.js';
import { mediaUploadFieldsSchema } from '../lib/mediaUploadValidation.js';
import { deleteMediaAnywhere, cancelPendingDelete } from '../services/mediaRemoteDelete.js';
import { assertMediaDeletable } from '../services/mediaUsage.js';
import { hostedProviderParamSchema, mediaDeleteQuerySchema } from '../lib/mediaGenerationValidation.js';
import { clipTravelBodySchema, historyIdSchema, posterSchema, updatePromptSchema, uploadVideoSchema, visibilitySchema } from '../lib/video/videoGenValidation.js';

import videoGenGif from './videoGenGif.js';

const router = Router();
router.use('/', videoGenGif);

const placeUploadedVideo = (entry, target, originalName) => placeUpload(entry, target, {
  kind: 'video', assetId: entry.id, filename: entry.filename, originalName,
  prompt: entry.prompt, model: entry.modelId, provider: entry.provider,
});

router.get('/history', asyncHandler(async (req, res) => {
  // No query keeps the legacy full array; see historyList.js for the opt-in form.
  if (!isHistoryListQuery(req.query)) return res.json(await withMediaFileSizes(await loadHistory(), 'video'));
  const options = validateRequest(historyListQuerySchema, req.query);
  res.json(await listVideoHistoryQuery(options, await readHistorySnapshot()));
}));

// Which way each clip travels across the frame (#25030), for the shot panels' take badges. A POST because
// a clip nobody has measured since the server started is measured now.
router.post('/history/travel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { ids } = validateRequest(clipTravelBodySchema, req.body ?? {});
  res.json({ travel: await clipTravelByIds(ids) });
}));

// Read-only look comparison of a take against a target still or take (#25118). A POST because the body names
// media and trim windows; nothing is written and no provider is called.
router.post('/look-compare', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await compareLook(validateRequest(lookCompareBodySchema, req.body ?? {})));
}));

// One history entry by id (#4165) — see videoHistoryRead.js.
router.get('/history/:id', createVideoHistoryItemRead(getHistoryItem));

// Upload a video into the shared gallery (#4188) — the video counterpart of
// POST /api/image-gen/upload. Lands the bytes under PATHS.videos with a
// `source: 'upload'` history entry so the file federates via the peer-sync
// asset manifest (unlike POST /api/uploads → data/uploads/, which does not).
router.post('/upload', optionalUpload('file'), asyncHandler(async (req, res) => {
  if (req.file) {
    try {
      const { origin, target } = validateRequest(mediaUploadFieldsSchema, req.body ?? {});
      const entry = await saveUploadedGalleryVideoFile(req.file.path, req.file.originalname, { generation: originFields(origin) });
      return res.json(await placeUploadedVideo(entry, target, req.file.originalname));
    } finally {
      await cleanupMultipartTemp(req.files);
    }
  }
  const parsed = uploadVideoSchema.safeParse(req.body || {});
  if (!parsed.success) failValidation(parsed);
  const { data, filename, origin, target } = parsed.data;
  const entry = await saveUploadedGalleryVideo(data, filename, originFields(origin));
  res.json(await placeUploadedVideo(entry, target, filename));
}));

// Deletes on the machine that owns the row (services/mediaRemoteDelete.js):
// `{ ok, status: 'deleted' | 'deleted-remote' | 'pending' | 'owner-unknown' | 'cancelled' }`.
// A refusal or an unusable answer from the owner is an error, never a success.
router.delete('/history/:id', asyncHandler(async (req, res) => {
  const parsed = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const { force } = validateRequest(mediaDeleteQuerySchema, req.query ?? {});
  await assertMediaDeletable(`video:${parsed.data}`, { force: force === '1' });
  res.json({ ok: true, ...(await deleteMediaAnywhere('video', parsed.data)) });
}));

// Runs the provider's delete for a finished render (Runway: the rendered asset; fal.ai: stored payloads and output files);
// the local file and record stay, stamped with when the hosted copy was deleted.
router.delete('/history/:id/hosted/:provider', asyncHandler(async (req, res) => {
  const parsed = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const provider = validateRequest(hostedProviderParamSchema, req.params.provider);
  res.json(await deleteVideoHostedCopy(provider, parsed.data));
}));

router.post('/history/:id/cancel-delete', asyncHandler(async (req, res) => {
  const parsed = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  res.json(await cancelPendingDelete('video', parsed.data));
}));

router.post('/history/:id/visibility', asyncHandler(async (req, res) => {
  const parsedId = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsedId.success) failValidation(parsedId);
  const body = visibilitySchema.safeParse(req.body ?? {});
  if (!body.success) failValidation(body);
  res.json(await setHistoryItemHidden(parsedId.data, body.data.hidden));
}));

router.patch('/history/:id/poster', asyncHandler(async (req, res) => {
  const parsed = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const body = validateRequest(posterSchema, req.body);
  res.json(await updateVideoPoster(parsed.data, body.atSec));
}));

router.get('/history/:id/sharing-download', asyncHandler(async (req, res) => {
  const parsed = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  const signal = abortSignalFromResponse(res);
  let dispose;
  try {
    const copy = await createSharingCopy(parsed.data, { signal });
    dispose = copy.cleanup;
    if (res.destroyed) return;
    await new Promise((resolve, reject) => {
      res.download(copy.path, copy.filename, error => {
        if (error && !res.destroyed && !res.headersSent) reject(error);
        else {
          if (error && !res.destroyed) res.destroy(error);
          resolve();
        }
      });
    });
  } finally {
    await dispose?.().catch(err => console.error(`❌ Sharing download cleanup failed: ${err.message}`));
  }
}));

router.patch('/history/:id/prompt', asyncHandler(async (req, res) => {
  const parsedId = historyRecordIdSchema.safeParse(req.params.id);
  if (!parsedId.success) failValidation(parsedId);
  const body = updatePromptSchema.safeParse(req.body ?? {});
  if (!body.success) failValidation(body);
  res.json(await updateHistoryItemPrompt(parsedId.data, body.data.prompt));
}));

router.post('/last-frame/:id', asyncHandler(async (req, res) => {
  const parsed = historyIdSchema.safeParse(req.params.id);
  if (!parsed.success) failValidation(parsed);
  res.json(await extractLastFrame(parsed.data));
}));

export default router;

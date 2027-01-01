/** Read and manage library attachments on catalog ingredients. */

import { Router } from '../lib/http/index.js';
import * as catalogDB from '../services/catalog/catalogDB.js';
import { catalogEvents } from '../services/catalog/catalogEvents.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  catalogMediaAttachSchema, catalogMediaLibraryPatchSchema, catalogMediaFromMoodBoardSchema, catalogViewEditAcceptSchema,
  catalogMediaLibraryQuerySchema, catalogMediaDetachSchema, catalogMediaFileUploadSchema,
  catalogMediaVoiceMemoSchema, catalogPortraitSetSchema, catalogGeneratedImageAttachSchema, catalogImageHoldersQuerySchema,
} from '../lib/catalog/catalogValidation.js';
import { resolveImageInputPath } from '../lib/fileUtils.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { readImageGenerationMetadata, uploadIngredientMediaFile, recordIngredientVoiceMemo } from '../services/catalog/catalogMedia.js';
import { getBoard as getMoodBoard } from '../services/moodBoard/index.js';
import { filterLibraryMedia, parseLibraryMediaKey, inferAgeFromText } from '../lib/catalog/catalogMediaLibrary.js';

const router = Router();

// --- Ingredient media attachments ---------------------------------------
// `media_key` is a reference into the media library (data/images + history
// sidecar); the catalog never stores the bytes. The attach/portrait routes
// reject a key that doesn't resolve against the local IMAGE library with a 422
// so a typo can't persist a permanently-broken reference. Federated keys that
// don't resolve are tolerated (they ride in via sync) and surface on the
// integrity endpoint instead — that's a different code path that never throws.
//
// Only image kinds resolve against the gallery today; audio/video/document
// keys have no library resolver yet, so they skip the existence guard.
const IMAGE_MEDIA_KINDS = new Set(['portrait', 'reference']);
const MOOD_BOARD_METADATA_CONCURRENCY = 8;

// The records holding a library image, each with the depth maps, normal maps and masks made from it there.
router.get('/media/holders', asyncHandler(async (req, res) => {
  const { mediaKey } = validateRequest(catalogImageHoldersQuerySchema, req.query);
  res.json(await catalogDB.listRecordsHoldingImage(mediaKey));
}));

router.get('/ingredients/:id/media', asyncHandler(async (req, res) => {
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  const filters = validateRequest(catalogMediaLibraryQuerySchema, req.query);
  const media = await catalogDB.listMediaForIngredient(req.params.id);
  // No filter = the unchanged full list; any filter narrows by the Casting library fields.
  res.json(Object.keys(filters).length ? filterLibraryMedia(media, { ...filters, guide: filters.guide === 'true' ? true : undefined }) : media);
}));

// Edit a media row's Casting library fields (variant/tags/guide). 409 past 4 guides.
router.patch('/ingredients/:id/media/library', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaLibraryPatchSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  const { mediaKey, kind, ...patch } = body;
  const media = await catalogDB.updateMediaLibrary(req.params.id, mediaKey, kind, patch).catch((err) => {
    if (err?.status) throw new ServerError(err.message, { status: err.status });
    throw err;
  });
  res.json(media);
  catalogEvents.emit('primitive-changed', { ingredientId: ing.id });
}));

// Explicit acceptance of a generated edit. Compare the current slot owner and
// the candidate's lineage under the ingredient lock; a stale edit stays in the
// reference library but cannot displace a more recent choice.
router.post('/ingredients/:id/media/views/accept-edit', asyncHandler(async (req, res) => {
  const { slot, mediaKey, sourceMediaKey, sourceKind } = validateRequest(catalogViewEditAcceptSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  if (!resolveImageInputPath(mediaKey)) throw new ServerError('The edited image is not available on this machine', { status: 422 });
  const media = await catalogDB.updateMediaLibrary(req.params.id, mediaKey, 'reference', { view: { slot } },
    { onlyIfViewEditOf: { mediaKey: sourceMediaKey, kind: sourceKind } });
  if (!media) throw new ServerError('The view or edit changed. Your current view was kept.', { status: 409, code: 'CATALOG_VIEW_CHANGED' });
  res.json(media);
  catalogEvents.emit('primitive-changed', { ingredientId: ing.id });
}));

// Attach mood-board items (image:/video: keys) as references in one call,
// tagging each with the given variant/tags (or an age read from its caption).
router.post('/ingredients/:id/media/from-mood-board', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaFromMoodBoardSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  const board = await getMoodBoard(body.boardId);
  if (!board) throw new ServerError('Mood board not found', { status: 404 });
  const items = new Map((board.items || []).map((item) => [item.id, item]));
  const validEntries = [];
  const skipped = [];
  for (const itemId of body.itemIds) {
    const item = items.get(itemId);
    const parsed = parseLibraryMediaKey(item?.mediaKey);
    if (!parsed || (parsed.kind === 'reference' && !resolveImageInputPath(parsed.mediaKey))) {
      skipped.push(itemId);
      continue;
    }
    validEntries.push({ item, parsed });
  }
  if (!validEntries.length) {
    return res.status(201).json({ attached: [], skipped });
  }
  const metadataByIndex = await mapWithConcurrency(
    validEntries,
    MOOD_BOARD_METADATA_CONCURRENCY,
    ({ parsed }) => (parsed.kind === 'reference' ? readImageGenerationMetadata(parsed.mediaKey) : {}),
  );
  const batchItems = validEntries.map(({ item, parsed }, index) => {
    const caption = typeof item.caption === 'string' ? item.caption.slice(0, 2000) : null;
    const metadata = metadataByIndex[index] || {};
    const age = body.variant?.age ?? (body.inferAge ? inferAgeFromText(caption) : undefined);
    const variant = { ...(body.variant || {}), ...(age !== undefined ? { age } : {}) };
    const patch = { ...(Object.keys(variant).length ? { variant } : {}), ...(body.tags ? { tags: body.tags } : {}) };
    return {
      ingredientId: req.params.id,
      mediaKey: parsed.mediaKey,
      kind: parsed.kind,
      role: null,
      caption,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      library: patch,
      mergeLibrary: true,
    };
  });
  const attached = await catalogDB.attachMediaBatch(batchItems);
  res.status(201).json({ attached, skipped });
}));

router.post('/ingredients/:id/media', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaAttachSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  // Only IMAGE kinds resolve against the gallery today, so only they get the
  // existence guard — attaching an audio/video/document key (no library
  // resolver yet) stores the reference without a 422. The integrity endpoint
  // mirrors this scoping when reporting missing assets.
  if (IMAGE_MEDIA_KINDS.has(body.kind) && !resolveImageInputPath(body.mediaKey)) {
    throw new ServerError(`Media key "${body.mediaKey}" not found in the media library`, { status: 422 });
  }
  const metadata = IMAGE_MEDIA_KINDS.has(body.kind)
    ? await readImageGenerationMetadata(body.mediaKey)
    : {};
  const media = await catalogDB.attachMedia(req.params.id, body.mediaKey, body.kind, {
    role: body.role ?? null,
    caption: body.caption ?? null,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  });
  res.status(201).json(media);
}));

router.post('/ingredients/:id/media/portrait', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogPortraitSetSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  if (!resolveImageInputPath(body.mediaKey)) {
    throw new ServerError(`Media key "${body.mediaKey}" not found in the media library`, { status: 422 });
  }
  const metadata = await readImageGenerationMetadata(body.mediaKey);
  const media = await catalogDB.setPortraitMedia(req.params.id, body.mediaKey, {
    role: body.role ?? null,
    caption: body.caption ?? null,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  });
  res.status(201).json(media);
}));

// The mounted page's optimistic attach for a render it just watched complete.
// It shares attachGeneratedMedia with the completion hook, so whichever lands
// second sees the first under the ingredient lock and leaves one row (#13833).
router.post('/ingredients/:id/media/generated', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogGeneratedImageAttachSchema, req.body);
  const ing = await catalogDB.getIngredient(req.params.id);
  if (!ing) throw new ServerError('Ingredient not found', { status: 404 });
  if (!resolveImageInputPath(body.mediaKey)) {
    throw new ServerError(`Media key "${body.mediaKey}" not found in the media library`, { status: 422 });
  }
  const metadata = await readImageGenerationMetadata(body.mediaKey);
  const result = await catalogDB.attachGeneratedMedia(req.params.id, body.mediaKey,
    Object.keys(metadata).length > 0 ? { metadata } : {});
  res.status(result.attached ? 201 : 200).json(result);
}));

router.delete('/ingredients/:id/media', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaDetachSchema, req.body);
  await catalogDB.detachMedia(req.params.id, body.mediaKey, body.kind);
  res.status(204).end();
}));

// Upload a file (drag-drop / picker) straight onto an ingredient: the service
// stores it in the matching federating library dir (image→data/images as PNG,
// audio→data/audio, video→data/videos) and attaches the reference. The 404 for a
// missing ingredient is raised inside the service.
router.post('/ingredients/:id/media/upload', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaFileUploadSchema, req.body);
  const media = await uploadIngredientMediaFile({ ingredientId: req.params.id, ...body });
  res.status(201).json(media);
}));

// Record a voice memo onto an ingredient: transcribe via Whisper, persist the
// audio, and attach a kind:'audio' row with the transcript in caption.
router.post('/ingredients/:id/media/voice', asyncHandler(async (req, res) => {
  const body = validateRequest(catalogMediaVoiceMemoSchema, req.body);
  const result = await recordIngredientVoiceMemo({ ingredientId: req.params.id, ...body });
  res.status(201).json(result);
}));

export default router;

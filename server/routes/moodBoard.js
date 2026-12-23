/**
 * Mood Board Routes — REST surface for board CRUD + inline item ops (issue #911).
 *
 * A board collects visual + textual references that feed the Create suite.
 * Items live inline in the board record, so they're managed through dedicated
 * sub-routes (add/update/remove) rather than a bulk board PATCH — each op locks
 * the board row server-side so concurrent affordances can't clobber each other.
 */

import { Router } from '../lib/http/index.js';
import { isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { requestHasOperatorHostControl } from '../lib/requestOrigin.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  moodBoardCreateSchema,
  moodBoardUpdateSchema,
  moodBoardItemCreateSchema,
  moodBoardItemUpdateSchema,
  moodBoardPinterestLinkSchema,
  moodBoardXPostImportSchema,
  moodBoardCollageSchema,
  moodBoardExtractFramesSchema,
  moodBoardItemRenderSchema,
  moodBoardGenerateSchema,
  synthesizeStyleSchema,
  composePromptSchema,
  analyzeSchema,
  refineTasteSchema,
} from '../lib/moodBoardValidation.js';
import { moodBoardCombineSchema, moodBoardListQuerySchema, moodBoardPinsQuerySchema } from '../lib/moodBoardValidation.js';
import { listMoodBoardUsages } from '../services/moodBoard/usages.js';
import { synthesizeBoardStyle } from '../services/moodBoardStyleSynthesis.js';
import { composeBoardPrompt } from '../services/moodBoardCompositeStyle.js';
import { extractBoardTaste } from '../services/moodBoard/extractTaste.js';
import { previewBoardTasteRefine, refineBoardTaste } from '../services/moodBoard/refineTaste.js';
import { startAnalyzeJob, getAnalyzeJob } from '../services/moodBoard/analyzeJob.js';
import {
  listBoards,
  listBoardSummaries,
  listBoardPins,
  listBoardNames,
  getBoard,
  createBoard,
  combineBoards,
  updateBoard,
  deleteBoard,
  addBoardItem,
  updateBoardItem,
  removeBoardItem,
  linkPinterestBoard,
  unlinkPinterestBoard,
  syncPinterestBoard,
  importPrivatePinterestBoard,
  importXPost,
  localizeBoardMedia,
  composeBoardCollage,
  extractItemFrames,
  renderBoardItem,
} from '../services/moodBoard/index.js';

import { withPinSizes } from '../services/moodBoard/pinSizes.js';
import { getGenerateJob, startGenerateJob } from '../services/moodBoard/generateMore.js';

const router = Router();

router.post('/:id/generate', asyncHandler(async (req, res) => {
  const input = validateRequest(moodBoardGenerateSchema, req.body ?? {});
  res.status(202).json(await startGenerateJob(req.params.id, input, { hasHostControl: requestHasOperatorHostControl(req) }));
}));

router.get('/:id/generate', asyncHandler(async (req, res) => {
  res.json(getGenerateJob(req.params.id));
}));

// Backward-compatible by default: returns the full boards array. When a client
// passes `limit`/`offset`, the response becomes the bounded
// `{ items, total, limit, offset }` envelope every paginated PortOS list shares.
router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(moodBoardListQuerySchema, req.query);
  const boards = query.view === 'summary' ? await listBoardSummaries() : await listBoards();
  if (!isPaginationRequested(query)) {
    return res.json(boards);
  }
  res.json(paginateArray(boards, query, { defaultLimit: 50, maxLimit: 500 }));
}));

// Registered ahead of `/:id` so the literal path is not read as a board id.
router.get('/names', asyncHandler(async (_req, res) => {
  res.json(await listBoardNames());
}));

// Pin menu rows: `{ id, name, pinnedItemId }` per board for one asset (?mediaKey= or ?imageUrl=).
router.get('/pins', asyncHandler(async (req, res) => {
  res.json(await listBoardPins(validateRequest(moodBoardPinsQuerySchema, req.query)));
}));

// One read of each suite's summaries, filtered to this board: Film, Music Video, Storyboard and Code Animation.
router.get('/:id/usages', asyncHandler(async (req, res) => {
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  res.json(await listMoodBoardUsages(board.id));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  res.json(await withPinSizes(board));
}));

router.post('/', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardCreateSchema, req.body);
  const board = await createBoard(data);
  res.status(201).json(board);
}));

router.post('/combine', asyncHandler(async (req, res) => {
  const input = validateRequest(moodBoardCombineSchema, req.body ?? {});
  res.status(201).json(await combineBoards(input));
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardUpdateSchema, req.body);
  const updated = await updateBoard(req.params.id, data);
  res.json(updated);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  await deleteBoard(req.params.id);
  res.json({ ok: true });
}));

// Pin an item to the board (image-by-media-key/URL or text note).
router.post('/:id/items', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardItemCreateSchema, req.body);
  const item = await addBoardItem(req.params.id, data);
  res.status(201).json(item);
}));

router.patch('/:id/items/:itemId', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardItemUpdateSchema, req.body);
  const item = await updateBoardItem(req.params.id, req.params.itemId, data);
  res.json(item);
}));

// Render a text note into an image (#10531). 202: the job is queued; the note
// becomes an image item when it completes (mood-board:item-render follows it).
router.post('/:id/items/:itemId/render', asyncHandler(async (req, res) => {
  const route = validateRequest(moodBoardItemRenderSchema, req.body ?? {});
  res.status(202).json(await renderBoardItem(req.params.id, req.params.itemId, route));
}));

router.delete('/:id/items/:itemId', asyncHandler(async (req, res) => {
  const board = await removeBoardItem(req.params.id, req.params.itemId);
  res.json(board);
}));

router.post('/:id/synthesize-style', asyncHandler(async (req, res) => {
  const body = validateRequest(synthesizeStyleSchema, req.body ?? {});
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  res.json(await synthesizeBoardStyle({ board, ...body }));
}));

router.post('/:id/analyze', asyncHandler(async (req, res) => {
  const body = validateRequest(analyzeSchema, req.body ?? {});
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  res.status(202).json(startAnalyzeJob(req.params.id, body));
}));

router.get('/:id/analyze', asyncHandler(async (req, res) => {
  res.json(getAnalyzeJob(req.params.id));
}));

router.post('/:id/compose-prompt', asyncHandler(async (req, res) => {
  const body = validateRequest(composePromptSchema, req.body ?? {});
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  const style = await composeBoardPrompt({ board, ...body });
  res.json(await updateBoard(req.params.id, { style }));
}));

router.post('/:id/extract-taste', asyncHandler(async (req, res) => {
  const body = validateRequest(composePromptSchema, req.body ?? {});
  const board = await getBoard(req.params.id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  const taste = await extractBoardTaste({ board, ...body });
  res.json(await updateBoard(req.params.id, { taste }));
}));

async function requireBoard(id) {
  const board = await getBoard(id);
  if (!board) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
  return board;
}

// What a refine would send: the exact prompt and its labeled additions. No model call.
router.post('/:id/refine-taste/preview', asyncHandler(async (req, res) => {
  const body = validateRequest(refineTasteSchema, req.body ?? {});
  res.json(await previewBoardTasteRefine({ board: await requireBoard(req.params.id), ...body }));
}));

// Refine the saved design demo with any enabled provider. A demo replaced
// while this ran is not overwritten.
router.post('/:id/refine-taste', asyncHandler(async (req, res) => {
  const body = validateRequest(refineTasteSchema, req.body ?? {});
  const board = await requireBoard(req.params.id);
  const taste = await refineBoardTaste({ board, ...body });
  const current = await requireBoard(req.params.id);
  if (current.taste?.extractedAt !== board.taste?.extractedAt) {
    throw new ServerError('The design demo changed while this refinement ran. Refine the new demo instead.', {
      status: 409, code: 'DESIGN_DEMO_CHANGED',
    });
  }
  res.json(await updateBoard(req.params.id, { taste }));
}));

// Link the board to a public Pinterest board's RSS feed.
router.put('/:id/pinterest', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardPinterestLinkSchema, req.body);
  const board = await linkPinterestBoard(req.params.id, data);
  res.json(board);
}));

router.delete('/:id/pinterest', asyncHandler(async (req, res) => {
  const board = await unlinkPinterestBoard(req.params.id);
  res.json(board);
}));

// Manual "Sync now" — pull new pins from the linked feed into the board.
router.post('/:id/pinterest/sync', asyncHandler(async (req, res) => {
  const result = await syncPinterestBoard(req.params.id);
  res.json(result);
}));

// One-shot import through the signed-in PortOS CDP browser. No Pinterest
// credentials are stored and this does not create a background sync.
router.post('/:id/pinterest/import', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardPinterestLinkSchema, req.body);
  const result = await importPrivatePinterestBoard(req.params.id, data);
  res.json(result);
}));

// One-shot import: paste a public x.com/twitter.com post URL, pull its
// attached photos/video into the board.
router.post('/:id/x-post', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardXPostImportSchema, req.body);
  const result = await importXPost(req.params.id, data);
  res.json(result);
}));

// Re-host every external image URL on the board into the local gallery.
router.post('/:id/localize-media', asyncHandler(async (req, res) => {
  res.json(await localizeBoardMedia(req.params.id));
}));

// Compile every image (and sampled video frames) into one square-ish grid image
// saved to the gallery.
router.post('/:id/collage', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardCollageSchema, req.body ?? {});
  res.json(await composeBoardCollage(req.params.id, data));
}));

// Sample N frames from a video pin and append them to the board as image items.
router.post('/:id/items/:itemId/extract-frames', asyncHandler(async (req, res) => {
  const data = validateRequest(moodBoardExtractFramesSchema, req.body);
  res.json(await extractItemFrames(req.params.id, req.params.itemId, data));
}));

export default router;

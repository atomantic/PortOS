/**
 * Tabletop (board game) studio routes — game CRUD, component and rulebook curation, the rules spec, component art renders and the AI writer.
 *
 * Services load on first request, not at route-module import: the writer
 * reaches the prompt runner and renders reach the media queue, neither of
 * which a route-only consumer needs instantiated (server/AGENTS.md "Import
 * scoping").
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { emptyQuerySchema, isPaginationRequested, paginateArray, paginationQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { sendExportDownload } from '../lib/pdfDownload.js';
import { printOptionsFromQuery, printPdfQuerySchema } from '../lib/print/printValidation.js';
import {
  tabletopComponentParams, tabletopComponentsCreateSchema, tabletopComponentUpdateSchema, tabletopCreateSchema,
  tabletopImportDeckSchema, tabletopParams, tabletopRenderSchema, tabletopRulesUpdateSchema, tabletopSectionParams, tabletopSectionsCreateSchema,
  tabletopSectionUpdateSchema, tabletopUpdateSchema, tabletopWriterSchema,
} from '../lib/tabletop/tabletopValidation.js';

const records = () => import('../services/tabletop/records.js');
const deckImport = () => import('../services/tabletop/deckImport.js');
const print = () => import('../services/tabletop/print.js');
const render = () => import('../services/tabletop/render.js');
const writer = () => import('../services/tabletop/writer.js');

const router = Router();

// Every route validates its whole query, even the ones that take none.
const noQuery = (req) => validateRequest(emptyQuerySchema, req.query);
const gameId = (req) => validateRequest(tabletopParams, req.params).id;

// Returns projected summary cards (`id`, `name`, `format`, `pitch`, `createdAt`,
// `updatedAt`, `completion`), omitting `components`, `rulebook`, `rules`, and
// `writerHistory`. Fetch `GET /api/tabletop/:id` for the full game record.
router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(paginationQuerySchema, req.query);
  const { listTabletopGameSummaries } = await records();
  const games = await listTabletopGameSummaries();
  res.json(isPaginationRequested(query) ? paginateArray(games, query, { defaultLimit: 50, maxLimit: 500 }) : games);
}));

router.post('/', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopCreateSchema, req.body ?? {});
  const { createTabletopGame } = await records();
  res.status(201).json(await createTabletopGame(body));
}));

// Returns the full sanitized game record (`components`, `rulebook`, `rules`, `writerHistory`).
router.get('/:id', asyncHandler(async (req, res) => {
  noQuery(req);
  const { getTabletopGame } = await records();
  const game = await getTabletopGame(gameId(req));
  if (!game) throw new ServerError('Tabletop game not found', { status: 404, code: 'NOT_FOUND' });
  res.json(game);
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopUpdateSchema, req.body ?? {});
  const { updateTabletopGame } = await records();
  res.json(await updateTabletopGame(gameId(req), body));
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  noQuery(req);
  const { deleteTabletopGame } = await records();
  res.json(await deleteTabletopGame(gameId(req)));
}));

router.post('/:id/components', asyncHandler(async (req, res) => {
  noQuery(req);
  const { components } = validateRequest(tabletopComponentsCreateSchema, req.body ?? {});
  const { addComponents } = await records();
  res.status(201).json(await addComponents(gameId(req), components));
}));

router.patch('/:id/components/:componentId', asyncHandler(async (req, res) => {
  noQuery(req);
  const { id, componentId } = validateRequest(tabletopComponentParams, req.params);
  const body = validateRequest(tabletopComponentUpdateSchema, req.body ?? {});
  const { updateComponent } = await records();
  res.json(await updateComponent(id, componentId, body));
}));

router.delete('/:id/components/:componentId', asyncHandler(async (req, res) => {
  noQuery(req);
  const { id, componentId } = validateRequest(tabletopComponentParams, req.params);
  const { deleteComponent } = await records();
  res.json(await deleteComponent(id, componentId));
}));

// Seed cards from a Decks record (`deckId`) or a standard roster (`roster`);
// returns `{ game, added, updated, source }`.
router.post('/:id/import-deck', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopImportDeckSchema, req.body ?? {});
  const { importDeckIntoTabletop } = await deckImport();
  res.json(await importDeckIntoTabletop(gameId(req), body));
}));

router.post('/:id/rulebook', asyncHandler(async (req, res) => {
  noQuery(req);
  const { sections } = validateRequest(tabletopSectionsCreateSchema, req.body ?? {});
  const { addSections } = await records();
  res.status(201).json(await addSections(gameId(req), sections));
}));

router.patch('/:id/rulebook/:sectionId', asyncHandler(async (req, res) => {
  noQuery(req);
  const { id, sectionId } = validateRequest(tabletopSectionParams, req.params);
  const body = validateRequest(tabletopSectionUpdateSchema, req.body ?? {});
  const { updateSection } = await records();
  res.json(await updateSection(id, sectionId, body));
}));

router.delete('/:id/rulebook/:sectionId', asyncHandler(async (req, res) => {
  noQuery(req);
  const { id, sectionId } = validateRequest(tabletopSectionParams, req.params);
  const { deleteSection } = await records();
  res.json(await deleteSection(id, sectionId));
}));

// Replace the machine-playable rules spec: `{ rules: spec | null }`. The
// spec's shape is checked here; dangling references are reported by the
// client's checker and refused by the engine, so a work-in-progress spec
// still saves.
router.put('/:id/rules', asyncHandler(async (req, res) => {
  noQuery(req);
  const { rules } = validateRequest(tabletopRulesUpdateSchema, req.body ?? {});
  const { setTabletopRules } = await records();
  res.json(await setTabletopRules(gameId(req), rules));
}));

// Print-ready PDF: cards N-up with duplex backs, boards tiled or oversize,
// then the rulebook. Query: paper, bleed, margin, overlap, cropMarks, backs,
// large, approvedOnly, rulebook.
router.get('/:id/print.pdf', asyncHandler(async (req, res) => {
  const query = validateRequest(printPdfQuerySchema.omit({ trim: true }), req.query);
  const { buildTabletopPrintPdf } = await print();
  const result = await buildTabletopPrintPdf(gameId(req), {
    ...printOptionsFromQuery(query),
    approvedOnly: query.approvedOnly === '1',
    rulebook: query.rulebook !== '0',
  });
  sendExportDownload(res, result);
}));

// Batch or single render: `{ componentIds?, onlyMissing?, mode?, model? }` →
// `{ mode, jobs: [{ componentId, jobId }], skipped }`.
router.post('/:id/render', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopRenderSchema, req.body ?? {});
  const { renderTabletopComponents } = await render();
  res.json(await renderTabletopComponents(gameId(req), body));
}));

// The exact text the writer would send, without running it.
router.post('/:id/write/preview', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopWriterSchema, req.body ?? {});
  const { previewTabletopWriter } = await writer();
  res.json(await previewTabletopWriter(gameId(req), body));
}));

// Run the writer: returns proposals only; the client adds the kept ones
// (or, for `target: 'rules'`, loads the proposed spec into the editor).
router.post('/:id/write', asyncHandler(async (req, res) => {
  noQuery(req);
  const body = validateRequest(tabletopWriterSchema, req.body ?? {});
  const { runTabletopWriter } = await writer();
  res.json(await runTabletopWriter(gameId(req), body));
}));

export default router;

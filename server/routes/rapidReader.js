import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { ACCELERANDO_BOOK, getAccelerandoBook, invalidateAccelerandoBook } from '../services/rapidReader.js';
import { validateRequest } from '../lib/validateRequest.js';
import { listRapidReaderLibrary, getRapidReaderLibraryEntry, createPastedRapidReaderEntry, fetchRapidReaderEntry, deleteRapidReaderLibraryEntry } from '../services/rapidReaderLibrary.js';
import { rapidReaderLibraryParamsSchema, rapidReaderLibraryCreateSchema, rapidReaderLibraryFetchSchema } from '../lib/rapidReaderValidation.js';

const router = Router();

router.get('/accelerando', asyncHandler(async (_req, res) => {
  const book = await getAccelerandoBook();
  res.set('Cache-Control', 'private, no-store');
  res.json(book);
}));
router.get('/library', asyncHandler(async (_req, res) => res.json(await listRapidReaderLibrary())));
router.post('/library', asyncHandler(async (req, res) => res.status(201).json(await createPastedRapidReaderEntry(validateRequest(rapidReaderLibraryCreateSchema, req.body)))));
router.post('/library/fetch', asyncHandler(async (req, res) => res.status(201).json(await fetchRapidReaderEntry(validateRequest(rapidReaderLibraryFetchSchema, req.body)))));
router.get('/library/:id', asyncHandler(async (req, res) => res.json(await getRapidReaderLibraryEntry(validateRequest(rapidReaderLibraryParamsSchema, req.params).id))));
router.delete('/library/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(rapidReaderLibraryParamsSchema, req.params);
  await deleteRapidReaderLibraryEntry(id);
  if (id === ACCELERANDO_BOOK.id) invalidateAccelerandoBook();
  res.status(204).end();
}));

export default router;

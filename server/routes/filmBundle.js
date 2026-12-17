/** Portable Writers Room Film bundles. */
import { Router } from '../lib/http/index.js';
import { readFile, unlink } from 'node:fs/promises';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { uploadSingle } from '../lib/multipart.js';
import { FILM_BUNDLE_MAX_BYTES } from '../services/writersRoom/filmBundleArchive.js';

const router = Router();
const bundleUpload = uploadSingle('file', { limits: { fileSize: FILM_BUNDLE_MAX_BYTES, parts: 1 } });
router.post('/works/import-film-bundle', bundleUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('Upload a Film bundle', { status: 400, code: 'VALIDATION_ERROR' });
  try {
    validateRequest(emptyQuerySchema, req.query);
    const { importFilmBundle } = await import('../services/writersRoom/filmBundleImport.js');
    res.status(201).json(await importFilmBundle(await readFile(req.file.path)));
  } finally { await unlink(req.file.path).catch(() => {}); }
}));
router.get('/works/:id/film-bundle', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { exportFilmBundle } = await import('../services/writersRoom/filmBundleExport.js');
  const zip = await exportFilmBundle(req.params.id);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="portos-film.zip"');
  res.send(zip);
}));
export default router;

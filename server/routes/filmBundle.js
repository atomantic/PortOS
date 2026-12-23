/** Portable Writers Room Film bundles. */
import { Router } from '../lib/http/index.js';
import { readFile, unlink } from 'node:fs/promises';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { emptyQuerySchema, projectBundleStreamQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { bundleSpaceError, bundleUpload, isStoredZip64 } from '../lib/projectBundles/bundleUpload.js';
import { isFileBackend } from '../lib/pgFileFacade.js';
import { FILM_BUNDLE_MAX_BYTES } from '../services/writersRoom/filmBundleArchive.js';

const router = Router();
router.post('/works/import-film-bundle', bundleUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('Upload a Film bundle', { status: 400, code: 'VALIDATION_ERROR' });
  try {
    validateRequest(emptyQuerySchema, req.query);
    const { importFilmBundle, importFilmBundlePlan } = await import('../services/writersRoom/filmBundleImport.js');
    if (await isStoredZip64(req.file.path)) {
      if (isFileBackend()) throw new ServerError('Large Film imports require PostgreSQL', { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
      const { withStagedFilmBundleZip64 } = await import('../services/writersRoom/filmBundleZip64.js');
      const abort = new AbortController();
      const onClose = () => { if (!res.writableFinished) abort.abort(); };
      res.once('close', onClose);
      try {
        res.status(201).json(await withStagedFilmBundleZip64(req.file.path, (plan, archiveHash) => importFilmBundlePlan(plan, archiveHash), { signal: abort.signal }));
      } finally { res.off('close', onClose); }
    } else {
      if (req.file.size > FILM_BUNDLE_MAX_BYTES) throw new ServerError('Unsupported or oversized Film ZIP', { status: 413, code: 'FILM_BUNDLE_INVALID' });
      res.status(201).json(await importFilmBundle(await readFile(req.file.path)));
    }
  } catch (error) { throw bundleSpaceError(error); }
  finally { await unlink(req.file.path).catch(() => {}); }
}));
router.get('/works/:id/film-bundle', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { exportFilmBundle } = await import('../services/writersRoom/filmBundleExport.js');
  const zip = await exportFilmBundle(req.params.id);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="portos-film.zip"');
  res.send(zip);
}));
router.get('/works/:id/film-bundle-stream', asyncHandler(async (req, res) => {
  const { locations } = validateRequest(projectBundleStreamQuerySchema, req.query);
  const { streamFilmBundle } = await import('../services/writersRoom/filmBundleExport.js');
  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.once('close', onClose);
  try { await streamFilmBundle(req.params.id, res, { signal: abort.signal, omitLocations: locations === 'omit' }); }
  catch (error) { throw bundleSpaceError(error); }
  finally { res.off('close', onClose); }
}));
export default router;

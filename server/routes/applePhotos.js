/**
 *   GET  /api/media/apple-photos          → { supported, run }   (run: the active or last import, else null)
 *   GET  /api/media/apple-photos/albums   → { albums: [{ id, name, folder, count }] }   (opens Photos on the Mac)
 *   POST /api/media/apple-photos/import   → 202 { run }          (body: { albumId })
 *   POST /api/media/apple-photos/cancel   → 202 { ok, runId }    (body: { runId? })
 */

import { asyncHandler } from '../lib/errorHandler.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { Router } from '../lib/http/index.js';
import { applePhotosImportSchema } from '../lib/mediaCollectionsValidation.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { cancelOperationSchema } from '../lib/sharedSchemas.js';
import { validateRequest } from '../lib/validateRequest.js';
import { listPhotosAlbums } from '../services/applePhotos.js';
import { cancelPhotosImport, getPhotosImportStatus, startPhotosImport } from '../services/applePhotosImport.js';

const router = Router();

router.use((req, _res, next) => {
  validateRequest(emptyQuerySchema, req.query);
  next();
});

router.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store').json(getPhotosImportStatus());
});

router.get('/albums', asyncHandler(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ albums: await listPhotosAlbums() });
}));

router.post('/import', asyncHandler(async (req, res) => {
  const { albumId } = validateRequest(applePhotosImportSchema, req.body ?? {});
  res.status(202).json({ run: startPhotosImport(albumId) });
}));

router.post('/cancel', asyncHandler(async (req, res) => {
  const { runId } = validateRequest(cancelOperationSchema, req.body ?? {});
  res.status(202).json(assertCancelResult(cancelPhotosImport(runId), { notFoundMessage: 'Active Photos import not found' }));
}));

export default router;

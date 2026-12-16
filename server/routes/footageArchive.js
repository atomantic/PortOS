/** Search and play imported public footage without contacting its origin. */
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { footageManifestSchema, footageSearchSchema, footageShotIdSchema } from '../lib/footageArchive/validation.js';
import { exportFootageManifest, localFootagePath, readFootage, replaceFootageManifest, searchFootage } from '../services/footageArchive/catalog.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  res.json(await searchFootage(validateRequest(footageSearchSchema, req.query)));
}));

router.get('/manifest', asyncHandler(async (_req, res) => {
  res.attachment('public-footage.json').json(await exportFootageManifest());
}));

router.put('/manifest', asyncHandler(async (req, res) => {
  res.json(await replaceFootageManifest(validateRequest(footageManifestSchema, req.body)));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json(await readFootage(validateRequest(footageShotIdSchema, req.params.id)));
}));

router.get('/:id/video', asyncHandler(async (req, res, next) => {
  const file = await localFootagePath(validateRequest(footageShotIdSchema, req.params.id));
  res.type('mp4').set('X-Content-Type-Options', 'nosniff').sendFile(file, error => {
    if (error) next(error);
  });
}));

router.post('/:id/gallery-copy', asyncHandler(async (req, res) => {
  const id = validateRequest(footageShotIdSchema, req.params.id);
  const [shot, file] = await Promise.all([readFootage(id), localFootagePath(id)]);
  const { saveUploadedGalleryVideoFile } = await import('../services/videoUpload.js');
  const { sourceUrl, archiveUrl, rights, credit, sourceStartSeconds } = shot;
  res.status(201).json(await saveUploadedGalleryVideoFile(file, shot.title, {
    archiveSource: { source: 'public-footage', id, sourceUrl, archiveUrl, rights, credit, sourceStartSeconds },
  }));
}));

export default router;

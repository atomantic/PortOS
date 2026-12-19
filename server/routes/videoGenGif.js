/** Download a silent loop from an on-disk Video History record. */
import { Router } from '../lib/http/index.js';
import { ServerError, asyncHandler } from '../lib/errorHandler.js';
import { gifExportSchema } from '../lib/video/videoGenGifValidation.js';
import { resolveGalleryVideo } from '../lib/pathSafety.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { historyRecordIdSchema } from '../lib/video/videoHistoryReadValidation.js';
import { createTemporaryVideoGif } from '../services/videoGen/gifExport.js';
import { getHistoryItem } from '../services/videoGen/history.js';

const router = Router();

let activeGifExports = 0;

router.post('/history/:id/gif', asyncHandler(async (req, res) => {
  const id = validateRequest(historyRecordIdSchema, req.params.id);
  validateRequest(emptyQuerySchema, req.query);
  const options = validateRequest(gifExportSchema, req.body ?? {});
  const item = await getHistoryItem(id);
  const path = item && resolveGalleryVideo(item.filename);
  if (!path) throw new ServerError('The source video is not on this instance', { status: 404, code: 'VIDEO_SOURCE_MISSING' });
  if (activeGifExports >= 2) throw new ServerError('This instance is already exporting GIFs. Try again when one finishes.', { status: 429 });
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  if (res.destroyed) abort();
  ++activeGifExports;
  let dispose;
  try {
    const copy = await createTemporaryVideoGif(path, { ...options, signal: controller.signal });
    dispose = copy.cleanup;
    if (res.destroyed) return;
    await new Promise((resolve, reject) => {
      res.download(copy.path, `clip-${id}.gif`, { headers: { 'Cache-Control': 'private, no-store' } }, error => {
        if (error && !res.destroyed && !res.headersSent) reject(error);
        else {
          if (error && !res.destroyed) res.destroy(error);
          resolve();
        }
      });
    });
  } finally {
    --activeGifExports;
    res.off('close', abort);
    await dispose?.().catch(err => console.error(`❌ GIF cleanup failed: ${err.message}`));
  }
}));

export default router;

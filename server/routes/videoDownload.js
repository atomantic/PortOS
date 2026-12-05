/**
 * Video downloader routes (#1946) — Dev Tools utility that downloads a full
 * video from a YouTube or x.com/Twitter URL via yt-dlp into PATHS.videos, then
 * surfaces it in the existing media library.
 *
 *   POST   /api/devtools/video-download                → { jobId }  (kick off a download)
 *   GET    /api/devtools/video-download/active          → { jobs }   (downloads still running)
 *   GET    /api/devtools/video-download/downloads       → Entry[]    (downloaded videos, newest first)
 *   DELETE /api/devtools/video-download/downloads/:id   → { ok }     (delete a downloaded video)
 *   GET    /api/devtools/video-download/yt-dlp           → yt-dlp version + update availability
 *   POST   /api/devtools/video-download/yt-dlp/install   → install yt-dlp with Homebrew
 *   POST   /api/devtools/video-download/yt-dlp/update    → update yt-dlp in place
 *   GET    /api/devtools/video-download/:jobId/events    → SSE progress
 *   POST   /api/devtools/video-download/:jobId/cancel    → { ok }
 */

import { assertCancelResult } from '../lib/cancelResponse.js';
import { recordSoftwareMaintenance } from '../services/software/softwareHistory.js';
import { runtimeUpdateEvents } from '../services/runtimeUpdateEvents.js';
import { emitToOperatorsOn } from '../services/socketIo.js';
import { Router } from '../lib/http/index.js';
import { paginationQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  startVideoDownload,
  listActiveVideoDownloads,
  attachDownloadSseClient,
  cancelVideoDownload,
  listDownloads,
  deleteDownload,
} from '../services/videoDownload.js';
import { getYtDlpUpdateStatus, installYtDlp, updateYtDlp, ytDlpJobs } from '../services/ytdlpUpdate.js';
import { videoDownloadSchema } from '../lib/mediaGenerationValidation.js';

const router = Router();

router.post('/', asyncHandler(async (req, res) => {
  const { url } = validateRequest(videoDownloadSchema, req.body ?? {});
  res.status(202).json(await startVideoDownload(url));
}));

router.get('/active', (_req, res) => {
  res.json({ jobs: listActiveVideoDownloads() });
});

// `downloads` is a distinct first segment from a job's `:jobId` (whose routes
// are always two-segment — `:jobId/events`, `:jobId/cancel`), so no collision.
router.get('/downloads', asyncHandler(async (req, res) => {
  const page = validateRequest(paginationQuerySchema, req.query);
  const downloads = await listDownloads();
  if (!isPaginationRequested(page)) return res.json(downloads);
  res.json(paginateArray(downloads, page, { defaultLimit: 50, maxLimit: 500 }));
}));

router.delete('/downloads/:id', asyncHandler(async (req, res) => {
  res.json(await deleteDownload(req.params.id));
}));

// yt-dlp's own version and update state. A stale yt-dlp is the most common cause
// of a failed download here — YouTube's player handshake moves release to
// release — so the page offers the update rather than sending the user to a
// terminal. Kept off the download request: it spends a `brew info` and possibly
// a GitHub round-trip, neither of which a download should wait on.
//
// `yt-dlp` is a distinct first segment from `downloads` and from a job's
// `:jobId` (whose routes are always two-segment), so no collision.
router.get('/yt-dlp', asyncHandler(async (_req, res) => {
  res.json(await getYtDlpUpdateStatus());
}));

// Both verbs share one job slot: an install and update must never overlap.
const runYtDlpAction = (action, verb) => (req, res) => {
  const io = req.app.get('io');
  let outcome = null;
  const result = ytDlpJobs.start({
    kind: `ytdlp-${verb}`,
    current: 'yt-dlp',
    work: async (onProgress, lease) => {
      onProgress({ event: 'start', message: `Preparing yt-dlp ${verb}…` });
      try {
        outcome = await action({ onProgress }, lease);
        return outcome;
      } catch (error) {
        outcome = { success: false, error: error.message };
        throw error;
      }
    },
    completeMessage: ({ note, version }) => `yt-dlp ${note || `${verb} completed${version ? ` (${version})` : ''}`}`,
    failureMessage: `yt-dlp ${verb} failed`,
    emit: (frame) => emitToOperatorsOn(io, 'ytdlp:update', frame),
    // The job slot is already free here. Save the outcome before the inventory
    // refresh so a reconnecting Settings page reads the run it just finished.
    onSettled: (terminal) => {
      const saved = outcome;
      void recordSoftwareMaintenance({
        area: 'software',
        component: 'yt-dlp',
        kind: `ytdlp-${verb}`,
        before: saved?.previousVersion || null,
        after: saved?.version || null,
        error: terminal.event === 'error' ? (saved?.error || terminal.message) : null,
      }).finally(() => {
        emitToOperatorsOn(io, 'software:changed', { reason: 'yt-dlp' });
        if (terminal.event === 'complete') runtimeUpdateEvents.emit('changed');
      });
    },
  });
  res.status(202).json(result);
  emitToOperatorsOn(io, 'software:changed', { reason: 'yt-dlp' });
};

router.post('/yt-dlp/install', runYtDlpAction(installYtDlp, 'install'));
router.post('/yt-dlp/update', runYtDlpAction(updateYtDlp, 'update'));

router.get('/:jobId/events', (req, res) => {
  if (!attachDownloadSseClient(req.params.jobId, res)) {
    throw new ServerError('Download job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
});

router.post('/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelVideoDownload(req.params.jobId), { notFoundMessage: 'Video download not found' }));
});

export default router;

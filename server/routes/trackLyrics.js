/**
 * Track synced-lyrics routes (#23603), mounted by routes/tracks.js.
 *
 *   GET  /api/tracks/:id/lyrics/cues              → { lyricCues }  (?renderId=; null until aligned or saved)
 *   PUT  /api/tracks/:id/lyrics/cues              → { lyricCues }  (`{ line: { id, text?, startSec? } }` edits one line, `{ cues }` replaces all, ?renderId=; a text edit also corrects the track's lyrics)
 *   POST /api/tracks/:id/lyrics/align             → 202 { jobId }  (detached; { separateVocals?, renderId? })
 *   GET  /api/tracks/lyrics/align/:jobId/events   → SSE progress / complete / error / canceled
 *   POST /api/tracks/lyrics/align/:jobId/cancel   → { ok }
 *   GET  /api/tracks/:id/lyrics/export?format=lrc|srt|vtt → timed lyrics download (&words=1 adds LRC word stamps)
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import {
  trackLyricsAlignSchema,
  trackLyricsCuesSchema,
  trackLyricsExportQuerySchema,
  trackLyricsQuerySchema,
} from '../lib/trackValidation.js';
import { formatLrc, formatSrt, formatVtt } from '../services/musicVideo/timedText.js';
import { requireTrack } from '../services/tracks/requireTrack.js';
import { getLyricCues, saveLyricEdit } from '../services/tracks/lyricCuesStore.js';
import {
  attachTrackLyricAlignSseClient,
  cancelTrackLyricAlign,
  startTrackLyricAlign,
} from '../services/tracks/trackLyricAlignJob.js';

const router = Router();

const EXPORTS = {
  lrc: { type: 'text/plain; charset=utf-8', format: (cues, words) => formatLrc(cues, { enhancedWordTimestamps: words }) },
  srt: { type: 'application/x-subrip; charset=utf-8', format: (cues) => formatSrt(cues) },
  vtt: { type: 'text/vtt; charset=utf-8', format: (cues) => formatVtt(cues) },
};

// A title becomes a download name: keep letters and digits, collapse the rest.
const downloadName = (title, format) => `${String(title || 'lyrics').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'lyrics'}.${format}`;

router.get('/:id/lyrics/cues', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackLyricsQuerySchema, req.query);
  await requireTrack(req.params.id);
  res.json({ lyricCues: await getLyricCues(req.params.id, renderId) });
}));

router.put('/:id/lyrics/cues', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackLyricsQuerySchema, req.query);
  const { cues, line } = validateRequest(trackLyricsCuesSchema, req.body ?? {});
  await requireTrack(req.params.id);
  res.json({ lyricCues: await saveLyricEdit(req.params.id, renderId, { cues, line }) });
}));

router.post('/:id/lyrics/align', asyncHandler(async (req, res) => {
  const { separateVocals, renderId } = validateRequest(trackLyricsAlignSchema, req.body ?? {});
  res.status(202).json(await startTrackLyricAlign(req.params.id, { separateVocals, renderId }));
}));

router.get('/lyrics/align/:jobId/events', (req, res) => {
  if (!attachTrackLyricAlignSseClient(req.params.jobId, res)) {
    throw new ServerError('Alignment job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
});
router.post('/lyrics/align/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelTrackLyricAlign(req.params.jobId), { notFoundMessage: 'Lyric alignment job not found' }));
});

router.get('/:id/lyrics/export', asyncHandler(async (req, res) => {
  const { format, renderId, words } = validateRequest(trackLyricsExportQuerySchema, req.query);
  const track = await requireTrack(req.params.id);
  const stored = await getLyricCues(req.params.id, renderId);
  if (!stored || stored.cues.every((cue) => typeof cue.startSec !== 'number')) {
    throw new ServerError('Align this track\'s lyrics before exporting them.', { status: 404, code: 'NO_ALIGNED_LYRICS' });
  }
  const spec = EXPORTS[format];
  res.set('Content-Type', spec.type);
  res.set('Content-Disposition', `attachment; filename="${downloadName(track.title, format)}"`);
  res.send(spec.format(stored.cues, words === '1'));
}));

export default router;

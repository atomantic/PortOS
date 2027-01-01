/**
 * Music Video Media Pool, Shot Renders, Film Looks, Color Match, and Sharing Copy Routes.
 *
 * Mounted on `/api/music-video` from `routes/musicVideo/index.js`.
 */

import { pipeline } from 'node:stream/promises';
import { basename } from 'node:path';
import { probeVideoDuration } from '../../lib/ffmpeg.js';
import { voiceOverPreviewSchema } from '../../lib/projectVoiceOver.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { mediaDeleteQuerySchema } from '../../lib/mediaGenerationValidation.js';
import { assertCancelResult } from '../../lib/cancelResponse.js';
import {
  musicVideoColdOpenAudioSchema,
  musicVideoColorMatchMeasureSchema,
  musicVideoColorMatchReferenceUpdateSchema,
  musicVideoLibrarySearchQuerySchema,
  musicVideoPoolAddSchema,
  musicVideoPoolDeleteSchema,
  musicVideoPoolImportSchema,
  musicVideoPoolMarkSchema,
  musicVideoPoolReadQuerySchema,
  musicVideoPoolSearchQuerySchema,
  musicVideoRenderPreviewSchema,
} from '../../lib/musicVideo/routeValidation/project.js';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { getProject } from '../../services/musicVideo/projects/projects.js';
import { markMediaPoolAssets } from '../../services/musicVideo/projects/projectBoardEdits.js';
import { requireProject } from '../../services/musicVideo/requireProject.js';
import { getSharingCopy, prepareSharingCopy, sharingCopyDownload } from '../../services/musicVideo/sharingCopy.js';
import { getMusicVideoMediaPool, searchMusicVideoMediaPool, importMusicVideoPool, searchMediaLibraryForPool, addLibraryMediaToPool } from '../../services/musicVideo/mediaPool.js';
import { deleteMusicVideoPoolAssets } from '../../services/musicVideo/mediaPoolDelete.js';
import { planOptions } from './shared.js';

const router = Router();

// Private local export; no publication or provider submission.
router.get('/:id/sharing-copy', asyncHandler(async (req, res) => {
  res.json(await getSharingCopy(req.params.id));
}));
router.post('/:id/sharing-copy', asyncHandler(async (req, res) => {
  res.status(202).json(await prepareSharingCopy(req.params.id));
}));
router.get('/:id/sharing-copy/download', asyncHandler(async (req, res) => {
  const { file, copy, modifiedAt } = await sharingCopyDownload(req.params.id);
  let stream;
  const abort = () => { if (!res.writableFinished) stream?.destroy(); };
  try {
    if (req.aborted || res.destroyed) return;
    const etag = `"${copy.hash}"`;
    res.attachment(copy.filename).type('video/mp4');
    res.set({ 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes', ETag: etag, 'Last-Modified': modifiedAt.toUTCString() });
    const matches = value => value === '*' || value?.split(',').some(tag => tag.trim() === etag);
    const unmodified = Date.parse(req.get('If-Unmodified-Since'));
    if ((req.get('If-Match') && !matches(req.get('If-Match'))) || (!req.get('If-Match') && Number.isFinite(unmodified) && Math.floor(modifiedAt.getTime() / 1000) > Math.floor(unmodified / 1000))) {
      res.status(412).end(); return;
    }
    if (req.fresh) { res.status(304).end(); return; }
    let start = 0; let end = copy.bytes - 1;
    const ifRange = req.get('If-Range');
    const rangeCurrent = !ifRange || ifRange === etag || (!ifRange.includes('"') && Number.isFinite(Date.parse(ifRange)) && modifiedAt.getTime() <= Date.parse(ifRange) + 999);
    if (req.get('Range') && rangeCurrent) {
      const ranges = req.range(copy.bytes, { combine: true });
      if (ranges === -1) { res.set('Content-Range', `bytes */${copy.bytes}`); res.status(416).end(); return; }
      // Like res.download, malformed/non-byte/multipart ranges fall back to 200.
      if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
        ({ start, end } = ranges[0]);
        res.status(206).set('Content-Range', `bytes ${start}-${end}/${copy.bytes}`);
      }
    }
    res.set('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') { res.end(); return; }
    stream = file.createReadStream({ start, end, autoClose: false });
    res.once('close', abort);
    req.once('aborted', abort);
    await pipeline(stream, res);
  } finally {
    res.off('close', abort);
    req.off('aborted', abort);
    stream?.destroy();
    await file.close();
  }
}));

// Per-shot render segments (shotSegment*.js), previews, film looks, and cold open sound.
router.get('/:id/shot-renders', asyncHandler(async (req, res) => {
const { getShotRenderStatus } = await import('../../services/musicVideo/render/shotRenderJobs.js');
  res.json(await getShotRenderStatus(req.params.id, await planOptions(req)));
}));
router.post('/:id/shots/:sceneId/render', asyncHandler(async (req, res) => {
const { startShotRender } = await import('../../services/musicVideo/render/shotRenderJobs.js');
  res.status(202).json(await startShotRender(req.params.id, req.params.sceneId));
}));
router.post('/:id/shots/:sceneId/render/cancel', asyncHandler(async (req, res) => {
const { cancelShotRender } = await import('../../services/musicVideo/render/shotRenderJobs.js');
  res.json(assertCancelResult(cancelShotRender(req.params.id, req.params.sceneId), { notFoundMessage: 'Active shot render not found' }));
}));
router.post('/:id/shot-renders/preview', asyncHandler(async (req, res) => {
  const { light } = validateRequest(musicVideoRenderPreviewSchema, req.body ?? {});
const { buildRenderPreview } = await import('../../services/musicVideo/render/shotRenderPreview.js');
  res.json(await buildRenderPreview(req.params.id, { light: light === true }));
}));
router.get('/:id/film-looks', asyncHandler(async (req, res) => {
const { listFilmLooks } = await import('../../services/musicVideo/render/shotFilmLooks.js');
  res.json(await listFilmLooks(req.params.id, await planOptions(req)));
}));
router.delete('/:id/film-looks/:lookId', asyncHandler(async (req, res) => {
const { deleteFilmLook } = await import('../../services/musicVideo/render/shotFilmLooks.js');
  res.json(await deleteFilmLook(req.params.id, req.params.lookId, { decode: true }));
}));
router.post('/:id/voice-over/preview', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { startSec } = validateRequest(voiceOverPreviewSchema, req.body);
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const project = await requireProject(req.params.id);
  const { resolveMasterAudioPath } = await import('../../services/musicVideo/masterAudioPath.js');
  const { resolveSoundBedPath } = await import('../../services/musicVideo/render/renderPlan.js');
  const { previewVoiceOver } = await import('../../services/pipeline/voiceOverPreview.js');
  const master = await resolveMasterAudioPath(project);
  const soundBed = await resolveSoundBedPath(project);
  const durationSec = project.audioAnalysis?.durationSec || await probeVideoDuration(master);
  const beds = [...(soundBed?.path ? [{ assetPath: soundBed.path, volume: soundBed.volume, offsetSec: 0, startSec: 0, durationSec }] : []), ...(soundBed?.layers || [])];
  const bytes = await previewVoiceOver(project, { startSec, master, beds, durationSec, signal: controller.signal });
  res.type('audio/mp4').send(bytes);
}));

router.post('/:id/cold-open/audio', asyncHandler(async (req, res) => {
  validateRequest(musicVideoColdOpenAudioSchema, req.body ?? {});
  const { coldOpenPreviewAudio } = await import('../../services/musicVideo/coldOpen.js');
  const path = await coldOpenPreviewAudio(await requireProject(req.params.id));
  if (!path) throw new ServerError('No shot plays before the song', { status: 409, code: 'NO_COLD_OPEN' });
  res.json({ name: basename(path) });
}));
router.get('/:id/cold-open/:name', asyncHandler(async (req, res) => {
  const { coldOpenAudioFile } = await import('../../services/musicVideo/coldOpen.js');
  const path = coldOpenAudioFile(req.params.id, req.params.name);
  if (!path) throw new ServerError('Cold open sound not found', { status: 404, code: 'NOT_FOUND' });
  res.type('audio/wav').sendFile(path);
}));
router.get('/:id/shot-renders/:name', asyncHandler(async (req, res) => {
const { shotSegmentFile } = await import('../../services/musicVideo/render/shotRenderJobs.js');
  const path = shotSegmentFile(req.params.id, req.params.name);
  if (!path) throw new ServerError('Shot render not found', { status: 404, code: 'NOT_FOUND' });
  res.type('video/mp4').sendFile(path);
}));

// Every still and clip generated for this video, each naming the shots using it now.
router.get('/:id/media-pool', asyncHandler(async (req, res) => {
  const { prompts } = validateRequest(musicVideoPoolReadQuerySchema, req.query);
  const project = await requireProject(req.params.id);
  res.json(await getMusicVideoMediaPool(project, { shortPrompts: prompts === 'short' }));
}));
router.get('/:id/media-pool/search', asyncHandler(async (req, res) => {
  const { q } = validateRequest(musicVideoPoolSearchQuerySchema, req.query);
  const project = await requireProject(req.params.id);
  res.json({ items: await searchMusicVideoMediaPool(project, q) });
}));
router.patch('/:id/media-pool/marks', asyncHandler(async (req, res) => {
  const { items, mark, ...options } = validateRequest(musicVideoPoolMarkSchema, req.body);
  res.json(await markMediaPoolAssets(req.params.id, items.map((item) => `${item.kind}:${item.assetId}`), mark, options));
}));
router.post('/:id/media-pool/import', asyncHandler(async (req, res) => {
  const { fromProjectId } = validateRequest(musicVideoPoolImportSchema, req.body);
  if (fromProjectId === req.params.id) throw new ServerError('Pick another video', { status: 400, code: 'VALIDATION_ERROR' });
  const [project, from] = await Promise.all([getProject(req.params.id), getProject(fromProjectId)]);
  if (!project || !from) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const result = await importMusicVideoPool(project, from);
  res.json({ ...result, items: (await getMusicVideoMediaPool(project)).items });
}));
router.get('/:id/media-pool/library', asyncHandler(async (req, res) => {
  const { q } = validateRequest(musicVideoLibrarySearchQuerySchema, req.query);
  const project = await requireProject(req.params.id);
  res.json(await searchMediaLibraryForPool(project, q));
}));
router.post('/:id/media-pool/add', asyncHandler(async (req, res) => {
  const { items } = validateRequest(musicVideoPoolAddSchema, req.body);
  const project = await requireProject(req.params.id);
  const result = await addLibraryMediaToPool(project, items);
  res.json({ ...result, items: (await getMusicVideoMediaPool(project)).items });
}));
router.post('/:id/media-pool/delete', asyncHandler(async (req, res) => {
  const { items } = validateRequest(musicVideoPoolDeleteSchema, req.body);
  const project = await requireProject(req.params.id);
  const { force } = validateRequest(mediaDeleteQuerySchema, req.query ?? {});
  res.json(await deleteMusicVideoPoolAssets(project, items, { force: force === '1' }));
}));

// Shot color match: measure takes or pick a group's reference.
router.post('/:id/color-match/measure', asyncHandler(async (req, res) => {
  const { sceneId } = validateRequest(musicVideoColorMatchMeasureSchema, req.body ?? {});
  const { measureShotColorMatch } = await import('../../services/musicVideo/shots/shotColorMatch.js');
  res.json(await measureShotColorMatch(req.params.id, { sceneId }));
}));
router.put('/:id/color-match/reference', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoColorMatchReferenceUpdateSchema, req.body ?? {});
  const { setShotColorMatchReference } = await import('../../services/musicVideo/shots/shotColorMatch.js');
  res.json(await setShotColorMatchReference(req.params.id, body));
}));

export default router;

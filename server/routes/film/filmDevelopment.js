/**
 * Film Development library routes (mounted inside the Writers Room router):
 * `/api/writers-room/works/:id/development[...]` — list, import (multipart),
 * serve / download a version, restore, relink, notes, per-version review and
 * soft delete. See services/writersRoom/filmDevelopment.js.
 */

import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { uploadSingle } from '../../lib/multipart.js';
import { resolveDevArtifactThumbnail } from '../../lib/devArtifacts/devArtifactThumbnail.js';
import {
  filmDevelopmentFileQuerySchema,
  filmDevelopmentImportSchema,
  filmDevelopmentNoteSchema,
  filmDevelopmentNoteUpdateSchema,
  filmDevelopmentQuerySchema,
  filmDevelopmentResultSchema,
  filmDevelopmentRestoreSchema,
  filmDevelopmentReviewSchema,
  filmDevelopmentUpdateSchema,
} from '../../lib/film/filmDevelopmentValidation.js';
import {
  UNSUPPORTED_TYPE_MESSAGE,
  addFilmDevelopmentNote,
  devArtifactTypeFor,
  getFilmDevelopmentLibrary,
  importFilmDevelopmentFile,
  removeFilmDevelopmentFile,
  resolveFilmDevelopmentDownload,
  restoreFilmDevelopmentVersion,
  reviewFilmDevelopmentFile,
  setFilmDevelopmentNoteResolved,
  updateFilmDevelopmentFile,
} from '../../services/writersRoom/filmDevelopment.js';

const router = Router();

export const FILM_DEVELOPMENT_MAX_BYTES = 512 * 1024 * 1024;

const developmentUpload = uploadSingle('file', {
  limits: { fileSize: FILM_DEVELOPMENT_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    const name = String(file.originalname || '');
    if (name.includes('.') && devArtifactTypeFor(name.split('.').pop())) cb(null, true);
    else cb(new ServerError(UNSUPPORTED_TYPE_MESSAGE, { status: 400, code: 'VALIDATION_ERROR' }));
  },
});

// A served file never runs with the PortOS origin, whether embedded or opened
// directly: the CSP `sandbox` gives it an opaque origin (no cookies, storage,
// same-origin API access or top navigation), and the fetch allowlist names no
// network scheme at all — only data:/blob: URLs the file builds itself.
// An interactive viewer may run any script it embeds, including inline
// modules, import maps resolving to data:/blob: modules, eval and WASM: inside
// that sandbox arbitrary inline script is already allowed, so these add no
// capability, and they are what self-contained 3D viewers are built from.
export const FILM_DEVELOPMENT_HTML_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data: blob:',
  'connect-src data: blob:',
  'worker-src data: blob:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');
// SVG is image-only: no script ever runs, even when the file is opened directly.
export const FILM_DEVELOPMENT_SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const FILM_DEVELOPMENT_MEDIA_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

const cspFor = (mimeType) => {
  if (mimeType === 'text/html') return FILM_DEVELOPMENT_HTML_CSP;
  if (mimeType === 'image/svg+xml') return FILM_DEVELOPMENT_SVG_CSP;
  return FILM_DEVELOPMENT_MEDIA_CSP;
};

router.get('/works/:id/development', asyncHandler(async (req, res) => {
  const query = validateRequest(filmDevelopmentQuerySchema, req.query);
  res.json(await getFilmDevelopmentLibrary(req.params.id, query));
}));

router.post('/works/:id/development', developmentUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No file uploaded (multipart field "file")', { status: 400, code: 'VALIDATION_ERROR' });
  const input = (() => {
    try {
      const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
      return { view, fields: validateRequest(filmDevelopmentImportSchema, req.body || {}) };
    } catch (err) {
      unlink(req.file.path).catch(() => {});
      throw err;
    }
  })();
  const out = await importFilmDevelopmentFile(req.params.id, { ...input.fields, tempPath: req.file.path, originalName: req.file.originalname }, input.view);
  res.status(201).json(out);
}));

router.get('/works/:id/development/:artifactId/file', asyncHandler(async (req, res) => {
  const { version, download, size } = validateRequest(filmDevelopmentFileQuerySchema, req.query || {});
  const { path, mimeType, filename } = await resolveFilmDevelopmentDownload(req.params.id, req.params.artifactId, version ?? null);
  if (!existsSync(path)) throw new ServerError('The development file is not on this machine', { status: 404, code: 'DEV_ARTIFACT_FILE_MISSING' });
  // Preserve source folders as opaque attachments. Never extract or preview their contents.
  const attachment = download || mimeType === 'application/zip';
  const thumb = size === 'thumb' && !attachment ? await resolveDevArtifactThumbnail(path, mimeType) : null;
  res.setHeader('Content-Security-Policy', cspFor(mimeType));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'private, no-cache');
  if (attachment) res.attachment(filename);
  // Markdown is shown as text (a browser would otherwise download it); the
  // editor renders it itself without ever interpreting embedded HTML.
  res.type(thumb ? thumb.mimeType : mimeType === 'text/markdown' ? 'text/plain; charset=utf-8' : (mimeType === 'text/html' ? 'text/html; charset=utf-8' : mimeType));
  res.sendFile(thumb ? thumb.path : path, { dotfiles: 'deny' });
}));

router.patch('/works/:id/development/:artifactId', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  const input = validateRequest(filmDevelopmentUpdateSchema, req.body || {});
  res.json(await updateFilmDevelopmentFile(req.params.id, req.params.artifactId, input, view));
}));

router.post('/works/:id/development/:artifactId/restore', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  const { version } = validateRequest(filmDevelopmentRestoreSchema, req.body || {});
  res.status(201).json(await restoreFilmDevelopmentVersion(req.params.id, req.params.artifactId, version, view));
}));

router.post('/works/:id/development/:artifactId/notes', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  const input = validateRequest(filmDevelopmentNoteSchema, req.body || {});
  res.status(201).json(await addFilmDevelopmentNote(req.params.id, req.params.artifactId, input, view));
}));

router.patch('/works/:id/development/:artifactId/notes/:noteId', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  const { resolved } = validateRequest(filmDevelopmentNoteUpdateSchema, req.body || {});
  res.json(await setFilmDevelopmentNoteResolved(req.params.id, req.params.artifactId, req.params.noteId, resolved, view));
}));

router.post('/works/:id/development/:artifactId/review', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  const input = validateRequest(filmDevelopmentReviewSchema, req.body || {});
  res.json(await reviewFilmDevelopmentFile(req.params.id, req.params.artifactId, input, view));
}));

router.delete('/works/:id/development/:artifactId', asyncHandler(async (req, res) => {
  const { view } = validateRequest(filmDevelopmentResultSchema, req.query);
  res.json(await removeFilmDevelopmentFile(req.params.id, req.params.artifactId, view));
}));

export default router;

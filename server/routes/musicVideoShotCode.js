/**
 * Code-file routes of the Music Video surface: list, read, write, upload, download and delete the files
 * behind the shots. Which file belongs to which shot is the shot's own `code` field (the scene PATCH).
 */

import { unlink } from 'node:fs/promises';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { uploadSingle } from '../lib/multipart.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { SHOT_CODE_LIMITS, shotCodeFiles } from '../lib/musicVideo/musicVideoShotCode.js';
import {
  musicVideoShotCodeDeleteQuerySchema,
  musicVideoShotCodeFileQuerySchema,
  musicVideoShotCodeListQuerySchema,
  musicVideoShotCodeUploadSchema,
  musicVideoShotCodeWriteSchema,
} from '../lib/musicVideo/routeValidation/shotCode.js';
import { musicVideoEvents } from '../services/musicVideo/events.js';
import { requireProject } from '../services/musicVideo/requireProject.js';
import { deleteShotCode, listShotCode, locateShotCodeFile, placeShotCodeFile, readShotCodeFile, writeShotCodeText } from '../services/musicVideo/shotCodeStore.js';

const router = Router();
const upload = uploadSingle('file', { limits: { fileSize: SHOT_CODE_LIMITS.uploadBytes } });
const projectIdOf = async (req) => (await requireProject(req.params.id)).id;
const announce = (projectId) => musicVideoEvents.emit('shot-code', { projectId });

// Every file, or with `?sceneId=` one shot's `code` and the files it names. `truncated`: the folder holds more than the limit.
router.get('/:id/shot-code', asyncHandler(async (req, res) => {
  const { sceneId } = validateRequest(musicVideoShotCodeListQuerySchema, req.query);
  const project = await requireProject(req.params.id);
  const { files, truncated } = await listShotCode(project.id);
  if (!sceneId) return res.json({ files, truncated });
  const scene = project.scenes.find((entry) => entry.sceneId === sceneId);
  if (!scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  return res.json({ code: scene.code || null, files: shotCodeFiles(scene.code, files), truncated });
}));

router.get('/:id/shot-code/file', asyncHandler(async (req, res) => {
  const { path } = validateRequest(musicVideoShotCodeFileQuerySchema, req.query);
  res.json(await readShotCodeFile(await projectIdOf(req), path));
}));

// Always a download: a stored page or script never runs with the PortOS origin.
router.get('/:id/shot-code/download', asyncHandler(async (req, res) => {
  const { path } = validateRequest(musicVideoShotCodeFileQuerySchema, req.query);
  const absolute = await locateShotCodeFile(await projectIdOf(req), path);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.split('/').at(-1))}`);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('application/octet-stream');
  res.sendFile(absolute);
}));

router.put('/:id/shot-code/file', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { path, content, baseRevision } = validateRequest(musicVideoShotCodeWriteSchema, req.body ?? {});
  const projectId = await projectIdOf(req);
  const file = await writeShotCodeText(projectId, path, content, { baseRevision });
  announce(projectId);
  res.json({ file });
}));

router.post('/:id/shot-code/files', upload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No file uploaded (multipart field "file")', { status: 400, code: 'VALIDATION_ERROR' });
  try {
    validateRequest(emptyQuerySchema, req.query);
    const { path, baseRevision } = validateRequest(musicVideoShotCodeUploadSchema, req.body ?? {});
    const projectId = await projectIdOf(req);
    const file = await placeShotCodeFile(projectId, path, req.file.path, { baseRevision });
    announce(projectId);
    res.status(201).json({ file });
  } finally {
    await unlink(req.file.path).catch(() => {});
  }
}));

router.delete('/:id/shot-code', asyncHandler(async (req, res) => {
  const { path } = validateRequest(musicVideoShotCodeDeleteQuerySchema, req.query);
  const projectId = await projectIdOf(req);
  const { keptUnlisted } = await deleteShotCode(projectId, path);
  announce(projectId);
  res.json({ deleted: path, keptUnlisted });
}));

export default router;

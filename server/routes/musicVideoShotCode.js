/**
 * Code routes of the Music Video surface: list, read, write, upload, download and delete the files behind the
 * shots, keep versions of one shot's code, and draw a shot from it. Which file belongs to which shot is the
 * shot's own `code` field (the scene PATCH).
 */

import { unlink } from 'node:fs/promises';
import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { uploadSingle } from '../lib/multipart.js';
import { validateRequest } from '../lib/validateRequest.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { SHOT_CODE_LIMITS, shotCodeFiles } from '../lib/musicVideo/musicVideoShotCode.js';
import {
  musicVideoShotCodeCopySchema,
  musicVideoShotCodeDeleteQuerySchema,
  musicVideoShotCodeFileQuerySchema,
  musicVideoShotCodeForkSchema,
  musicVideoShotCodeListQuerySchema,
  musicVideoShotCodeRenderSchema,
  musicVideoShotCodeUploadSchema,
  musicVideoShotCodeWriteSchema,
} from '../lib/musicVideo/routeValidation/shotCode.js';
import { musicVideoEvents } from '../services/musicVideo/events.js';
import * as projects from '../services/musicVideo/projects/projects.js';
import * as projectGuard from '../services/musicVideo/requireProject.js';
import { cancelShotCodeRender, getShotCodeExecutionStatus, listShotCodeRenders, shotCodeRenderLog, startShotCodeRender } from '../services/musicVideo/shotCodeRender.js';
import { changedShotCode } from '../services/musicVideo/shotCodeStamp.js';
import { collectShotCode, deleteShotCode, locateShotCodeFile, placeShotCodeFile, readShotCodeFile, writeShotCodeText } from '../services/musicVideo/shotCodeStore.js';
import { copyIntoShotCodeVersion, deleteShotCodeVersion, forkShotCodeVersion, switchShotCodeVersion } from '../services/musicVideo/shotCodeVersions.js';

const router = Router();
const upload = uploadSingle('file', { limits: { fileSize: SHOT_CODE_LIMITS.uploadBytes } });
const projectIdOf = async (req) => (Object.hasOwn(projectGuard, 'requireProjectId') && typeof projectGuard.requireProjectId === 'function'
  ? projectGuard.requireProjectId(req.params.id)
  : (await projectGuard.requireProject(req.params.id)).id);
const loadStoredProject = async (id) => {
  if (Object.hasOwn(projects, 'getStoredProjectRecord') && typeof projects.getStoredProjectRecord === 'function') {
    const project = await projects.getStoredProjectRecord(id);
    if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    return project;
  }
  return projectGuard.requireProject(id);
};
const stripInternalFileFields = ({ absolute: _absolute, executable: _executable, ...file }) => file;
const announce = (projectId) => musicVideoEvents.emit('shot-code', { projectId });

// Every file, or with `?sceneId=` one shot's `code` and the files it names. `truncated`: the folder holds more than the limit.
// `jobs`: the shots drawn, being drawn and waiting since PortOS started. `changed`: the versions whose code changed after
// their clip was drawn, `{ [sceneId]: { [version id]: 'own' | 'shared' } }`, or only that shot's. `execution`: local execution readiness.
router.get('/:id/shot-code', asyncHandler(async (req, res) => {
  const { sceneId } = validateRequest(musicVideoShotCodeListQuerySchema, req.query);
  const project = await loadStoredProject(req.params.id);
  const scene = sceneId ? (project.scenes || []).find((entry) => entry.sceneId === sceneId) : null;
  if (sceneId && !scene) throw new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
  const [{ files: walked, truncated }, execution] = await Promise.all([collectShotCode(project.id), getShotCodeExecutionStatus()]);
  const changed = truncated ? {} : await changedShotCode(project, { files: walked, sceneId });
  const files = walked.map(stripInternalFileFields);
  const jobs = requestHasHostControl(req) ? listShotCodeRenders(project.id) : [];
  if (!scene) return res.json({ files, truncated, jobs, changed, execution });
  return res.json({ code: scene.code || null, files: shotCodeFiles(scene.code, files), truncated, jobs: jobs.filter((job) => job.sceneId === sceneId), changed: changed[sceneId] || {}, execution });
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

// A shot's versions. Each answers the shot as saved, with the edit result.
router.post('/:id/scenes/:sceneId/code/versions', asyncHandler(async (req, res) => {
  const { from } = validateRequest(musicVideoShotCodeForkSchema, req.body ?? {});
  const { scene, edit } = await forkShotCodeVersion(req.params.id, req.params.sceneId, { from });
  res.status(201).json({ scene, edit });
}));

// No body: puts the version in use, with the clip it drew.
router.post('/:id/scenes/:sceneId/code/versions/:versionId/use', asyncHandler(async (req, res) => {
  const { scene, edit } = await switchShotCodeVersion(req.params.id, req.params.sceneId, req.params.versionId);
  res.json({ scene, edit });
}));

// Copies a file or folder of the project into the version, so it can change for this shot alone. `copied`: the new files.
router.post('/:id/scenes/:sceneId/code/versions/:versionId/files', asyncHandler(async (req, res) => {
  const { path } = validateRequest(musicVideoShotCodeCopySchema, req.body ?? {});
  const { scene, edit, copied } = await copyIntoShotCodeVersion(req.params.id, req.params.sceneId, req.params.versionId, path);
  res.status(201).json({ scene, edit, copied });
}));

router.delete('/:id/scenes/:sceneId/code/versions/:versionId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { scene, edit } = await deleteShotCodeVersion(req.params.id, req.params.sceneId, req.params.versionId);
  res.json({ scene, edit });
}));

// Runs the command of the version in use and puts the movie it makes on the shot. Progress arrives as `music-video:shot-code-render`.
router.post('/:id/scenes/:sceneId/code/render', asyncHandler(async (req, res) => {
  const { run } = validateRequest(musicVideoShotCodeRenderSchema, req.body ?? {});
  res.status(202).json(await startShotCodeRender(req.params.id, req.params.sceneId, { run }));
}));

router.post('/:id/shot-code/jobs/:jobId/cancel', asyncHandler(async (req, res) => {
  res.json(assertCancelResult(cancelShotCodeRender(await projectIdOf(req), req.params.jobId)));
}));

router.get('/:id/shot-code/jobs/:jobId/log', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const path = shotCodeRenderLog(await projectIdOf(req), req.params.jobId);
  if (!path) throw new ServerError('This render has no log', { status: 404, code: 'NOT_FOUND' });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('text/plain');
  res.sendFile(path);
}));

export default router;

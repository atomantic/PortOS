/**
 * Music Video Render, Code-Rendered Mode, and External-Asset Handoff Routes.
 *
 * Mounted on `/api/music-video` from `routes/musicVideo/index.js`.
 */

import { assertCancelResult } from '../../lib/cancelResponse.js';
import {
  musicVideoCodeGenerateSchema,
  musicVideoHandoffImportSchema,
  musicVideoRenderCleanupSchema,
  musicVideoSceneJobsQuerySchema,
  musicVideoTakeInputSchema,
} from '../../lib/musicVideo/routeValidation/project.js';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { appendTakesAcrossScenes, getProject } from '../../services/musicVideo/projects/projects.js';
import { requireProject } from '../../services/musicVideo/requireProject.js';
import { buildHandoffManifest, buildHandoffBundle, matchSceneByFileTag } from '../../services/musicVideo/handoff.js';
import { listInFlightSceneJobs, listFailedSceneJobs } from '../../services/musicVideo/sceneJobs.js';
import { collectableClip } from '../../services/musicVideo/collectableClips.js';
import { cancelQueuedSceneJobs, retryFailedSceneJobs } from '../../services/musicVideo/sceneJobBatch.js';
import { renderMusicVideo, attachRenderSseClient, cancelRender, getActiveRenderJobId } from '../../services/musicVideo/render/render.js';
import { prepareCodeRender } from '../../services/musicVideo/composition/codeRender.js';
import { DIRECTOR_STARTED } from '../../services/musicVideo/productionReview.js';
import { generateMusicVideoCode, regenerateMusicVideoCodeSection } from '../../services/musicVideo/composition/codeGeneration.js';
import { takeAssetExists } from '../../services/musicVideo/takeAsset.js';
import { planOptions } from './shared.js';

const router = Router();

// Assemble the scenes' i2v clips into one MP4 over the track as the master audio bed.
// A shot-by-shot render started here picks up again after a server restart.
router.post('/:id/render', asyncHandler(async (req, res) => {
  res.json(await renderMusicVideo(req.params.id, { resumable: true, startedBy: DIRECTOR_STARTED }));
}));

// Read-only: live final-render job for page re-attach (null when none runs).
router.get('/:id/render', (req, res) => {
  res.json({ jobId: getActiveRenderJobId(req.params.id) });
});

router.get('/:id/render-cleanup', asyncHandler(async (req, res) => {
  const { getRenderCleanup } = await import('../../services/musicVideo/render/renderCleanup.js');
  res.json(await getRenderCleanup(req.params.id, await planOptions(req)));
}));

router.get('/:id/previous-final', asyncHandler(async (req, res) => {
  const { getPreviousFinal } = await import('../../services/musicVideo/render/renderCleanup.js');
  res.json({ previous: await getPreviousFinal(req.params.id) });
}));

router.post('/:id/render-cleanup', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoRenderCleanupSchema, req.body ?? {});
  const { cleanupRenders } = await import('../../services/musicVideo/render/renderCleanup.js');
  res.json(await cleanupRenders(req.params.id, input, { decode: true }));
}));

// Read-only: in-flight scene frame/clip renders (#10154) for page reload recovery.
// `?include=failed` adds the archive's failed/canceled renders so the Renders strip survives a reload (#24583).
router.get('/:id/scene-jobs', asyncHandler(async (req, res) => {
  const { include } = validateRequest(musicVideoSceneJobsQuerySchema, req.query);
  const project = include === 'failed' ? await getProject(req.params.id) : null;
  const isCollectable = (job) => Boolean(project) && collectableClip(project, job.params.musicVideo.sceneId)?.id === job.id;
  res.json({ jobs: listInFlightSceneJobs(req.params.id), ...(include === 'failed' ? { failed: listFailedSceneJobs(req.params.id, isCollectable) } : {}) });
}));

// Cancel only this project's queued renders (running ones finish); the Render Queue's bulk cancel is per kind across projects.
router.post('/:id/scene-jobs/cancel-queued', asyncHandler(async (req, res) => {
  await requireProject(req.params.id);
  res.json(await cancelQueuedSceneJobs(req.params.id));
}));

// Re-queue this project's failed renders exactly as they ran; a shot with a newer take is skipped.
router.post('/:id/scene-jobs/retry-failed', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  res.json(await retryFailedSceneJobs(project));
}));

// SSE progress stream and cancel for a render job.
router.get('/render/:jobId/events', (req, res) => {
  const ok = attachRenderSseClient(req.params.jobId, res);
  if (!ok) throw new ServerError('Render job not found or expired', { status: 404, code: 'NOT_FOUND' });
});

router.post('/render/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelRender(req.params.jobId), { notFoundMessage: 'Final render job not found' }));
});

// Code-rendered style (#9076): document reads never call a provider; generate/regenerate require this click.
router.get('/:id/code/document', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  if (project.composition?.mode !== 'code') {
    throw new ServerError('Switch the render style to Code-rendered first', { status: 409, code: 'NOT_CODE_MODE' });
  }
  res.json(prepareCodeRender(project));
}));

router.post('/:id/code/generate', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoCodeGenerateSchema, req.body || {});
  res.json(await generateMusicVideoCode(req.params.id, { ...body, startedBy: DIRECTOR_STARTED }));
}));

router.post('/:id/code/sections/:sectionId/regenerate', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoCodeGenerateSchema, req.body || {});
  res.json(await regenerateMusicVideoCodeSection(req.params.id, req.params.sectionId, { ...body, startedBy: DIRECTOR_STARTED }));
}));

// --- External-asset handoff (#8965, #8978) ---
// Export per-scene prompts + reference files for external tools and import generated assets.
router.get('/:id/handoff', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  res.json(buildHandoffManifest(project));
}));

router.get('/:id/handoff/bundle', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const { zip } = await buildHandoffBundle(project);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="music-video-${project.id}-handoff.zip"`);
  res.send(zip);
}));

// Associate already-uploaded assets with scenes; unmatched or missing assets land in `skipped`.
router.post('/:id/handoff/import', asyncHandler(async (req, res) => {
  const { provider, items } = validateRequest(musicVideoHandoffImportSchema, req.body);
  const project = await requireProject(req.params.id);
  const sceneIds = new Set((project.scenes || []).map((scene) => scene.sceneId));
  const accepted = [];
  const skipped = [];
  for (const item of items) {
    const sceneId = item.sceneId || matchSceneByFileTag(project.scenes, item.originalName);
    const skip = (reason) => skipped.push({ assetId: item.assetId, originalName: item.originalName ?? null, reason });
    if (!sceneId || !sceneIds.has(sceneId)) { skip('no-matching-scene'); continue; }
    if (!musicVideoTakeInputSchema.safeParse({ kind: item.kind, assetId: item.assetId }).success
      || !(await takeAssetExists(item.kind, item.assetId))) { skip('asset-not-found'); continue; }
    accepted.push({ sceneId, kind: item.kind, assetId: item.assetId, source: 'imported', provider, originalName: item.originalName, use: item.use });
  }
  if (accepted.length === 0) {
    return res.json({ project, imported: [], skipped });
  }
  const { project: next, appended } = await appendTakesAcrossScenes(project.id, accepted);
  res.json({
    project: next,
    imported: appended.map(({ sceneId, take }) => ({ sceneId, takeId: take.takeId, kind: take.kind, assetId: take.assetId, originalName: take.originalName })),
    skipped,
  });
}));

export default router;

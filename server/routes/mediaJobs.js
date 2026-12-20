/**
 * Media Job Queue Routes — read + cancel access to the unified image/video
 * render queue. The actual enqueueing happens in /api/video-gen and
 * /api/image-gen routes; this surface lets the UI show what's pending and
 * cancel something without going through provider-specific endpoints.
 */

import { requestHasHostControl, requestHasOperatorHostControl } from '../lib/requestOrigin.js';
import { Router } from '../lib/http/index.js';
import { buildRetryJob } from '../services/mediaJobRetry/retryJob.js';
import {
  promptFromMediaSchema,
  nativeVideoPromptFromMediaSchema,
  resumeHoldParamsSchema,
  resumeHoldBodySchema,
  retryBodySchema,
  clearFailedCanceledSchema,
  videoHoldsQuerySchema,
  jobParamsSchema,
  createMediaJobQueueSchemas,
} from '../lib/mediaJobsValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import { listJobs, listQueueJobs, getJob, cancelJob, cancelQueuedJobs, enqueueJob, removeArchivedJob, removeFailedCanceledJobs, runJobNow, bypassGpuQuietHours, listVideoHolds, resumeVideoHold, JOB_KINDS, JOB_STATUSES, MEDIA_QUEUE_SHUTTING_DOWN } from '../services/mediaJobQueue/index.js';
import { refineMediaPrompt } from '../services/mediaPromptRefiner.js';
import { saveMediaPromptExamination, listMediaPromptExaminations, getMediaPromptExamination } from '../services/mediaPromptHistory.js';
import { promptFromMedia, promptFromNativeVideo } from '../services/mediaPromptFromMedia.js';
import { sanitizeJob } from '../services/mediaJobQueue/sanitizeJob.js';
import { isRemoteMediaJob } from '../services/mediaJobQueue/remoteMediaJob.js';
import { IMAGE_GEN_MODE, VIDEO_GEN_MODE } from '../lib/generationModes.js';

const { listQuerySchema, refinePromptSchema, queueQuerySchema, cancelQueuedSchema } = createMediaJobQueueSchemas(JOB_KINDS, JOB_STATUSES);

const router = Router();

function presentJob(req, job) {
  if (job.kind !== 'daw-bounce' || requestHasHostControl(req)) return sanitizeJob(job);
  // Keep queue position visible while protecting private render details.
  return sanitizeJob({ ...job, result: null, error: null, statusMsg: null });
}

router.get('/', asyncHandler(async (req, res) => {
  const filters = validateRequest(listQuerySchema, req.query);
  // Live jobs preserve `listJobs` order — [running, codexRunning, ...queue] —
  // so the UI reads top-to-bottom as "currently rendering, then next in line"
  // (FIFO). A single timestamp DESC sort puts later-queued jobs ahead of an
  // earlier-started running job and confuses the user.
  // Terminal jobs sort by most-recent finish so the "recent" reel surfaces
  // newest-first; the fallback chain handles canceled-while-queued jobs.
  const jobs = listJobs(filters);
  const live = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
  const terminal = jobs.filter((j) => j.status !== 'queued' && j.status !== 'running');
  terminal.sort((a, b) => {
    const ta = new Date(a.completedAt || a.startedAt || a.queuedAt || 0).getTime();
    const tb = new Date(b.completedAt || b.startedAt || b.queuedAt || 0).getTime();
    return tb - ta;
  });
  res.json([...live, ...terminal].map((job) => presentJob(req, job)));
}));

router.get('/queue', asyncHandler(async (req, res) => {
  const filters = validateRequest(queueQuerySchema, req.query);
  res.json(listQueueJobs(filters).map((job) => presentJob(req, job)));
}));

router.post('/refine-prompt', asyncHandler(async (req, res) => {
  const data = validateRequest(refinePromptSchema, req.body);
  res.json(await refineMediaPrompt(data));
}));

router.get('/prompt-history', asyncHandler(async (req, res) => {
  const { offset } = validateRequest(videoHoldsQuerySchema, req.query);
  res.json(await listMediaPromptExaminations(offset));
}));
router.get('/prompt-history/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(jobParamsSchema, req.params);
  const record = await getMediaPromptExamination(id);
  if (!record) throw new ServerError('Examination not found', { status: 404 });
  res.json(record);
}));

router.post('/prompt-from-media', asyncHandler(async (req, res) => {
  const data = validateRequest(promptFromMediaSchema, req.body);
  const result = await promptFromMedia(data);
  const source = { sourceKind: data.sourceKind, filename: data.filename, videoId: data.videoId };
  const record = await saveMediaPromptExamination(source, result);
  res.json({ ...result, examinationId: record.id });
}));

router.post('/prompt-from-media/native-video', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const data = validateRequest(nativeVideoPromptFromMediaSchema, req.body);
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  if (res.destroyed) abort();
  try {
    const result = await promptFromNativeVideo(data, { signal: controller.signal }).catch((error) => {
      if (controller.signal.aborted) return null;
      throw error;
    });
    if (controller.signal.aborted) return;
    const { sourceKind, filename, videoId } = data;
    const record = await saveMediaPromptExamination({ sourceKind, filename, videoId }, result);
    if (!controller.signal.aborted) res.json({ ...result, examinationId: record.id });
  } finally {
    res.off('close', abort);
  }
}));

router.get('/holds', asyncHandler(async (_req, res) => {
  res.json(listVideoHolds());
}));

router.post('/holds/:holdId/resume', asyncHandler(async (req, res) => {
  const { holdId } = validateRequest(resumeHoldParamsSchema, req.params);
  validateRequest(resumeHoldBodySchema, req.body ?? {});
  if (!await resumeVideoHold(holdId)) {
    throw new ServerError('Hold no longer exists', { status: 404, code: 'NOT_FOUND' });
  }
  res.json({ resumed: true });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const job = getJob(req.params.id);
  if (!job) {
    // Speculative lookups (Pipeline `MediaJobThumb` hydration for old
    // panel/scene jobIds that are past the queue's 24h archive TTL) hit
    // this path constantly. Mark as `warning` so it doesn't surface as a
    // global toast/console.error via useErrorNotifications — the body is
    // unchanged, callers still get a 404 + NOT_FOUND code.
    throw new ServerError('Not found', { status: 404, code: 'NOT_FOUND', severity: 'warning' });
  }
  res.json(presentJob(req, job));
}));

router.post('/:id/cancel', asyncHandler(async (req, res) => {
  const result = await cancelJob(req.params.id);
  if (!result.ok) {
    // Distinguish "no such id" (404) from "exists but already terminal"
    // (409) so consumers can react appropriately — e.g. the UI doesn't
    // need to display "Not found" when the user just clicked Cancel
    // again on a job that already finished.
    const status = result.code === 'ALREADY_TERMINAL' ? 409 : 404;
    throw new ServerError(result.error || 'Cancel failed', { status, code: result.code || 'NOT_FOUND' });
  }
  res.json(result);
}));

router.post('/:id/retry/preview', asyncHandler(async (req, res) => {
  const body = validateRequest(retryBodySchema, req.body ?? {});
  const { kind, params } = await buildRetryJob(getJob(req.params.id), body);
  const { previewRetryModelInput } = await import('../services/mediaJobRetryPreview.js');
  res.json(await previewRetryModelInput(kind, params));
}));

router.post('/:id/retry', asyncHandler(async (req, res) => {
  const job = getJob(req.params.id);
  const body = validateRequest(retryBodySchema, req.body ?? {});
  const { keepArchived, ...retry } = await buildRetryJob(job, body);
  const hasInputEdit = body.params?.prompt !== undefined || body.params?.negativePrompt !== undefined
    || body.params?.model !== undefined || body.params?.modelId !== undefined;
  const mode = retry.params.mode;
  const providerPromptCap = mode === IMAGE_GEN_MODE.RUNWAY
    || (retry.kind === 'video' && [VIDEO_GEN_MODE.FAL, VIDEO_GEN_MODE.HIGGSFIELD, VIDEO_GEN_MODE.REACTOR].includes(mode));
  const higgsfieldImage = retry.kind === 'image' && mode === IMAGE_GEN_MODE.HIGGSFIELD;
  if ((higgsfieldImage || (hasInputEdit && (providerPromptCap || retry.params.quickEdit))) && !isRemoteMediaJob(retry)) {
    const { previewRetryModelInput } = await import('../services/mediaJobRetryPreview.js');
    await previewRetryModelInput(retry.kind, retry.params);
  }
  const result = mode === IMAGE_GEN_MODE.GROK && job.params.grokOperatorRender === true && !retry.params.mindResearch
    && requestHasOperatorHostControl(req) && !isRemoteMediaJob(retry)
    ? await enqueueJob(retry, { grokOperatorRender: true })
    : await enqueueJob(retry);
  // Prior chain attempts keep their only execution evidence under the existing
  // archive retention policy. The new job carries one snapshot, not a ledger.
  if (!keepArchived && !removeArchivedJob(job.id)) {
    console.log(`⚠️ media-job [${job.id.slice(0, 8)}] retry: archive prune found nothing to drop — old row may persist in /api/media-jobs`);
  }
  res.json({ ...result, retriedFrom: job.id });
}));

router.delete('/failed-canceled', asyncHandler(async (req, res) => {
  const { kind, projectId } = validateRequest(clearFailedCanceledSchema, req.query);
  res.json(await removeFailedCanceledJobs({ kind, ...(projectId ? { projectId } : {}) }));
}));

// Delete a terminal job from the failed/canceled archive. Live jobs
// (queued/running) are rejected — those need cancel first. Returns 404 for
// unknown ids so the UI can prune optimistically without worrying about a
// race with another tab pruning the same row.
router.delete('/:id', asyncHandler(async (req, res) => {
  const job = getJob(req.params.id);
  if (!job) throw new ServerError('Not found', { status: 404, code: 'NOT_FOUND' });
  if (job.status === 'queued' || job.status === 'running') {
    throw new ServerError(
      `Job is still ${job.status} — cancel it before deleting`,
      { status: 409, code: 'JOB_NOT_TERMINAL' },
    );
  }
  if (isRemoteMediaJob(job) && job.params?.remotePeerReservation === true) {
    throw new ServerError(
      'This peer render has an uncertain outcome — reconcile the original job before deleting it',
      { status: 409, code: 'JOB_REMOTE_OUTCOME_UNCERTAIN' },
    );
  }
  if (job.result?.topazUncertain === true) throw new ServerError('Check the Topaz request before deleting this job.', { status: 409, code: 'TOPAZ_PENDING' });
  const removed = removeArchivedJob(req.params.id);
  if (!removed) throw new ServerError('Not found', { status: 404, code: 'NOT_FOUND' });
  res.json({ ok: true });
}));

router.post('/:id/bypass-gpu-quiet-hours', asyncHandler(async (req, res) => {
  const { id } = validateRequest(jobParamsSchema, req.params);
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(resumeHoldBodySchema, req.body ?? {});
  res.json(await bypassGpuQuietHours(id));
}));

// Promote a queued Codex job past the lane's parallel limit. GPU jobs are
// rejected — they serialize on the single MLX runtime.
router.post('/:id/run-now', asyncHandler(async (req, res) => {
  const result = runJobNow(req.params.id);
  if (!result.ok) {
    const status = result.code === 'NOT_FOUND' ? 404 : result.code === MEDIA_QUEUE_SHUTTING_DOWN ? 503 : 400;
    throw new ServerError(result.error || 'Run-now failed', { status, code: result.code });
  }
  res.json(result);
}));

// Bulk-cancel every queued job (running jobs are left alone — they need a
// per-id POST to trigger the SIGTERM path). Optional ?kind=image|video filter.
router.post('/cancel-queued', asyncHandler(async (req, res) => {
  const { kind } = validateRequest(cancelQueuedSchema, req.query);
  const result = await cancelQueuedJobs({ kind });
  res.json(result);
}));

export default router;

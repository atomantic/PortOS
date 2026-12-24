/**
 * Re-queue one archived media job with its exact params (plus any overrides).
 * Shared by `POST /api/media-jobs/:id/retry` and the Music Video board's
 * "Retry failed" batch so both take the same provider-cap checks and archive prune.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { GROK_OUTPUT_UNAVAILABLE_CODE, isGrokRestrictedRender } from '../../lib/grok/restrictedVideo.js';
import { buildRetryJob } from './retryJob.js';
import { checkRemoteRequestAgain, enqueueJob, removeArchivedJob } from '../mediaJobQueue/index.js';
import { isRemoteMediaJob } from '../mediaJobQueue/remoteMediaJob.js';
import { IMAGE_GEN_MODE, VIDEO_GEN_MODE } from '../../lib/generationModes.js';

export const CLIP_NOT_COLLECTABLE = 'The paid render can no longer be fetched. Render it again.';

/** `body` is the validated retry body (`{ params?, collectOnly? }`); `collectOnly` refuses instead of rendering at a new charge. A Creative Director scene or plan step that waits for the render gets it. */
export async function retryMediaJob(job, body) {
  const retried = await queueRetry(job, body);
  if (job.owner) {
    const { returnRetriedRender } = await import('../creativeDirector/collectedRender.js');
    await returnRetriedRender(job, retried.jobId);
  }
  return { ...retried, retriedFrom: job.id };
}

async function queueRetry(job, body) {
  // A restricted render this Grok build refused before submitting is refused again on every retry.
  if (job?.errorCode === GROK_OUTPUT_UNAVAILABLE_CODE && isGrokRestrictedRender(job.params)) {
    throw new ServerError('This Grok build cannot save clips for Mind research drafts, so retrying would be refused again. Choose another renderer.',
      { status: 409, code: GROK_OUTPUT_UNAVAILABLE_CODE });
  }
  // Unchanged inputs and an accepted render whose result never arrived: collect it. An edit asks for a new render.
  if (job?.remoteRequest && !Object.values(body.params ?? {}).some((value) => value !== undefined)) {
    const again = await checkRemoteRequestAgain(job.id);
    if (again) return again;
  }
  if (body.collectOnly) throw new ServerError(CLIP_NOT_COLLECTABLE, { status: 409, code: 'CLIP_NOT_COLLECTABLE' });
  const { keepArchived, ...retry } = await buildRetryJob(job, body);
  if (job.params?.musicVideo?.projectId) {
    const { assertMusicVideoRetryCurrent } = await import('../musicVideo/submissionGuards.js');
    await assertMusicVideoRetryCurrent(job);
  }
  const hasInputEdit = body.params?.prompt !== undefined || body.params?.negativePrompt !== undefined
    || body.params?.model !== undefined || body.params?.modelId !== undefined;
  const mode = retry.params.mode;
  const providerPromptCap = mode === IMAGE_GEN_MODE.RUNWAY
    || (retry.kind === 'video' && [VIDEO_GEN_MODE.FAL, VIDEO_GEN_MODE.HIGGSFIELD, VIDEO_GEN_MODE.VIVIX, VIDEO_GEN_MODE.REACTOR].includes(mode));
  const higgsfieldImage = retry.kind === 'image' && mode === IMAGE_GEN_MODE.HIGGSFIELD;
  if ((higgsfieldImage || (hasInputEdit && (providerPromptCap || retry.params.quickEdit))) && !isRemoteMediaJob(retry)) {
    const { previewRetryModelInput } = await import('../mediaJobRetryPreview.js');
    await previewRetryModelInput(retry.kind, retry.params);
  }
  const result = await enqueueJob(retry);
  // Prior chain attempts keep their only execution evidence under the existing
  // archive retention policy. The new job carries one snapshot, not a ledger.
  if (!keepArchived && !removeArchivedJob(job.id)) {
    console.log(`⚠️ media-job [${job.id.slice(0, 8)}] retry: archive prune found nothing to drop — old row may persist in /api/media-jobs`);
  }
  return result;
}

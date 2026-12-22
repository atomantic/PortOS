/**
 * Re-queue one archived media job with its exact params (plus any overrides).
 * Shared by `POST /api/media-jobs/:id/retry` and the Music Video board's
 * "Retry failed" batch so both take the same provider-cap checks, operator-render
 * handling and archive prune.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { GROK_OUTPUT_UNAVAILABLE_CODE } from '../../lib/grok/restrictedVideo.js';
import { buildRetryJob } from './retryJob.js';
import { enqueueJob, removeArchivedJob } from '../mediaJobQueue/index.js';
import { isRemoteMediaJob } from '../mediaJobQueue/remoteMediaJob.js';
import { IMAGE_GEN_MODE, VIDEO_GEN_MODE } from '../../lib/generationModes.js';

/** `body` is the validated retry body (`{ params? }`); `operatorHostControl` is the caller's host-control state. */
export async function retryMediaJob(job, body, { operatorHostControl = false } = {}) {
  // A job this Grok build refused before submitting is refused again on every unattended retry.
  if (job?.errorCode === GROK_OUTPUT_UNAVAILABLE_CODE && !(operatorHostControl && job.params?.grokOperatorRender === true)) {
    throw new ServerError('This Grok build cannot save clips for unattended runs, so retrying would be refused again. Render it from the board, or choose another route.',
      { status: 409, code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE' });
  }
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
  const result = mode === IMAGE_GEN_MODE.GROK && job.params.grokOperatorRender === true && !retry.params.mindResearch
    && operatorHostControl && !isRemoteMediaJob(retry)
    ? await enqueueJob(retry, { grokOperatorRender: true })
    : await enqueueJob(retry);
  // Prior chain attempts keep their only execution evidence under the existing
  // archive retention policy. The new job carries one snapshot, not a ledger.
  if (!keepArchived && !removeArchivedJob(job.id)) {
    console.log(`⚠️ media-job [${job.id.slice(0, 8)}] retry: archive prune found nothing to drop — old row may persist in /api/media-jobs`);
  }
  return { ...result, retriedFrom: job.id };
}

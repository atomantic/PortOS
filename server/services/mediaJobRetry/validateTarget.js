// Validate merged retry settings and resolve the target model's canvas and continuation.
import { planDirectTextVideoCanvas } from '../../lib/mediaModels/videoCanvas.js';
import { VIDEO_RETRY_BOUNDS_SCHEMA, IMAGE_RETRY_BOUNDS_SCHEMA } from '../../lib/mediaJobsValidation.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isRemoteMediaJob } from '../mediaJobQueue/remoteMediaJob.js';
import { hostedVideoRetryValidator } from '../videoGen/hostedSubmission.js';
import { refineImagePixelCap, PIXEL_CAP_MESSAGE } from '../../lib/sharedSchemas.js';
import { mediaJobExecutionLane } from '../../lib/generationModes.js';
import { LOCAL_IMAGEGEN_DEFAULT_MODEL } from '../../lib/image/imageGenCapabilities.js';
import { assertLocalImageModelInputs } from '../../lib/localImageModelInputs.js';
import { resolveContinuityRequest } from '../../lib/video/videoContinuity.js';

function validateRetryBounds(job, params, rawOverrides) {
  if (job.kind === 'video') {
    const bounds = VIDEO_RETRY_BOUNDS_SCHEMA.safeParse(rawOverrides);
    if (!bounds.success) throw new ServerError('Video retry settings are outside the supported range', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (job.kind === 'image') {
    const bounds = IMAGE_RETRY_BOUNDS_SCHEMA.safeParse(rawOverrides);
    if (!bounds.success) throw new ServerError('Image retry size is outside the supported range', { status: 400, code: 'VALIDATION_ERROR' });
    if ((rawOverrides.width !== undefined || rawOverrides.height !== undefined) && !refineImagePixelCap(params)) {
      throw new ServerError(PIXEL_CAP_MESSAGE, { status: 400, code: 'VALIDATION_ERROR' });
    }
  }
}

export async function validateRetryTarget(job, params, rawOverrides) {
  validateRetryBounds(job, params, rawOverrides);
  for (const key of ['seed', 'steps', 'guidanceScale', 'imageStrength', 'i2vReferenceMode', 'speedProfileId', 'streamingMode', 'a2vLoraStageStrengths']) {
    if (rawOverrides[key] === null) delete params[key];
  }
  if (job.kind === 'image' && mediaJobExecutionLane({ kind: job.kind, mode: params.mode, remote: isRemoteMediaJob(job) }) === 'gpu') {
    const { getImageModels } = await import('../../lib/mediaModels.js');
    const localInputs = params.reviewedReferenceRequest ? { ...params, ...params.reviewedReferenceRequest } : params;
    const modelId = localInputs.modelId === undefined ? LOCAL_IMAGEGEN_DEFAULT_MODEL : localInputs.modelId;
    assertLocalImageModelInputs(getImageModels().find(model => model.id === modelId), localInputs);
  }
  if (rawOverrides.chunks === 1) delete params.chunkPrompts;
  // Hosted video jobs (grok / fal / reactor) use `mode` as the cloud-dispatch
  // discriminator, not the local semantic mode prepareParams validates, and their
  // params carry provider fields (a fal model id, Reactor seconds) the local model
  // catalog cannot resolve. Each declared backend validates its own retry
  // (hostedSubmission.js); only local jobs reach the local validator.
  if (job.kind === 'video') {
    const validateHostedRetry = hostedVideoRetryValidator(params.mode);
    if (validateHostedRetry) validateHostedRetry(params);
    else {
      const { validateVideoRetryParams } = await import('../videoGen/prepareParams.js');
      const model = await validateVideoRetryParams(params);
      if (params.localVideoCanvas !== undefined) params.localVideoCanvas = planDirectTextVideoCanvas(model, params);
      delete params.continuation;
      if (Number(params.chunks || 1) > 1 || params.continuityStrategy != null) {
        params.continuation = resolveContinuityRequest({ model,
          continuityStrategy: params.continuityStrategy, contextFrames: params.contextFrames });
      }
    }
  }
}

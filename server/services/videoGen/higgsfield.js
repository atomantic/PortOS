/**
 * Video Gen — Higgsfield developer API provider.
 *
 * Same job-map/SSE contract as `videoGen/fal.js` (cloud lane, no local child
 * process). The chosen family's text, image or reference endpoint is picked by
 * `lib/higgsfieldVideoModels.js` from the inputs; local frames are uploaded to
 * Higgsfield first because the API only reads public URLs. The MP4 goes through
 * the shared `finalizeGeneratedVideo`, like every other backend.
 *
 * Money: every submit is billed, and Higgsfield can only cancel a request that
 * has not started. The key is resolved from live settings at dispatch and
 * never rides in persisted queue params.
 */

import { basename } from 'node:path';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, HIGGSFIELD_FRAME_ROLE_LINE, buildHiggsfieldVideoRequest, getHiggsfieldVideoModel } from '../../lib/higgsfieldVideoModels.js';
import { CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import { createHostedVideoJobRunner } from './hostedJobRunner.js';
import {
  collectHostedVideoJob, parseRenderTimeoutMs, requireHostedApiKey, runHostedVideoJob, uploadConformedFrame,
} from './hostedVideoPipeline.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import {
  awaitHiggsfieldRequest, cancelHiggsfieldRequest, createHiggsfieldRequestEntry, resolveHiggsfieldApiKey,
  submitHiggsfieldRequest, uploadHiggsfieldFile,
} from '../higgsfieldApi.js';
import { carriedPromptAdditions, promptAddition, sentPromptRecord } from '../../lib/modelInput.js';

const HIGGSFIELD_RENDER_TIMEOUT_MS = parseRenderTimeoutMs(process.env.HIGGSFIELD_VIDEO_TIMEOUT_MS);
const HIGGSFIELD_KEY = {
  resolve: resolveHiggsfieldApiKey,
  code: 'HIGGSFIELD_NOT_CONFIGURED',
  message: 'No Higgsfield credential configured — add it in Settings → Credentials or set HIGGSFIELD_API_KEY',
};

const runner = createHostedVideoJobRunner({ mode: 'higgsfield', provider: 'Higgsfield', cancelRemote: cancelHiggsfieldRequest });
export const { getActiveJob, attachSseClient, cancel, cancelAll } = runner;

/**
 * Dry-run the request with placeholder media before anything is read or paid
 * for: an unsupported input combination or an over-limit prompt refuses here
 * as a 400. Returns the plan and the record of the text Higgsfield receives
 * (#11317); the Video Gen preview calls it with the same inputs.
 */
export function higgsfieldVideoSentPrompt({
  hasImage = false, hasEndImage = false, referenceCount = 0, hasAudio = false, promptAdditions = [], ...spec
}) {
  let planned;
  try {
    planned = buildHiggsfieldVideoRequest({
      ...spec,
      modelId: spec.modelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL,
      audioUrls: hasAudio ? ['pending:audio'] : [],
      imageUrl: hasImage ? 'pending:image' : null,
      endImageUrl: hasEndImage ? 'pending:end-image' : null,
      referenceImageUrls: Array.from({ length: referenceCount }, (_, i) => `pending:reference-${i + 1}`),
    });
  } catch (err) {
    throw new ServerError(err.message, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const record = sentPromptRecord({
    sentPrompt: planned.body.prompt ?? '',
    carried: carriedPromptAdditions({ promptAdditions }),
    added: [
      promptAddition('avoid', 'Negative prompt, sent as "Avoid:"', spec.negativePrompt),
      planned.frameAsReference ? promptAddition('start-frame-role', 'Start frame sent as the first reference', HIGGSFIELD_FRAME_ROLE_LINE) : null,
    ],
  });
  return { planned, record };
}

async function generateVideoPrepared({
  apiKey: providedApiKey, settings, modelId: requestedModelId,
  prompt = '', negativePrompt, duration, aspectRatio, width, height, resolution = null, generateAudio = false, seed = null,
  sourceImagePath = null, lastImagePath = null, referenceImagePaths = [], audioFilePath = null, jobId,
  uploadedTempPath = null, uploadedTempPaths = [], frameAspect = null, promptAdditions = [],
}) {
  await ensureDir(PATHS.videos);
  const renderStartedAtMs = Date.now();
  const modelId = requestedModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL;
  if (!getHiggsfieldVideoModel(modelId)) {
    throw new ServerError(`"${modelId}" is not a Higgsfield video model PortOS offers`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const apiKey = await requireHostedApiKey({ apiKey: providedApiKey, settings }, HIGGSFIELD_KEY);
  const spec = {
    modelId, prompt, negativePrompt, seconds: duration, resolution, width, height, aspectRatio: aspectRatio || frameAspect,
    generateAudio: generateAudio === true, seed,
  };
  const { planned, record: sentRecord } = higgsfieldVideoSentPrompt({
    ...spec, promptAdditions, hasAudio: !!audioFilePath, hasImage: !!sourceImagePath, hasEndImage: !!lastImagePath, referenceCount: referenceImagePaths.length,
  });

  const filename = `${jobId}.mp4`;
  const meta = {
    id: jobId,
    prompt: (prompt || '').trim(),
    negativePrompt: negativePrompt || '',
    modelId: `higgsfield:${planned.endpointId}`,
    duration: planned.seconds,
    ...(planned.body.aspect_ratio ? { aspectRatio: planned.body.aspect_ratio } : {}),
    ...(planned.resolution ? { resolution: planned.resolution } : {}),
    ...(planned.model.audio ? { generateAudio: planned.generateAudio } : {}),
    ...(planned.body.seed != null ? { seed: planned.body.seed } : {}),
    // The list price of this take (higgsfieldVideoClipQuote), or null for an unlisted tier.
    estimatedCostUsd: planned.estimatedCostUsd,
    ...sentRecord,
    // Which endpoint family carried the take (text / image / reference), so a take can be explained after the fact.
    higgsfieldRoute: planned.route,
    ...(planned.frameAsReference ? { startFrameAsReference: true } : {}),
    ...(planned.silentNotice ? { notice: planned.silentNotice } : {}),
    filename,
    createdAt: new Date().toISOString(),
    mode: sourceImagePath ? 'image' : 'text',
    ...(sourceImagePath ? { sourceImageFile: basename(sourceImagePath) } : {}),
    ...(lastImagePath ? { lastImageFile: basename(lastImagePath) } : {}),
    ...(referenceImagePaths.length ? { clipReferenceFiles: referenceImagePaths.map((path) => basename(path)) } : {}),
  };
  return runner.start({
    meta, renderStartedAtMs, logDetail: `${planned.endpointId}${meta.resolution ? ` ${meta.resolution}` : ''} ${planned.seconds}s${meta.estimatedCostUsd != null ? ` ~$${meta.estimatedCostUsd.toFixed(2)}` : ' cost unknown'}`,
    run: (job) => runHiggsfieldVideo(job, jobId, {
      apiKey, spec, sourceImagePath, lastImagePath, referenceImagePaths, audioFilePath, meta,
      uploadedTempPath, uploadedTempPaths, frameAspect,
    }),
  });
}

function runHiggsfieldVideo(job, _jobId, {
  apiKey, spec, sourceImagePath, lastImagePath, referenceImagePaths, audioFilePath, meta,
  uploadedTempPath = null, uploadedTempPaths = [], frameAspect = null,
}) {
  return runHostedVideoJob(job, {
    runner, entry: createHiggsfieldRequestEntry(apiKey), meta,
    // A frame-anchored take drops the song upload below, but a staged song under data/uploads still needs its cleanup.
    uploadedTempPath, uploadedTempPaths: [...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : []), ...(sourceImagePath && audioFilePath ? [audioFilePath] : [])],
    sourceImagePath, lastImagePath, referenceImagePaths, frameAspect,
    // The catalog renders a frame-anchored take silent, so the song window is not uploaded for it.
    audioFilePath: sourceImagePath ? null : audioFilePath,
    uploadFrame: ({ path, aspect, signal }) => uploadConformedFrame({
      path, aspect, invalidCode: 'HIGGSFIELD_INPUT_INVALID', invalidMessage: 'Higgsfield accepts PNG, JPEG, WebP or GIF frames',
      upload: ({ bytes, contentType }) => uploadHiggsfieldFile({ apiKey, bytes, contentType, signal }),
    }),
    uploadAudio: ({ bytes, signal }) => uploadHiggsfieldFile({ apiKey, bytes, contentType: 'audio/wav', signal }),
    buildRequest: ({ imageUrl, endImageUrl, referenceImageUrls, audioUrls }) => {
      const { endpointId: endpoint, body } = buildHiggsfieldVideoRequest({ ...spec, imageUrl, endImageUrl, referenceImageUrls, audioUrls });
      return { endpoint, body };
    },
    submit: async ({ endpoint, body, signal }) => {
      const { requestId, statusUrl, cancelUrl } = await submitHiggsfieldRequest({ apiKey, endpoint, body, signal });
      return { request: { requestId, statusUrl, cancelUrl }, metaPatch: { higgsfieldRequestId: requestId }, finish: { seed: body.seed ?? null } };
    },
    collect: collectHiggsfieldVideo,
  });
}

/** Wait for an accepted request, then download and publish its clip. */
function collectHiggsfieldVideo(job, run, saved) {
  return collectHostedVideoJob(job, run, saved, {
    runner, timeoutMs: HIGGSFIELD_RENDER_TIMEOUT_MS, downloadLabel: 'Higgsfield video',
    poll: ({ entry, ...opts }) => awaitHiggsfieldRequest({ entry, apiKey: entry.apiKey, statusUrl: entry.statusUrl, kind: 'video', ...opts }),
    statusToPhase: (s) => (s === 'in_progress' ? [CLOUD_RENDER_PHASE.RENDER, 'Rendering…'] : [CLOUD_RENDER_PHASE.SUBMIT, 'Queued at Higgsfield…']),
    onPublished: ({ entry, jobId }) => { void autoDeleteHostedCopy('higgsfield', 'video', jobId, { apiKey: entry.apiKey }); },
  });
}

export const generateVideo = runner.createGenerate({
  prepare: generateVideoPrepared, collect: collectHiggsfieldVideo, openEntry: async (params) => createHiggsfieldRequestEntry(await requireHostedApiKey(params, HIGGSFIELD_KEY)),
});

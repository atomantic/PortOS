/**
 * Video Gen — fal.ai queue REST API provider (#6213).
 *
 * FableLoom already talks to fal.ai's free `minimax-h3-max` web tool through
 * brittle Playwright CDP automation (`services/fableLoom/falVideoAutomation.js`)
 * that breaks on CAPTCHAs, cookie modals, and DOM changes. This module is a
 * first-class MediaGen video backend that instead calls fal.ai's metered
 * queue REST API directly with `FAL_KEY` — no browser required. It mirrors
 * `videoGen/grok.js`'s job-map/SSE contract (cloud lane, no local child
 * process) so `mediaJobQueue` can dispatch to it the same way.
 *
 * Flow: POST the prompt (and an optional base64-encoded source image) to
 * `queue.fal.run/{model}`, poll the returned status URL until COMPLETED, then
 * download the resulting MP4 and hand it to the shared `finalizeGeneratedVideo`
 * helper — same streaming optimization, thumbnail, and history entry as every
 * other video backend.
 *
 * The request body is built per model from the curated catalog
 * (lib/falVideoModels.js): parameter names and wire types differ per family
 * (Hailuo's string "6", H3's integer 5, Veo's "8s", Kling's start_image_url),
 * and a lip-sync route takes no prompt at all. A model id outside the catalog
 * keeps the legacy Hailuo-shaped body so a free-text id still renders; its
 * cost is recorded as unknown.
 */

import { invalidRefinement, sourceIdentity, verifyFalRefinementSource } from './falSourceClip.js';
import { prepareFalExtensionOutput } from './falExtensionOutput.js';
export { verifyFalRefinementSource } from './falSourceClip.js';
import { storyboardGuidanceMeta } from './storyboardGuidance.js';
import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { ensureDir, PATHS, resolveImageInputPath } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import {
  FAL_DEFAULT_IMAGE_VIDEO_MODEL,
  FAL_DEFAULT_TEXT_VIDEO_MODEL,
  buildFalVideoRequest,
  falPromptExpansionAddition,
  falPromptExpansionMode,
  falHearsAudioReference,
  getFalVideoModel,
} from '../../lib/falVideoModels.js';
import { probeVideoDuration, stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { videoGenEvents } from './events.js';
import { emitCloudRenderStatus, CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import { createHostedVideoJobRunner } from './hostedJobRunner.js';
import { getSettings } from '../settings.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import { nearestAspectRatio } from '../imageGen/modes.js';
import { frameDataUriAtAspect } from './falFrameAspect.js';
import {
  FAL_QUEUE_BASE, awaitFalCompletion, cancelFalRequest, createFalRequestEntry, fileToDataUri, hostFalDataUri,
  readCompletedFalResult, resolveFalApiKey, submitFalRequest,
} from '../falQueue.js';
import { carriedPromptAdditions, promptAddition, sentPromptRecord } from '../../lib/modelInput.js';
import { falClipReferenceAddition, falReferenceImageName, falReferenceTokenFindings, storyboardGuidanceAddition, storyboardGuidanceText } from '../../lib/storyboard/storyboardGuidance.js';

// The queue transport (submit / poll / retrieve / cancel) is shared with the
// fal.ai image backend in `services/falQueue.js`. Re-exported so existing
// importers of the key resolver and base URL keep their path.
export { FAL_QUEUE_BASE, resolveFalApiKey };

// The aspect_ratio set the LEGACY body sends for a model outside the curated
// catalog — matches the free-tool automation's FAL_ASPECT_RATIOS
// (services/fableLoom/falVideoAutomation.js). Curated models carry their own
// aspect rules (or none: an image-to-video canvas follows its start frame).
export const FAL_ASPECT_RATIOS = Object.freeze(['16:9', '9:16', '1:1']);
export const deriveAspectRatio = (width, height) => nearestAspectRatio(width, height, FAL_ASPECT_RATIOS);

// The defaults when a request names no model, one text-first and one
// image-first (MiniMax Hailuo-02 standard) — owned by the catalog.
export const FAL_DEFAULT_TEXT_MODEL = FAL_DEFAULT_TEXT_VIDEO_MODEL;
export const FAL_DEFAULT_IMAGE_MODEL = FAL_DEFAULT_IMAGE_VIDEO_MODEL;

// Bounds completed-result retrieval, backoff, and the WHOLE download — headers and every byte of the video — now that
// `fetchWithTimeout` holds its deadline through body consumption. It used to
// bound only the headers, which left the multi-MB transfer itself with no
// ceiling: a stalled body pinned the media job in `running` until the queue
// watchdog reaped it 30 minutes later. Ten minutes is far more than a finished
// render takes to transfer and still well inside that watchdog.
const FAL_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
// A cloud queue render can sit behind other tenants' jobs before it starts —
// generously bounded, same order of magnitude as grok's image-first cap.
const FAL_RENDER_TIMEOUT_MS = (() => {
  const n = Number(process.env.FAL_VIDEO_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 20 * 60 * 1000;
})();

const runner = createHostedVideoJobRunner({ mode: 'fal', provider: 'fal.ai', logName: 'fal', cancelRemote: cancelFalRequest });
export const { getActiveJob, attachSseClient, cancel, cancelAll } = runner;

// Legacy source-audio body for a lip-sync model id outside the catalog; the
// curated MiniMax H3 lip-sync route (#8977) builds through the catalog, which
// also sends its output resolution. Neither takes a prompt, duration or aspect
// ratio — output length follows the submitted audio.
function buildLipSyncRequestBody({ imageDataUri, audioDataUri, enableTranscription }) {
  return {
    image_url: imageDataUri,
    audio_url: audioDataUri,
    ...(enableTranscription ? { enable_transcription: true } : {}),
  };
}

// Legacy Hailuo-shaped body for a model id outside the curated catalog.
function buildRequestBody({ prompt, negativePrompt, duration, aspectRatio, imageDataUri }) {
  // fal.ai's queue REST API has no dedicated negative-prompt field for these
  // models — fold it into the prompt as an "Avoid:" clause, same fallback
  // grok.js uses for a provider that lacks a native field.
  const avoid = negativePrompt?.trim() ? `\nAvoid: ${negativePrompt.trim()}` : '';
  const body = { prompt: `${prompt.trim()}${avoid}` };
  if (duration) body.duration = String(duration);
  if (aspectRatio) body.aspect_ratio = aspectRatio;
  if (imageDataUri) body.image_url = imageDataUri;
  return body;
}

/**
 * Dry-run the curated request body with placeholder media before anything is
 * read or paid for: a missing required input or an over-cap prompt refuses here
 * as a 400, and the plan carries the coerced length, resolution and estimate the
 * history records. Returns the plan with the record of the text fal receives
 * (#11317); the Video Gen form's preview calls it with the same inputs.
 */
export function falVideoSentPrompt({ hasImage = false, hasVideo = false, hasEndImage = false, hasAudio = false, guidanceReferences = null, referenceCount = 0, clipReferenceLabels = null, promptAdditions = [], ...spec }) {
  const modelId = spec.modelId || (hasImage ? FAL_DEFAULT_IMAGE_MODEL : FAL_DEFAULT_TEXT_MODEL);
  const { negativePrompt } = spec;
  // A storyboard-guided render (`guidanceReferences`: how many reference images
  // join the panel) sends the panel as reference 1, never as a start frame, and
  // names each reference's role after the director's text.
  const guidance = guidanceReferences == null ? null : falStoryboardGuidance(getFalVideoModel(modelId), guidanceReferences);
  const clipReferences = clipReferenceLabels == null ? null
    : falClipReferenceAddition(getFalVideoModel(modelId), clipReferenceLabels, { hasImage, prompt: spec.prompt || '' });
  const prompt = guidance || clipReferences
    ? [spec.prompt?.trim(), guidance?.addition.text, clipReferences?.text].filter(Boolean).join('\n') : (spec.prompt ?? '');
  // A reference model hears the audio as a prompt-named reference ("Audio 1").
  const audioAsReference = hasAudio && falHearsAudioReference(getFalVideoModel(modelId));
  let planned = null;
  try {
    planned = buildFalVideoRequest({
      ...spec, modelId, prompt,
      // A sequence take (#14241) sends one frame per shot, named in its prompt as Image n.
      ...(guidance ? { referenceImageUrls: guidance.placeholders }
        : referenceCount > 0 ? { referenceImageUrls: Array.from({ length: referenceCount }, (_, i) => `pending:reference-${i + 1}`) } : {}),
      imageUrl: hasImage ? 'pending:image' : null,
      videoUrl: hasVideo ? 'pending:video' : null,
      endImageUrl: hasEndImage ? 'pending:end-image' : null,
      audioUrl: hasAudio && !audioAsReference ? 'pending:audio' : null,
      referenceAudioUrls: audioAsReference ? ['pending:audio'] : [],
    });
  } catch (err) {
    if (err?.code !== 'FAL_MODEL_INPUT') throw err;
    throw new ServerError(err.message, { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (hasEndImage && !planned) {
    throw new ServerError('End frames require a fal.ai model with catalogued end-frame support', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // Explicit @ImageN tokens must name an image the planned request really sends, in its order.
  const inputFindings = planned ? falReferenceTokenFindings(planned.model, planned.body.prompt ?? prompt,
    falPlannedImageInputs({ planned, hasImage, guidance, clipReferenceLabels, referenceCount })) : [];
  // The text fal receives: a negative prompt the model has no field for rides folded in as "Avoid:".
  const record = sentPromptRecord({
    sentPrompt: planned ? (planned.body.prompt ?? '') : buildRequestBody({ prompt, negativePrompt }).prompt,
    sentNegativePrompt: planned?.body.negative_prompt ?? null,
    carried: carriedPromptAdditions({ promptAdditions }),
    added: [
      planned?.directionAddition,
      guidance?.addition ?? null,
      clipReferences,
      falPromptExpansionAddition(falPromptExpansionMode(planned?.model, spec.promptExpansion)),
      (!planned || planned.model.negativePrompt === 'fold') && planned?.model.prompt !== 'none'
      ? promptAddition('avoid', 'Negative prompt, sent as "Avoid:"', negativePrompt) : null],
  });
  return { planned, record: inputFindings.length ? { ...record, inputFindings } : record, prompt, inputFindings };
}

// The images the planned request sends, in order, named for the director.
function falPlannedImageInputs({ planned, hasImage, guidance, clipReferenceLabels, referenceCount }) {
  const list = planned.body[planned.model.referenceImages?.param];
  if (!Array.isArray(list)) return [];
  const looseStart = hasImage && !planned.model.image;
  const labels = [
    ...(looseStart ? [{ label: 'start frame', role: 'start' }] : []),
    ...(guidance ? [{ label: 'storyboard panel', role: 'guidance' }] : []),
    ...(clipReferenceLabels || []).map((ref) => ({ label: String(ref.label || ref.role || 'reference'), role: 'reference' })),
  ];
  return list.map((_, i) => labels[i] ?? { label: `reference ${i + 1}`, role: 'reference' });
}

// The panel is @Image1 / "Image 1"; the references follow it in order.
function falStoryboardGuidance(model, referenceCount) {
  const names = Array.from({ length: referenceCount + 1 }, (_, i) => falReferenceImageName(model, i));
  return {
    placeholders: names.map((_, i) => `pending:guidance-${i}`),
    addition: storyboardGuidanceAddition(storyboardGuidanceText({ guidance: names[0], references: names.slice(1) })),
  };
}

async function verifyFalRefinementImages(paths, model) {
  if (paths.length > model.referenceImages.max) {
    throw invalidRefinement(`${model.label} allows up to ${model.referenceImages.max} reference images.`);
  }
  for (const path of paths) {
    const resolved = resolveImageInputPath(path);
    const information = resolved && resolved === path ? await lstat(resolved).catch(() => null) : null;
    if (!information?.isFile() || !/\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif)$/i.test(path)) {
      throw invalidRefinement('A selected reference is missing or is not a supported local image.');
    }
    if (!information.size || information.size > model.clipRefinement.maxImageBytes) {
      throw invalidRefinement(`${model.label} reference images must be no larger than ${model.clipRefinement.maxImageMb} MB each.`);
    }
  }
}

async function validateFalRenderInputs({
  modelId: requestedModelId, sourceImagePath, sourceVideoPath, extension, refinement,
  castReferences = [], prompt, audioFilePath,
}) {
  const modelId = requestedModelId || (sourceImagePath ? FAL_DEFAULT_IMAGE_MODEL : FAL_DEFAULT_TEXT_MODEL);
  const catalogModel = getFalVideoModel(modelId);
  const editing = Boolean(refinement);
  const editReferencePaths = editing ? castReferences.map((ref) => ref?.path) : [];
  let editSource = null;
  if (extension) {
    if (!catalogModel?.bidirectionalExtension || !['before', 'after'].includes(extension.direction) || editing) {
      throw invalidRefinement('This model cannot extend the source clip in that direction.');
    }
    editSource = await verifyFalRefinementSource(sourceVideoPath, { sourceFilename: extension.sourceFilename, modelId, extensionDirection: extension.direction });
    if (editSource.identity !== extension.sourceIdentity) throw invalidRefinement('The selected source clip changed after the extension was queued.');
  }
  if (editing) {
    if (!catalogModel?.clipRefinement) throw invalidRefinement('Choose a fal.ai model that supports clip refinement.');
    editSource = await verifyFalRefinementSource(sourceVideoPath, { ...refinement, modelId });
    await verifyFalRefinementImages(editReferencePaths, catalogModel);
  }
  // A lip-sync route has no prompt field at all — the frame and the song slice
  // are the whole request — so only a prompted model (or an uncurated id, whose
  // legacy body always carries one) requires it.
  const promptRequired = catalogModel ? catalogModel.prompt === 'required' : !audioFilePath;
  if (promptRequired && !prompt?.trim()) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // A lip-sync or audio-to-video render conditions a reference frame on
  // source audio; either input alone is not a request this route can honor.
  if (audioFilePath && !sourceImagePath) {
    throw new ServerError('A fal.ai source-audio render needs a reference frame', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return { modelId, catalogModel, editing, editReferencePaths, editSource };
}

async function requireFalApiKey({ settings, apiKey: providedApiKey }) {
  // The queue only persists the resolved provider CONFIG a job needs (mirrors
  // grokPath on the grok lane) — never a secret — so the key is re-resolved
  // from live settings here, exactly like mediaJobQueue's own pythonPath
  // re-resolution on every dispatch, rather than threaded through job.params
  // where it would sit in plaintext in media-jobs.json.
  const effectiveSettings = settings || (providedApiKey ? null : await getSettings().catch(() => null));
  const apiKey = providedApiKey || resolveFalApiKey(effectiveSettings);
  if (!apiKey) {
    throw new ServerError('No fal.ai API key configured — set it in Settings → Credentials or the FAL_KEY env var', { status: 400, code: 'FAL_NOT_CONFIGURED' });
  }
  return apiKey;
}

async function resolveFalRequestPlan({
  prompt = '', negativePrompt, duration, aspectRatio, width, height, resolution = null,
  sourceImagePath, sourceVideoPath, lastImagePath, audioFilePath, shotInstruction, generateAudio,
  lipSync, extension, musicVideo, guidanceImagePath, referenceImagePaths = [], promptAdditions, clipReferenceLabels,
}, { modelId, catalogModel, editing, editSource, editReferencePaths }) {
  // An explicit aspectRatio always wins (e.g. FableLoom's visualConditioning
  // render parameters); otherwise derive the nearest fal-supported ratio from
  // the request's width/height, same as grok's deriveAspectRatio. Legacy body
  // only — a curated model resolves its own aspect rule.
  const effectiveAspectRatio = FAL_ASPECT_RATIOS.includes(aspectRatio) ? aspectRatio : deriveAspectRatio(width, height);

  // A source-audio take is billed on its audio length: the shot instruction's
  // planned window, else the staged slice itself.
  const audioSec = audioFilePath
    ? (shotInstruction?.audioWindow?.durationSec || await probeVideoDuration(audioFilePath).catch(() => null))
    : null;
  // A reference model renders a set length, not one that follows its audio: the clip covers the song slice.
  const audioAsReference = !!audioFilePath && falHearsAudioReference(catalogModel);
  const requestSpec = {
    modelId, prompt, negativePrompt, seconds: audioAsReference ? (duration ?? audioSec) : duration, audioSec, aspectRatio, width, height, resolution,
    generateAudio: generateAudio === true, enableTranscription: lipSync?.enableTranscription === true, editing,
    ...(extension ? { extensionDirection: extension.direction, sourceSec: editSource.durationSec, width: editSource.width, height: editSource.height } : {}),
    // A shot card shows the text that is sent, so the provider may not rewrite it.
    ...(musicVideo ? { promptExpansion: 'disabled' } : {}),
  };
  // Without a storyboard panel the references go in as given: a music-video sequence take (#14241).
  const guidanceImages = editing ? editReferencePaths : guidanceImagePath ? [guidanceImagePath, ...referenceImagePaths] : referenceImagePaths;
  const { planned, record: sentRecord, prompt: guidedPrompt, inputFindings } = falVideoSentPrompt({
    ...requestSpec, promptAdditions,
    hasImage: !!sourceImagePath, hasVideo: !!sourceVideoPath, hasEndImage: !!lastImagePath, hasAudio: !!audioFilePath,
    guidanceReferences: guidanceImagePath ? referenceImagePaths.length : null,
    referenceCount: guidanceImagePath ? 0 : guidanceImages.length,
    clipReferenceLabels: guidanceImagePath ? null : clipReferenceLabels,
  });
  if (inputFindings.length) {
    throw new ServerError(inputFindings.map((finding) => finding.message).join(' '),
      { status: 400, code: 'VIDEO_REFERENCE_SLOT_MISSING', context: { inputFindings } });
  }
  // The guided render sends the prompt with its role lines, exactly as the record shows.
  if (guidanceImagePath || clipReferenceLabels != null) requestSpec.prompt = guidedPrompt;
  return { planned, requestSpec, effectiveAspectRatio, guidanceImages, audioAsReference, sentRecord };
}

function falOutputMeta(planned, duration, effectiveAspectRatio) {
  if (!planned) {
    return {
      ...(duration ? { duration } : {}),
      ...(effectiveAspectRatio ? { aspectRatio: effectiveAspectRatio } : {}),
    };
  }
  return {
    ...(planned.seconds != null ? { duration: planned.seconds } : {}),
    ...(planned.body.aspect_ratio ? { aspectRatio: planned.body.aspect_ratio } : {}),
    ...(planned.resolution ? { resolution: planned.resolution } : {}),
    ...(planned.model.audio ? { generateAudio: planned.generateAudio } : {}),
  };
}

function buildFalVideoMeta({
  jobId, prompt, negativePrompt, duration, sourceImagePath, lastImagePath, referenceImagePaths = [], extendedFrom, extendSourceSec,
  extension, refinement, lookAround, guidanceImagePath, clipReferenceLabels, audioFilePath, shotInstruction,
}, { modelId, catalogModel, editing, editReferencePaths }, { planned, effectiveAspectRatio, audioAsReference, sentRecord }) {
  return {
    id: jobId,
    prompt: (prompt || '').trim(),
    negativePrompt: negativePrompt || '',
    modelId: `fal:${modelId}`,
    ...falOutputMeta(planned, duration, effectiveAspectRatio),
    // What PortOS expected this render to cost at fal's list price, or null for
    // an uncurated model — recorded so spend can be audited per clip.
    estimatedCostUsd: planned?.estimatedCostUsd ?? null,
    ...(modelId === 'minimax/h3-max/reference-to-video' && referenceImagePaths.length
      ? { estimatedCostExcludesReferenceInputs: true } : {}),
    ...sentRecord,
    filename: `${jobId}.mp4`,
    createdAt: new Date().toISOString(),
    mode: sourceImagePath ? 'image' : 'text',
    ...(sourceImagePath ? { sourceImageFile: basename(sourceImagePath) } : {}),
    ...(lastImagePath ? { lastImageFile: basename(lastImagePath) } : {}),
    // #16150: the clip this render continues.
    ...(extendedFrom ? { extendedFrom, ...(extendSourceSec ? { extendSourceSec } : {}) } : {}),
    ...(extension ? { extensionDirection: extension.direction } : {}),
    ...(editing ? {
      refinedFrom: refinement.sourceId, clipReferenceFiles: editReferencePaths.map((path) => basename(path)),
      ...(refinement.intent ? { refinementIntent: refinement.intent } : {}),
    } : {}),
    // #16145: a place's look-around clip names its place, motion and main plate (catalogLookAround.js).
    ...(lookAround?.ingredientId ? { lookAround } : {}),
    ...storyboardGuidanceMeta(guidanceImagePath, referenceImagePaths),
    ...(clipReferenceLabels != null && !guidanceImagePath ? { clipReferenceFiles: referenceImagePaths.map((path) => basename(path)) } : {}),
    // A lip-sync take syncs a mouth; an audio-to-video take moves the whole frame to the audio.
    ...(audioFilePath ? (catalogModel?.kind === 'a2v' || audioAsReference ? { audioDriven: true } : { lipSync: true }) : {}),
    ...(shotInstruction?.audioWindow ? { audioWindow: shotInstruction.audioWindow } : {}),
  };
}

async function generateVideoPrepared(params) {
  await ensureDir(PATHS.videos);
  const renderStartedAtMs = Date.now();

  const inputs = await validateFalRenderInputs(params);
  const apiKey = await requireFalApiKey(params);
  const plan = await resolveFalRequestPlan(params, inputs);
  const meta = buildFalVideoMeta(params, inputs, plan);
  const { modelId, editSource } = inputs;
  const { planned, requestSpec, effectiveAspectRatio, guidanceImages } = plan;
  const {
    jobId, prompt = '', negativePrompt, duration, sourceImagePath = null, lastImagePath = null,
    audioFilePath = null, uploadedTempPath = null, uploadedTempPaths = [], lipSync, frameAspect = null, sourceVideoPath = null,
  } = params;
  const costNote = meta.estimatedCostUsd != null ? ` ~$${meta.estimatedCostUsd.toFixed(2)}` : ' cost unknown';
  return runner.start({
    meta, renderStartedAtMs, logDetail: `${modelId}${meta.resolution ? ` ${meta.resolution}` : ''}${costNote}`,
    run: (job) => runFalVideo(job, jobId, {
      apiKey, modelId, prompt, negativePrompt, duration, aspectRatio: effectiveAspectRatio, sourceImagePath, lastImagePath, meta,
      audioFilePath, uploadedTempPath, uploadedTempPaths, enableTranscription: lipSync?.enableTranscription === true,
      requestSpec: planned ? requestSpec : null, frameAspect, guidanceImages, sourceVideoPath, editSource,
    }),
  });
}

// The staged voice clip keeps its upload's extension (a performance slice is always WAV).
function audioMimeType(path) {
  const ext = String(path).toLowerCase().split('.').pop();
  return {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg',
    flac: 'audio/flac', webm: 'audio/webm', aif: 'audio/aiff', aiff: 'audio/aiff',
  }[ext] || 'audio/wav';
}

async function strippedMediaDataUri(sourcePath, { kind, mime, fallbackExt, signal }) {
  const rawExt = extname(sourcePath).toLowerCase();
  const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : fallbackExt;
  const scratchDir = await mkdtemp(join(tmpdir(), `portos-fal-${kind}-`));
  await chmod(scratchDir, 0o700);
  try {
    const outPath = join(scratchDir, `upload${ext}`);
    await stripMediaContainerMetadata(sourcePath, outPath, { kind, signal });
    const bytes = await readFile(outPath, { signal });
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function editSourceDataUri({ path, identity }, signal) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    .catch(() => { throw invalidRefinement('The selected source clip changed before upload.'); });
  let snapshotBuffer;
  try {
    const information = await file.stat();
    if (!information.isFile() || sourceIdentity(information) !== identity) {
      throw invalidRefinement('The selected source clip changed before upload.');
    }
    const buffer = Buffer.alloc(information.size);
    const { bytesRead } = await file.read(buffer, 0, information.size, 0);
    signal.throwIfAborted();
    if (bytesRead !== information.size || sourceIdentity(await file.stat()) !== identity) {
      throw invalidRefinement('The selected source clip changed during upload preparation.');
    }
    snapshotBuffer = buffer;
  } finally {
    await file.close();
  }
  const ext = extname(path).toLowerCase() === '.mov' ? '.mov' : '.mp4';
  const mime = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
  const scratchDir = await mkdtemp(join(tmpdir(), 'portos-fal-edit-'));
  await chmod(scratchDir, 0o700);
  try {
    const snapshotPath = join(scratchDir, `snapshot${ext}`);
    const strippedPath = join(scratchDir, `stripped${ext}`);
    await writeFile(snapshotPath, snapshotBuffer, { mode: 0o600 });
    await stripMediaContainerMetadata(snapshotPath, strippedPath, { kind: 'video', signal });
    const cleanBytes = await readFile(strippedPath, { signal });
    return `data:${mime};base64,${cleanBytes.toString('base64')}`;
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function uploadFalEditInputs(editSource, guidanceImages, host, signal) {
  const videoUrl = await host(await editSourceDataUri(editSource, signal), 'source');
  const referenceImageUrls = [];
  // Reference images can be collectively large. Keep at most one encoded image in memory.
  for (const [index, path] of guidanceImages.entries()) {
    referenceImageUrls.push(await host((await frameDataUriAtAspect(path, null)).dataUri, `reference-${index + 1}`));
  }
  return [null, null, null, videoUrl, ...referenceImageUrls];
}

async function runFalVideo(job, jobId, {
  apiKey, modelId, prompt, negativePrompt, duration, aspectRatio, sourceImagePath, lastImagePath, meta,
  audioFilePath = null, uploadedTempPath = null, uploadedTempPaths = [], enableTranscription = false, requestSpec = null,
  frameAspect = null, guidanceImages = [], sourceVideoPath = null, editSource = null,
}) {
  const run = runner.begin(job, createFalRequestEntry(apiKey), {
    inputs: [uploadedTempPath, audioFilePath, ...(Array.isArray(uploadedTempPaths) ? uploadedTempPaths : [])],
  });
  const { entry, finishFailure, fail, markSubmitted } = run;
  const { signal } = entry.controller;
  try {
    // Canceled while preparing: read, strip and upload nothing.
    if (entry.aborted) return finishFailure('Canceled');
    // A Music Video clip's frames are cropped to its project's aspect, since
    // most routes size the output canvas from the start frame (falFrameAspect.js).
    const frame = sourceImagePath ? await frameDataUriAtAspect(sourceImagePath, frameAspect) : null;
    const endFrame = lastImagePath ? await frameDataUriAtAspect(lastImagePath, frameAspect) : null;
    const imageDataUri = frame?.dataUri ?? null;
    const endImageDataUri = endFrame?.dataUri ?? null;
    for (const [label, fit] of [['start', frame], ['end', endFrame]]) {
      if (fit?.conformed) console.log(`✂️ Cropped fal ${label} frame [${jobId.slice(0, 8)}] ${fit.conformed.from} → ${fit.conformed.to} for ${frameAspect}`);
    }
    if (frame?.conformed || endFrame?.conformed) {
      meta.frameConformed = { aspect: frameAspect, ...(frame?.conformed ? { start: frame.conformed } : {}), ...(endFrame?.conformed ? { end: endFrame.conformed } : {}) };
    }
    const audioDataUri = audioFilePath
      ? await strippedMediaDataUri(audioFilePath, { kind: 'audio', mime: audioMimeType(audioFilePath), fallbackExt: '.wav', signal })
      : null;
    // Most routes read inputs inline; a model that downloads them gets fal-hosted URLs.
    const hosted = getFalVideoModel(modelId)?.hostedInputs === true;
    const host = (dataUri, name) => (hosted && dataUri ? hostFalDataUri({ apiKey, dataUri, fileName: `${jobId}-${name}`, signal }) : dataUri);
    // An extend render continues the source clip, hosted like any other input.
    const extendUrl = async () => sourceVideoPath
      ? host(await strippedMediaDataUri(sourceVideoPath, {
        kind: 'video',
        mime: extname(sourceVideoPath).toLowerCase() === '.mov' ? 'video/quicktime' : 'video/mp4',
        fallbackExt: '.mp4',
        signal,
      }), 'source') : null;
    const [imageUrl, endImageUrl, audioUrl, videoUrl, ...referenceImageUrls] = editSource
      ? await uploadFalEditInputs(editSource, guidanceImages, host, signal)
      : await Promise.all([
        host(imageDataUri, 'start'), host(endImageDataUri, 'end'), host(audioDataUri, 'audio'), extendUrl(),
        // A storyboard panel and its references go in uncropped: none is a frame of the clip.
        ...guidanceImages.map(async (path, i) => host((await frameDataUriAtAspect(path, null)).dataUri, `reference-${i + 1}`)),
      ]);
    const audioInputs = falHearsAudioReference(getFalVideoModel(modelId)) ? { referenceAudioUrls: audioUrl ? [audioUrl] : [] } : { audioUrl };
    const body = requestSpec
      ? buildFalVideoRequest({ ...requestSpec, imageUrl, videoUrl, endImageUrl, ...audioInputs, ...(referenceImageUrls.length ? { referenceImageUrls } : {}) }).body
      : audioFilePath
        ? buildLipSyncRequestBody({ imageDataUri: imageUrl, audioDataUri: audioUrl, enableTranscription })
        : buildRequestBody({ prompt, negativePrompt, duration, aspectRatio, imageDataUri: imageUrl });
    // Cancelled while the inputs were being read: nothing was submitted, so
    // there is nothing to pay for or cancel remotely.
    if (entry.aborted) return finishFailure('Canceled');
    const submitted = await submitFalRequest({ apiKey, modelId, body, signal });
    meta.falRequestId = submitted.request_id;
    const finish = requestSpec?.extensionDirection ? { extension: { source: editSource, direction: requestSpec.extensionDirection } } : {};
    markSubmitted({
      requestId: submitted.request_id, cancelUrl: submitted.cancel_url, statusUrl: submitted.status_url, responseUrl: submitted.response_url,
    }, { meta, finish });
    await collectFalVideo(job, run, { meta, finish });
  } catch (err) {
    // cancelFalRequest no-ops once fal reported COMPLETED/ERROR or before
    // anything was submitted, so this never sends a stray cancel (#8340).
    return fail(err);
  }
}

/** Wait for an accepted request, then download and publish its clip. */
async function collectFalVideo(job, { entry, stageOutput, finishFailure, publish }, { meta, finish: { extension } }) {
  const { id: jobId } = job;
  const { apiKey, controller: { signal } } = entry;
  const polled = await awaitFalCompletion({
    entry, statusUrl: entry.statusUrl, apiKey, deadline: Date.now() + FAL_RENDER_TIMEOUT_MS, timeoutMs: FAL_RENDER_TIMEOUT_MS,
    onPoll: () => videoGenEvents.emit('activity', { generationId: jobId }),
    // fal's own queue maps to SUBMIT rather than to the queued step: the
    // ladder's `queued` is PortOS's local queue, and stepping back to it
    // after the handover would read as the render having lost its place.
    onStatus: (status) => (status === 'IN_PROGRESS'
      ? emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.RENDER, 'Rendering…')
      : emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.SUBMIT, 'Queued at fal.ai…')),
  });
  if (polled.outcome === 'canceled') return finishFailure('Canceled');
  if (polled.outcome === 'failed') return finishFailure(polled.reason);

  const result = await readCompletedFalResult(entry.responseUrl, { apiKey, signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS });
  const outputUrl = result?.video?.url || result?.video_url || result?.output?.video?.url;
  if (typeof outputUrl !== 'string' || !outputUrl.trim()) {
    throw Object.assign(new Error('fal.ai completed but returned no video URL'), { noResult: true });
  }
  emitCloudRenderStatus(job, jobId, CLOUD_RENDER_PHASE.FETCH, 'Downloading video…');
  const buffer = Buffer.from(await readCompletedFalResult(outputUrl, {
    signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS, binary: true, label: 'video download',
  }));
  if (entry.aborted) return finishFailure('Canceled');
  // fal reports no frame count, so the measured length is also what a
  // performance take's edit points index.
  if (extension) {
    const outputPath = await stageOutput();
    await writeFile(outputPath, buffer);
    await prepareFalExtensionOutput(outputPath, { source: extension.source, seconds: meta.duration, direction: extension.direction });
  }
  const published = await publish({
    buffer: extension ? null : buffer, meta,
    onMeasured: (measured) => {
      const expectedSec = meta.audioWindow?.durationSec;
      if (expectedSec && measured.durationSec && measured.durationSec + 0.1 < expectedSec) {
        console.warn(`⚠️ fal source-audio take [${jobId.slice(0, 8)}] delivered ${measured.durationSec.toFixed(2)}s for a ${expectedSec.toFixed(2)}s audio window`);
      }
    },
  });
  if (published) void autoDeleteHostedCopy('fal', 'video', jobId, { apiKey });
}

export const generateVideo = runner.createGenerate({
  prepare: generateVideoPrepared, collect: collectFalVideo, openEntry: async (params) => createFalRequestEntry(await requireFalApiKey(params)),
});

// Test-only handles.
export const _internals = {
  buildRequestBody,
  toDataUri: fileToDataUri,
};

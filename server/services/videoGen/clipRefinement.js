/**
 * Clip refinement (#25120): the preview and submit contract Music Video and Film share for editing a saved take.
 *
 * An editor adapter resolves its own source take, the images it offers and the tag that files the result
 * (`musicVideo` with `selectOnComplete: false`, or `filmShot`), then calls `planClipRefinement`.
 *
 * The plan is computed the same way for a dry run and for a submission, so the preview shows exactly what a
 * submit queues: the source, what is attached, the edit text and the price. A preview uploads and enqueues
 * nothing. A submit re-reads the source and refuses one that changed since the preview (`expectedSourceRevision`).
 */
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { FAL_CLIP_REFINEMENT_MODEL, FAL_KLING_O3_EDIT_MODEL, getFalVideoModel } from '../../lib/falVideoModels.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT, geminiWebSentPromptText } from '../../lib/geminiWebVideo.js';
import { PATHS } from '../../lib/paths.js';
import { isSafeFilename } from '../../lib/pathSafety.js';
import {
  LIGHTING_LOCAL_ALTERNATIVE, LIGHTING_PRESERVATION, composeRefinementPrompt, refinementSourceRange,
} from '../../lib/video/clipRefinementRequest.js';
import { isVideoModeUsable } from './modes.js';

const round4 = (value) => Math.round(value * 1e4) / 1e4;

// `outputAudio`: whether the result can keep the source sound (`optional`), is silent (`none`) or is the provider's choice.
function clipRefinementModels(settings) {
  const kling = getFalVideoModel(FAL_KLING_O3_EDIT_MODEL);
  const fal = getFalVideoModel(FAL_CLIP_REFINEMENT_MODEL);
  const falEnabled = isVideoModeUsable(settings, 'fal');
  return [
    { id: 'gemini', label: GEMINI_OMNI_WEB_MODEL.label, modelId: GEMINI_OMNI_WEB_MODEL.id, limit: GEMINI_WEB_REFINEMENT_REFERENCE_LIMIT,
      maxPromptChars: 5000, enabled: isVideoModeUsable(settings, 'gemini'), videoName: 'the uploaded video', outputAudio: 'provider', billing: 'allowance',
      note: 'Uses your signed-in Gemini account and video allowance. Upload availability can depend on the account and region.' },
    { id: 'fal-kling-o3', label: 'Kling O3 Pro (edit) · fal.ai', modelId: FAL_KLING_O3_EDIT_MODEL, falModelId: FAL_KLING_O3_EDIT_MODEL, limit: kling?.referenceImages?.max ?? 0,
      maxPromptChars: kling?.promptMaxChars ?? 2500, enabled: Boolean(kling?.clipRefinement) && falEnabled, videoName: '@Video1', outputAudio: 'optional',
      billing: 'per-second', perSecondUsd: kling?.pricing?.perSecond ?? null, sourceSec: kling?.clipRefinement ? { min: kling.clipRefinement.minSec, max: kling.clipRefinement.maxSec } : null,
      note: 'Dedicated fal.ai video-to-video edit (~$0.17/s, 3–15s, 720p+). Refer to the clip as @Video1 and optional images as @Image1–@Image4.' },
    { id: 'fal', label: 'Seedance 2.5 · fal.ai', modelId: FAL_CLIP_REFINEMENT_MODEL, falModelId: FAL_CLIP_REFINEMENT_MODEL, limit: fal?.referenceImages?.max ?? 0,
      maxPromptChars: fal?.promptMaxChars ?? 5000, enabled: Boolean(fal?.clipRefinement) && falEnabled, videoName: '@Video1', outputAudio: 'none',
      billing: 'unpriced', sourceSec: fal?.clipRefinement ? { min: fal.clipRefinement.minSec, max: fal.clipRefinement.maxSec } : null,
      note: 'Billable fal.ai video edit at 720p. Use @Video1 and @Image1, @Image2, … to refer to inputs.' },
  ];
}

/** The options payload's view of a model: no internal ids. */
export const presentClipRefinementModels = (settings) => clipRefinementModels(settings)
  .map(({ falModelId: _falModelId, ...model }) => model);

const sourceUnavailable = (message) => new ServerError(message, { status: 422, code: 'CLIP_REFINEMENT_SOURCE_UNAVAILABLE' });

/**
 * A saved video take as a refinement source: its history record's top-level MP4 or MOV, present on this
 * machine. `revision` changes when the history id, the file name or the file itself changes.
 */
export async function refinementSource(clip) {
  const name = clip?.filename;
  if (!isSafeFilename(name, ['.mp4', '.mov'])) {
    throw sourceUnavailable('This take needs a local MP4 or MOV file before it can be edited.');
  }
  const path = join(PATHS.videos, name);
  const file = await lstat(path).catch(() => null);
  if (!file?.isFile() || !file.size) throw new ServerError('The source clip is not available on this machine.', { status: 404, code: 'CLIP_REFINEMENT_SOURCE_UNAVAILABLE' });
  const revision = createHash('sha256').update(`${clip.id}\n${name}\n${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}`).digest('hex').slice(0, 16);
  const durationSec = clip.durationSec ?? clip.duration ?? null;
  return { id: clip.id, filename: name, path, durationSec: Number.isFinite(durationSec) ? durationSec : null, revision };
}

const blocked = (code, message) => ({ code, message });

/**
 * One refinement as a preview shows it and a submit queues it. `loadReferences` (async, called only when images
 * are picked) answers a Map of offered image id → `{ path, label }`; an image that is not offered is refused.
 * `unpricedNeedsAcceptance` makes an unpriced, billed backend wait for `acceptUnpriced`.
 */
export async function planClipRefinement({ settings, source, input, loadReferences, unpricedNeedsAcceptance = false }) {
  const model = clipRefinementModels(settings).find((entry) => entry.id === input.backend);
  if (!model?.enabled) throw new ServerError('Enable the selected video backend in Settings before editing clips.', { status: 409, code: 'VIDEO_BACKEND_UNAVAILABLE' });
  if (input.expectedSourceRevision && input.expectedSourceRevision !== source.revision) {
    throw new ServerError('The source clip changed since the preview. Preview again before submitting.', { status: 409, code: 'CLIP_REFINEMENT_SOURCE_STALE' });
  }
  const intent = input.intent ?? 'free';
  const prompt = composeRefinementPrompt({ ...input, intent }, model);
  if (prompt.length > model.maxPromptChars) {
    throw new ServerError(`${model.label} accepts a prompt of at most ${model.maxPromptChars} characters.`, { status: 422, code: 'CLIP_REFINEMENT_PROMPT_LIMIT' });
  }
  const imageIds = input.referenceImages ?? [];
  if (imageIds.length > model.limit) {
    throw new ServerError(`${model.label} accepts up to ${model.limit} reference images with a clip.`, { status: 422, code: 'CLIP_REFINEMENT_REFERENCE_LIMIT' });
  }
  if (input.includeAudio && model.outputAudio !== 'optional') {
    throw new ServerError(`${model.label} cannot keep the source sound; leave Keep source audio off.`, { status: 422, code: 'CLIP_REFINEMENT_AUDIO_UNSUPPORTED' });
  }
  const offered = imageIds.length ? await loadReferences() : null;
  const castReferences = imageIds.map((id) => {
    const ref = offered.get(id);
    if (!ref) throw new ServerError('A selected image is no longer available for this shot. Reopen Edit clip and pick it again.', { status: 409, code: 'CLIP_REFINEMENT_REFERENCE_UNAVAILABLE' });
    return { id, path: ref.path, label: ref.label || '' };
  });
  // fal checks the take's real length, size and frame rate before anything is uploaded.
  let measured = null;
  if (model.falModelId) {
    const { verifyFalRefinementSource } = await import('./fal.js');
    measured = await verifyFalRefinementSource(source.path, { sourceFilename: source.filename, modelId: model.falModelId });
  }
  const durationSec = Number.isFinite(measured?.durationSec) ? measured.durationSec : source.durationSec;
  const range = refinementSourceRange(input.range, durationSec);
  const estimateUsd = model.billing === 'per-second' && model.perSecondUsd != null && Number.isFinite(durationSec)
    ? round4(durationSec * model.perSecondUsd) : null;
  const blockers = [];
  if (range.narrower && !input.acceptWholeFile) {
    blockers.push(blocked('CLIP_REFINEMENT_WHOLE_FILE', `${model.label} receives the whole clip, not only ${range.requested.startSec}–${range.requested.endSec} s. Trim the take first, or accept sending the whole file.`));
  }
  if (unpricedNeedsAcceptance && model.billing === 'unpriced' && !input.acceptUnpriced) {
    blockers.push(blocked('CLIP_REFINEMENT_PRICE_UNKNOWN', `${model.label} has no list price for this edit. Confirm that you accept an unpriced render.`));
  }
  return {
    model, source, intent, prompt, castReferences, range, durationSec, estimateUsd, blockers,
    lighting: intent === 'lighting' ? input.lighting : null,
    includeAudio: input.includeAudio === true,
    params: {
      mode: model.falModelId ? 'fal' : model.id, prompt, sourceVideoPath: source.path,
      castReferences: castReferences.map(({ path, label }) => ({ path, label })),
      refinement: { sourceId: source.id, sourceFilename: source.filename, intent },
      modelId: model.falModelId || GEMINI_OMNI_WEB_MODEL.id,
      ...(input.includeAudio ? { generateAudio: true } : {}),
    },
  };
}

// The text the provider receives, from the builder its render uses, with placeholders for uploads.
async function sentPrompt(plan) {
  if (!plan.model.falModelId) {
    return { sentPrompt: geminiWebSentPromptText({ prompt: plan.prompt, references: plan.castReferences }).prompt, requestBody: null };
  }
  const { falVideoSentPrompt } = await import('./fal.js');
  const { planned, record } = falVideoSentPrompt({
    modelId: plan.model.falModelId, prompt: plan.prompt, editing: true, hasVideo: true,
    referenceCount: plan.castReferences.length, generateAudio: plan.includeAudio,
  });
  return { sentPrompt: record.sentPrompt, requestBody: planned?.body ?? null };
}

const OUTPUT_AUDIO = {
  optional: (keep) => (keep ? 'The result keeps the source sound.' : 'The result is silent; the source sound is not kept.'),
  none: () => 'The result is silent.',
  provider: () => 'The provider decides whether the result has sound.',
};

/** The dry run: what a submit with the same body would send and cost. Uploads and enqueues nothing. */
export async function clipRefinementPreview(plan) {
  const { model, source, range } = plan;
  const { sentPrompt: effectivePrompt, requestBody } = await sentPrompt(plan);
  const imageName = (index) => (model.falModelId ? `@Image${index + 1}` : `Image ${index + 1}`);
  return {
    dryRun: true,
    intent: plan.intent,
    source: {
      id: source.id, filename: source.filename, revision: source.revision, durationSec: plan.durationSec,
      sentRange: range.sent, requestedRange: range.requested, sendsWholeFile: true,
      audio: 'The whole source file is uploaded, including any sound it carries.',
    },
    backend: {
      id: model.id, label: model.label, modelId: model.modelId, note: model.note,
      capability: { maxPromptChars: model.maxPromptChars, referenceLimit: model.limit, outputAudio: model.outputAudio, sourceSec: model.sourceSec ?? null, videoName: model.videoName },
    },
    attachments: [
      { kind: 'video', role: 'source', name: model.videoName, filename: source.filename },
      ...plan.castReferences.map((ref, index) => ({ kind: 'image', role: 'reference', name: imageName(index), id: ref.id, label: ref.label })),
    ],
    includeAudio: plan.includeAudio,
    outputAudio: OUTPUT_AUDIO[model.outputAudio](plan.includeAudio),
    prompt: plan.prompt,
    effectivePrompt,
    ...(requestBody ? { requestBody } : {}),
    ...(plan.lighting ? {
      lighting: { ...plan.lighting, preserve: LIGHTING_PRESERVATION.map(({ id, label }) => ({ id, label })), localAlternative: LIGHTING_LOCAL_ALTERNATIVE },
    } : {}),
    cost: model.billing === 'allowance'
      ? { estimateUsd: null, priced: false, basis: 'Uses your Gemini account allowance; no per-render price.' }
      : model.billing === 'per-second'
        ? { estimateUsd: plan.estimateUsd, priced: plan.estimateUsd !== null, basis: `${model.label} list price per source second.` }
        : { estimateUsd: null, priced: false, basis: `${model.label} bills input-video tokens; PortOS has no estimate.` },
    blockers: plan.blockers,
  };
}

// The pictures sent, in order: the same words with other references is another edit.
const referencePaths = (params) => JSON.stringify((params.castReferences ?? []).map(({ path }) => path));

const sameRefinement = (job, params, matches) => (job.status === 'queued' || job.status === 'running')
  && job.params?.refinement?.sourceId === params.refinement.sourceId && job.params.prompt === params.prompt
  && job.params.modelId === params.modelId && Boolean(job.params.generateAudio) === Boolean(params.generateAudio)
  && referencePaths(job.params) === referencePaths(params) && matches(job);

/**
 * Queue a planned refinement with its editor's tag. A blocker refuses it (409), as does the same edit of the
 * same source for the same destination already queued or rendering, so a double submit never bills twice.
 */
export async function enqueueClipRefinement(plan, tag, { matchesDestination }) {
  const [first] = plan.blockers;
  if (first) throw new ServerError(first.message, { status: 409, code: first.code });
  const { enqueueJob, listJobs } = await import('../mediaJobQueue/index.js');
  if (listJobs({ kind: 'video' }).some((job) => sameRefinement(job, plan.params, matchesDestination))) {
    throw new ServerError('This edit of the clip is already queued or rendering.', { status: 409, code: 'CLIP_REFINEMENT_DUPLICATE' });
  }
  const job = await enqueueJob({ kind: 'video', params: { ...plan.params, ...tag } });
  console.log(`🎞️ clip refinement queued ${plan.source.filename} intent=${plan.intent} backend=${plan.model.id}`);
  return job;
}

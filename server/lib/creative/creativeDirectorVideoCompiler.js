/**
 * Pure Video treatment compilation and pinned-backend shot compatibility.
 *
 * `compileVideoArtifact` and `validateVideoShot` — pure timed-shot/source-reference compilation and
 * pinned-backend compatibility shared by Creative Director project mutations and Video execution
 * preflight. Storage, history and approval remain with their existing owners.
 *
 * Shared by project mutations and execution preflight; no storage, dispatch, approval, or
 * revision-history mutation belongs here. Inputs have already passed the treatment/plan schemas; this
 * checks their cross-field contracts.
 */

import { ServerError } from '../errorHandler.js';
import { GROK_VIDEO_DURATIONS } from '../grokVideoClip.js';
import { REACTOR_CLIP_LENGTHS, REACTOR_MIN_CLIP_SECONDS, REACTOR_MAX_CLIP_SECONDS, REACTOR_MAX_PROMPT_LENGTH, REACTOR_ASPECTS } from '../reactorVideoClip.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_ASPECTS } from '../geminiWebVideo.js';
import { GENERATION_MODE_LABELS, VIDEO_BACKENDS_WITHOUT_NEGATIVE_PROMPT } from '../generationModes.js';
import { hostedVideoClipOptions } from '../hostedVideoClipOptions.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL } from '../falVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL } from '../runwayVideoModels.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL } from '../higgsfieldVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL } from '../googleVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL } from '../video/vivixVideoModels.js';
import { normalizeRenderPinValue } from '../renderTargets.js';
import { GENERATION_KEY_DEFS, HOSTED_CHOSEN_SECONDS_MAX } from './creativeCommissionSpec.js';

export function videoShotClipOptions(pin, hasImage = false) {
  const { mode, modelId } = pin ?? {};
  const defaults = {
    fal: hasImage ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL,
    runway: RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL,
    higgsfield: HIGGSFIELD_DEFAULT_VIDEO_MODEL,
    google: GOOGLE_DEFAULT_VIDEO_MODEL,
    vivix: VIVIX_DEFAULT_VIDEO_MODEL,
  };
  return hostedVideoClipOptions(mode, normalizeRenderPinValue(modelId) || defaults[mode]);
}

/** The lengths of one hosted clip the Creative Director may choose from, shortest first. Empty when the catalog names none. */
export function hostedLengthChoices(pin, hasImage = false) {
  const fixed = { grok: GROK_VIDEO_DURATIONS, reactor: REACTOR_CLIP_LENGTHS, gemini: [GEMINI_OMNI_WEB_MODEL.clipSeconds] };
  return (fixed[pin.mode] ?? videoShotClipOptions(pin, hasImage)?.lengths ?? []).filter((seconds) => seconds <= HOSTED_CHOSEN_SECONDS_MAX);
}

/** Whether a commission's length is set to "Creative Director chooses", so each plan step says its own. */
export const directorChoosesLength = (project) => project?.directive?.constraints?.generation?.durationMode === 'auto';

/** The length a plan step asked for, within what a commission may be, or the project's own when it named none. */
export function chosenLengthSeconds(project, wanted) {
  const { min, max } = GENERATION_KEY_DEFS.targetDurationSeconds;
  return Number(wanted) > 0 ? Math.min(max, Math.max(min, Number(wanted))) : project.targetDurationSeconds;
}

export function validateVideoShot(project, scene, isFirst, {
  clip = videoShotClipOptions(project.renderBackend?.video, Boolean(scene.sourceImageFile || scene.useContinuationFromPrior || project.startingImageFile)),
  clipSeconds = clip?.coerceSeconds(scene.durationSeconds),
} = {}) {
  const backend = project.renderBackend?.video?.mode;
  const unsupported = [];
  if (isFirst && scene.useContinuationFromPrior) unsupported.push('continuation without a prior shot');
  if (clip && (clipSeconds == null || clipSeconds + 1e-6 < scene.durationSeconds || clipSeconds > 10)) {
    const lengths = clip.lengths.filter(seconds => seconds <= 10);
    unsupported.push(lengths.length
      ? `duration (${clip.model.label} renders ${lengths.join(', ')} seconds within the Video clip limit)`
      : `duration (${clip.model.label} has no fixed clip length within the Video clip limit)`);
  }
  if (backend === 'grok' && !GROK_VIDEO_DURATIONS.includes(scene.durationSeconds)) {
    unsupported.push(`duration (choose ${GROK_VIDEO_DURATIONS.slice(0, -1).join(', ')} or ${GROK_VIDEO_DURATIONS.at(-1)} seconds)`);
  }
  if (backend === 'reactor') {
    if (scene.durationSeconds < REACTOR_MIN_CLIP_SECONDS || scene.durationSeconds > REACTOR_MAX_CLIP_SECONDS) {
      unsupported.push(`duration (choose ${REACTOR_MIN_CLIP_SECONDS}–${REACTOR_MAX_CLIP_SECONDS} seconds)`);
    }
    if (scene.prompt.length > REACTOR_MAX_PROMPT_LENGTH) unsupported.push(`prompt (maximum ${REACTOR_MAX_PROMPT_LENGTH} characters)`);
    if (!REACTOR_ASPECTS.includes(project.aspectRatio)) unsupported.push('aspect ratio');
  }
  if (backend === 'gemini') {
    if (!GEMINI_WEB_ASPECTS.includes(project.aspectRatio)) unsupported.push(`aspect ratio (Gemini renders ${GEMINI_WEB_ASPECTS.join(' or ')})`);
  }
  if (VIDEO_BACKENDS_WITHOUT_NEGATIVE_PROMPT.includes(backend) && String(scene.negativePrompt ?? '').trim()) {
    unsupported.push(`negative prompt (${GENERATION_MODE_LABELS[backend]} takes none; state exclusions in the prompt)`);
  }
  if (unsupported.length) {
    throw new ServerError(`Video shot ${scene.sceneId} has incompatible ${unsupported.join(', ')}. Revise the shot or choose a compatible backend.`, {
      status: 400, code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED',
    });
  }
}

/** Compile the existing treatment into a persisted Video artifact, without dispatch. */
export function compileVideoArtifact(project, treatment, sourceRevisions) {
  if (!treatment.script) {
    throw new ServerError('Video treatments require a production script. Add script text and resubmit the treatment.', {
      status: 400, code: 'VALIDATION_ERROR',
    });
  }
  const scenes = [...treatment.scenes].sort((a, b) => a.order - b.order);
  const ids = new Set();
  const orders = new Set();
  let elapsed = 0;
  const shots = scenes.map((scene) => {
    validateVideoShot(project, scene, elapsed === 0);
    if (ids.has(scene.sceneId) || orders.has(scene.order)) {
      throw new ServerError('Video scenes must have unique sceneId and order values', { status: 400, code: 'VALIDATION_ERROR' });
    }
    ids.add(scene.sceneId);
    orders.add(scene.order);
    const startSeconds = elapsed;
    elapsed = Math.round((elapsed + scene.durationSeconds) * 1000000) / 1000000;
    return {
      shotId: `shot-${scene.sceneId}`,
      sceneId: scene.sceneId,
      startSeconds,
      endSeconds: elapsed,
      durationSeconds: scene.durationSeconds,
    };
  });
  if (Math.abs(elapsed - project.targetDurationSeconds) > 0.000001) {
    throw new ServerError(`Video shots total ${elapsed}s; they must total the exact target of ${project.targetDurationSeconds}s`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const references = (project.videoPlanningContext?.references || project.videoDraft?.sources || []).map((source) => ({
    ...source, referenceId: `${source.kind}:${source.id}`,
    ...(sourceRevisions ? { sourceRevision: sourceRevisions[`${source.kind}:${source.id}`] ?? source.sourceRevision ?? null } : {}),
  }));
  if (new Set(references.map((ref) => ref.referenceId)).size !== references.length) {
    throw new ServerError('Video source references must have unique kind and id values', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return {
    scriptId: project.treatment?.artifact?.scriptId || `script-${project.id}`,
    revision: (project.treatment?.artifact?.revision || 0) + 1,
    targetDurationSeconds: project.targetDurationSeconds,
    aspectRatio: project.aspectRatio,
    ...(project.videoPlanningContext ? { sourceContextRevision: project.videoPlanningContext.revision } : {}),
    // Keep the selected IDs/revisions, never copy or mutate creative-suite records.
    references,
    shots,
    stale: false,
  };
}

